// Company networks (D63) on a real, throwaway k3d cluster: the same laboratory as e2e-compose-network.test.ts (a proxy, an
// HTTPS server signed by a company authority made here, a probe, a subgraph that runs elsewhere), with what is Kubernetes':
// the bundle in a ConfigMap mounted in every pod, the names of the cluster in NO_PROXY, and readiness probes that must keep
// passing with the proxy set (the wget of BusyBox sends even localhost to the proxy when http_proxy is set).
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { through, until } from "./helpers/graphql.js";
import {
  cleanUpAfterAll,
  cli,
  context,
  kc,
  kubeconfig,
  loadImage,
  pkg,
  project,
  ready,
  viaRouter,
  why,
  workRoot,
} from "./helpers/k8s-e2e.js";
import { company, GIVEN_SCRIPT, openssl, OUTSIDE_SCRIPT, PROXY, SECURE_SCRIPT, writeNetworkLab } from "./helpers/network-lab.js";
import { readCaBundle } from "../src/network.js";

cleanUpAfterAll();

describe("company networks on Kubernetes (D63)", () => {
  it.skipIf(!ready || !openssl)(
    `keeps the readiness probes and the platform's own traffic direct, sends the rest through the proxy, and trusts the company's authority${why}${openssl ? "" : " (skipped: needs openssl)"}`,
    async () => {
      const ns = "pbtest-k8s-network";
      const work = project(ns, []);
      const bricks = writeNetworkLab(work, company(join(workRoot, `${ns}-pki`)));
      expect(cli(work, ["init", "--name", ns]).code).toBe(0);
      for (const b of bricks) expect(cli(work, ["add", b]).code, b).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.network = { proxy: { http: PROXY, https: PROXY }, caCertificates: "certs/company-ca.pem" };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      // up waits for every rollout: the readiness probes pass with the proxy set, the proxy's own among them.
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      const python = (code: string, ...prefix: string[]) => {
        const r = kc(["--namespace", ns, "exec", "deployment/probe-app", "--", ...prefix, "python", "-c", code]);
        return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
      };

      // The first call from a pod to a Service that has just been created can fail for a few seconds, whatever is behind it
      // (the cluster's network is not programmed yet: CI met a timeout on the proxy's own Service). Asked again, for two
      // minutes at most, until it answers as expected; the last answer is what the assertion shows when it never does.
      type Answer = { status: number | null; out: string; err: string };
      const eventually = async (what: string, run: () => Answer, expected: string): Promise<Answer> => {
        let last = run();
        await until(what, async () => ((last = run()), last.out === expected), 120_000).catch(() => undefined);
        return last;
      };

      // What a pod is given.
      const given = JSON.parse(python(GIVEN_SCRIPT).out) as Record<string, string | boolean | null>;
      expect(given.HTTP_PROXY).toBe(PROXY);
      expect(given.http_proxy, "no lower-case http_proxy: the wget of the probes would use it").toBeNull();
      expect(given.HTTPS_PROXY).toBe(PROXY);
      for (const key of ["NO_PROXY", "no_proxy"]) {
        expect(String(given[key]).split(","), key).toEqual(
          expect.arrayContaining([
            "localhost",
            "127.0.0.1",
            ".svc",
            ".cluster.local",
            "corp-proxy-app",
            "corp-web-app",
            "probe-app",
            "router",
          ]),
        );
      }
      for (const key of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"])
        expect(given[key], key).toBe("/etc/plugbricks/ca/ca-bundle.pem");
      const bundle = readCaBundle(work, "certs/company-ca.pem");
      if (!bundle.ok) throw new Error(bundle.issue.message);
      expect(given.bundle, "the ConfigMap holds the bundle").toBe(bundle.value.sha256);
      expect(given.writable, "the bundle is mounted read-only").toBe(false);

      // Outside the platform: through the proxy. Inside: direct, over TLS, trusted through the bundle, and not without it.
      const outside = await eventually(
        "the proxy to answer through its Service",
        () => python(OUTSIDE_SCRIPT),
        "via-proxy:http://outside.example.test/some/path",
      );
      expect(outside.out, outside.err).toBe("via-proxy:http://outside.example.test/some/path");
      const secure = await eventually("the HTTPS server to answer through its Service", () => python(SECURE_SCRIPT), "secure-ok");
      expect(secure.out, secure.err).toBe("secure-ok");
      const without = python(SECURE_SCRIPT, "env", "-u", "SSL_CERT_FILE");
      expect(without.status).not.toBe(0);
      expect(without.err).toContain("CERTIFICATE_VERIFY_FAILED");

      // The router: the same environment, and an external subgraph reached through the proxy.
      const routerEnv = JSON.parse(
        kc(["--namespace", ns, "get", "deployment", "router", "--output", "jsonpath={.spec.template.spec.containers[0].env}"]).stdout,
      ) as { name: string; value: string }[];
      expect(routerEnv).toContainEqual({ name: "HTTP_PROXY", value: PROXY });
      expect(routerEnv).toContainEqual({ name: "SSL_CERT_FILE", value: "/etc/plugbricks/ca/ca-bundle.pem" });
      expect(routerEnv.some((e) => e.name === "http_proxy")).toBe(false);
      const answer = await viaRouter(
        ns,
        async (port) => (await through(port, "items through the proxy", "{ items { id name } }")).body,
        "{ items { id } }",
      );
      expect(answer, "the router called the external subgraph through the proxy").toEqual({
        data: { items: [{ id: "1", name: "via-proxy" }] },
      });
      console.log(
        "k8s network: probes healthy with the proxy set; outside through the proxy, inside direct; the bundle trusted; the router through the proxy",
      );

      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );
});

/** Whether CI installed the Gateway API's CRDs into the cluster (the network shard does, from tools.json). */
const gatewayApi = process.env.PLUGBRICKS_E2E_GATEWAY_API === "1";
const noGatewayApi = gatewayApi ? "" : " (skipped: the Gateway API is not installed; CI installs its CRDs)";

describe("the router in front of clients on Kubernetes (D56)", () => {
  it.skipIf(!ready || !gatewayApi)(
    `attaches the router to the company's Gateway with an HTTPRoute, for /graphql only, and takes it away${why}${noGatewayApi}`,
    () => {
      const ns = "pbtest-k8s-gateway";
      loadImage("orders-api");
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      const file = join(work, "platform.json");
      const set = (gateway: Record<string, string> | undefined) => {
        const platform = JSON.parse(readFileSync(file, "utf8"));
        platform.router = { ...platform.router, gateway };
        if (gateway === undefined) delete platform.router.gateway;
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      };
      // The company's Gateway, in its own namespace; no controller runs in this cluster, so nobody answers the route.
      set({ name: "edge", namespace: "infra", sectionName: "https", hostname: "api.example.test" });
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const route = kc(["--namespace", ns, "get", "httproutes.gateway.networking.k8s.io", "router", "--output", "json"]);
      expect(route.status, route.stderr).toBe(0);
      const spec = (JSON.parse(route.stdout) as { spec: Record<string, unknown> }).spec;
      expect(spec).toMatchObject({
        parentRefs: [{ name: "edge", namespace: "infra", sectionName: "https" }],
        hostnames: ["api.example.test"],
        rules: [{ matches: [{ path: { type: "Exact", value: "/graphql" } }], backendRefs: [{ name: "router", port: 4000 }] }],
      });
      // doctor sees the API, and that no Gateway answered the route yet.
      const doctor = cli(work, ["doctor", "--runtime", "k8s", "--context", context, "--kubeconfig", kubeconfig]);
      expect(doctor.out).toContain("no answer from infra/edge yet");

      // Without router.gateway, up takes the route away; down takes it away too.
      set(undefined);
      expect(cli(work, ["up"]).code).toBe(0);
      expect(kc(["--namespace", ns, "get", "httproutes.gateway.networking.k8s.io", "--output", "name"]).stdout.trim()).toBe("");
      set({ name: "edge", namespace: "infra", hostname: "api.example.test" });
      expect(cli(work, ["up"]).code).toBe(0);
      expect(cli(work, ["down"]).code).toBe(0);
      expect(kc(["--namespace", ns, "get", "httproutes.gateway.networking.k8s.io", "--output", "name"]).stdout.trim()).toBe("");
      console.log("gateway: the HTTPRoute applied for /graphql only, then taken away by up and by down");
    },
    900_000,
  );
});
