import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { get, through, until } from "./helpers/graphql.js";
import { freePort, portForward } from "./helpers/port-forward.js";
import {
  cleanUpAfterAll,
  cli,
  context,
  forward,
  kc,
  kubeconfig,
  loadImage,
  pkg,
  podsOf,
  project,
  ready,
  viaRouter,
  why,
} from "./helpers/k8s-e2e.js";

// Runs the Kubernetes driver against a real, throwaway k3d cluster: a web brick and Keycloak. The Kubernetes end-to-end tests are in
// three files so that CI can run them side by side, each on a cluster of its own (.github/workflows/ci.yml).
//
//
// It runs only when PLUGBRICKS_K8S_CONTEXT starts with "k3d-pbtest-" and PLUGBRICKS_K8S_KUBECONFIG
// is set (see test/helpers/k8s-guard.ts); otherwise it is skipped, with the reason in the title.
// Every kubectl command, the driver's and this test's own, names the cluster explicitly: the
// current kubectl context is never used. The CI job "k8s" creates the cluster; to run it locally:
//   k3d cluster create pbtest-local --image <tools.json images.k3s.reference> --no-lb \
//     --kubeconfig-update-default=false --kubeconfig-switch-context=false
//   k3d kubeconfig write pbtest-local --output /path/to/pbtest-local.yaml
//   PLUGBRICKS_K8S_CONTEXT=k3d-pbtest-local PLUGBRICKS_K8S_KUBECONFIG=/path/to/pbtest-local.yaml npm test -w plugbricks -- e2e-k8s

cleanUpAfterAll();

