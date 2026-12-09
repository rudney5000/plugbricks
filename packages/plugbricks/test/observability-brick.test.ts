// The observability brick (D58, stage 2): an OpenTelemetry collector, OpenSearch and its Dashboards, for a laptop. It needs
// a service of a brick to name another of the same brick, whose runtime name changes with the platform's prefix in a namespace
// that is given (D52): `${service.<name>.host}` and `${service.<name>.port}`. What the templates accept, what the brick renders
// on both runtimes, and the message `add` prints. The real images are e2e-compose-observability.test.ts and e2e-k8s-secrets.test.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { validateManifest } from "../src/manifest.js";
import { parseTemplate, siblingsIn } from "../src/templates.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/observability-brick");
const root = join(work, "demo");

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
const file = (path: string) => readFileSync(join(root, path), "utf8");
const manifest = () => JSON.parse(readFileSync(join(pkg, "examples/observability/plugin.json"), "utf8"));

describe("${service.<name>.host} and ${service.<name>.port}", () => {
  it("name a service of the same brick, in the environment of a service only", () => {
    expect(parseTemplate("http://${service.opensearch.host}:${service.opensearch.port}", "serviceEnv")).toEqual({
      segments: [{ text: "http://" }, { sibling: "opensearch", field: "host" }, { text: ":" }, { sibling: "opensearch", field: "port" }],
    });
    expect(parseTemplate("${service.db.host}", "webServiceEnv")).toEqual({ segments: [{ sibling: "db", field: "host" }] });
    expect(siblingsIn("${service.a.host} ${service.b-c.port} ${service.a.port}", "serviceEnv")).toEqual(["a", "b-c", "a"]);
    // Not in a command line, which nothing is substituted in, nor in what a consumer or a provision task is given.
    for (const context of ["serviceArgs", "inject", "provisionEnv", "readyExec", "provisionCommand"] as const) {
      expect(parseTemplate("${service.db.host}", context), context).toEqual({ unknown: "${service.db.host}" });
    }
  });

  it("refuse what is not that shape", () => {
    for (const bad of [
      "${service.host}",
      "${service.Db.host}",
      "${service.db.address}",
      "${service.db.host.x}",
      "${service.}",
      "${service}",
    ]) {
      expect(parseTemplate(bad, "serviceEnv"), bad).toEqual({ unknown: bad });
    }
  });

  it("are refused in a manifest when the service is not one of the brick's", () => {
    const m = manifest();
    expect(validateManifest(m)).toEqual({ ok: true });
    m.services[1].env.OTEL_CONFIG = "${service.nope.host}";
    const r = validateManifest(m);
    expect(r.ok).toBe(false);
    const issues = (r as { issues: { code: string; path: string; message: string }[] }).issues;
    expect(issues.map((i) => i.code)).toEqual(["TEMPLATE_SERVICE_UNKNOWN"]);
    expect(issues[0].path).toBe("/services/1/env/OTEL_CONFIG");
    expect(issues[0].message).toContain('"nope"');
  });
});

