// Observability (D58): the router's traces and metrics, and the traces of every service, sent to a collector of the company's
// over OTLP/HTTP. What is checked, what is rendered for the router (router.yaml, the only place its exporter's address can be
// given) and for the services (the variables of the OpenTelemetry SDKs), on both runtimes, and that without the field nothing
// changes. No collector here: the real router sending to a real receiver is e2e-compose-observability.test.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import {
  checkObservabilitySettings,
  observabilityEnvValues,
  withoutTrailingSlashes,
  type ObservabilitySettings,
} from "../src/observability.js";
import type { Plan } from "../src/plan.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/observability");
const root = join(work, "demo");
const COLLECTOR = "http://otel-collector.corp.example:4318";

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
type PlatformJson = { observability?: unknown };
const setPlatform = (change: (p: PlatformJson) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8")) as PlatformJson;
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const observe = (settings: ObservabilitySettings | undefined) =>
  setPlatform((p) => {
    if (settings === undefined) delete p.observability;
    else p.observability = settings;
  });
const settings = (extra: Partial<ObservabilitySettings> = {}): ObservabilitySettings => ({ otlp: { endpoint: COLLECTOR }, ...extra });
const file = (path: string) => readFileSync(join(root, path), "utf8");
const exists = (path: string) => existsSync(join(root, path));
const compose = () => file(".generated/compose/compose.yaml");
const routerYaml = () => file(".generated/compose/router.yaml");

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("checkObservabilitySettings", () => {
  const codes = (o: unknown) => checkObservabilitySettings({ observability: o as ObservabilitySettings }).map((i) => i.code);

  it("accepts a collector's address, with or without a path, and no settings", () => {
    expect(codes(undefined)).toEqual([]);
    expect(codes(settings())).toEqual([]);
    expect(codes({ otlp: { endpoint: "https://collector.example.com/otel/" }, traces: false })).toEqual([]);
    expect(codes(settings({ metrics: false }))).toEqual([]);
  });

  it("refuses an address that is missing, is not an http(s) one, carries a query, or a password", () => {
    expect(codes({ otlp: {} })).toEqual(["OBSERVABILITY_ENDPOINT_INVALID"]);
    expect(codes({ otlp: { endpoint: "otel-collector:4318" } })).toEqual(["OBSERVABILITY_ENDPOINT_INVALID"]);
    expect(codes({ otlp: { endpoint: "grpc://otel-collector:4317" } })).toEqual(["OBSERVABILITY_ENDPOINT_INVALID"]);
    expect(codes({ otlp: { endpoint: "http://c.example:4318/?token=1" } })).toEqual(["OBSERVABILITY_ENDPOINT_INVALID"]);
    const issues = checkObservabilitySettings({ observability: { otlp: { endpoint: "http://user:s3cret@c.example:4318" } } });
    expect(issues.map((i) => i.code)).toEqual(["OBSERVABILITY_ENDPOINT_CREDENTIALS"]);
    expect(JSON.stringify(issues)).not.toContain("s3cret");
  });

  it("refuses the loopback, which inside a container is the container itself", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(codes({ otlp: { endpoint: `http://${host}:4318` } }), host).toEqual(["OBSERVABILITY_ENDPOINT_LOOPBACK"]);
    }
    expect(codes({ otlp: { endpoint: "http://host.docker.internal:4318" } })).toEqual([]);
  });

  it("refuses to send nothing", () => {
    // The admin's audit log (D64, stage 4) is the third thing that can be sent: nothing is sent only when all three are off.
    expect(codes(settings({ traces: false, metrics: false }))).toEqual([]);
    expect(codes(settings({ traces: false, metrics: false, audit: false }))).toEqual(["OBSERVABILITY_NOTHING"]);
  });
});

