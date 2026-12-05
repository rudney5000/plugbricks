// Company networks (D63): a proxy and a bundle of certification authorities, given to every container of the platform
// (the services, the provision and wait tasks, the router) on Docker Compose and on Kubernetes. Without a real proxy
// or cluster: what is rendered. The real ones are tried in e2e-compose-network.test.ts and e2e-k8s-network.test.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor, type Check, type DoctorDeps } from "../src/doctor.js";
import {
  checkNetworkSettings,
  dockerBuildArgs,
  dockerBuildText,
  networkEnv,
  noProxyList,
  readCaBundle,
  type NetworkSettings,
} from "../src/network.js";
import type { Plan } from "../src/plan.js";
import type { Exec, ExecResult } from "../src/runtime.js";
import { COMPANY_CA, SECOND_CA } from "./helpers/authorities.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/network");
const root = join(work, "demo");
const company = COMPANY_CA;
const second = SECOND_CA;
// A private key marker is assembled at run time, as test/hooks.test.ts does, so that this file never contains a string
// that the git hook refuses.
const fake = (...pieces: string[]) => pieces.join("");
const KEY = fake("-----BEGIN ", "PRIVATE KEY", "-----\nAAAA\n-----END PRIVATE KEY-----\n");
const RSA_KEY = fake("-----BEGIN ", "RSA PRIVATE KEY", "-----\nAAAA\n-----END RSA PRIVATE KEY-----\n");

const PROXY = "http://proxy.corp.example:3128";
const NETWORK: NetworkSettings = {
  proxy: { http: PROXY, https: PROXY, noProxy: [".corp.example", "10.0.0.0/8"] },
  caCertificates: "certs/company-ca.pem",
};

function cli(args: string[]) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { random: () => "s3cr3t" },
  });
  return { code, out, err };
}
function setPlatform(change: (p: Record<string, unknown>) => void) {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
}
const setNetwork = (network: unknown) =>
  setPlatform((p) => {
    if (network === undefined) delete p.network;
    else p.network = network;
  });
const compose = () => readFileSync(join(root, ".generated/compose/compose.yaml"), "utf8");
const resources = () => readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8");