describe("the brick", () => {
  beforeEach(() => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    for (const b of ["observability", "postgres", "orders-api"])
      cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
    expect(cli(["init", "--name", "demo"]).code).toBe(0);
  });

  it("is valid, pins its images, runs one OpenSearch node with its security off, and publishes only the dashboards", () => {
    const m = manifest();
    expect(validateManifest(m)).toEqual({ ok: true });
    expect(m.services.map((s: { name: string }) => s.name)).toEqual(["opensearch", "collector", "dashboards"]);
    for (const s of m.services) expect(s.image, s.name).toMatch(/:\d+\.\d+\.\d+$/);
    expect(m.services[0].args).toEqual(["-Ediscovery.type=single-node"]);
    expect(m.services[0].env).toMatchObject({ DISABLE_SECURITY_PLUGIN: "true", OPENSEARCH_JAVA_OPTS: "-Xms512m -Xmx512m" });
    expect(m.provides).toBeUndefined();
    expect(m.web).toEqual({ service: "dashboards", path: "/" });
    // The collector takes its configuration from its environment, and holds the three pipelines.
    const config = JSON.parse(m.services[1].env.OTEL_CONFIG.replace(/\$\{[^}]*\}/g, "x"));
    expect(Object.keys(config.service.pipelines)).toEqual(["traces", "metrics", "logs"]);
    expect(config.receivers.otlp.protocols.http.endpoint).toBe("0.0.0.0:4318");
    // The logs (D58, stage 3): Docker's fluentd driver is received on the port the manifest names as the intake, into the logs pipeline.
    expect(config.receivers.fluentforward.endpoint).toBe("0.0.0.0:24224");
    expect(config.service.pipelines.logs.receivers).toEqual(["otlp", "fluentforward"]);
    expect(m.services[1].extraPorts).toEqual([{ name: "fluentd", port: 24224 }]);
    expect(m.services[1].args).toEqual(["--config=env:OTEL_CONFIG"]);
  });

  it("tells add what to write in platform.json, once, and says nothing of the sort for another brick", () => {
    const r = cli(["add", "observability"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Added observability 0.1.0");
    expect(r.out).toContain('"observability": { "otlp": { "endpoint": "http://observability-collector:4318" } }');
    expect(r.out).toContain("security plugin off");
    expect(cli(["add", "observability"]).out).not.toContain("endpoint");
    expect(cli(["add", "postgres"]).out).not.toContain("endpoint");
    // The pages of Dashboards are published on a port of the platform.
    expect(JSON.parse(file("platform.json")).bricks.observability.webPort).toBe(8080);
  });

  it("makes the collector and Dashboards reach OpenSearch by its runtime name, on Docker Compose", () => {
    expect(cli(["add", "observability"]).code).toBe(0);
    expect(cli(["generate"]).code).toBe(0);
    const text = file(".generated/compose/compose.yaml");
    for (const service of ["observability-opensearch:", "observability-collector:", "observability-dashboards:"])
      expect(text).toContain(service);
    expect(text).toContain("http://observability-opensearch:9200");
    // The collector's whole configuration is one variable, JSON on one line, and Dashboards' address of OpenSearch another.
    const line = (name: string) => text.split("\n").find((l) => l.includes(`${name}:`)) ?? "";
    expect(line("OTEL_CONFIG")).toContain("http://observability-opensearch:9200");
    expect(line("OTEL_CONFIG")).toContain("receivers");
    expect(line("OPENSEARCH_HOSTS")).toContain("http://observability-opensearch:9200");
    expect(text).toContain("DISABLE_SECURITY_PLUGIN");
    expect(text).toMatch(/target: 5601\n\s+published: "8080"\n\s+host_ip: "127.0.0.1"/);
  });

  it("follows the platform's prefix in a namespace that is given (D52), which a name written in the manifest could not", () => {
    expect(cli(["add", "observability"]).code).toBe(0);
    const p = JSON.parse(file("platform.json"));
    p.kubernetes = { namespace: "team-a" };
    writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const text = file(".generated/k8s/resources.yaml");
    expect(text).toContain("http://demo-observability-opensearch:9200");
    expect(text).not.toContain("http://observability-opensearch:9200");
    expect(text).toContain("name: demo-observability-collector");
  });

  it("keeps nothing it can lose: its volume is marked for deletion when the brick is removed", () => {
    expect(cli(["add", "observability"]).code).toBe(0);
    const r = cli(["remove", "observability"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("marked for deletion");
    expect(existsSync(join(root, ".generated"))).toBe(false);
  });

  it("is wired by the address that platform.json gives, and nothing else is injected", () => {
    expect(cli(["add", "observability"]).code).toBe(0);
    expect(cli(["add", "postgres"]).code).toBe(0);
    expect(cli(["add", "orders-api"]).code).toBe(0);
    expect(cli(["generate"]).code).toBe(0);
    // Without the field, no service of the platform sends anything, whatever bricks are there.
    expect(file(".generated/compose/compose.yaml")).not.toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
    const p = JSON.parse(file("platform.json"));
    p.observability = { otlp: { endpoint: "http://observability-collector:4318" } };
    writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
    expect(cli(["generate"]).code).toBe(0);
    const text = file(".generated/compose/compose.yaml");
    expect(text).toContain("OTEL_EXPORTER_OTLP_ENDPOINT: http://observability-collector:4318");
    expect(text).toContain("OTEL_SERVICE_NAME: orders-api-app");
    expect(text).toContain("OTEL_SERVICE_NAME: observability-collector");
  });
});
