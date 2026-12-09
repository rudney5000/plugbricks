import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateIdentity } from "../src/age.js";
import type { LiveStatus } from "../src/live.js";
import { amzDate, signature } from "../src/s3.js";
import { schemaIssues, statusRuntimeSchema } from "../src/schemas.js";
import { ensureSecretsDir } from "../src/secrets.js";
import { get, through, until } from "./helpers/graphql.js";
import { checkDataIsolation, readData, writeData, type DataExec } from "./helpers/data.js";
import { checkBucketBackup, checkIsolation, readStores, writeStores, type Exec } from "./helpers/stores.js";
import {
  cleanUpAfterAll,
  cli,
  context,
  forward,
  kc,
  kubeconfig,
  loadImage,
  names,
  pkg,
  podsOf,
  project,
  ready,
  routerState,
  viaRouter,
  why,
} from "./helpers/k8s-e2e.js";

// Runs the Kubernetes driver against a real, throwaway k3d cluster: the platform, the router and the brokers. The Kubernetes end-to-end tests are in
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

/** What JSON.parse gives: a project file edited in place. */
type Json = ReturnType<typeof JSON.parse>;

cleanUpAfterAll();

describe("Kubernetes driver against a real k3d cluster: the platform, the router and the brokers", () => {
  it.skipIf(!ready)(
    `runs postgres and orders, answers GraphQL, keeps data on down, prunes only the pending volume${why}`,
    () => {
      const nodes = kc(["get", "nodes", "--no-headers"]);
      expect(nodes.status, `the cluster ${context} does not answer: ${nodes.stderr}`).toBe(0);

      loadImage("orders-api");

      const ns = "pbtest-k8s";
      const work = project(ns, ["scratch"]);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "scratch"],
      ])
        expect(cli(work, args).code).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const pods = kc(["--namespace", ns, "get", "pods", "--output", "wide"]);
      console.log(`kubectl get pods (namespace ${ns}):\n${pods.stdout}`);
      const podList = JSON.parse(kc(["--namespace", ns, "get", "pods", "--output", "json"]).stdout).items as {
        metadata: { name: string };
        status: { phase: string };
      }[];
      expect(podList.map((p) => p.metadata.name.replace(/-[a-z0-9]+-[a-z0-9]+$/, "")).sort()).toEqual([
        "orders-api-app",
        "postgres-db",
        // orders serves a subgraph, so plugbricks also deploys the router (4b-3). This is the first time it
        // runs on a cluster: its probes, security context and image pull are checked here.
        "router",
        "scratch-redis",
      ]);
      expect(podList.map((p) => p.status.phase)).toEqual(["Running", "Running", "Running", "Running"]);

      // status --runtime on the running project, through the same cluster guards as up: nothing degraded,
      // the router Ready behind its ClusterIP Service, and a report valid against the published schema.
      const live = cli(work, ["status", "--runtime", "k8s", "--context", context, "--kubeconfig", kubeconfig, "--json"]);
      console.log(`status --runtime k8s --json: exit ${live.code}\n${live.out}${live.err ? `\n${live.err}` : ""}`);
      expect(live.code, live.err).toBe(0);
      const report = JSON.parse(live.out) as LiveStatus;
      expect(schemaIssues(statusRuntimeSchema.validate, report)).toEqual([]);
      expect(report).toMatchObject({ runtime: "k8s", context, state: "healthy", undeclared: [] });
      const states = Object.fromEntries(report.bricks.flatMap((b) => b.services).map((x) => [x.name, x.state]));
      expect(states).toMatchObject({ "orders-api-app": "healthy", "postgres-db": "healthy" });
      expect(report.router).toMatchObject({ state: "healthy", deployed: true });
      expect(report.router!.address).toMatch(/^\d+\.\d+\.\d+\.\d+:\d+$/);
      expect(report.router!.digest).toMatch(/^sha256:[a-f0-9]{64}$/);

      // Nothing is published outside the cluster: call the API by its Service name from inside a pod, and from
      // ANOTHER pod than the one the Service sends the request to (postgres-db, an Alpine image with wget). A pod that
      // reaches its own Service through the ClusterIP (hairpin) depends on how the node sets up its bridge: it timed
      // out once in CI (a connection to 10.43.x.x that never answered, in a run whose pods were all Running) after
      // passing in the runs before. A connection error is retried a few times, which also covers the moment before
      // kube-proxy has programmed the Service; any other failure is reported at once.
      const gql = (query: string) => {
        let last = kc(["version", "--client"]);
        for (let attempt = 1; attempt <= 6; attempt++) {
          last = kc([
            "--namespace",
            ns,
            "exec",
            "deployment/postgres-db",
            "--",
            "wget",
            "-qO-",
            "-T",
            "10",
            "--header",
            "content-type: application/json",
            "--post-data",
            JSON.stringify({ query }),
            "http://orders-api-app:4000/graphql",
          ]);
          if (last.status === 0) return JSON.parse(last.stdout);
          if (!/can't connect|timed out|bad address/i.test(last.stderr)) break;
          console.log(`gql attempt ${attempt} failed (${last.stderr.trim().split("\n").pop()}); trying again in 5 s`);
          spawnSync("sleep", ["5"]);
        }
        expect(last.status, last.stderr).toBe(0);
        return JSON.parse(last.stdout);
      };
      const created = gql("mutation { createOrder(total: 42.5) { id total status } }");
      expect(created.data.createOrder).toMatchObject({ total: 42.5, status: "pending" });
      const id = created.data.createOrder.id;

      // down removes the workloads and keeps the data.
      const down = cli(work, ["down"]);
      expect(down.code, down.err).toBe(0);
      expect(names(ns, "deployment")).toEqual([]);
      expect(names(ns, "persistentvolumeclaim")).toEqual([
        "persistentvolumeclaim/postgres-db-data",
        "persistentvolumeclaim/scratch-redis-data",
      ]);

      // remove marks the retention-delete volume; only up --prune-volumes deletes it, and only it.
      expect(cli(work, ["remove", "scratch"]).code).toBe(0);
      const pruned = cli(work, ["up", "--prune-volumes"]);
      expect(pruned.code, `${pruned.out}\n${pruned.err}`).toBe(0);
      expect(pruned.out).toContain("deleted volume scratch/redis/data");
      expect(names(ns, "persistentvolumeclaim")).toEqual(["persistentvolumeclaim/postgres-db-data"]);
      expect(JSON.parse(readFileSync(join(work, "platform.lock"), "utf8")).pendingDeletion).toEqual([]);

      // The orders data survived down and up: the database volume was kept.
      expect(gql(`{ order(id: "${id}") { id total } }`)).toEqual({ data: { order: { id, total: 42.5 } } });

      // Stopped here, so that the next test does not share a single-node cluster with a second set of workloads.
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `serves orders and shipping through the router, rolls the router when the composition changes, and down removes the workloads${why}`,
    async () => {
      loadImage("orders-api");
      loadImage("shipping-api");
      const ns = "pbtest-k8s-router";
      const work = project(ns, []);
      for (const brick of ["orders-api", "shipping-api"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "shipping-api"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      // up returns only when every rollout is done (kubectl rollout status, which waits for readiness).
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      console.log(`kubectl get pods (namespace ${ns}):\n${kc(["--namespace", ns, "get", "pods", "--output", "wide"]).stdout}`);
      const pods = podsOf(ns);
      expect(pods.map((p) => p.metadata.name.replace(/-[a-z0-9]+-[a-z0-9]+$/, "")).sort()).toEqual([
        "orders-api-app",
        "postgres-db",
        "router",
        "shipping-api-app",
      ]);
      for (const p of pods) {
        expect(p.status.phase, p.metadata.name).toBe("Running");
        expect(
          p.status.containerStatuses?.every((c) => c.ready),
          `${p.metadata.name} is ready`,
        ).toBe(true);
      }
      console.log(
        `restarts: ${pods.map((p) => `${p.metadata.name}=${p.status.containerStatuses?.map((c) => c.restartCount).join("+")}`).join(" ")}`,
      );

      // Nothing reaches the router, or anything else, from outside the cluster: no Ingress, and only ClusterIP services.
      expect(names(ns, "ingress")).toEqual([]);
      const services = JSON.parse(kc(["--namespace", ns, "get", "service", "--output", "json"]).stdout).items;
      expect(services.map((s: { metadata: { name: string } }) => s.metadata.name).sort()).toEqual([
        "orders-api-app",
        "postgres-db",
        "router",
        "shipping-api-app",
      ]);
      expect(services.map((s: { spec: { type: string } }) => s.spec.type)).toEqual(["ClusterIP", "ClusterIP", "ClusterIP", "ClusterIP"]);
      const everything = JSON.stringify(services) + kc(["--namespace", ns, "get", "pods", "--output", "json"]).stdout;
      for (const forbidden of ["nodePort", "hostPort", '"hostNetwork":true', "LoadBalancer", "NodePort"])
        expect(everything, forbidden).not.toContain(forbidden);
      console.log(
        `services: ${services.map((s: { metadata: { name: string }; spec: { type: string } }) => `${s.metadata.name}=${s.spec.type}`).join(" ")}; ingresses: none`,
      );

      const before = routerState(ns);
      expect(before.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(before.pods).toHaveLength(1);
      const ORDER = "query($id: ID!) { order(id: $id) { id total status shipment { carrier trackingNumber status } } }";

      // The same scenario as on Docker Compose, through the router only.
      const { id, tracking } = await viaRouter(
        ns,
        async (port) => {
          expect(await get(port, "/")).toBe(404);
          expect(await get(port, "/health/ready")).toBe(200);
          const created = await through(port, "createOrder", "mutation { createOrder(total: 42.5) { id total status } }");
          const orderId = created.body.data.createOrder.id;
          expect(created.body.data.createOrder).toEqual({ id: orderId, total: 42.5, status: "pending" });
          expect((await through(port, "order before shipping", ORDER, { id: orderId })).body).toEqual({
            data: { order: { id: orderId, total: 42.5, status: "pending", shipment: null } },
          });
          const shipped = await through(
            port,
            "shipOrder",
            'mutation($id: ID!) { shipOrder(orderId: $id, carrier: "ups") { carrier trackingNumber status } }',
            { id: orderId },
          );
          const trackingNumber = shipped.body.data.shipOrder.trackingNumber;
          expect(shipped.body.data.shipOrder).toEqual({
            carrier: "ups",
            trackingNumber: expect.stringMatching(/^TRK-[0-9A-F]{10}$/),
            status: "SHIPPED",
          });
          // total and status exist only in orders; carrier, trackingNumber and the shipment status only in shipping.
          expect((await through(port, "order after shipping", ORDER, { id: orderId })).body).toEqual({
            data: {
              order: {
                id: orderId,
                total: 42.5,
                status: "pending",
                shipment: { carrier: "ups", trackingNumber: trackingNumber, status: "SHIPPED" },
              },
            },
          });
          const unknown = await through(port, "unknown field", 'query { order(id: "1") { nope } }');
          expect(unknown.status).toBe(200);
          expect(unknown.body.data).toBeUndefined();
          expect(unknown.body.errors[0].message).toContain('Cannot query field "nope" on type "Order"');
          expect(await get(port, "/health/ready")).toBe(200);
          return { id: orderId, tracking: trackingNumber };
        },
        '{ orders(limit: 1) { id } shipment(orderId: "1") { carrier } }',
      );
      const shipmentOf = { carrier: "ups", trackingNumber: tracking, status: "SHIPPED" };

      // remove shipping, then up: the router Deployment is rolled (its pod template carries a new config hash), and the field is gone.
      expect(cli(work, ["remove", "shipping-api"]).code).toBe(0);
      const removed = cli(work, ["up"]);
      expect(removed.code, `${removed.out}\n${removed.err}`).toBe(0);
      const without = routerState(ns);
      expect(without.hash).not.toBe(before.hash);
      expect(without.generation).toBeGreaterThan(before.generation);
      expect(without.pods).toHaveLength(1);
      expect(without.pods).not.toEqual(before.pods);
      expect(names(ns, "deployment")).toEqual(["deployment.apps/orders-api-app", "deployment.apps/postgres-db", "deployment.apps/router"]);
      console.log(
        `router after remove shipping: hash ${without.hash.slice(0, 12)} (was ${before.hash.slice(0, 12)}), generation ${without.generation} (was ${before.generation}), pod ${without.pods[0]} (was ${before.pods[0]})`,
      );
      await viaRouter(ns, async (port) => {
        const gone = await through(port, "shipment after remove shipping", ORDER, { id });
        expect(gone.body.data).toBeUndefined();
        expect(gone.body.errors[0].message).toContain('Cannot query field "shipment" on type "Order"');
        expect((await through(port, "orders alone", "query($id: ID!) { order(id: $id) { id total status } }", { id })).body).toEqual({
          data: { order: { id, total: 42.5, status: "pending" } },
        });
      });

      // add shipping again, then up: rolled again, the annotation is back to the original value, and so is the field with its data.
      expect(cli(work, ["add", "shipping-api"]).code).toBe(0);
      const added = cli(work, ["up"]);
      expect(added.code, `${added.out}\n${added.err}`).toBe(0);
      const again = routerState(ns);
      expect(again.hash).toBe(before.hash);
      expect(again.generation).toBeGreaterThan(without.generation);
      expect(again.pods).toHaveLength(1);
      expect(again.pods).not.toEqual(without.pods);
      console.log(
        `router after add shipping: hash ${again.hash.slice(0, 12)} (the original), generation ${again.generation}, pod ${again.pods[0]}`,
      );
      await viaRouter(
        ns,
        async (port) => {
          expect((await through(port, "order after add shipping", ORDER, { id })).body).toEqual({
            data: { order: { id, total: 42.5, status: "pending", shipment: shipmentOf } },
          });
        },
        '{ orders(limit: 1) { id } shipment(orderId: "1") { carrier } }',
      );

      // down removes what plugbricks created, router included, and keeps the data (D3) and the secrets (D6).
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "deployment")).toEqual([]);
      expect(names(ns, "service")).toEqual([]);
      const managed = kc([
        "--namespace",
        ns,
        "get",
        "configmap",
        "--selector",
        "app.kubernetes.io/managed-by=plugbricks",
        "--output",
        "name",
      ]);
      expect(managed.stdout.trim()).toBe("");
      expect(names(ns, "persistentvolumeclaim")).toEqual(["persistentvolumeclaim/postgres-db-data"]);
      expect(names(ns, "secret")).toContain("secret/plugbricks-secrets");
      console.log(
        `after down: deployments=[] services=[] managed configmaps=[] volumes=[${names(ns, "persistentvolumeclaim").join(", ")}]`,
      );
    },
    900_000,
  );

  it.skipIf(!ready)(
    `reports WAIT_TIMEOUT when a capability never becomes ready${why}`,
    () => {
      const ns = "pbtest-k8s-timeout";
      const work = project(ns, ["never", "patient"]);
      for (const args of [
        ["init", "--name", ns],
        ["add", "never"],
        ["add", "patient"],
      ])
        expect(cli(work, args).code).toBe(0);
      // Kubernetes restarts a crash-looping init container, so the rollout alone would only fail at its
      // deadline (the waits plus 300 s). up waits in slices and reads the wait init container between them:
      // the exit code 124 is reported after the first slice or so, as Compose does.
      const started = Date.now();
      const up = cli(work, ["up"]);
      const seconds = Math.round((Date.now() - started) / 1000);
      expect(up.code, `${up.out}\n${up.err}`).toBe(1);
      expect(up.err).toContain('error WAIT_TIMEOUT: "patient" gave up waiting for capability "slow" from "never" after 3s');
      console.log(`WAIT_TIMEOUT reported by up after ${seconds} s`);
      // Well under the old 303 s deadline: pulling the images and starting the pod, a 3 s wait, a slice or two.
      expect(seconds).toBeLessThan(120);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `one RabbitMQ broker serves two queue consumers, each with its own AMQP_URL and QUEUE_NAME${why}`,
    () => {
      const ns = "pbtest-k8s-queue";
      const work = project(ns, ["queue-a", "queue-b"]);
      cpSync(join(pkg, "examples/rabbitmq"), join(work, "rabbitmq"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "rabbitmq"],
        ["add", "queue-a"],
        ["add", "queue-b"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const pods = podsOf(ns);
      expect(pods.map((p) => p.metadata.name.replace(/-[a-z0-9]+-[a-z0-9]+$/, "")).sort()).toEqual([
        "queue-a-app",
        "queue-b-app",
        "rabbitmq-broker",
      ]);
      for (const p of pods) {
        expect(p.status.phase, p.metadata.name).toBe("Running");
        expect(
          p.status.containerStatuses?.every((c) => c.ready),
          `${p.metadata.name} is ready`,
        ).toBe(true);
      }

      // Each consumer got its own vhost and user in AMQP_URL, and its own queue name. The shell prints
      // only "ok": AMQP_URL holds the generated password, so it is never printed (D6, D11, D12).
      for (const [deploy, queue] of [
        ["queue-a-app", "queue-a"],
        ["queue-b-app", "queue-b"],
      ] as const) {
        const r = kc([
          "--namespace",
          ns,
          "exec",
          `deployment/${deploy}`,
          "--",
          "sh",
          "-c",
          `case "$AMQP_URL" in amqp://${queue}:*) ;; *) echo "AMQP_URL does not use the ${queue} user"; exit 1;; esac;` +
            `case "$AMQP_URL" in */${queue}) ;; *) echo "AMQP_URL does not use the ${queue} vhost"; exit 1;; esac;` +
            `[ "$QUEUE_NAME" = "${queue}" ] && echo ok`,
        ]);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout.trim()).toBe("ok");
      }

      // The Service exposes the management port, so the provision task could reach it (D12).
      const service = JSON.parse(kc(["--namespace", ns, "get", "service", "rabbitmq-broker", "--output", "json"]).stdout);
      expect(service.spec.ports.map((p: { name: string; port: number }) => [p.name, p.port])).toEqual([
        ["main", 5672],
        ["management", 15672],
      ]);
      // One vhost per consumer, created by the provision task.
      const vhosts = kc(["--namespace", ns, "exec", "deployment/rabbitmq-broker", "--", "rabbitmqctl", "list_vhosts", "name"]);
      expect(vhosts.status, vhosts.stderr).toBe(0);
      expect(vhosts.stdout).toContain("queue-a");
      expect(vhosts.stdout).toContain("queue-b");

      // The broker answers on the cluster and listens on AMQP.
      const ping = kc(["--namespace", ns, "exec", "deployment/rabbitmq-broker", "--", "rabbitmq-diagnostics", "-q", "ping"]);
      expect(ping.status, ping.stderr).toBe(0);
      const listeners = kc(["--namespace", ns, "exec", "deployment/rabbitmq-broker", "--", "rabbitmq-diagnostics", "-q", "listeners"]);
      expect(listeners.status, listeners.stderr).toBe(0);
      expect(listeners.stdout).toContain("5672");

      // down keeps the broker's PersistentVolumeClaim and the Secret.
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "deployment")).toEqual([]);
      expect(names(ns, "persistentvolumeclaim")).toEqual(["persistentvolumeclaim/rabbitmq-broker-data"]);
      expect(names(ns, "secret")).toContain("secret/plugbricks-secrets");
    },
    900_000,
  );

  it.skipIf(!ready)(
    `MariaDB gives each consumer its own database, and Mailpit keeps the mail a service sends${why}`,
    () => {
      const ns = "pbtest-k8s-mailsql";
      const work = project(ns, ["data-a", "data-b"]);
      for (const brick of ["mariadb", "mailpit"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "mariadb"],
        ["add", "mailpit"],
        ["add", "data-a"],
        ["add", "data-b"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const exec: DataExec = (consumer, service, script) => {
        const r = kc(["--namespace", ns, "exec", `deployment/${consumer}-${service}`, "--", "sh", "-c", script]);
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };
      writeData(exec);
      readData(exec);
      const address = kc([
        "--namespace",
        ns,
        "get",
        "pods",
        "--selector",
        "plugbricks/service=mariadb-db",
        "--output",
        "jsonpath={.items[0].status.podIP}",
      ]);
      expect(address.status, address.stderr).toBe(0);
      expect(address.stdout).toMatch(/^\d+(\.\d+){3}$/);
      checkDataIsolation(exec, address.stdout);

      // The mail: sent with the injected variables, read from the inbox's own API inside the platform (its Service has both ports).
      expect(exec("data-a", "curl", 'echo "$SMTP_HOST:$SMTP_PORT"')).toBe("mailpit-server:1025");
      exec(
        "data-a",
        "curl",
        'printf "From: a@example.test\\r\\nTo: b@example.test\\r\\nSubject: hello from data-a\\r\\n\\r\\nthe body\\r\\n" > /tmp/mail.txt; ' +
          'curl -sS --url "$SMTP_URL" --mail-from a@example.test --mail-rcpt b@example.test -T /tmp/mail.txt',
      );
      expect(exec("data-a", "curl", "curl -sS http://mailpit-server:8025/api/v1/messages")).toContain('"Subject":"hello from data-a"');

      // down keeps the volume; up finds the data again.
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "deployment")).toEqual([]);
      expect(names(ns, "persistentvolumeclaim")).toEqual(["persistentvolumeclaim/mariadb-db-data"]);
      const again = cli(work, ["up"]);
      expect(again.code, `${again.out}\n${again.err}`).toBe(0);
      readData(exec);
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `Redis and SeaweedFS give each consumer its own keys and bucket${why}`,
    () => {
      const ns = "pbtest-k8s-stores";
      const work = project(ns, ["store-a", "store-b"]);
      for (const brick of ["redis", "seaweedfs"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "redis"],
        ["add", "seaweedfs"],
        ["add", "store-a"],
        ["add", "store-b"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const exec: Exec = (consumer, service, script) => {
        const r = kc(["--namespace", ns, "exec", `deployment/${consumer}-${service}`, "--", "sh", "-c", script]);
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };
      writeStores(exec);
      readStores(exec);
      const address = kc([
        "--namespace",
        ns,
        "get",
        "pods",
        "--selector",
        "plugbricks/service=seaweedfs-s3",
        "--output",
        "jsonpath={.items[0].status.podIP}",
      ]);
      expect(address.status, address.stderr).toBe(0);
      expect(address.stdout).toMatch(/^\d+(\.\d+){3}$/);
      checkIsolation(exec, address.stdout);

      // A backup of the buckets by `kubectl exec` into the SeaweedFS pod, and a restore (D59, stage 6).
      checkBucketBackup(exec, {
        backup: () => {
          const saved = cli(work, ["backup"]);
          expect(saved.code, `${saved.out}\n${saved.err}`).toBe(0);
          return join(work, /Backup in (.+)$/m.exec(saved.out)![1]);
        },
        restore: (folder) => {
          const restored = cli(work, ["restore", "store-a", folder]);
          expect(restored.code, `${restored.out}\n${restored.err}`).toBe(0);
        },
      });
      readStores(exec);

      // down keeps both volumes; up finds the data again.
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "deployment")).toEqual([]);
      expect(names(ns, "persistentvolumeclaim")).toEqual([
        "persistentvolumeclaim/redis-server-data",
        "persistentvolumeclaim/seaweedfs-s3-data",
      ]);
      const again = cli(work, ["up"]);
      expect(again.code, `${again.out}\n${again.err}`).toBe(0);
      readStores(exec);
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `a real consumer publishes and consumes a message through the broker${why}`,
    () => {
      loadImage("queue-consumer");
      const ns = "pbtest-k8s-queue-flow";
      const work = project(ns, []);
      for (const brick of ["rabbitmq", "queue-consumer"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "rabbitmq"],
        ["add", "queue-consumer"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const pods = podsOf(ns);
      expect(pods.map((p) => p.metadata.name.replace(/-[a-z0-9]+-[a-z0-9]+$/, "")).sort()).toEqual([
        "queue-consumer-app",
        "rabbitmq-broker",
      ]);
      for (const p of pods) {
        expect(p.status.phase, p.metadata.name).toBe("Running");
        expect(
          p.status.containerStatuses?.every((c) => c.ready),
          `${p.metadata.name} is ready`,
        ).toBe(true);
      }

      // /health is 200 only after the consumer declared its queue, published a message and consumed it,
      // with its own vhost and user; the JSON says what happened.
      const health = kc(["--namespace", ns, "exec", "deployment/queue-consumer-app", "--", "wget", "-qO-", "http://localhost:4000/health"]);
      expect(health.status, health.stderr).toBe(0);
      expect(JSON.parse(health.stdout)).toMatchObject({ ok: true, connected: true, delivered: true, queue: "queue-consumer" });

      // The queue exists on the broker, in the consumer's vhost.
      const queues = kc([
        "--namespace",
        ns,
        "exec",
        "deployment/rabbitmq-broker",
        "--",
        "rabbitmqctl",
        "list_queues",
        "-p",
        "queue-consumer",
        "name",
      ]);
      expect(queues.status, queues.stderr).toBe(0);
      expect(queues.stdout).toContain("queue-consumer");

      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "persistentvolumeclaim")).toEqual(["persistentvolumeclaim/rabbitmq-broker-data"]);
    },
    900_000,
  );

  // The "later pass" of milestone 3: the database pod is killed, `up` runs again, and the platform
  // recovers with its data (the PersistentVolumeClaim is reattached to the new pod).
  it.skipIf(!ready)(
    `recovers after the database pod is killed, and keeps the data${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-recovery";
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      // A GraphQL call inside the orders pod (localhost), with the connection race retried.
      const gql = (query: string) => {
        let last = kc(["version", "--client"]);
        for (let attempt = 1; attempt <= 6; attempt++) {
          last = kc([
            "--namespace",
            ns,
            "exec",
            "deployment/orders-api-app",
            "--",
            "wget",
            "-qO-",
            "-T",
            "10",
            "--header",
            "content-type: application/json",
            "--post-data",
            JSON.stringify({ query }),
            "http://localhost:4000/graphql",
          ]);
          if (last.status === 0) return JSON.parse(last.stdout);
          if (!/can't connect|timed out|bad address/i.test(last.stderr)) break;
          console.log(`gql attempt ${attempt} failed (${last.stderr.trim().split("\n").pop()}); trying again in 5 s`);
          spawnSync("sleep", ["5"]);
        }
        expect(last.status, last.stderr).toBe(0);
        return JSON.parse(last.stdout);
      };

      const created = gql("mutation { createOrder(total: 42.5) { id total status } }");
      const id = created.data.createOrder.id;
      expect(created.data.createOrder).toEqual({ id, total: 42.5, status: "pending" });

      // Kill the database pod; the Deployment recreates it on the same PersistentVolumeClaim.
      const before = podsOf(ns).find((p) => p.metadata.name.startsWith("postgres-db-"))!.metadata.name;
      const deleted = kc(["--namespace", ns, "delete", "pod", before, "--wait=false"]);
      expect(deleted.status, deleted.stderr).toBe(0);
      const rolled = kc(["--namespace", ns, "rollout", "status", "deployment/postgres-db", "--timeout=180s"]);
      expect(rolled.status, rolled.stderr).toBe(0);
      const after = podsOf(ns).find((p) => p.metadata.name.startsWith("postgres-db-") && p.metadata.name !== before)?.metadata.name;
      expect(after, "a new postgres pod replaced the killed one").toBeDefined();

      // up again: the platform is applied and every rollout is waited for.
      const again = cli(work, ["up"]);
      expect(again.code, `${again.out}\n${again.err}`).toBe(0);

      // The orders API recovers its database connection, and the order is still there.
      await until(
        "the orders API to answer /health again",
        async () => {
          const r = kc(["--namespace", ns, "exec", "deployment/orders-api-app", "--", "wget", "-qO-", "http://localhost:4000/health"]);
          return r.status === 0;
        },
        120_000,
      );
      const read = gql(`query { order(id: "${id}") { id total status } }`);
      expect(read.data.order).toEqual({ id, total: 42.5, status: "pending" });

      // down keeps the data and the secret.
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "persistentvolumeclaim")).toEqual(["persistentvolumeclaim/postgres-db-data"]);
      expect(names(ns, "secret")).toContain("secret/plugbricks-secrets");
    },
    900_000,
  );

  it.skipIf(!ready)(
    `a real client publishes and receives a message through NATS${why}`,
    async () => {
      const ns = "pbtest-k8s-nats";
      const work = project(ns, ["queue-a"]);
      cpSync(join(pkg, "examples/nats"), join(work, "nats"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "nats"],
        ["add", "queue-a"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const pods = podsOf(ns);
      expect(pods.map((p) => p.metadata.name.replace(/-[a-z0-9]+-[a-z0-9]+$/, "")).sort()).toEqual(["nats-broker", "queue-a-app"]);
      for (const p of pods) {
        expect(p.status.phase, p.metadata.name).toBe("Running");
        expect(
          p.status.containerStatuses?.every((c) => c.ready),
          `${p.metadata.name} is ready`,
        ).toBe(true);
      }

      // The consumer got the broker URL and its subject.
      const env = kc([
        "--namespace",
        ns,
        "exec",
        "deployment/queue-a-app",
        "--",
        "sh",
        "-c",
        '[ "$NATS_URL" = "nats://nats-broker:4222" ] && [ "$SUBJECT" = "queue-a" ] && echo ok',
      ]);
      expect(env.status, env.stderr).toBe(0);
      expect(env.stdout.trim()).toBe("ok");

      // A pinned nats-box pod subscribes; a second pod publishes. Publishing with "kubectl exec" in the
      // subscriber is flaky: when the subscriber exits on the message, the exec is killed (exit 137) even
      // though the publish happened.
      const sub = kc([
        "--namespace",
        ns,
        "run",
        "nats-sub",
        "--image=natsio/nats-box:0.19.2",
        "--restart=Never",
        "--command",
        "--",
        "nats",
        "--server",
        "nats://nats-broker:4222",
        "sub",
        "hello",
        "--count",
        "1",
      ]);
      expect(sub.status, sub.stderr).toBe(0);
      try {
        const ready = kc(["--namespace", ns, "wait", "--for=condition=Ready", "pod/nats-sub", "--timeout=120s"]);
        expect(ready.status, ready.stderr).toBe(0);
        await new Promise((r) => setTimeout(r, 2_000));
        const pub = kc([
          "--namespace",
          ns,
          "run",
          "nats-pub",
          "--image=natsio/nats-box:0.19.2",
          "--restart=Never",
          "--command",
          "--",
          "nats",
          "--server",
          "nats://nats-broker:4222",
          "pub",
          "hello",
          "world",
        ]);
        expect(pub.status, pub.stderr).toBe(0);
        await until(
          "the NATS subscriber to receive the message",
          async () => {
            const logs = kc(["--namespace", ns, "logs", "nats-sub"]);
            const text = `${logs.stdout}${logs.stderr}`;
            return text.includes("Received on") && text.includes("world");
          },
          60_000,
        );
      } finally {
        kc(["--namespace", ns, "delete", "pod", "nats-sub", "nats-pub", "--ignore-not-found"]);
      }

      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "deployment")).toEqual([]);
    },
    900_000,
  );
});

describe("Kubernetes for production (D57)", () => {
  it.skipIf(!ready)(
    `runs a scalable API on two replicas with a PodDisruptionBudget, the resources, the volume size and the node of platform.json, then one again${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-production";
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      const edit = (file: string, change: (v: Json) => void) => {
        const v = JSON.parse(readFileSync(file, "utf8"));
        change(v);
        writeFileSync(file, JSON.stringify(v, null, 2) + "\n");
      };
      // The API keeps no state: its author says so.
      edit(join(work, "orders-api/plugin.json"), (m) => {
        m.services[0].scalable = true;
      });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      edit(join(work, "platform.json"), (p) => {
        p.bricks["orders-api"].kubernetes = {
          services: { app: { replicas: 2, resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "512Mi" } } } },
        };
        p.bricks.postgres.kubernetes = { services: { db: { volumes: { data: { size: "2Gi" } } } } };
        // Every node of k3d has this label: the pods are placed by it, and still run.
        p.kubernetes = { nodeSelector: { "kubernetes.io/os": "linux" } };
      });
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      const deployment = JSON.parse(kc(["--namespace", ns, "get", "deployment", "orders-api-app", "--output", "json"]).stdout);
      expect(deployment.status.readyReplicas).toBe(2);
      expect(deployment.spec.template.spec.nodeSelector).toEqual({ "kubernetes.io/os": "linux" });
      expect(deployment.spec.template.spec.containers[0].resources).toEqual({
        requests: { cpu: "50m", memory: "64Mi" },
        limits: { memory: "512Mi" },
      });
      const budget = JSON.parse(kc(["--namespace", ns, "get", "poddisruptionbudget", "orders-api-app", "--output", "json"]).stdout);
      expect(budget.spec.maxUnavailable).toBe(1);
      // The cluster counts the pods it covers: both are healthy, one may go.
      expect(budget.status.expectedPods).toBe(2);
      const claim = JSON.parse(kc(["--namespace", ns, "get", "persistentvolumeclaim", "postgres-db-data", "--output", "json"]).stdout);
      expect(claim.spec.resources.requests.storage).toBe("2Gi");
      // The API answers through the router, from either replica (the pre-flight is a federated read).
      await viaRouter(ns, async (port) => {
        const answer = await through(port, "orders with two replicas", "{ orders(limit: 1) { id } }");
        expect(answer.status).toBe(200);
        expect(answer.body.errors).toBeUndefined();
      });

      // Back to one replica: up deletes the budget, which would block every drain of the node.
      edit(join(work, "platform.json"), (p) => {
        delete p.bricks["orders-api"].kubernetes;
      });
      expect(cli(work, ["up"]).code).toBe(0);
      expect(JSON.parse(kc(["--namespace", ns, "get", "deployment", "orders-api-app", "--output", "json"]).stdout).spec.replicas).toBe(1);
      expect(kc(["--namespace", ns, "get", "poddisruptionbudget", "--output", "name"]).stdout.trim()).toBe("");
      expect(cli(work, ["down"]).code).toBe(0);
      console.log("production: two replicas with a budget, resources, a 2Gi claim and a node selector; then one replica and no budget");
    },
    900_000,
  );

  it.skipIf(!ready)(
    `runs a service restricted as its brick says: its user, no capability, a read-only root and an empty /tmp, still answering${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-restricted";
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      // The image runs as node (1000) and writes nothing outside /tmp: its author says so.
      const manifest = join(work, "orders-api/plugin.json");
      const m = JSON.parse(readFileSync(manifest, "utf8"));
      m.services[0].security = { user: 1000, readOnlyRootFilesystem: true };
      writeFileSync(manifest, JSON.stringify(m, null, 2) + "\n");
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      const inApi = (script: string) => kc(["--namespace", ns, "exec", "deployment/orders-api-app", "--", "sh", "-c", script]);
      const who = inApi("id -u; id -g");
      expect(who.status, who.stderr).toBe(0);
      expect(who.stdout.trim().split("\n")).toEqual(["1000", "1000"]);
      // The root filesystem refuses a write, even in node's own home; /tmp takes one.
      const home = inApi("touch /home/node/written");
      expect(home.status).not.toBe(0);
      expect(home.stderr).toMatch(/read-only/i);
      const tmp = inApi("touch /tmp/written && echo ok");
      expect(tmp.stdout.trim(), tmp.stderr).toBe("ok");
      // No capability is left: the bounding set of the process is empty.
      const caps = inApi("grep CapBnd /proc/1/status");
      expect(caps.stdout).toMatch(/CapBnd:\s+0+\s*$/);
      await viaRouter(ns, async (port) => {
        const answer = await through(port, "orders from a restricted service", "{ orders(limit: 1) { id } }");
        expect(answer.status).toBe(200);
        expect(answer.body.errors).toBeUndefined();
      });
      expect(cli(work, ["down"]).code).toBe(0);
      console.log("restricted: the API as 1000, no capability, a read-only root and a writable /tmp, answering through the router");
    },
    900_000,
  );

  it.skipIf(!ready)(
    `saves the API's database in the provider's pod, and puts it back with the API scaled to zero meanwhile (D59)${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-backup";
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const totals = () =>
        viaRouter(ns, async (port) =>
          ((await through(port, "the orders", "{ orders(limit: 500) { total } }")).body.data.orders as { total: number }[])
            .map((o) => o.total)
            .sort((a, b) => a - b),
        );
      await viaRouter(ns, (port) => through(port, "an order to keep", "mutation { createOrder(total: 41) { id } }"));
      const kept = await totals();
      const saved = cli(work, ["backup"]);
      expect(saved.code, `${saved.out}\n${saved.err}`).toBe(0);
      const folder = join(work, /Backup in (.+)$/m.exec(saved.out)![1]);
      expect(readFileSync(join(folder, "orders-api.database.backup")).subarray(0, 5).toString()).toBe("PGDMP");

      await viaRouter(ns, (port) => through(port, "an order after the backup", "mutation { createOrder(total: 99) { id } }"));
      expect(await totals()).toContain(99);
      const restored = cli(work, ["restore", "orders-api", folder]);
      expect(restored.code, `${restored.out}\n${restored.err}`).toBe(0);
      expect(
        JSON.parse(kc(["--namespace", ns, "get", "deployment", "orders-api-app", "--output", "json"]).stdout).status.readyReplicas,
      ).toBe(1);
      expect(await totals()).toEqual(kept);
      expect(cli(work, ["down"]).code).toBe(0);
      console.log(`backup: restored to ${kept.length} orders on Kubernetes`);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `backs up on a schedule: a CronJob dumps over the network, encrypts with Node's age, sends to a bucket in the cluster, and the machine restores it by its name (D59, stage 5)${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-scheduled";
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      // The company's bucket: a SeaweedFS of its own in the namespace, reached by its Service name from the CronJob.
      const keys = { accessKeyId: "backups", secretAccessKey: "backups-secret" };
      const me = generateIdentity();
      const key = join(work, "backup.key");
      writeFileSync(key, me.identity + "\n", { mode: 0o600 });
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      // Once a year: the test starts the CronJob's Job itself.
      platform.backup = {
        recipients: [me.recipient],
        objectStorage: { endpoint: "http://bucket:8333", bucket: "backups", prefix: "ci" },
        schedule: "0 0 1 1 *",
        keep: 3,
      };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      expect(ensureSecretsDir(work).ok).toBe(true);
      const secrets = join(work, ".secrets/secrets.env");
      writeFileSync(
        secrets,
        (existsSync(secrets) ? readFileSync(secrets, "utf8") : "") +
          `PB_BACKUP_S3_ACCESS_KEY_ID=${keys.accessKeyId}\nPB_BACKUP_S3_SECRET_ACCESS_KEY=${keys.secretAccessKey}\n`,
      );
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      expect(kc(["--namespace", ns, "get", "cronjob", "backup"]).status).toBe(0);

      const image = JSON.parse(readFileSync(join(pkg, "examples/seaweedfs/plugin.json"), "utf8")).services[0].image as string;
      const manifest = [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: { name: "bucket", namespace: ns },
          spec: {
            selector: { matchLabels: { app: "bucket" } },
            template: {
              metadata: { labels: { app: "bucket" } },
              spec: {
                containers: [
                  {
                    name: "s3",
                    image,
                    args: [
                      "server",
                      "-filer",
                      "-s3",
                      "-ip=127.0.0.1",
                      "-ip.bind=127.0.0.1",
                      "-s3.ip.bind=0.0.0.0",
                      "-s3.iam.readOnly=false",
                      "-s3.port.iceberg=0",
                      "-s3.port.lance=0",
                      "-master.telemetry=false",
                    ],
                    env: [
                      { name: "AWS_ACCESS_KEY_ID", value: keys.accessKeyId },
                      { name: "AWS_SECRET_ACCESS_KEY", value: keys.secretAccessKey },
                    ],
                    ports: [{ containerPort: 8333 }],
                    // Without it the rollout is "done" as soon as the container starts, and kubectl port-forward, opened
                    // while SeaweedFS does not listen yet, exits ("lost connection to pod") and never comes back.
                    readinessProbe: { httpGet: { path: "/healthz", port: 8333 }, periodSeconds: 2, failureThreshold: 90 },
                  },
                ],
              },
            },
          },
        },
        {
          apiVersion: "v1",
          kind: "Service",
          metadata: { name: "bucket", namespace: ns },
          spec: { selector: { app: "bucket" }, ports: [{ port: 8333, targetPort: 8333 }] },
        },
      ];
      const applied = spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--context", context, "apply", "--filename", "-"], {
        encoding: "utf8",
        input: manifest.map((d) => JSON.stringify(d)).join("\n---\n"),
      });
      expect(applied.status, applied.stderr).toBe(0);
      expect(kc(["--namespace", ns, "rollout", "status", "deployment/bucket", "--timeout=300s"]).status).toBe(0);
      const s3 = await forward(ns, "bucket", 8333);
      try {
        await until("SeaweedFS to answer", async () => (await get(s3.port, "/healthz")) === 200, 120_000);
        // The bucket is the company's: made with a signed request, as an administrator would.
        const headers: Record<string, string> = {
          host: `127.0.0.1:${s3.port}`,
          "x-amz-date": amzDate(new Date()),
          "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        };
        headers.authorization = signature({ method: "PUT", path: "/backups", query: {}, headers }, keys, "us-east-1");
        expect((await fetch(`http://127.0.0.1:${s3.port}/backups`, { method: "PUT", headers })).status).toBe(200);

        const totals = () =>
          viaRouter(ns, async (port) =>
            ((await through(port, "the orders", "{ orders(limit: 500) { total } }")).body.data.orders as { total: number }[])
              .map((o) => o.total)
              .sort((a, b) => a - b),
          );
        await viaRouter(ns, (port) => through(port, "an order to keep", "mutation { createOrder(total: 41) { id } }"));
        const kept = await totals();

        // What the schedule would start, now.
        expect(kc(["--namespace", ns, "create", "job", "--from=cronjob/backup", "backup-now"]).status).toBe(0);
        const done = kc(["--namespace", ns, "wait", "--for=condition=complete", "job/backup-now", "--timeout=600s"]);
        const logs = kc(["--namespace", ns, "logs", "job/backup-now", "--all-containers", "--prefix"]);
        expect(done.status, `${done.stderr}\n${logs.stdout}\n${logs.stderr}`).toBe(0);
        const made = /Backup in s3:\/\/backups\/ci\/(\S+)$/m.exec(logs.stdout);
        expect(made, logs.stdout).not.toBeNull();

        await viaRouter(ns, (port) => through(port, "an order after the scheduled backup", "mutation { createOrder(total: 99) { id } }"));
        expect(await totals()).toContain(99);
        // The machine reaches the same bucket through its forward.
        platform.backup.objectStorage.endpoint = `http://127.0.0.1:${s3.port}`;
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
        const restored = cli(work, ["restore", "orders-api", made![1], "--identity", key]);
        expect(restored.code, `${restored.out}\n${restored.err}`).toBe(0);
        expect(await totals()).toEqual(kept);
        console.log(`scheduled backup: ${made![1]} made by the CronJob, restored to ${kept.length} orders`);
      } finally {
        s3.stop();
      }
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );
});