/** The services of a rendered Compose file, by name, each with its own text. */
function composeServices(text: string): Map<string, string> {
  const body = text.slice(text.indexOf("\nservices:\n") + "\nservices:\n".length).split(/\n(?=\S)/)[0];
  const parts = body.split(/^ {2}([a-z0-9-]+):\n/m);
  const out = new Map<string, string>();
  for (let i = 1; i < parts.length; i += 2) out.set(parts[i], parts[i + 1]);
  return out;
}
/** The documents of a rendered Kubernetes file, by "Kind/name". */
function k8sDocuments(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const doc of text.split(/^---\n/m)) {
    const kind = /^kind: (\S+)$/m.exec(doc)?.[1];
    const name = /^ {2}name: (\S+)$/m.exec(doc)?.[1];
    if (kind && name) out.set(`${kind}/${name}`, doc);
  }
  return out;
}

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(root, "certs"), { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  writeFileSync(join(root, "certs/company-ca.pem"), company);
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("checkNetworkSettings", () => {
  const codes = (network: unknown) => checkNetworkSettings({ network: network as NetworkSettings }).map((i) => i.code);

  it("accepts the settings of a company, and none", () => {
    expect(checkNetworkSettings({})).toEqual([]);
    expect(codes(NETWORK)).toEqual([]);
    expect(codes({ proxy: { https: "https://proxy.corp.example" } })).toEqual([]);
    expect(codes({ caCertificates: "certs/a/b.pem" })).toEqual([]);
  });

  it("refuses a proxy that is not an http or https address, or that gives neither", () => {
    expect(codes({ proxy: { http: "proxy.corp.example:3128" } })).toEqual(["NETWORK_PROXY_INVALID"]);
    expect(codes({ proxy: { https: "socks5://proxy.corp.example:1080" } })).toEqual(["NETWORK_PROXY_INVALID"]);
    expect(codes({ proxy: { http: "not a url" } })).toEqual(["NETWORK_PROXY_INVALID"]);
    expect(codes({ proxy: { noProxy: [".corp.example"] } })).toEqual(["NETWORK_PROXY_INVALID"]);
  });

  it("refuses credentials in a proxy address, without printing them", () => {
    const issues = checkNetworkSettings({ network: { proxy: { https: "http://alice:hunter2@proxy.corp.example:3128" } } });
    expect(issues.map((i) => i.code)).toEqual(["NETWORK_PROXY_CREDENTIALS"]);
    expect(JSON.stringify(issues)).not.toContain("hunter2");
    expect(JSON.stringify(issues)).not.toContain("alice");
    expect(codes({ proxy: { http: "http://alice@proxy.corp.example" } })).toEqual(["NETWORK_PROXY_CREDENTIALS"]);
  });

  it("refuses a no-proxy entry that the variable could not hold", () => {
    expect(codes({ proxy: { http: PROXY, noProxy: ["a.example,b.example"] } })).toEqual(["NETWORK_NO_PROXY_INVALID"]);
    expect(codes({ proxy: { http: PROXY, noProxy: ["with space"] } })).toEqual(["NETWORK_NO_PROXY_INVALID"]);
  });

  it("refuses a bundle path that leaves the project or is not written with /", () => {
    for (const path of [
      "/etc/ssl/ca.pem",
      "../ca.pem",
      "certs/../../ca.pem",
      "C:\\ca.pem",
      "certs\\ca.pem",
      "C:/ca.pem",
      "certs//ca.pem",
      "",
    ])
      expect(codes({ caCertificates: path }), path).toEqual(["NETWORK_CA_PATH_INVALID"]);
  });
});

describe("readCaBundle", () => {
  const dir = join(work, "bundles");
  const write = (name: string, text: string | Buffer) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, name), text));
  const read = (name: string) => readCaBundle(dir, name);
  const failure = (name: string) => {
    const r = read(name);
    if (r.ok) throw new Error(`${name} was accepted`);
    return r.issue;
  };

  it("reads certificates, drops what is not one, and gives the same bytes whatever the line ends", () => {
    write("lf.pem", `# the company\nsubject=/CN=x\n${company}\n\n${second}`);
    write("crlf.pem", `${company}${second}`.replace(/\n/g, "\r\n"));
    const lf = read("lf.pem");
    const crlf = read("crlf.pem");
    if (!lf.ok || !crlf.ok) throw new Error("not read");
    expect(lf.value.count).toBe(2);
    expect(lf.value.data).not.toContain("subject=");
    expect(lf.value.data).not.toContain("\r");
    expect(lf.value.data.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    expect(crlf.value).toEqual(lf.value);
    expect(lf.value.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a file that is missing, a folder, and a link", () => {
    expect(failure("nothing.pem").code).toBe("NETWORK_CA_MISSING");
    mkdirSync(join(dir, "folder.pem"), { recursive: true });
    expect(failure("folder.pem").code).toBe("NETWORK_CA_INVALID");
    write("real.pem", company);
    try {
      symlinkSync(join(dir, "real.pem"), join(dir, "link.pem"));
    } catch {
      return; // no right to make a link here (Windows): the case cannot be tried
    }
    expect(failure("link.pem").code).toBe("NETWORK_CA_INVALID");
  });

  it("refuses a file that holds a private key, wherever it is in it", () => {
    write("key-last.pem", company + KEY);
    write("key-first.pem", KEY + company);
    write("rsa.pem", company + RSA_KEY);
    for (const name of ["key-last.pem", "key-first.pem", "rsa.pem"]) expect(failure(name).code, name).toBe("NETWORK_CA_PRIVATE_KEY");
  });

  it("refuses a file with no certificate, and a certificate that cannot be read", () => {
    write("empty.pem", "");
    write("text.pem", "hello\n");
    write("garbage.pem", "-----BEGIN CERTIFICATE-----\nnot a certificate\n-----END CERTIFICATE-----\n");
    expect(failure("empty.pem").message).toContain("no certificate");
    expect(failure("text.pem").code).toBe("NETWORK_CA_INVALID");
    expect(failure("garbage.pem").message).toContain("certificate 1 of 1 cannot be read");
    write("one-bad.pem", `${company}-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----\n`);
    expect(failure("one-bad.pem").message).toContain("certificate 2 of 2 cannot be read");
  });

  it("refuses a file too large for a ConfigMap, and a path that leaves the project", () => {
    write("big.pem", Buffer.alloc(900_001, "a"));
    expect(failure("big.pem").code).toBe("NETWORK_CA_TOO_LARGE");
    expect(failure("../escape.pem").code).toBe("NETWORK_CA_PATH_INVALID");
    expect(failure("a/../../escape.pem").code).toBe("NETWORK_CA_PATH_INVALID");
  });
});