describe("Kubernetes driver against a real k3d cluster: a web brick and Keycloak", () => {
  // D17 on a cluster: a web brick is not published (its Service is a ClusterIP like every other); it is reached with
  // kubectl port-forward on its webPort, the local port the router's allowed origins name.
  it.skipIf(!ready)(
    `serves a web brick's page through port-forward on its webPort, with the router accepting its origin only${why}`,
    async () => {
      for (const api of ["orders-api", "shipping-api", "orders-web"]) loadImage(api);
      const ns = "pbtest-k8s-web";
      const work = project(ns, []);
      for (const brick of ["orders-api", "shipping-api", "orders-web"])
        cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "shipping-api"],
        ["add", "orders-web"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      // The local port of the forward must be the webPort: that is the origin the router accepts.
      const webPort = await freePort();
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.bricks["orders-web"].webPort = webPort;
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      // Nothing is published: every Service is a ClusterIP, the web brick's too.
      const services = JSON.parse(kc(["--namespace", ns, "get", "services", "--output", "json"]).stdout).items as {
        metadata: { name: string };
        spec: { type: string };
      }[];
      expect(services.map((s) => s.metadata.name).sort()).toEqual([
        "orders-api-app",
        "orders-web-app",
        "postgres-db",
        "router",
        "shipping-api-app",
      ]);
      expect(services.every((s) => s.spec.type === "ClusterIP")).toBe(true);

      // The web service is given the router inside the cluster (its Service port) and the router as a browser here reaches it.
      const env = JSON.parse(kc(["--namespace", ns, "get", "deployment", "orders-web-app", "--output", "json"]).stdout).spec.template.spec
        .containers[0].env as { name: string; value?: string }[];
      expect(Object.fromEntries(env.map((e) => [e.name, e.value]))).toMatchObject({
        GRAPHQL_URL: "http://router:4000/graphql",
        PUBLIC_GRAPHQL_URL: "http://127.0.0.1:4000/graphql",
      });

      const origin = `http://127.0.0.1:${webPort}`;
      const orderId = await viaRouter(
        ns,
        async (routerPort) => {
          const created = await through(routerPort, "createOrder (k8s)", "mutation { createOrder(total: 42.5) { id } }");
          const id = created.body.data.createOrder.id as string;
          // Checked here, so that a failed mutation is reported as such and not, later, as a page without the shipment.
          const shipped = await through(
            routerPort,
            "shipOrder (k8s)",
            `mutation { shipOrder(orderId: "${id}", carrier: "dhl") { status } }`,
          );
          expect(shipped.body, "shipOrder through the router").toEqual({ data: { shipOrder: { status: "SHIPPED" } } });
          // The router accepts the page's origin, and refuses another one before running anything.
          const pre = await fetch(`http://127.0.0.1:${routerPort}/graphql`, {
            method: "OPTIONS",
            headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
          });
          expect([pre.status, pre.headers.get("access-control-allow-origin")]).toEqual([204, origin]);
          const elsewhere = await fetch(`http://127.0.0.1:${routerPort}/graphql`, {
            method: "POST",
            headers: { origin: "http://evil.example", "content-type": "text/plain" },
            body: JSON.stringify({ query: "mutation { createOrder(total: 1) { id } }" }),
          });
          expect(elsewhere.status).toBe(403);
          return id;
        },
        // shipment(...) is a root field of shipping: the router must reach it before the first mutation. Asking only for
        // orders (and their shipment) proves nothing while there is no order: the router then never calls shipping.
        '{ orders(limit: 1) { id } shipment(orderId: "1") { carrier } }',
      );

      // The page, through a forward on its webPort: rendered by its server through GRAPHQL_URL, inside the cluster.
      const page = await portForward({
        kubectl: "kubectl",
        clusterArgs: ["--kubeconfig", kubeconfig, "--context", context, "--namespace", ns],
        service: "orders-web-app",
        servicePort: 3000,
        localPort: webPort,
      });
      try {
        const html = async () => (await fetch(`${origin}/orders`)).text();
        // The page's server calls the router, which calls shipping, at every request. Right after `up`, a call through
        // a fresh Service can still fail once (see viaRouter): then that one page shows the shipment "Unavailable". So the
        // page is read until it shows the shipped order, and the last row it showed is printed if it never does.
        const rowOf = (text: string) => text.match(new RegExp(`<tr><td>#${orderId}</td>.*?</tr>`))?.[0] ?? "(order not listed)";
        let shown = "";
        try {
          await until(
            "the page to show the shipped order",
            async () => {
              shown = await html();
              return shown.includes(`#${orderId}`) && shown.includes("dhl · SHIPPED");
            },
            120_000,
          );
        } catch (e) {
          console.log(`last row of order #${orderId} on the page: ${rowOf(shown)}`);
          throw e;
        }
        expect(shown).toContain('data-graphql="http://127.0.0.1:4000/graphql"');

        // Shipping scaled to zero: the page still lists the order, its shipment unavailable.
        expect(kc(["--namespace", ns, "scale", "deployment/shipping-api-app", "--replicas=0"]).status).toBe(0);
        let degraded = "";
        await until(
          "the degraded page",
          async () => {
            degraded = await html();
            return degraded.includes("Unavailable");
          },
          120_000,
        );
        expect(degraded).toContain(`#${orderId}`);
        console.log(`k8s page on ${origin}/orders with shipping scaled to 0: order #${orderId} listed, shipment "Unavailable"`);
      } finally {
        page.stop();
      }

      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );

  // D18, D19 and D20 on a cluster: the Keycloak brick provides oidc, the router requires its tokens and passes them on,
  // and orders checks them again itself and records who created an order. Keycloak's issuer is its web origin, so it
  // is reached here, as a browser would, through a port-forward on its webPort.
  it.skipIf(!ready)(
    `requires Keycloak's tokens through the router and in orders itself, and records who created an order${why}`,
    async () => {
      for (const api of ["keycloak", "orders-api", "orders-web"]) loadImage(api);
      const ns = "pbtest-k8s-oidc";
      const work = project(ns, []);
      for (const brick of ["keycloak", "orders-api", "orders-web"])
        cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "keycloak"],
        ["add", "orders-web"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      // The issuer the tokens carry is Keycloak's web origin: the local port of its forward must be its webPort.
      const kcPort = await freePort();
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.bricks.keycloak.webPort = kcPort;
      platform.bricks["orders-web"].webPort = await freePort();
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      const secretOf = (key: string) => {
        const line = readFileSync(join(work, ".secrets/secrets.env"), "utf8")
          .split("\n")
          .find((l) => l.startsWith(`${key}=`));
        expect(line, key).toBeDefined();
        return line!.slice(key.length + 1);
      };
      const keycloak = await portForward({
        kubectl: "kubectl",
        clusterArgs: ["--kubeconfig", kubeconfig, "--context", context, "--namespace", ns],
        service: "keycloak-app",
        servicePort: 8080,
        localPort: kcPort,
      });
      const router = await forward(ns, "router", 4000);
      try {
        // orders-web's own client, as its server asks for it: client credentials, from the issuer the browser reaches.
        const asOrdersWeb = async () => {
          const asked = await fetch(`http://127.0.0.1:${kcPort}/realms/plugbricks/protocol/openid-connect/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "client_credentials",
              client_id: "orders-web",
              client_secret: secretOf("PB_KEYCLOAK__ORDERS_WEB__CLIENT_SECRET"),
            }),
          });
          expect(asked.status).toBe(200);
          return ((await asked.json()) as { access_token: string }).access_token;
        };
        // D22: orders-web lists orders, so its service account holds orders:read, and not orders:write.
        const token = await asOrdersWeb();

        const graphql = async (query: string, bearer?: string) => {
          const r = await fetch(`http://127.0.0.1:${router.port}/graphql`, {
            method: "POST",
            headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
            body: JSON.stringify({ query }),
          });
          return { status: r.status, body: (await r.json().catch(() => null)) as { data?: any; errors?: unknown[] } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any
        };
        await until("the router through the forward", async () => (await get(router.port, "/health/ready")) === 200);
        // A read with the token proves the router's path to orders before the mutation, which is never retried.
        await until(
          "the router to answer with a token",
          async () => {
            const r = await graphql("{ orders(limit: 1) { id } }", token);
            return r.status === 200 && !r.body?.errors?.length;
          },
          120_000,
        );

        // No token: nothing runs through the router, not even a read.
        expect((await graphql("{ orders(limit: 1) { id } }")).status).toBe(401);
        expect((await graphql("mutation { createOrder(total: 1) { id } }")).status).toBe(401);
        // orders-web's token is valid but has no write role: the router passes it on and orders refuses the mutation (D22).
        const refused = await graphql("mutation { createOrder(total: 1) { id } }", token);
        expect(refused.body?.data?.createOrder ?? null).toBeNull();
        expect(JSON.stringify(refused.body)).toMatch(/FORBIDDEN|forbidden/);
        // The operator gives the service account the write role in Keycloak, with kcadm inside its pod. A token asked
        // afterwards has it; the one above keeps what it had until it expires.
        const keycloakPod = podsOf(ns, "--selector", "plugbricks/service=keycloak-app").find((p) => !p.metadata.deletionTimestamp)!;
        const grant = kc([
          "--namespace",
          ns,
          "exec",
          keycloakPod.metadata.name,
          "--",
          "env",
          `KC_CLI_PASSWORD=${secretOf("PB_KEYCLOAK__ADMIN_PASSWORD")}`,
          "bash",
          "-c",
          [
            "set -e",
            "k=/opt/keycloak/bin/kcadm.sh; c=$(mktemp -d)",
            'login() { "$k" "$@" --config "$c/kcadm.config"; }',
            "login config credentials --server http://127.0.0.1:8080 --realm master --user admin >/dev/null",
            "login add-roles -r plugbricks --uusername service-account-orders-web --cclientid orders-api --rolename orders:write",
          ].join("; "),
        ]);
        expect(grant.status, grant.stderr).toBe(0);
        // With a token asked after the grant, the router passes it on, orders checks it again and records who created the order.
        const writer = await asOrdersWeb();
        const created = await graphql("mutation { createOrder(total: 42.5) { id createdBy } }", writer);
        expect(created.status).toBe(200);
        expect(created.body?.data?.createOrder?.createdBy).toBe("service-account-orders-web");
        const id = created.body!.data.createOrder.id as string;
        console.log(`k8s: order #${id} created through the router with orders-web's token, createdBy service-account-orders-web`);

        // A pod of the platform calling orders directly, past the router: 401 without a token, 200 with one (D20).
        const pod = podsOf(ns, "--selector", "plugbricks/service=orders-web-app").find((p) => !p.metadata.deletionTimestamp)!;
        const direct = (bearer: string) =>
          kc([
            "--namespace",
            ns,
            "exec",
            pod.metadata.name,
            "--",
            "node",
            "-e",
            `const h = { "content-type": "application/json", "x-user-sub": "admin-forged" };
             if (process.argv[1]) h.authorization = "Bearer " + process.argv[1];
             const r = await fetch("http://orders-api-app:4000/graphql", { method: "POST", headers: h, body: '{"query":"{ orders(limit: 1) { id } }"}' });
             console.log(r.status);`,
            bearer,
          ]);
        const directMutation = (bearer: string) =>
          kc([
            "--namespace",
            ns,
            "exec",
            pod.metadata.name,
            "--",
            "node",
            "-e",
            `const r = await fetch("http://orders-api-app:4000/graphql", { method: "POST",
               headers: { "content-type": "application/json", authorization: "Bearer " + process.argv[1] },
               body: '{"query":"mutation { createOrder(total: 1) { id } }"}' });
             console.log(r.status);`,
            bearer,
          ]);
        const without = direct("");
        expect(without.status, without.stderr).toBe(0);
        expect(without.stdout.trim().split("\n").pop()).toBe("401");
        const withToken = direct(token);
        expect(withToken.stdout.trim().split("\n").pop()).toBe("200");
        // Past the router the roles apply too: the read-only token is refused a mutation by orders itself (403).
        const readOnlyWrites = directMutation(token);
        expect(readOnlyWrites.stdout.trim().split("\n").pop()).toBe("403");
        expect(directMutation(writer).stdout.trim().split("\n").pop()).toBe("200");
      } finally {
        router.stop();
        keycloak.stop();
      }

      // orders-web asks for its own token inside the cluster and reads the orders through the router with it.
      const page = await portForward({
        kubectl: "kubectl",
        clusterArgs: ["--kubeconfig", kubeconfig, "--context", context, "--namespace", ns],
        service: "orders-web-app",
        servicePort: 3000,
        localPort: platform.bricks["orders-web"].webPort,
      });
      try {
        let rows = "";
        await until(
          "orders-web to list the order",
          async () => {
            rows = ((await (await fetch(`http://127.0.0.1:${page.port}/api/orders`)).json()) as { rows: string }).rows;
            return rows.includes("42.50");
          },
          120_000,
        );
        expect(rows).not.toContain("401");
      } finally {
        page.stop();
      }

      expect(cli(work, ["down"]).code).toBe(0);
    },
    1_200_000,
  );
});
