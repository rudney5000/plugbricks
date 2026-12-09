// What the company brings, on a real, throwaway k3d cluster. A Secret that the company creates (D54, platform.json
// kubernetes.secret): `up` refuses to start while the Secret is missing or lacks a key, the pods read the company's values once
// it is complete, plugbricks creates no Secret of its own, and `down` leaves the company's Secret where it is. And a database
// that the company runs (D55, bricks.<name>.external): the brick runs nothing, nothing is created on that server, and the API
// that requires the capability reads and writes in it. And a collector that the company runs (D58, observability): the router
// sends its traces and its metrics to it, over OTLP/HTTP, from the ConfigMap it reads its router.yaml in. And the same Secret filled from a vault by the External Secrets
// Operator (D54, stage 2, kubernetes.externalSecret), when CI installed the operator (PLUGBRICKS_E2E_EXTERNAL_SECRETS=1): the
// vault is the operator's fake provider, a store of static values, so no vault runs here.
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { through, until } from "./helpers/graphql.js";
import { sinkScript } from "./helpers/otlp-sink.js";
import {
  cleanUpAfterAll,
  cli,
  context,
  kc,
  kubeconfig,
  loadImage,
  names,
  namespaces,
  pkg,
  project,
  ready,
  viaRouter,
  why,
} from "./helpers/k8s-e2e.js";

cleanUpAfterAll();

/** Whether CI installed the External Secrets Operator into the cluster (the secrets shard does, from tools.json). */
const operator = process.env.PLUGBRICKS_E2E_EXTERNAL_SECRETS === "1";
const noOperator = operator ? "" : " (skipped: the External Secrets Operator is not installed; CI installs it)";