describe("what a container is given", () => {
  const plan = (network: Plan["network"]) =>
    ({
      services: [{ name: "b-app" }, { name: "a-db" }],
      router: { name: "router" },
      network,
    }) as unknown as Plan;
  const withProxy = plan({ proxy: { http: PROXY, https: PROXY, noProxy: ["x.example"] } });

  it("gives nothing without settings", () => {
    expect(networkEnv(plan(undefined), "compose")).toEqual({});
  });

  it("gives HTTP_PROXY in capitals only, so that the wget of the health checks keeps its localhost", () => {
    const env = networkEnv(withProxy, "compose");
    expect(Object.keys(env)).toEqual(["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "no_proxy"]);
    expect(env.HTTP_PROXY).toBe(PROXY);
    expect(env).not.toHaveProperty("http_proxy");
    expect(env.https_proxy).toBe(env.HTTPS_PROXY);
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it("keeps what is inside the platform out of the proxy: this machine, every service, the router, and on Kubernetes the cluster's names", () => {
    expect(noProxyList(withProxy, "compose")).toEqual(["localhost", "127.0.0.1", "::1", "a-db", "b-app", "router", "x.example"]);
    expect(noProxyList(withProxy, "k8s")).toEqual([
      "localhost",
      "127.0.0.1",
      "::1",
      ".svc",
      ".svc.cluster.local",
      ".cluster.local",
      "a-db",
      "b-app",
      "router",
      "x.example",
    ]);
  });

  it("names the bundle for Node, OpenSSL and requests when there is one, and gives no proxy when there is none", () => {
    const env = networkEnv(plan({ ca: { path: "certs/a.pem", data: "x", sha256: "y", count: 1 } }), "compose");
    expect(env).toEqual({
      NODE_EXTRA_CA_CERTS: "/etc/plugbricks/ca/ca-bundle.pem",
      REQUESTS_CA_BUNDLE: "/etc/plugbricks/ca/ca-bundle.pem",
      SSL_CERT_FILE: "/etc/plugbricks/ca/ca-bundle.pem",
    });
  });
});

describe("generate with network settings, on Docker Compose", () => {
  it("renders nothing of it without the field", () => {
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).not.toMatch(/PROXY|SSL_CERT_FILE|ca-sha256|\/etc\/plugbricks/);
    expect(existsSync(join(root, ".generated/compose/network"))).toBe(false);
  });

  it("gives every service, task and the router the variables, the mounted bundle and the label", () => {
    setNetwork(NETWORK);
    expect(cli(["generate"]).code).toBe(0);
    const services = composeServices(compose());
    expect([...services.keys()]).toEqual(
      expect.arrayContaining(["orders-api-app", "postgres-db", "orders-api-provision-database", "router"]),
    );
    expect(services.size).toBeGreaterThanOrEqual(5);
    for (const [name, text] of services) {
      expect(text, name).toContain(`HTTP_PROXY: ${PROXY}`);
      expect(text, name).toContain(`HTTPS_PROXY: ${PROXY}`);
      expect(text, name).toMatch(/NO_PROXY: "localhost,127\.0\.0\.1,::1,[^"]*router[^"]*\.corp\.example,10\.0\.0\.0\/8"/);
      expect(text, name).not.toMatch(/^ {6}http_proxy:/m);
      expect(text, name).toContain("SSL_CERT_FILE: /etc/plugbricks/ca/ca-bundle.pem");
      expect(text, name).toContain("NODE_EXTRA_CA_CERTS: /etc/plugbricks/ca/ca-bundle.pem");
      expect(text, name).toContain("REQUESTS_CA_BUNDLE: /etc/plugbricks/ca/ca-bundle.pem");
      expect(text, name).toMatch(/source: "?\.\/network"?\n\s+target: \/etc\/plugbricks\/ca\n\s+read_only: true/);
      expect(text, name).toMatch(/plugbricks\.network-ca-sha256: "[0-9a-f]{64}"/);
    }
  });

  it("copies the bundle beside compose.yaml, certificates only, and removes the copy when the field goes", () => {
    setNetwork(NETWORK);
    cli(["generate"]);
    const copy = join(root, ".generated/compose/network/ca-bundle.pem");
    expect(readFileSync(copy, "utf8")).toBe(company);
    // The label is the hash of those bytes: a changed bundle recreates the containers.
    const hash = /network-ca-sha256: "([0-9a-f]{64})"/.exec(compose())![1];
    writeFileSync(join(root, "certs/company-ca.pem"), company + second);
    cli(["generate"]);
    expect(readFileSync(copy, "utf8")).toBe(company + second);
    expect(/network-ca-sha256: "([0-9a-f]{64})"/.exec(compose())![1]).not.toBe(hash);
    setNetwork(undefined);
    cli(["generate"]);
    expect(existsSync(copy)).toBe(false);
  });

  it("gives only the proxy when there is no bundle, and only the bundle when there is no proxy", () => {
    setNetwork({ proxy: NETWORK.proxy });
    cli(["generate"]);
    expect(compose()).toContain(`HTTPS_PROXY: ${PROXY}`);
    expect(compose()).not.toMatch(/SSL_CERT_FILE|ca-sha256|\/etc\/plugbricks/);
    setNetwork({ caCertificates: "certs/company-ca.pem" });
    cli(["generate"]);
    expect(compose()).toContain("SSL_CERT_FILE");
    expect(compose()).not.toMatch(/PROXY|proxy/);
  });

  it("lets a brick's own environment win over the platform's", () => {
    mkdirSync(join(root, "bricks/probe"), { recursive: true });
    writeFileSync(
      join(root, "bricks/probe/plugin.json"),
      JSON.stringify({
        name: "probe",
        version: "0.1.0",
        services: [
          { name: "app", image: "busybox:1.36", port: 8080, env: { HTTPS_PROXY: "http://own.example:1", SSL_CERT_FILE: "/own/ca.pem" } },
        ],
      }),
    );
    expect(cli(["add", "probe"]).code).toBe(0);
    setNetwork(NETWORK);
    expect(cli(["generate"]).code).toBe(0);
    const probe = composeServices(compose()).get("probe-app")!;
    expect(probe).toContain("HTTPS_PROXY: http://own.example:1");
    expect(probe).not.toContain(`HTTPS_PROXY: ${PROXY}`);
    expect(probe).toContain("SSL_CERT_FILE: /own/ca.pem");
    // What it does not set itself, it is given.
    expect(probe).toContain(`HTTP_PROXY: ${PROXY}`);
    expect(probe).toContain("NODE_EXTRA_CA_CERTS: /etc/plugbricks/ca/ca-bundle.pem");
  });

  it("refuses what cannot be used, before it renders anything, and names the field", () => {
    setNetwork({ proxy: { https: "http://alice:hunter2@proxy.corp.example:3128" } });
    const credentials = cli(["generate"]);
    expect(credentials.code).not.toBe(0);
    expect(credentials.err).toContain("NETWORK_PROXY_CREDENTIALS");
    expect(credentials.err).toContain("network.proxy.https");
    expect(credentials.err).not.toContain("hunter2");
    setNetwork({ caCertificates: "certs/nothing.pem" });
    const missing = cli(["generate"]);
    expect(missing.err).toContain("NETWORK_CA_MISSING");
    expect(missing.err).toContain("certs/nothing.pem");
    writeFileSync(join(root, "certs/key.pem"), company + KEY);
    setNetwork({ caCertificates: "certs/key.pem" });
    expect(cli(["generate"]).err).toContain("NETWORK_CA_PRIVATE_KEY");
    setNetwork({ caCertificates: "../outside.pem" });
    expect(cli(["generate"]).err).toContain("NETWORK_CA_PATH_INVALID");
    expect(existsSync(join(root, ".generated/compose/network"))).toBe(false);
  });
});

describe("generate with network settings, on Kubernetes", () => {
  it("renders nothing of it without the field", () => {
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(resources()).not.toMatch(/PROXY|SSL_CERT_FILE|ca-sha256|plugbricks-network-ca/);
  });

  it("holds the bundle in a ConfigMap and mounts it read-only in every container of every pod", () => {
    setNetwork(NETWORK);
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const docs = k8sDocuments(resources());
    const configMap = docs.get("ConfigMap/plugbricks-network-ca")!;
    expect(configMap).toBeDefined();
    // The writer quotes a text of several lines, as it does the provision scripts: the bundle is that text, exactly.
    expect(configMap).toContain(`ca-bundle.pem: ${JSON.stringify(company)}`);
    const deployments = [...docs].filter(([key]) => key.startsWith("Deployment/"));
    expect(deployments.map(([key]) => key)).toEqual(
      expect.arrayContaining(["Deployment/orders-api-app", "Deployment/postgres-db", "Deployment/router"]),
    );
    for (const [key, text] of deployments) {
      expect(text, key).toMatch(/plugbricks\/network-ca-sha256: "?[0-9a-f]{64}"?/);
      expect(text, key).toMatch(/name: plugbricks-network-ca\n\s+configMap:\n\s+name: plugbricks-network-ca/);
      // Every container (init containers included) mounts it and has the variables.
      // The items of initContainers and containers (the volumes are items at the same depth, but have no image).
      const containers = text
        .split(/^ {8}- name: /m)
        .slice(1)
        .filter((c) => /^\S+\n\s+image: /.test(c));
      expect(containers.length, key).toBeGreaterThan(0);
      for (const c of containers) {
        expect(c, `${key} ${c.split("\n")[0]}`).toMatch(/mountPath: \/etc\/plugbricks\/ca\n\s+readOnly: true/);
        expect(c, `${key} ${c.split("\n")[0]}`).toContain("name: HTTPS_PROXY");
        expect(c, `${key} ${c.split("\n")[0]}`).toContain("name: SSL_CERT_FILE");
      }
    }
    // The names of the cluster stay out of the proxy, which Compose has no use for.
    expect(resources()).toMatch(/name: NO_PROXY\n\s+value: "localhost,127\.0\.0\.1,::1,\.svc,\.svc\.cluster\.local,\.cluster\.local,/);
  });

  it("prefixes the ConfigMap in a namespace that is given, like every name (D52)", () => {
    setNetwork(NETWORK);
    setPlatform((p) => (p.kubernetes = { namespace: "team-a" }));
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const docs = k8sDocuments(resources());
    expect(docs.has("ConfigMap/demo-plugbricks-network-ca")).toBe(true);
    expect(docs.has("ConfigMap/plugbricks-network-ca")).toBe(false);
    expect(resources()).toMatch(/configMap:\n\s+name: demo-plugbricks-network-ca/);
  });
});

describe("export keeps the settings, without plugbricks", () => {
  it("writes the bundle beside the Compose file, and the ConfigMap in the Kubernetes manifests", () => {
    setNetwork(NETWORK);
    const compose = join(work, "export-compose");
    expect(cli(["export", compose]).code).toBe(0);
    expect(readFileSync(join(compose, "network/ca-bundle.pem"), "utf8")).toBe(company);
    expect(readFileSync(join(compose, "compose.yaml"), "utf8")).toContain("target: /etc/plugbricks/ca");
    const k8s = join(work, "export-k8s");
    expect(cli(["export", k8s, "--runtime", "k8s"]).code).toBe(0);
    expect(readFileSync(join(k8s, "resources.yaml"), "utf8")).toContain("name: plugbricks-network-ca");
  });
});

describe("doctor and the network settings", () => {
  const fake: Exec = (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    const stdout = line.includes("docker version") ? "29.8.0 linux\n" : line.includes("docker compose version") ? "5.8.0\n" : "";
    return { status: 0, stdout, stderr: "" } as ExecResult;
  };
  const run = (deps: DoctorDeps = {}): Check[] =>
    doctor(root, "compose", { nodeVersion: "22.23.5", portFree: () => true, exec: fake, ...deps });
  const network = (checks: Check[]) => checks.find((c) => c.id === "network");
  // The fixture authority expires on 2126-11-10.
  const on = (iso: string) => ({ now: () => new Date(iso) });

  it("has nothing to say without the field", () => {
    expect(network(run())).toBeUndefined();
  });

  it("reports a proxy alone, with the addresses and no more", () => {
    setNetwork({ proxy: { http: PROXY, https: PROXY } });
    const c = network(run())!;
    expect(c.state).toBe("ok");
    expect(c.detail).toContain(`proxy ${PROXY}:`);
    expect(c.detail).not.toContain(`${PROXY} and ${PROXY}`);
  });

  it("reports the authorities that will be trusted, and when the first one expires", () => {
    setNetwork(NETWORK);
    const c = network(run(on("2026-12-04T00:00:00Z")))!;
    expect(c.state).toBe("ok");
    expect(c.detail).toContain("certs/company-ca.pem: 1 certificate(s)");
    expect(c.detail).toContain("plugbricks test company authority");
    expect(c.detail).toContain("2126-11-10");
  });

  it("warns a month before an authority expires, and fails once it has", () => {
    setNetwork(NETWORK);
    const soon = network(run(on("2126-10-20T00:00:00Z")))!;
    expect(soon.state).toBe("warning");
    expect(soon.detail).toMatch(/in 2\d day\(s\)/);
    expect(soon.fix).toContain("certs/company-ca.pem");
    const late = network(run(on("2126-10-09T00:00:00Z")))!;
    expect(late.state).toBe("ok");
    const gone = network(run(on("2127-01-01T00:00:00Z")))!;
    expect(gone.state).toBe("problem");
    expect(gone.detail).toContain("expired on 2126-11-10");
  });

  it("fails on a file that is missing, with the fix", () => {
    setNetwork({ caCertificates: "certs/nothing.pem" });
    const c = network(run())!;
    expect(c.state).toBe("problem");
    expect(c.detail).toContain("certs/nothing.pem");
    expect(c.fix).toContain("certs/nothing.pem");
  });
});

describe("building the images of create (D63, stage 2)", () => {
  it("adds nothing to docker build without network", () => {
    expect(dockerBuildArgs(root, {}, "demo/a:0.1.0", "services/a/Dockerfile")).toEqual([
      "build",
      "-t",
      "demo/a:0.1.0",
      "-f",
      "services/a/Dockerfile",
      ".",
    ]);
  });

  it("gives the proxy as Docker's predefined build arguments, and the bundle as a build secret", () => {
    const args = dockerBuildArgs(root, { network: NETWORK }, "demo/a:0.1.0", "services/a/Dockerfile");
    const noProxy = "localhost,127.0.0.1,::1,.corp.example,10.0.0.0/8";
    expect(args).toEqual([
      "build",
      "-t",
      "demo/a:0.1.0",
      "-f",
      "services/a/Dockerfile",
      ...["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"].flatMap((k) => ["--build-arg", `${k}=${PROXY}`]),
      ...["NO_PROXY", "no_proxy"].flatMap((k) => ["--build-arg", `${k}=${noProxy}`]),
      "--secret",
      "id=plugbricks-ca,src=certs/company-ca.pem",
      ".",
    ]);
    // Never the bundle's content, never a value that a shell would read as something else.
    expect(dockerBuildText(args)).toBe(`docker ${args.join(" ")}`);
  });

  it("refuses a bundle that holds a private key, as for the containers", () => {
    writeFileSync(join(root, "certs/company-ca.pem"), company + KEY);
    expect(() => dockerBuildArgs(root, { network: NETWORK }, "demo/a:0.1.0", "services/a/Dockerfile")).toThrow(
      /NETWORK_CA_PRIVATE_KEY|private key/,
    );
  });

  it("create prints the command from where the person is, and doctor gives the same", () => {
    setNetwork({ caCertificates: "certs/company-ca.pem", proxy: { https: PROXY } });
    let out = "";
    expect(
      main(["create", "inventory", "--kind", "api", "--dir", "demo"], { cwd: work, stdout: (s) => (out += s + "\n"), stderr: () => {} }),
    ).toBe(0);
    const line = /^ {2}(docker build .*)$/m.exec(out)![1];
    expect(line).toContain("-f demo/services/inventory-api/Dockerfile");
    expect(line).toContain("--build-arg HTTPS_PROXY=http://proxy.corp.example:3128");
    expect(line).toContain("--secret id=plugbricks-ca,src=demo/certs/company-ca.pem");
    expect(line.endsWith(" demo")).toBe(true);
    const checks = doctor(root, "compose", {
      exec: (cmd, args) =>
        ({
          status: args.includes("inspect") ? 1 : 0,
          stdout: args[0] === "version" ? "29.8.0 linux\n" : args.includes("version") ? "5.8.0\n" : "",
          stderr: "",
        }) as ExecResult,
      nodeVersion: "22.23.5",
      portFree: () => true,
    });
    expect(checks.find((c) => c.id === "images")?.fix).toBe(
      line
        .replace(" demo/services/", " services/")
        .replace("src=demo/certs/", "src=certs/")
        .replace(/ demo$/, " ."),
    );
  });

  it("the Dockerfiles of create mount the bundle only while they download, and never keep it", () => {
    const templates = join(pkg, "templates/api");
    for (const [dir, variable, command] of [
      ["service", "NODE_EXTRA_CA_CERTS", "npm ci"],
      ["service-python", "PIP_CERT", "pip install"],
      ["service-go", "SSL_CERT_FILE", "go mod download"],
    ]) {
      const text = readFileSync(join(templates, dir, "Dockerfile.tmpl"), "utf8");
      const runs = text.split("\nRUN ").filter((r) => r.includes(command));
      expect(runs.length, dir).toBeGreaterThan(0);
      for (const r of runs) {
        expect(r).toContain("--mount=type=secret,id=plugbricks-ca,target=/etc/plugbricks/ca/ca-bundle.pem,required=false");
        expect(r).toContain(`then export ${variable}=/etc/plugbricks/ca/ca-bundle.pem; fi;`);
      }
      // No ENV and no COPY of the bundle: it never reaches a layer.
      expect(text).not.toMatch(/^(ENV|COPY).*(ca-bundle|plugbricks-ca)/m);
    }
  });
});
