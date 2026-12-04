// The laboratory of the tests of company networks (D63), on Docker Compose and on Kubernetes: a platform with four bricks
// written for the test, and the authority of a company made with the openssl of the machine.
// - corp-proxy: a proxy that answers every plain-HTTP request with the address it was asked for (so a request that went
//   through it shows), refuses the loopback of a container as a real proxy must (502), and answers every POST with a
//   GraphQL answer (the router's call to an external subgraph);
// - corp-web: an HTTPS server whose certificate is signed by that authority, for its name "corp-web-app";
// - probe: a container to run commands in;
// - inventory: a subgraph that runs elsewhere (D33), at an address that only the proxy answers.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

export const openssl = spawnSync("openssl", ["version"], { encoding: "utf8" }).status === 0;
// A Compose service is named <brick>-<service>.
export const PROXY = "http://corp-proxy-app:3128";
export const EXTERNAL = "external-sub.corp.test";
export const IMAGE = "python:3.13-alpine";

// The proxy, written with the standard library only. A proxy gets the whole address in the request line.
const PROXY_SCRIPT = `
import http.server, json
class H(http.server.BaseHTTPRequestHandler):
    def reply(self, body, kind="text/plain"):
        data = body.encode()
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        if self.path == "/health":
            return self.reply("ok")
        if self.path.startswith(("http://127.", "http://localhost")):
            return self.send_error(502, "a proxy cannot reach the loopback of a container")
        self.reply("via-proxy:" + self.path)
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        self.reply(json.dumps({"data": {"items": [{"id": "1", "name": "via-proxy"}]}}), "application/json")
    def log_message(self, *args):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", 3128), H).serve_forever()
`.trim();

// The HTTPS server: its certificate and key come from the environment, as files of /tmp.
const WEB_SCRIPT = `
import http.server, os, ssl
open("/tmp/cert.pem", "w").write(os.environ["TLS_CERT"])
open("/tmp/key.pem", "w").write(os.environ["TLS_KEY"])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"secure-ok"
        self.send_response(200)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/tmp/cert.pem", "/tmp/key.pem")
server = http.server.ThreadingHTTPServer(("0.0.0.0", 8443), H)
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
`.trim();

/** The authority of the company and a certificate for "corp-web-app" that it signed, made with the openssl of the machine. */
export function company(dir: string): { ca: string; cert: string; key: string } {
  mkdirSync(dir, { recursive: true });
  const run = (...args: string[]) => {
    const r = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
    expect(r.status, `openssl ${args.join(" ")}\n${r.stderr}`).toBe(0);
  };
  // Python 3.13 verifies strictly: an authority must say that it signs certificates (keyUsage), and the keys need identifiers.
  run(
    "req",
    ...[
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
      "-days",
      "2",
      "-subj",
      "/CN=pbtest company authority",
    ],
    ...[
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-addext",
      "subjectKeyIdentifier=hash",
    ],
  );
  run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "web.key", "-out", "web.csr", "-subj", "/CN=corp-web-app");
  writeFileSync(
    join(dir, "web.cnf"),
    [
      "subjectAltName=DNS:corp-web-app",
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid",
      "",
    ].join("\n"),
  );
  run(
    "x509",
    "-req",
    "-in",
    "web.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "web.crt",
    "-days",
    "2",
    "-extfile",
    "web.cnf",
  );
  const read = (f: string) => readFileSync(join(dir, f), "utf8");
  return { ca: read("ca.crt"), cert: read("web.crt"), key: read("web.key") };
}

/**
 * Writes the four bricks into the bricks/ folder of `work` and the company's authority into certs/company-ca.pem, and
 * returns the names to add, in order. A Compose service or a Kubernetes Service is named <brick>-<service>.
 */
export function writeNetworkLab(work: string, pki: { ca: string; cert: string; key: string }): string[] {
  mkdirSync(join(work, "certs"), { recursive: true });
  writeFileSync(join(work, "certs/company-ca.pem"), pki.ca);
  const brick = (brickName: string, manifest: Record<string, unknown>, files: Record<string, string> = {}) => {
    mkdirSync(join(work, "bricks", brickName), { recursive: true });
    writeFileSync(join(work, "bricks", brickName, "plugin.json"), JSON.stringify({ name: brickName, version: "0.1.0", ...manifest }));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(work, "bricks", brickName, file), text);
  };
  // A health check that must keep working with the proxy set: the BusyBox wget, against localhost.
  brick("corp-proxy", {
    services: [
      {
        name: "app",
        image: IMAGE,
        port: 3128,
        args: ["python", "-c", PROXY_SCRIPT],
        healthcheck: { exec: ["wget", "-qO-", "http://127.0.0.1:3128/health"], intervalSeconds: 2 },
      },
    ],
  });
  // Python's own client, against localhost, with HTTPS_PROXY set: NO_PROXY must keep it direct.
  brick("corp-web", {
    services: [
      {
        name: "app",
        image: IMAGE,
        port: 8443,
        args: ["python", "-c", WEB_SCRIPT],
        env: { TLS_CERT: pki.cert, TLS_KEY: pki.key },
        healthcheck: {
          exec: [
            "python",
            "-c",
            "import ssl, urllib.request; urllib.request.urlopen('https://127.0.0.1:8443/', context=ssl._create_unverified_context(), timeout=3)",
          ],
          intervalSeconds: 2,
        },
      },
    ],
  });
  brick("probe", {
    services: [{ name: "app", image: IMAGE, port: 8080, args: ["sleep", "3600"], healthcheck: { exec: ["true"], intervalSeconds: 2 } }],
  });
  brick(
    "inventory",
    { services: [], subgraph: { url: `http://${EXTERNAL}/graphql`, schema: "schema.graphql" } },
    { "schema.graphql": "type Item {\n  id: ID!\n  name: String!\n}\n\ntype Query {\n  items: [Item!]!\n}\n" },
  );
  return ["corp-proxy", "corp-web", "probe", "inventory"];
}

/** What a container must be given, as the probe reads it from inside: the variables, and the bundle's hash and mode. */
export const GIVEN_SCRIPT = `import json, os, hashlib
keys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"]
env = {k: os.environ.get(k) for k in keys}
env["bundle"] = hashlib.sha256(open("/etc/plugbricks/ca/ca-bundle.pem", "rb").read()).hexdigest()
env["writable"] = os.access("/etc/plugbricks/ca", os.W_OK)
print(json.dumps(env))`;
export const OUTSIDE_SCRIPT =
  "import urllib.request; print(urllib.request.urlopen('http://outside.example.test/some/path', timeout=5).read().decode())";
export const SECURE_SCRIPT =
  "import urllib.request; print(urllib.request.urlopen('https://corp-web-app:8443/', timeout=5).read().decode())";