describe("a Secret of the company's on Kubernetes (D54)", () => {
  it.skipIf(!ready)(
    `refuses to start without it, reads its values once it is complete, creates no Secret of its own, and is never deleted${why}`,
    () => {
      const ns = "pbtest-k8s-secrets";
      const secret = "shop-secrets";
      const work = project(ns, []);
      expect(cli(work, ["init", "--name", ns]).code).toBe(0);
      expect(cli(work, ["add", "postgres"]).code).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      // The namespace and the Secret are the company's: given, and created by its own tools, before plugbricks runs.
      platform.kubernetes = { namespace: ns, secret };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      const listed = JSON.parse(cli(work, ["secrets", "list", "--runtime", "k8s", "--json"]).out) as {
        source: string;
        secret: { name: string; namespace: string };
        secrets: { name: string }[];
      };
      expect(listed.source).toBe("existing-secret");
      expect(listed.secret).toEqual({ name: secret, namespace: ns });
      const keys = listed.secrets.map((s) => s.name);
      expect(keys).toContain("PB_POSTGRES__SUPERUSER_PASSWORD");

      // 1. No Secret yet: refused, and nothing was started.
      expect(kc(["create", "namespace", ns]).status).toBe(0);
      const missing = cli(work, ["up"]);
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("K8S_SECRET_NOT_FOUND");
      expect(names(ns, "deployment")).toEqual([]);

      // 2. A Secret that lacks a key: refused, naming it, and nothing was started.
      expect(kc(["--namespace", ns, "create", "secret", "generic", secret, "--from-literal=SOMETHING_ELSE=x"]).status).toBe(0);
      const lacking = cli(work, ["up"]);
      expect(lacking.code).toBe(1);
      expect(lacking.err).toContain("K8S_SECRET_KEYS_MISSING");
      expect(lacking.err).toContain("PB_POSTGRES__SUPERUSER_PASSWORD");
      expect(names(ns, "deployment")).toEqual([]);

      // 3. The complete Secret: up starts the platform, with the company's values.
      expect(kc(["--namespace", ns, "delete", "secret", secret]).status).toBe(0);
      const value = "company-vault-value-1";
      const literals = keys.map((k) => `--from-literal=${k}=${value}`);
      expect(kc(["--namespace", ns, "create", "secret", "generic", secret, ...literals]).status).toBe(0);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const env = kc(["--namespace", ns, "exec", `deployment/${ns}-postgres-db`, "--", "printenv", "PB_POSTGRES__SUPERUSER_PASSWORD"]);
      expect(env.stdout.trim(), env.stderr).toBe(value);
      // plugbricks created no Secret: the company's is the only one.
      expect(names(ns, "secret")).toEqual([`secret/${secret}`]);

      // 4. down removes the platform, never the company's Secret.
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "secret")).toEqual([`secret/${secret}`]);
      console.log("k8s secrets: refused without the Secret and with a key missing; read the company's values; created none; kept it");
    },
    600_000,
  );

  it.skipIf(!ready)(
    `serves orders from a database that the company runs: no postgres here, nothing created on it, the API reads and writes in it${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-ext";
      // The company's server: a plain PostgreSQL in a namespace of its own, with the role and the database its DBA made.
      const dbns = "pbtest-k8s-extdb";
      kc(["delete", "namespace", dbns, "--ignore-not-found", "--wait=true"]);
      namespaces.push(dbns);
      expect(kc(["create", "namespace", dbns]).status).toBe(0);
      expect(kc(["--namespace", dbns, "create", "deployment", "corp-db", "--image=postgres:16.4-alpine"]).status).toBe(0);
      expect(kc(["--namespace", dbns, "set", "env", "deployment/corp-db", "POSTGRES_PASSWORD=admin-pw"]).status).toBe(0);
      expect(kc(["--namespace", dbns, "expose", "deployment", "corp-db", "--port=5432"]).status).toBe(0);
      expect(kc(["--namespace", dbns, "rollout", "status", "deployment/corp-db", "--timeout=240s"]).status).toBe(0);
      const psql = (...args: string[]) =>
        kc(["--namespace", dbns, "exec", "deployment/corp-db", "--", "psql", "-U", "postgres", "-tA", ...args]);
      // Over TCP, with the password: the image starts a first server that listens on its socket only, runs its init and stops, so a
      // "select 1" on the socket can succeed just before that server goes away (the CREATE ROLE after it then finds no socket: seen in CI).
      const overTcp = () =>
        kc([
          "--namespace",
          dbns,
          "exec",
          "deployment/corp-db",
          "--",
          "env",
          "PGPASSWORD=admin-pw",
          "psql",
          "-h",
          "127.0.0.1",
          "-U",
          "postgres",
          "-tA",
          "-c",
          "select 1",
        ]).status === 0;
      await until("the company's database to accept connections", async () => overTcp(), 120_000);
      for (const sql of ["CREATE ROLE orders LOGIN PASSWORD 'orders-pw'", "CREATE DATABASE orders OWNER orders"]) {
        const r = psql("-c", sql);
        expect(r.status, r.stderr).toBe(0);
      }

      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.bricks.postgres.external = true;
      platform.kubernetes = { secret: "company-secrets" };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      // The company says what the API receives: the whole address, under the name `secrets list` gives.
      const listed = JSON.parse(cli(work, ["secrets", "list", "--runtime", "k8s", "--json"]).out) as {
        secrets: { name: string; given: boolean }[];
      };
      expect(listed.secrets).toEqual([
        { name: "PB_POSTGRES__ORDERS_API__DATABASE_URL", what: "postgres/orders-api/DATABASE_URL", given: true },
      ]);
      const address = `postgres://orders:orders-pw@corp-db.${dbns}.svc.cluster.local:5432/orders`;
      expect(kc(["create", "namespace", ns]).status).toBe(0);
      expect(
        kc([
          "--namespace",
          ns,
          "create",
          "secret",
          "generic",
          "company-secrets",
          `--from-literal=PB_POSTGRES__ORDERS_API__DATABASE_URL=${address}`,
        ]).status,
      ).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      // Nothing of postgres runs here: no Deployment, no volume, and no Secret of plugbricks'.
      expect(names(ns, "deployment")).toEqual(["deployment.apps/orders-api-app", "deployment.apps/router"]);
      expect(names(ns, "persistentvolumeclaim")).toEqual([]);
      expect(names(ns, "secret")).toEqual(["secret/company-secrets"]);

      // The API wrote into the company's database: orders through the router, and tables in the server nobody here runs.
      const answer = await viaRouter(ns, async (port) => {
        const created = await through(port, "createOrder", "mutation { createOrder(total: 7.5) { id total status } }");
        const id = created.body.data.createOrder.id;
        return (await through(port, "order", "query($id: ID!) { order(id: $id) { id total status } }", { id })).body;
      });
      expect(answer.data.order).toMatchObject({ total: 7.5, status: "pending" });
      const tables = psql("-d", "orders", "-c", "select count(*) from information_schema.tables where table_schema = 'public'");
      expect(Number(tables.stdout.trim()), tables.stderr).toBeGreaterThan(0);

      expect(cli(work, ["down"]).code).toBe(0);
      console.log("k8s external: no postgres here; nothing created on the company's server; orders written in it through the router");
    },
    900_000,
  );

  it.skipIf(!ready || !operator)(
    `fills the Secret from a vault through an ExternalSecret, refuses while the store is missing, and keeps both on down${why}${noOperator}`,
    async () => {
      const ns = "pbtest-k8s-eso";
      const secret = "vault-secrets";
      const work = project(ns, []);
      expect(cli(work, ["init", "--name", ns]).code).toBe(0);
      expect(cli(work, ["add", "postgres"]).code).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.kubernetes = { namespace: ns, secret, externalSecret: { store: "corp-vault", key: "shop/prod" } };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      const listed = JSON.parse(cli(work, ["secrets", "list", "--runtime", "k8s", "--json"]).out) as {
        externalSecret: unknown;
        secrets: { name: string }[];
      };
      expect(listed.externalSecret).toEqual({ store: "corp-vault", storeKind: "SecretStore", key: "shop/prod" });
      const keys = listed.secrets.map((s) => s.name);
      expect(kc(["create", "namespace", ns]).status).toBe(0);

      // 1. No store yet: the operator cannot fill the Secret, up says so in its words, and nothing of the platform started.
      const refused = cli(work, ["up"]);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("K8S_EXTERNAL_SECRET_NOT_READY");
      expect(names(ns, "deployment")).toEqual([]);

      // 2. The company's store: here the operator's fake provider, one secret whose JSON holds a property per key.
      const value = "from-the-vault-1";
      const store = join(work, "store.yaml");
      writeFileSync(
        store,
        JSON.stringify({
          apiVersion: "external-secrets.io/v1",
          kind: "SecretStore",
          metadata: { name: "corp-vault", namespace: ns },
          spec: {
            provider: {
              fake: { data: [{ key: "shop/prod", value: JSON.stringify(Object.fromEntries(keys.map((k) => [k, value]))) }] },
            },
          },
        }),
      );
      // The operator's admission webhook may still be getting its certificate.
      await until("the SecretStore to be accepted", async () => kc(["apply", "--filename", store]).status === 0, 120_000);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const env = kc(["--namespace", ns, "exec", `deployment/${ns}-postgres-db`, "--", "printenv", "PB_POSTGRES__SUPERUSER_PASSWORD"]);
      expect(env.stdout.trim(), env.stderr).toBe(value);
      // The operator created the Secret, owned by the ExternalSecret; plugbricks created none.
      expect(names(ns, "secret")).toEqual([`secret/${secret}`]);
      const owner = kc(["--namespace", ns, "get", "secret", secret, "--output", "jsonpath={.metadata.ownerReferences[0].kind}"]);
      expect(owner.stdout).toBe("ExternalSecret");

      // 3. down removes the platform, never the ExternalSecret nor its Secret.
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "externalsecret")).toEqual([`externalsecret.external-secrets.io/${secret}`]);
      expect(names(ns, "secret")).toEqual([`secret/${secret}`]);
      console.log("k8s external secret: refused without the store; the vault's values read in the pod; the operator's Secret kept");
    },
    600_000,
  );

  it.skipIf(!ready)(
    `rotates a consumer's password and the superuser's: the Secret applied, the pods restarted, the old values refused (D54)${why}`,
    async () => {
      const ns = "pbtest-k8s-rotate";
      const work = project(ns, ["shop"]);
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "shop"],
      ])
        expect(cli(work, args).code).toBe(0);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const value = (key: string) => new RegExp(`^${key}=(.+)$`, "m").exec(readFileSync(join(work, ".secrets/secrets.env"), "utf8"))![1];
      // psql in the consumer's pod, the password in its environment, never on the command line.
      const connects = (user: string, password: string) =>
        kc([
          "--namespace",
          ns,
          "exec",
          "deployment/shop-api",
          "--",
          "env",
          `PGPASSWORD=${password}`,
          "psql",
          "-h",
          "postgres-db",
          "-U",
          user,
          "-d",
          user === "postgres" ? "postgres" : "shop",
          "-Atc",
          "select 1",
        ]).status === 0;
      const rotate = (secret: string) => {
        const r = cli(work, ["secrets", "rotate", secret, "--runtime", "k8s", "--context", context, "--kubeconfig", kubeconfig]);
        expect(r.code, `${r.out}\n${r.err}`).toBe(0);
        return r;
      };

      const consumer = "PB_POSTGRES__SHOP__CONSUMER_PASSWORD";
      const old = value(consumer);
      expect(rotate(consumer).out).toContain("Restarted: shop-api");
      const next = value(consumer);
      expect(next).not.toBe(old);
      // The restarted pod ran its provision task with the new value; an old pod may still be on its way out.
      await until("the new consumer password to work", async () => connects("shop", next), 120_000);
      expect(connects("shop", old)).toBe(false);
      const env = kc(["--namespace", ns, "exec", "deployment/shop-api", "--", "printenv", "DATABASE_URL"]);
      expect(env.stdout, env.stderr).toContain(`:${next}@`);

      const superuser = "PB_POSTGRES__SUPERUSER_PASSWORD";
      const oldSuper = value(superuser);
      rotate("postgres/superuser_password");
      const nextSuper = value(superuser);
      await until("the new superuser password to work", async () => connects("postgres", nextSuper), 120_000);
      expect(connects("postgres", oldSuper)).toBe(false);
      // The database kept its data and its roles: the consumer still connects after the database restarted.
      expect(connects("shop", next)).toBe(true);
      expect(cli(work, ["down"]).code).toBe(0);
      console.log("k8s rotate: consumer and superuser passwords changed; the old ones refused; the platform runs with the new ones");
    },
    900_000,
  );

  it.skipIf(!ready)(
    `sends the router's traces and metrics to a collector that the company runs, and gives the services the OpenTelemetry variables${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-observability";
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.observability = { otlp: { endpoint: "http://otlp-sink:4318" } };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      // The company's collector, a receiver of its own in the namespace, reached by its Service name.
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const manifest = [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: { name: "otlp-sink", namespace: ns },
          spec: {
            selector: { matchLabels: { app: "otlp-sink" } },
            template: {
              metadata: { labels: { app: "otlp-sink" } },
              spec: {
                containers: [
                  {
                    name: "sink",
                    image: "python:3.13-alpine",
                    args: ["python", "-c", sinkScript(ns)],
                    ports: [{ containerPort: 4318 }],
                    readinessProbe: { httpGet: { path: "/", port: 4318 }, periodSeconds: 2 },
                  },
                ],
              },
            },
          },
        },
        {
          apiVersion: "v1",
          kind: "Service",
          metadata: { name: "otlp-sink", namespace: ns },
          spec: { selector: { app: "otlp-sink" }, ports: [{ port: 4318, targetPort: 4318 }] },
        },
      ];
      const applied = spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--context", context, "apply", "--filename", "-"], {
        encoding: "utf8",
        input: manifest.map((d) => JSON.stringify(d)).join("\n---\n"),
      });
      expect(applied.status, applied.stderr).toBe(0);
      expect(kc(["--namespace", ns, "rollout", "status", "deployment/otlp-sink", "--timeout=300s"]).status).toBe(0);

      // What a service is given.
      const env = kc([
        "--namespace",
        ns,
        "exec",
        "deployment/orders-api-app",
        "--",
        "printenv",
        "OTEL_SERVICE_NAME",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
      ]);
      expect(env.stdout.trim().split("\n"), env.stderr).toEqual(["orders-api-app", "http://otlp-sink:4318"]);

      // A request through the router makes a trace, and the router sends traces and metrics after its own delay.
      await viaRouter(ns, (port) => through(port, "an order, to be traced", "mutation { createOrder(total: 9) { id } }"));
      const sunk = () => kc(["--namespace", ns, "logs", "deployment/otlp-sink"]).stdout;
      const named = (path: string) =>
        sunk()
          .split("\n")
          .filter((l) => l.startsWith(`EXPORT path=${path} `) && l.includes("router=True") && l.includes("namespace=True"));
      await until("the router to export a trace that names it", async () => named("/v1/traces").length > 0, 120_000).catch((e) => {
        throw new Error(`${(e as Error).message}\nwhat the collector got:\n${sunk()}`);
      });
      await until("the router to export metrics that name it", async () => named("/v1/metrics").length > 0, 180_000);
      console.log("k8s observability: the router sent traces and metrics to the collector; the services were given the SDK variables");
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `the observability brick stores what the router sends in OpenSearch, with its volume written by a user that is not root${why}`,
    async () => {
      loadImage("orders-api");
      const ns = "pbtest-k8s-obsbrick";
      const work = project(ns, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      cpSync(join(pkg, "examples/observability"), join(work, "observability"), { recursive: true });
      for (const args of [
        ["init", "--name", ns],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "observability"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.observability = { otlp: { endpoint: "http://observability-collector:4318" } };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      await viaRouter(ns, (port) => through(port, "an order, to be traced", "mutation { createOrder(total: 5) { id } }"));
      const count = (index: string) => {
        const r = kc([
          "--namespace",
          ns,
          "exec",
          "deployment/observability-opensearch",
          "--",
          "curl",
          "-s",
          `http://localhost:9200/${index}/_search?q=router&size=1`,
        ]);
        try {
          return JSON.parse(r.stdout).hits?.total?.value ?? 0;
        } catch {
          return 0;
        }
      };
      await until("OpenSearch to hold a trace of the router", async () => count("ss4o_traces-*") > 0, 180_000);
      await until("OpenSearch to hold metrics of the router", async () => count("ss4o_metrics-*") > 0, 180_000);
      // Dashboards answers inside the cluster, reached by its Service name from the OpenSearch pod.
      const status = kc([
        "--namespace",
        ns,
        "exec",
        "deployment/observability-opensearch",
        "--",
        "curl",
        "-s",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "http://observability-dashboards:5601/api/status",
      ]);
      expect(status.stdout.trim(), status.stderr).toBe("200");
      console.log("k8s observability brick: a trace and metrics of the router in OpenSearch; Dashboards answers");
      expect(cli(work, ["down"]).code).toBe(0);
    },
    1_200_000,
  );
});
