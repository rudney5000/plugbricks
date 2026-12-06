// Company networks (D63) on a real, throwaway k3d cluster: the same laboratory as e2e-compose-network.test.ts (a proxy, an
// HTTPS server signed by a company authority made here, a probe, a subgraph that runs elsewhere), with what is Kubernetes':
// the bundle in a ConfigMap mounted in every pod, the names of the cluster in NO_PROXY, and readiness probes that must keep
// passing with the proxy set (the wget of BusyBox sends even localhost to the proxy when http_proxy is set).
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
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
  forward,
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

/** One request to 127.0.0.1:<port> for the host name given, as a client of the Ingress controller sends it. */
function viaHost(port: number, host: string, method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: { host, ...(body ? { "content-type": "application/json" } : {}) },
        timeout: 10_000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("no answer in 10s")));
    req.end(body);
  });
}

describe("the router behind an Ingress (D56, stage 2)", () => {
  it.skipIf(!ready)(
    `serves /graphql for the host name through k3s's Traefik, and nothing else; up takes the Ingress away${why}`,
    async () => {
      const ns = "pbtest-k8s-ingress";
      // k3s installs Traefik, with its IngressClass, a little after the cluster is up.
      await until(
        "Traefik to be installed by k3s",
        async () => kc(["--namespace", "kube-system", "get", "deployment", "traefik"]).status === 0,
        300_000,
      );
      const traefik = kc(["--namespace", "kube-system", "rollout", "status", "deployment/traefik", "--timeout=300s"]);
      expect(traefik.status, traefik.stderr).toBe(0);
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
      const set = (ingress: Record<string, string> | undefined) => {
        const platform = JSON.parse(readFileSync(file, "utf8"));
        platform.router = { ...platform.router, ingress };
        if (ingress === undefined) delete platform.router.ingress;
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      };
      const host = "api.example.test";
      set({ hostname: host, className: "traefik" });
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const doctor = cli(work, ["doctor", "--runtime", "k8s", "--context", context, "--kubeconfig", kubeconfig]);
      expect(doctor.out).toContain('the cluster has the IngressClass "traefik"');

      // A client of the controller: its Service on port 80, the host name in the Host header.
      const f = await forward("kube-system", "traefik", 80);
      try {
        const query = JSON.stringify({ query: "{ orders(limit: 1) { id } }" });
        let last: { status: number; body: string } | undefined;
        await until(
          "the router to answer through the Ingress",
          async () => {
            last = await viaHost(f.port, host, "POST", "/graphql", query);
            return last.status === 200 && !JSON.parse(last.body).errors;
          },
          180_000,
        ).catch((e) => {
          console.log(`last answer through the Ingress: HTTP ${last?.status} ${last?.body}`);
          throw e;
        });
        console.log(`ingress: POST https://${host}/graphql through Traefik -> HTTP ${last!.status} ${last!.body}`);
        // Only /graphql: the router's health endpoints stay inside the cluster, and another host name reaches nothing.
        expect((await viaHost(f.port, host, "GET", "/health/ready")).status).toBe(404);
        expect((await viaHost(f.port, "other.example.test", "POST", "/graphql", query)).status).toBe(404);

        // Without router.ingress, up takes it away, and the controller no longer knows the host name.
        set(undefined);
        expect(cli(work, ["up"]).code).toBe(0);
        expect(kc(["--namespace", ns, "get", "ingress", "--output", "name"]).stdout.trim()).toBe("");
        await until(
          "Traefik to forget the host name",
          async () => (await viaHost(f.port, host, "POST", "/graphql", query)).status === 404,
          60_000,
        );
      } finally {
        f.stop();
      }
      set({ hostname: host });
      expect(cli(work, ["up"]).code).toBe(0);
      expect(cli(work, ["down"]).code).toBe(0);
      expect(kc(["--namespace", ns, "get", "ingress", "--output", "name"]).stdout.trim()).toBe("");
      console.log("ingress: /graphql only, for its host name, through a real controller; taken away by up and by down");
    },
    900_000,
  );
});

