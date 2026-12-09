// The logs of the router and the services, sent to a collector by Docker's fluentd driver (D58, stage 3): what is checked, what
// Docker Compose gets (the driver on the router and on every service, the port the brick publishes on the loopback, nothing on the
// tasks), that Kubernetes gets nothing, and that without the field nothing changes. The real daemon and the real collector are
// e2e-compose-observability.test.ts.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import { checkObservabilitySettings, type ObservabilitySettings } from "../src/observability.js";
import type { Plan } from "../src/plan.js";
import { composeBusyPorts, composeUnpublished } from "../src/runtime.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/observability-logs");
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
const observe = (settings: ObservabilitySettings | undefined) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8")) as { observability?: unknown };
  if (settings === undefined) delete p.observability;
  else p.observability = settings;
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const settings = (extra: Partial<ObservabilitySettings> = {}): ObservabilitySettings => ({ otlp: { endpoint: COLLECTOR }, ...extra });
const file = (path: string) => readFileSync(join(root, path), "utf8");
type Service = {
  logging?: { driver: string; options: Record<string, string> };
  ports?: { target: number; published: string; host_ip: string }[];
};
const services = () => (parse(file(".generated/compose/compose.yaml")) as { services: Record<string, Service> }).services;

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api", "observability"])
    cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("checkObservabilitySettings, logs", () => {
  const codes = (o: unknown) => checkObservabilitySettings({ observability: o as ObservabilitySettings }).map((i) => i.code);

  it("accepts true, false and an address of host:port, the loopback included (the Docker daemon is on this machine)", () => {
    expect(codes(settings({ logs: true }))).toEqual([]);
    expect(codes(settings({ logs: false }))).toEqual([]);
    for (const address of ["127.0.0.1:24224", "localhost:24224", "fluentd.corp.example:24224", "[::1]:24224"])
      expect(codes(settings({ logs: { address } })), address).toEqual([]);
  });

  it("refuses an address with a scheme, no port, a port out of range, or none at all", () => {
    for (const address of ["tcp://127.0.0.1:24224", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:70000", "host:24224/path", "", " host:1"])
      expect(codes(settings({ logs: { address } })), address).toEqual(["OBSERVABILITY_LOGS_INVALID"]);
    expect(codes(settings({ logs: {} }))).toEqual(["OBSERVABILITY_LOGS_INVALID"]);
  });

  it("counts the logs as something sent", () => {
    expect(codes(settings({ traces: false, metrics: false, audit: false }))).toEqual(["OBSERVABILITY_NOTHING"]);
    expect(codes(settings({ traces: false, metrics: false, audit: false, logs: true }))).toEqual([]);
  });
});

describe("Docker Compose", () => {
  it("changes nothing without logs: no logging section anywhere", () => {
    observe(settings());
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).not.toContain("logging:");
    expect(file(".generated/compose/compose.yaml")).not.toContain("fluentd");
  });

  it("gives the router and every service the fluentd driver at the address given, tagged with the platform and the runtime name", () => {
    observe(settings({ logs: { address: "10.0.0.5:24224" } }));
    expect(cli(["generate"]).code).toBe(0);
    const all = services();
    const running = Object.entries(all).filter(([, s]) => s.logging !== undefined);
    expect(running.map(([name]) => name).sort()).toEqual(["orders-api-app", "postgres-db", "router"]);
    for (const [name, s] of running) {
      expect(s.logging, name).toEqual({
        driver: "fluentd",
        options: {
          "fluentd-address": "10.0.0.5:24224",
          "fluentd-async": "true",
          "fluentd-sub-second-precision": "true",
          tag: `demo.${name}`,
        },
      });
    }
    // The tasks that run once and stop (provision, wait) keep the runtime's logs.
    for (const [name, s] of Object.entries(all)) if (!running.some(([n]) => n === name)) expect(s.logging, name).toBeUndefined();
    expect(Object.keys(all).length).toBeGreaterThan(running.length);
    // An address that is given is the company's: nothing is published for it.
    for (const s of Object.values(all)) expect(s.ports?.some((p) => p.target === 24224) ?? false).toBe(false);
  });

  it("with true and the brick: the collector receives them, published on 127.0.0.1 only, and every container sends there", () => {
    expect(cli(["add", "observability"]).code).toBe(0);
    observe(settings({ otlp: { endpoint: "http://observability-collector:4318" }, logs: true }));
    expect(cli(["generate"]).code).toBe(0);
    const all = services();
    expect(all["observability-collector"].ports).toEqual([{ target: 24224, published: "24224", host_ip: "127.0.0.1", protocol: "tcp" }]);
    for (const name of ["router", "orders-api-app", "postgres-db", "observability-collector", "observability-opensearch"])
      expect(all[name].logging?.options["fluentd-address"], name).toBe("127.0.0.1:24224");
    // Only the collector's logs port is published besides the router's and the dashboards': OpenSearch stays inside.
    expect(all["observability-opensearch"].ports).toBeUndefined();
    expect(file(".generated/compose/compose.yaml")).toContain("fluentforward");
  });

  it("publishes nothing for the logs when they are off, brick or not", () => {
    expect(cli(["add", "observability"]).code).toBe(0);
    observe(settings({ otlp: { endpoint: "http://observability-collector:4318" } }));
    expect(cli(["generate"]).code).toBe(0);
    expect(services()["observability-collector"].ports).toBeUndefined();
    observe(settings({ otlp: { endpoint: "http://observability-collector:4318" }, logs: false }));
    expect(cli(["generate"]).code).toBe(0);
    expect(services()["observability-collector"].ports).toBeUndefined();
  });

  it("refuses true when no brick receives the logs, and says what to do", () => {
    observe(settings({ logs: true }));
    const r = cli(["generate"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("OBSERVABILITY_LOGS_NO_INTAKE");
    expect(r.err).toContain('"address"');
  });

  it("recreates the router when the address changes (its label), and the services by their own configuration", () => {
    observe(settings({ logs: { address: "10.0.0.5:24224" } }));
    expect(cli(["generate"]).code).toBe(0);
    const label = (text: string) => /plugbricks.observability-sha256: "?([0-9a-f]{64})"?/.exec(text)![1];
    const before = file(".generated/compose/compose.yaml");
    observe(settings({ logs: { address: "10.0.0.6:24224" } }));
    expect(cli(["generate"]).code).toBe(0);
    expect(label(file(".generated/compose/compose.yaml"))).not.toBe(label(before));
    // Without logs the hash is the one a platform without the field always had.
    observe(settings());
    expect(cli(["generate"]).code).toBe(0);
    const plain = label(file(".generated/compose/compose.yaml"));
    observe(settings({ logs: false }));
    expect(cli(["generate"]).code).toBe(0);
    expect(label(file(".generated/compose/compose.yaml"))).toBe(plain);
  });
});

describe("Kubernetes", () => {
  it("renders nothing for the logs: the cluster's own agent takes the logs of the pods", () => {
    expect(cli(["add", "observability"]).code).toBe(0);
    observe(settings({ otlp: { endpoint: "http://observability-collector:4318" }, logs: true }));
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const text = file(".generated/k8s/resources.yaml");
    expect(text).not.toContain("fluentd:");
    expect(text).not.toContain("fluentd-address");
    expect(text).not.toContain("hostPort");
  });
});

describe("doctor", () => {
  it("says where the logs go, and that Kubernetes has its own agent", () => {
    const exec = () => ({ status: 0, stdout: "", stderr: "" });
    const detail = () => doctor(root, "compose", { exec }).find((c) => c.id === "observability")?.detail ?? "";
    observe(settings({ logs: { address: "10.0.0.5:24224" } }));
    expect(detail()).toContain("10.0.0.5:24224");
    expect(detail()).toContain("Docker's fluentd driver");
    expect(detail()).toContain("on Kubernetes the cluster's own agent takes them");
    observe(settings({ logs: true }));
    expect(detail()).toContain("the brick that receives them");
    observe(settings());
    expect(detail()).not.toContain("fluentd");
  });
});

describe("when the port of the intake is held by something else", () => {
  const plan = {
    services: [],
    observability: { logs: { address: "127.0.0.1:24224", intake: { service: "observability-collector", port: 24224 } } },
  } as unknown as Plan;

  it("says it is the logs, and that the way out is an address of one's own", () => {
    const [busy] = composeBusyPorts(plan, "Bind for 127.0.0.1:24224 failed: port is already allocated");
    expect(busy.code).toBe("HOST_PORT_BUSY");
    expect(busy.path).toBe("platform.json#/observability/logs");
    expect(busy.message).toContain("the logs of the containers");
    expect(busy.message).toContain('"logs": { "address": "host:port" }');
  });

  it("notices a collector that runs without it (Docker 28 starts a container whose port could not be bound)", () => {
    const row = { Service: "observability-collector", State: "running", Publishers: [] };
    expect(composeUnpublished(plan, [row]).map((u) => u.service)).toEqual(["observability-collector"]);
    expect(composeUnpublished(plan, [{ ...row, Publishers: [{ PublishedPort: 24224 }] }])).toEqual([]);
  });
});
