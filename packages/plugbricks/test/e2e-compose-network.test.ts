// Company networks (D63) on a real Docker engine. A platform with a proxy and a bundle of certification authorities in
// platform.json, and the four bricks of test/helpers/network-lab.ts (a proxy, an HTTPS server signed by a company
// authority made here, a probe to run commands in, and a subgraph that runs elsewhere at an address only the proxy answers).
// What the rendering tests cannot say: that the health checks of the bricks stay healthy (the wget of BusyBox sends even
// localhost to the proxy when http_proxy is set), that what stays inside the platform does not go through the proxy,
// that a service trusts the company's authority through the mounted bundle (and not without it), and that the router
// reaches an external subgraph through the proxy.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { through } from "./helpers/graphql.js";
import { cli, ready, removeProjectsAfterAll, routerPort, routerReady, project, why, workRoot } from "./helpers/compose-e2e.js";
import { company, GIVEN_SCRIPT, openssl, OUTSIDE_SCRIPT, PROXY, SECURE_SCRIPT, writeNetworkLab } from "./helpers/network-lab.js";

removeProjectsAfterAll();

const name = "pbtest-network";
const routerAt = 14130;

describe("company networks on Docker Compose (D63)", () => {
  it.skipIf(!ready || !openssl)(
    `keeps the health checks and the platform's own traffic direct, sends the rest through the proxy, and trusts the company's authority${why}${openssl ? "" : " (skipped: needs openssl)"}`,
    async () => {
      const work = project(name, []);
      const bricks = writeNetworkLab(work, company(join(workRoot, `${name}-pki`)));
      expect(cli(work, ["init", "--name", name]).code).toBe(0);
      for (const b of bricks) expect(cli(work, ["add", b]).code, b).toBe(0);
      routerPort(work, routerAt);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.network = { proxy: { http: PROXY, https: PROXY }, caCertificates: "certs/company-ca.pem" };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      // up waits for every health check: with the proxy set they pass, the proxy's own among them (it asks itself for
      // /health on localhost with the BusyBox wget, and it refuses a request for a container's loopback as a proxy must).
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      const exec = (service: string, ...command: string[]) => {
        const r = spawnSync("docker", ["compose", "--project-name", name, "exec", "-T", service, ...command], { encoding: "utf8" });
        return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
      };
      const python = (code: string, ...prefix: string[]) => exec("probe-app", ...prefix, "python", "-c", code);

      // What a container is given.
      const given = JSON.parse(python(GIVEN_SCRIPT).out) as Record<string, string | boolean | null>;
      expect(given.HTTP_PROXY).toBe(PROXY);
      expect(given.http_proxy, "no lower-case http_proxy: the wget of the health checks would use it").toBeNull();
      expect(given.HTTPS_PROXY).toBe(PROXY);
      expect(given.https_proxy).toBe(PROXY);
      for (const key of ["NO_PROXY", "no_proxy"]) {
        expect(String(given[key]).split(","), key).toEqual(
          expect.arrayContaining(["localhost", "127.0.0.1", "corp-proxy-app", "corp-web-app", "probe-app", "router"]),
        );
      }
      for (const key of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"])
        expect(given[key], key).toBe("/etc/plugbricks/ca/ca-bundle.pem");
      expect(given.bundle).toBe(
        createHash("sha256")
          .update(readFileSync(join(work, ".generated/compose/network/ca-bundle.pem")))
          .digest("hex"),
      );
      expect(given.writable, "the bundle is mounted read-only").toBe(false);

      // Outside the platform: through the proxy, which answers with the address it was asked for.
      const outside = python(OUTSIDE_SCRIPT);
      expect(outside.out, outside.err).toBe("via-proxy:http://outside.example.test/some/path");

      // Inside the platform: direct (NO_PROXY), over TLS, and trusted through the bundle.
      const secure = python(SECURE_SCRIPT);
      expect(secure.out, secure.err).toBe("secure-ok");
      // The control: without the bundle the same call is refused, so it is the bundle that makes it work.
      const without = python(SECURE_SCRIPT, "env", "-u", "SSL_CERT_FILE");
      expect(without.status).not.toBe(0);
      expect(without.err).toContain("CERTIFICATE_VERIFY_FAILED");

      // The router: the same environment, and an external subgraph reached through the proxy.
      const routerId = spawnSync("docker", ["compose", "--project-name", name, "ps", "--quiet", "router"], {
        encoding: "utf8",
      }).stdout.trim();
      const routerEnv = JSON.parse(
        spawnSync("docker", ["inspect", "--format", "{{json .Config.Env}}", routerId], { encoding: "utf8" }).stdout,
      ) as string[];
      expect(routerEnv).toContain(`HTTP_PROXY=${PROXY}`);
      expect(routerEnv).toContain("SSL_CERT_FILE=/etc/plugbricks/ca/ca-bundle.pem");
      expect(routerEnv.some((e) => e.startsWith("http_proxy="))).toBe(false);
      await routerReady(routerAt);
      const answer = await through(routerAt, "items through the proxy", "{ items { id name } }");
      expect(answer.body, "the router called the external subgraph through the proxy").toEqual({
        data: { items: [{ id: "1", name: "via-proxy" }] },
      });
      console.log(
        "network: health checks healthy with the proxy set; outside through the proxy, inside direct; the bundle trusted; the router through the proxy",
      );
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );
});

/** A POST to the router over https, trusting only the test certificate: the status and the body. */
function https(port: number, ca: string, path: string, body?: string, origin?: string): Promise<{ status: number; body: string }> {
  return new Promise((done, failed) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: body === undefined ? "GET" : "POST",
        ca,
        servername: "localhost",
        headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
        timeout: 5000,
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", failed);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(body);
  });
}

describe("the router in front of clients on Docker Compose (D56)", () => {
  const tlsName = "pbtest-router-tls";
  const tlsAt = 14131;
  it.skipIf(!ready)(
    `serves HTTPS only, with the project's certificate and a key readable by its owner only, on the address of router.address${why}`,
    async () => {
      const pkg = fileURLToPath(new URL("../", import.meta.url));
      const work = project(tlsName, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", tlsName],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      routerPort(work, tlsAt);
      mkdirSync(join(work, ".secrets/tls"), { recursive: true, mode: 0o700 });
      for (const f of ["router.crt", "router.key"]) cpSync(join(pkg, "test/fixtures/router-tls", f), join(work, ".secrets/tls", f));
      chmodSync(join(work, ".secrets/tls/router.key"), 0o600);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.router = {
        ...platform.router,
        address: "0.0.0.0",
        tls: { certificate: ".secrets/tls/router.crt", key: ".secrets/tls/router.key" },
        allowedOrigins: ["https://app.example.test"],
      };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const ca = readFileSync(join(work, ".secrets/tls/router.crt"), "utf8");
      const deadline = Date.now() + 120_000;
      for (;;) {
        const r = await https(tlsAt, ca, "/health/ready").catch(() => undefined);
        if (r?.status === 200) break;
        if (Date.now() > deadline) throw new Error("the router never answered over https");
        await new Promise((s) => setTimeout(s, 1000));
      }

      // The key stays its owner's: the router runs as that owner, and reads it.
      const id = spawnSync("docker", ["compose", "--project-name", tlsName, "ps", "--quiet", "router"], { encoding: "utf8" }).stdout.trim();
      const user = spawnSync("docker", ["inspect", "--format", "{{.Config.User}}", id], { encoding: "utf8" }).stdout.trim();
      const st = statSync(join(work, ".secrets/tls/router.key"));
      expect(user).toBe(`${st.uid}:${st.gid}`);
      expect(st.mode & 0o077).toBe(0);
      const ports = spawnSync("docker", ["port", id], { encoding: "utf8" }).stdout;
      expect(ports).toContain(`0.0.0.0:${tlsAt}`);

      const query = JSON.stringify({ query: "{ __typename }" });
      const answer = await https(tlsAt, ca, "/graphql", query);
      expect(answer.status, answer.body).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ data: { __typename: "Query" } });
      // A page of router.allowedOrigins may call it; another is refused, and its request is not run.
      expect((await https(tlsAt, ca, "/graphql", query, "https://app.example.test")).status).toBe(200);
      expect((await https(tlsAt, ca, "/graphql", query, "https://evil.example.test")).status).toBe(403);
      // Plain HTTP is refused: the router speaks TLS only.
      const plain = spawnSync(
        "curl",
        ["--silent", "--output", "/dev/null", "--write-out", "%{http_code}", `http://127.0.0.1:${tlsAt}/health/ready`],
        {
          encoding: "utf8",
        },
      );
      expect(plain.stdout).not.toBe("200");

      const doctor = cli(work, ["doctor"]);
      expect(doctor.out).toContain("https on 0.0.0.0, port 14131, with .secrets/tls/router.crt, valid until 2126-");
      console.log("router TLS: https only, as the key's owner, on 0.0.0.0; origins of router.allowedOrigins only");
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );
});