describe("withoutTrailingSlashes", () => {
  it("drops the slashes at the end only, and is quick on an address that is all slashes", () => {
    expect(withoutTrailingSlashes("http://c.example:4318")).toBe("http://c.example:4318");
    expect(withoutTrailingSlashes("http://c.example/otel///")).toBe("http://c.example/otel");
    expect(withoutTrailingSlashes("a//b/")).toBe("a//b");
    expect(withoutTrailingSlashes("///")).toBe("");
    const started = Date.now();
    expect(withoutTrailingSlashes("/".repeat(200_000) + "x")).toBe("/".repeat(200_000) + "x");
    expect(withoutTrailingSlashes("x" + "/".repeat(200_000))).toBe("x");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("the router, on Docker Compose", () => {
  it("sends nothing and writes no router.yaml without the field", () => {
    expect(cli(["generate"]).code).toBe(0);
    expect(exists(".generated/compose/router.yaml")).toBe(false);
    expect(compose()).not.toContain("OTEL_");
    expect(compose()).not.toContain("observability-sha256");
    expect(compose()).toContain('TRACING_ENABLED: "false"');
  });

  it("is given a telemetry section: tracing and OTLP metrics to the collector, with the paths added, Prometheus off", () => {
    observe(settings({ samplingRate: 0.25 }));
    expect(cli(["generate"]).code).toBe(0);
    const yaml = routerYaml();
    expect(yaml.match(/^version:/gm)).toHaveLength(1);
    expect(yaml).toContain("telemetry:");
    expect(yaml).toContain("service_name: router");
    expect(yaml).toContain("key: service.namespace");
    expect(yaml).toContain("value: demo");
    expect(yaml).toMatch(/tracing:\n\s+enabled: true\n\s+sampling_rate: 0.25/);
    expect(yaml).toContain("endpoint: http://otel-collector.corp.example:4318");
    expect(yaml).toContain("path: /v1/traces");
    expect(yaml).toContain("path: /v1/metrics");
    // The router reads the file, mounted read-only, and a change of settings recreates its container.
    const text = compose();
    expect(text).toContain("CONFIG_PATH: /config/router.yaml");
    expect(text).toContain("./router.yaml");
    expect(text).toMatch(/plugbricks\.observability-sha256: "?[0-9a-f]{64}"?/);
    expect(text).toContain('PROMETHEUS_ENABLED: "false"');
    // The usage tracking of D9 stays off.
    expect(text).toContain('COSMO_TELEMETRY_DISABLED: "true"');
  });

  it("keeps the path of a collector that is not at the root, and a trailing slash out of it", () => {
    observe({ otlp: { endpoint: "https://collector.example.com/otel/" } });
    expect(cli(["generate"]).code).toBe(0);
    const yaml = routerYaml();
    expect(yaml).toContain("endpoint: https://collector.example.com");
    expect(yaml).toContain("path: /otel/v1/traces");
    expect(yaml).toContain("path: /otel/v1/metrics");
    expect(compose()).toContain("OTEL_EXPORTER_OTLP_ENDPOINT: https://collector.example.com/otel");
  });

  it("turns one signal off without the other", () => {
    observe(settings({ metrics: false }));
    expect(cli(["generate"]).code).toBe(0);
    expect(routerYaml()).toMatch(/tracing:\n\s+enabled: true/);
    expect(routerYaml()).toMatch(/otlp:\n\s+enabled: false/);
    expect(compose()).toContain("OTEL_METRICS_EXPORTER: none");
    expect(compose()).not.toContain("OTEL_TRACES_EXPORTER");
    observe(settings({ traces: false }));
    expect(cli(["generate"]).code).toBe(0);
    expect(routerYaml()).toMatch(/tracing:\n\s+enabled: false/);
    expect(routerYaml()).not.toContain("path: /v1/traces");
    expect(compose()).toContain("OTEL_TRACES_EXPORTER: none");
  });

  it("gives its own file to a platform with no token check", () => {
    observe(settings());
    expect(cli(["generate"]).code).toBe(0);
    expect(routerYaml()).not.toContain("authentication");
    expect(routerYaml().startsWith('version: "1"\n')).toBe(true);
  });

  it("adds to the file that the token check already writes (D19), keeping both and one version", () => {
    cpSync(join(pkg, "examples/keycloak"), join(root, "bricks/keycloak"), { recursive: true });
    expect(cli(["add", "keycloak"]).code).toBe(0);
    expect(cli(["generate"]).code).toBe(0);
    const withAuth = routerYaml();
    expect(withAuth).toContain("authentication:");
    expect(withAuth).not.toContain("telemetry:");
    const authLabel = /plugbricks\.router-auth-sha256: "?([0-9a-f]{64})"?/.exec(compose())![1];
    observe(settings());
    expect(cli(["generate"]).code).toBe(0);
    const both = routerYaml();
    expect(both.match(/^version:/gm)).toHaveLength(1);
    expect(both).toContain("authentication:");
    expect(both).toContain("authorization:");
    expect(both).toContain("telemetry:");
    // What the token check wrote is untouched, so its own label does not move; the file is mounted once.
    expect(both.startsWith(withAuth.trimEnd())).toBe(true);
    expect(/plugbricks\.router-auth-sha256: "?([0-9a-f]{64})"?/.exec(compose())![1]).toBe(authLabel);
    expect(compose().match(/\.\/router\.yaml/g)).toHaveLength(1);
  });
});

describe("the services", () => {
  it("each gets the variables of the OpenTelemetry SDKs, under its own name", () => {
    observe(settings());
    expect(cli(["generate"]).code).toBe(0);
    const text = compose();
    expect(text).toContain("OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector.corp.example:4318");
    expect(text).toContain("OTEL_EXPORTER_OTLP_PROTOCOL: http/protobuf");
    expect(text).toContain("OTEL_SERVICE_NAME: orders-api-app");
    expect(text).toContain("OTEL_SERVICE_NAME: postgres-db");
    expect(text).toContain('OTEL_RESOURCE_ATTRIBUTES: "service.namespace=demo"');
    // Only the traces sampler when the rate is below 1.
    expect(text).not.toContain("OTEL_TRACES_SAMPLER");
    observe(settings({ samplingRate: 0.1 }));
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).toContain("OTEL_TRACES_SAMPLER: parentbased_traceidratio");
    expect(compose()).toContain('OTEL_TRACES_SAMPLER_ARG: "0.1"');
  });

  it("are given them sorted, and nothing at all without settings", () => {
    const plan = { observability: undefined } as unknown as Plan;
    expect(observabilityEnvValues(plan, "x")).toEqual({});
    const given = observabilityEnvValues(
      {
        platform: "demo",
        observability: { endpoint: COLLECTOR, traces: true, metrics: true, samplingRate: 1, environment: "staging", sha256: "" },
      } as unknown as Plan,
      "orders-api-app",
    );
    expect(Object.keys(given)).toEqual([
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "OTEL_EXPORTER_OTLP_PROTOCOL",
      "OTEL_RESOURCE_ATTRIBUTES",
      "OTEL_SERVICE_NAME",
    ]);
    expect(given.OTEL_RESOURCE_ATTRIBUTES).toEqual(["service.namespace=demo,deployment.environment.name=staging"]);
  });
});

describe("Kubernetes", () => {
  it("puts router.yaml in the router's ConfigMap, restarts its pod when the settings change, and gives the services their variables", () => {
    observe(settings());
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const text = file(".generated/k8s/resources.yaml");
    expect(text).toContain("router.yaml:");
    expect(text).toContain("CONFIG_PATH");
    expect(text).toContain("plugbricks/observability-sha256:");
    expect(text).toMatch(/name: OTEL_SERVICE_NAME\n\s+value: orders-api-app/);
    expect(text).toContain("name: OTEL_EXPORTER_OTLP_ENDPOINT");
    const before = /plugbricks\/observability-sha256: "?([0-9a-f]{64})"?/.exec(text)![1];
    observe(settings({ samplingRate: 0.5 }));
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(/plugbricks\/observability-sha256: "?([0-9a-f]{64})"?/.exec(file(".generated/k8s/resources.yaml"))![1]).not.toBe(before);
  });

  it("sends nothing without the field", () => {
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(file(".generated/k8s/resources.yaml")).not.toContain("OTEL_");
  });
});

describe("per environment, and what is checked", () => {
  it("is chosen by environment, and says which environment it came from (D53)", () => {
    mkdirSync(join(root, "environments"), { recursive: true });
    writeFileSync(join(root, "environments/production.json"), JSON.stringify({ observability: settings() }));
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).not.toContain("OTEL_");
    expect(cli(["generate", "--env", "production"]).code).toBe(0);
    expect(compose()).toContain('OTEL_RESOURCE_ATTRIBUTES: "service.namespace=demo,deployment.environment.name=production"');
    expect(routerYaml()).toContain("value: production");
    // The overlay never reaches platform.json.
    expect(JSON.parse(file("platform.json")).observability).toBeUndefined();
  });

  it("refuses an address that cannot be used, at once, naming the field and not the password", () => {
    observe({ otlp: { endpoint: "http://user:s3cret@collector.example:4318" } });
    const r = cli(["generate"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("OBSERVABILITY_ENDPOINT_CREDENTIALS");
    expect(r.err).not.toContain("s3cret");
    observe({ otlp: { endpoint: "http://localhost:4318" } });
    expect(cli(["status"]).err).toContain("OBSERVABILITY_ENDPOINT_LOOPBACK");
    setPlatform((p) => (p.observability = { otlp: { endpoint: COLLECTOR }, samplingRate: 2 }));
    expect(cli(["status"]).err).toContain("PLATFORM_FILE_INVALID");
  });

  it("doctor says where the traces go, and says nothing without the field", () => {
    const exec = () => ({ status: 0, stdout: "", stderr: "" });
    expect(doctor(root, "compose", { exec }).some((c) => c.id === "observability")).toBe(false);
    observe(settings());
    const check = doctor(root, "compose", { exec }).find((c) => c.id === "observability");
    expect(check?.state).toBe("ok");
    expect(check?.detail).toContain(COLLECTOR);
    expect(check?.detail).toContain("traces (the router and every service) and metrics (the router)");
  });
});
