// Company networks (D63) on a real Docker engine. A platform with a proxy and a bundle of certification authorities in
// platform.json, and the four bricks of test/helpers/network-lab.ts (a proxy, an HTTPS server signed by a company
// authority made here, a probe to run commands in, and a subgraph that runs elsewhere at an address only the proxy answers).
// What the rendering tests cannot say: that the health checks of the bricks stay healthy (the wget of BusyBox sends even
// localhost to the proxy when http_proxy is set), that what stays inside the platform does not go through the proxy,
// that a service trusts the company's authority through the mounted bundle (and not without it), and that the router
// reaches an external subgraph through the proxy.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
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