describe("NetworkPolicies drawn from the plan (D57, stage 2)", () => {
  it.skipIf(!ready)(
    `lets in only what the plan connects: a pod of no brick reaches the router, never the database; off again, it does${why}`,
    async () => {
      const ns = "pbtest-k8s-policies";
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
      const set = (on: boolean) => {
        const platform = JSON.parse(readFileSync(file, "utf8"));
        platform.kubernetes = { ...platform.kubernetes, networkPolicies: on };
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      };
      set(true);
      // up waits for every rollout: the API's provision task reached the database through its policy.
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const policies = () => kc(["--namespace", ns, "get", "networkpolicy", "--output", "name"]).stdout.trim().split("\n").filter(Boolean);
      expect(policies().sort()).toEqual([
        "networkpolicy.networking.k8s.io/orders-api-app",
        "networkpolicy.networking.k8s.io/postgres-db",
        "networkpolicy.networking.k8s.io/router",
      ]);
      // The router reaches the API, and the API the database, with the policies in place (the pre-flight is a federated read).
      await viaRouter(ns, async (port) => {
        const answer = await through(port, "orders behind the policies", "{ orders(limit: 1) { id } }");
        expect(answer.status).toBe(200);
        expect(answer.body.errors).toBeUndefined();
      });

      // A pod of no brick, in the same namespace, with the database's own image (pg_isready, and BusyBox's wget).
      const run = kc([
        "--namespace",
        ns,
        "run",
        "stranger",
        "--image=postgres:16.4-alpine",
        "--restart=Never",
        "--command",
        "--",
        "sleep",
        "900",
      ]);
      expect(run.status, run.stderr).toBe(0);
      try {
        const started = kc(["--namespace", ns, "wait", "--for=condition=Ready", "pod/stranger", "--timeout=120s"]);
        expect(started.status, started.stderr).toBe(0);
        const inStranger = (...command: string[]) => kc(["--namespace", ns, "exec", "stranger", "--", ...command]).status;
        const database = () => inStranger("pg_isready", "--host", "postgres-db", "--port", "5432", "--timeout", "3");
        const router = () => inStranger("wget", "-q", "-T", "3", "-O", "/dev/null", "http://router:4000/health/ready");
        // The cluster's network plugin programs a policy within seconds: asked again until it answers as expected.
        const settles = async (what: string, check: () => boolean) => until(what, async () => check(), 120_000);
        // Its name is resolved (DNS goes out, which the policies leave alone); the router answers, the database does not.
        await settles("the router to answer a pod of no brick", () => router() === 0);
        await settles("the database to refuse a pod of no brick", () => database() !== 0);
        expect(database(), "pg_isready: 2 is no answer").toBe(2);

        // Off: up deletes the policies, and the database answers anyone in the namespace again.
        set(false);
        expect(cli(work, ["up"]).code).toBe(0);
        expect(policies()).toEqual([]);
        await settles("the database to answer once the policies are gone", () => database() === 0);
      } finally {
        kc(["--namespace", ns, "delete", "pod", "stranger", "--ignore-not-found", "--wait=false"]);
      }
      expect(cli(work, ["down"]).code).toBe(0);
      console.log("policies: the router open, the database closed to a pod of no brick; open again without them");
    },
    900_000,
  );
});

describe("what goes out of the pods (D57, stage 4)", () => {
  it.skipIf(!ready)(
    `lets a pod out only to DNS, what the plan connects it to and the ranges of platform.json${why}`,
    async () => {
      const ns = "pbtest-k8s-egress";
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
      const set = (ranges: { cidr: string; ports?: number[] }[]) => {
        const platform = JSON.parse(readFileSync(file, "utf8"));
        platform.kubernetes = { ...platform.kubernetes, networkPolicies: true, egress: {} };
        platform.bricks.postgres.kubernetes = { egress: ranges };
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      };
      set([]);
      // up creates the namespace, and waits for every rollout: the API's provision task (in its pod) went out to the
      // database, by its name.
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      // A server outside the plan: a PostgreSQL of no brick, in the namespace, reached by its address only.
      const run = kc([
        "--namespace",
        ns,
        "run",
        "outside",
        "--image=postgres:16.4-alpine",
        "--restart=Never",
        "--env=POSTGRES_PASSWORD=outside",
      ]);
      expect(run.status, run.stderr).toBe(0);
      try {
        const started = kc(["--namespace", ns, "wait", "--for=condition=Ready", "pod/outside", "--timeout=180s"]);
        expect(started.status, started.stderr).toBe(0);
        const address = kc(["--namespace", ns, "get", "pod", "outside", "--output", "jsonpath={.status.podIP}"]).stdout.trim();
        expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

        await viaRouter(ns, async (port) => {
          const answer = await through(port, "orders with the ways out restricted", "{ orders(limit: 1) { id } }");
          expect(answer.status).toBe(200);
          expect(answer.body.errors).toBeUndefined();
        });
        const fromDatabase = () =>
          kc([
            "--namespace",
            ns,
            "exec",
            "deployment/postgres-db",
            "--",
            "pg_isready",
            "--host",
            address,
            "--port",
            "5432",
            "--timeout",
            "3",
          ]).status;
        const settles = async (what: string, check: () => boolean) => until(what, async () => check(), 120_000);
        await settles("the database to be kept from a server outside the plan", () => fromDatabase() === 2);

        // Its range in platform.json, for this brick only: the database reaches it.
        set([{ cidr: `${address}/32`, ports: [5432] }]);
        expect(cli(work, ["up"]).code).toBe(0);
        await settles("the database to reach the range it was given", () => fromDatabase() === 0);
      } finally {
        kc(["--namespace", ns, "delete", "pod", "outside", "--ignore-not-found", "--wait=false"]);
      }
      expect(cli(work, ["down"]).code).toBe(0);
      console.log("egress: DNS and the plan's paths open, a server outside the plan closed, then open through its range");
    },
    900_000,
  );
});
