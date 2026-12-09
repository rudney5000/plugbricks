// Observability (D58) on a real Docker engine, with the router that plugbricks pins (0.372.0): an OTLP/HTTP receiver of the
// platform's own network stands for the company's collector, and what the rendering tests cannot say is said here: that the
// router accepts the `telemetry` section of router.yaml (it refuses a file it cannot read), that a request through it
// really produces a trace and metrics sent to that address, over protobuf, to the paths `/v1/traces` and `/v1/metrics`,
// naming the platform; and that a service is given the variables of the OpenTelemetry SDKs.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { get, through, until } from "./helpers/graphql.js";
import { cli, project, ready, removeProjectsAfterAll, routerPort, routerReady, why, pkg } from "./helpers/compose-e2e.js";
import { exampleImage } from "./helpers/images.js";
import { IMAGE } from "./helpers/network-lab.js";
import { sinkScript } from "./helpers/otlp-sink.js";

removeProjectsAfterAll();

const name = "pbtest-observability";
const routerAt = 14140;

describe("traces and metrics to a collector, on Docker Compose (D58)", () => {
  it.skipIf(!ready)(
    `the router exports its traces and its metrics over OTLP/HTTP, and the services are given the OpenTelemetry variables${why}`,
    async () => {
      const repo = join(pkg, "../..");
      const build = spawnSync("docker", ["build", "--quiet", "--tag", exampleImage("orders-api"), join(repo, "apis/orders-api")], {
        encoding: "utf8",
      });
      expect(build.status, build.stderr).toBe(0);

      const work = project(name, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      mkdirSync(join(work, "bricks/otlp-sink"), { recursive: true });
      writeFileSync(
        join(work, "bricks/otlp-sink/plugin.json"),
        JSON.stringify({
          name: "otlp-sink",
          version: "0.1.0",
          services: [
            {
              name: "app",
              image: IMAGE,
              port: 4318,
              args: ["python", "-c", sinkScript(name)],
              healthcheck: { exec: ["wget", "-qO-", "http://127.0.0.1:4318/"], intervalSeconds: 2 },
            },
          ],
        }),
      );
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "otlp-sink"],
      ]) {
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      }
      routerPort(work, routerAt);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.observability = { otlp: { endpoint: "http://otlp-sink-app:4318" } };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      await routerReady(routerAt);

      // What a service is given.
      const printenv = spawnSync("docker", ["compose", "--project-name", name, "exec", "-T", "orders-api-app", "printenv"], {
        encoding: "utf8",
      });
      const env = Object.fromEntries(printenv.stdout.split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)));
      expect(env.OTEL_SERVICE_NAME).toBe("orders-api-app");
      expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://otlp-sink-app:4318");
      expect(env.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
      expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe(`service.namespace=${name}`);

      // A request through the router makes a trace; the router sends traces and metrics after their own delay.
      const created = await through(routerAt, "an order, to be traced", "mutation { createOrder(total: 12) { id } }");
      expect(created.body.errors).toBeUndefined();
      const sunk = () =>
        spawnSync("docker", ["compose", "--project-name", name, "logs", "--no-log-prefix", "otlp-sink-app"], { encoding: "utf8" }).stdout;
      // The first export can be empty (nothing to send yet): wait for one that names the router and the platform.
      const named = (path: string) =>
        sunk()
          .split("\n")
          .filter((l) => l.startsWith(`EXPORT path=${path} `) && l.includes("router=True") && l.includes("namespace=True"));
      await until("the router to export a trace that names it", async () => named("/v1/traces").length > 0, 90_000).catch((e) => {
        throw new Error(`${(e as Error).message}\nwhat the receiver got:\n${sunk()}`);
      });
      await until("the router to export metrics that name it", async () => named("/v1/metrics").length > 0, 150_000);
      for (const path of ["/v1/traces", "/v1/metrics"]) expect(named(path)[0], path).toContain("type=application/x-protobuf");
      const lines = sunk()
        .split("\n")
        .filter((l) => l.startsWith("EXPORT "));
      console.log(
        `observability: ${lines.length} OTLP exports received, traces and metrics, from the router; services given the SDK variables`,
      );
      expect(cli(work, ["down"]).code).toBe(0);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `the observability brick stores what the router sends in OpenSearch, and its dashboards answer${why}`,
    async () => {
      const repo = join(pkg, "../..");
      const build = spawnSync("docker", ["build", "--quiet", "--tag", exampleImage("orders-api"), join(repo, "apis/orders-api")], {
        encoding: "utf8",
      });
      expect(build.status, build.stderr).toBe(0);

      const brickName = "pbtest-obs-brick";
      const at = 14141;
      const dashboardsAt = 14142;
      const work = project(brickName, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      cpSync(join(pkg, "examples/observability"), join(work, "observability"), { recursive: true });
      for (const args of [
        ["init", "--name", brickName],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "observability"],
      ]) {
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      }
      routerPort(work, at);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.bricks.observability.webPort = dashboardsAt;
      // The logs too (stage 3): Docker's daemon sends them to the collector's port, which the brick publishes on the loopback.
      platform.observability = { otlp: { endpoint: "http://observability-collector:4318" }, logs: true };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      // up waits for the health checks of OpenSearch and of Dashboards, which are slow to start.
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      await routerReady(at);
      const created = await through(at, "an order, to be traced", "mutation { createOrder(total: 21) { id } }");
      expect(created.body.errors).toBeUndefined();

      const query = (index: string, q: string, size = 1): { total: number; sources: Record<string, unknown>[] } => {
        const r = spawnSync(
          "docker",
          [
            "compose",
            "--project-name",
            brickName,
            "exec",
            "-T",
            "observability-opensearch",
            "curl",
            "-s",
            `http://localhost:9200/${index}/_search?q=${encodeURIComponent(q)}&size=${size}`,
          ],
          { encoding: "utf8" },
        );
        try {
          const body = JSON.parse(r.stdout).hits;
          return {
            total: body?.total?.value ?? 0,
            sources: (body?.hits ?? []).map((h: { _source: Record<string, unknown> }) => h._source),
          };
        } catch {
          return { total: 0, sources: [] };
        }
      };
      const search = (index: string, q = "router") => query(index, q).total;
      await until("OpenSearch to hold a trace of the router", async () => search("ss4o_traces-*") > 0, 120_000);
      await until("OpenSearch to hold metrics of the router", async () => search("ss4o_metrics-*") > 0, 150_000);
      // The logs (stage 3): the lines the router and the API write reach OpenSearch through Docker's fluentd driver and the collector's
      // fluentforward receiver, tagged `<platform>.<runtime name>`, and `plugbricks logs` still reads the same lines from Docker (it
      // keeps its own copy). What a container wrote before the collector listened is not in OpenSearch (Docker's driver does not hold
      // it), so the router is asked for a request line, which it logs, and the API is restarted, which makes it write its start again.
      const logged = (service: string) => query("ss4o_logs-*", `attributes.fluent.tag.keyword:"${brickName}.${service}"`, 5);
      const restart = spawnSync("docker", ["compose", "--project-name", brickName, "restart", "orders-api-app"], { encoding: "utf8" });
      expect(restart.status, restart.stderr).toBe(0);
      for (const service of ["router", "orders-api-app"]) {
        await until(
          `OpenSearch to hold the logs of ${service}`,
          async () => {
            await through(at, "a request, to be logged", "mutation { createOrder(total: 22) { id } }");
            return logged(service).total > 0;
          },
          150_000,
        );
        expect(JSON.stringify(logged(service).sources[0]), service).toContain(`"fluent.tag":"${brickName}.${service}"`);
      }
      // A log line is a document: its body is the line, and it names the container it came from.
      const line = logged("router").sources[0] as { body: string; attributes: Record<string, string> };
      expect(line.body).toContain('"log_type":"request"');
      expect(line.body).toContain('"path":"/graphql"');
      expect(line.attributes).toMatchObject({ source: "stdout", container_name: `/${brickName}-router-1` });
      const kept = cli(work, ["logs", "router", "--tail", "5"]);
      expect(kept.code).toBe(0);
      // The dashboards, published on the loopback of this machine, and their address of OpenSearch.
      await until(
        "Dashboards to answer on the port the platform gave",
        async () => (await get(dashboardsAt, "/api/status")) === 200,
        120_000,
      );
      // Only Dashboards (and the router) are published: OpenSearch and the collector are reached from the platform's network only.
      const rows = spawnSync("docker", ["compose", "--project-name", brickName, "ps", "--format", "json"], { encoding: "utf8" })
        .stdout.split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { Service: string; Publishers?: { PublishedPort: number }[] });
      const published = (service: string) => (rows.find((r) => r.Service === service)?.Publishers ?? []).filter((p) => p.PublishedPort > 0);
      expect(rows.map((r) => r.Service).sort()).toEqual([
        "observability-collector",
        "observability-dashboards",
        "observability-opensearch",
        "orders-api-app",
        "postgres-db",
        "router",
      ]);
      expect(published("observability-opensearch")).toEqual([]);
      // The collector publishes the intake of the logs on the loopback (the daemon dials it from this machine), and nothing else.
      expect(published("observability-collector").map((p) => p.PublishedPort)).toEqual([24224]);
      expect(published("observability-dashboards").map((p) => p.PublishedPort)).toEqual([dashboardsAt]);
      console.log("observability brick: a trace and metrics of the router in OpenSearch; Dashboards answers; nothing else published");
      expect(cli(work, ["down"]).code).toBe(0);
    },
    1_200_000,
  );
});
