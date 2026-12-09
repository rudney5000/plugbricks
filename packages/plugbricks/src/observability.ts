// Observability (D58): the router's traces and metrics, and the traces of every service, sent to an OpenTelemetry collector
// that the company runs, over OTLP/HTTP. One optional field of platform.json, `observability`; without it nothing changes and
// nothing leaves the platform (the router starts with its telemetry off since D9, and its usage tracking stays off).
//
// What is given, each variable checked against router 0.372.0:
// - the router: the address of an OTLP exporter has no environment variable, only a section of router.yaml, so the file the
//   router already reads when it checks tokens (D19) gets a `telemetry` section: tracing with its sampling rate, and OTLP
//   metrics, each to `<endpoint>/v1/traces` and `<endpoint>/v1/metrics`. Prometheus stays off (PROMETHEUS_ENABLED=false);
// - every service: OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_PROTOCOL, OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES,
//   the variables of the OpenTelemetry SDKs. A service whose code has no SDK ignores them; a brick's own environment wins.
// - the logs (stage 3), on Docker Compose only: every container the platform runs for the router and the services gets Docker's
//   `fluentd` logging driver, which sends each line to the collector's fluentforward receiver. The Docker daemon dials that address
//   from the machine, not from the container, so it is not `otlp.endpoint`. `docker logs` (and `plugbricks logs`) keep working: Docker
//   keeps its own copy. On Kubernetes the cluster's own agent takes the logs of the pods, and nothing is rendered.
// The collector, and where it sends what it gets, are the company's.
import { createHash } from "node:crypto";
import { issue, type Issue } from "./issues.js";
import type { Plan, Value } from "./plan.js";
import { PlugbricksError } from "./platform.js";
import { toYaml } from "./yaml.js";

export interface ObservabilitySettings {
  otlp?: { endpoint?: string };
  /** The router's traces and the services' (default true). */
  traces?: boolean;
  /** The router's metrics (default true). */
  metrics?: boolean;
  /** The admin's audit log, sent as log records to the same collector (default true, D64 stage 4). */
  audit?: boolean;
  /** The share of requests whose trace is kept, from 0 to 1 (default 1). */
  samplingRate?: number;
  /**
   * Docker Compose: send the logs of the router and the services over Docker's fluentd driver (D58, stage 3). `true`: to the brick that
   * receives them (a service with the extra port `fluentd`), published on this machine's loopback; `{ address }`: to a fluentforward
   * receiver at `host:port`, which the Docker daemon (on this machine, not in a container) must reach.
   */
  logs?: boolean | { address?: string };
}

/** What the plan carries once the settings are applied. */
export interface PlanObservability {
  /** The collector's address as written, without a trailing slash. */
  endpoint: string;
  traces: boolean;
  metrics: boolean;
  samplingRate: number;
  /** The environment platform.json was read with (D53), named in what is sent. */
  environment?: string;
  /** sha256 of the settings: on the router, so that a change recreates it. */
  sha256: string;
  /** Docker Compose: where the logs of the containers go (the fluentd driver), absent when they stay the runtime's. */
  logs?: {
    address: string;
    /** The service of a brick that receives them, published at `port` on 127.0.0.1; absent for an address that is given. */
    intake?: { service: string; port: number };
  };
}

/** The extra port that says a service receives Docker's fluentd driver (the name is the brick's way of saying it). */
export const LOG_INTAKE_PORT_NAME = "fluentd";
const LOGS_ADDRESS = /^([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\]):([0-9]{1,5})$/;

const where = (path: string) => `platform.json#/observability/${path}`;
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i;

/** What platform.json's observability settings get wrong, before anything is rendered. */
export function checkObservabilitySettings(settings: { observability?: ObservabilitySettings }): Issue[] {
  const o = settings.observability;
  if (!o) return [];
  const out: Issue[] = [];
  const endpoint = o.otlp?.endpoint;
  if (endpoint === undefined) {
    out.push(
      issue("OBSERVABILITY_ENDPOINT_INVALID", where("otlp/endpoint"), { reason: "give the address of your collector: http://host:4318" }),
    );
  } else {
    let url: URL | undefined;
    try {
      url = new URL(endpoint);
    } catch {
      // reported below
    }
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
      out.push(
        issue("OBSERVABILITY_ENDPOINT_INVALID", where("otlp/endpoint"), { reason: "write it as http://host:4318 or https://host:4318" }),
      );
    } else if (url.username !== "" || url.password !== "") {
      // The value is not repeated: it holds a password.
      out.push(issue("OBSERVABILITY_ENDPOINT_CREDENTIALS", where("otlp/endpoint"), {}));
    } else if (url.search !== "" || url.hash !== "") {
      out.push(
        issue("OBSERVABILITY_ENDPOINT_INVALID", where("otlp/endpoint"), {
          reason: "no query and no fragment: the signal paths (/v1/traces, /v1/metrics) are added",
        }),
      );
    } else if (LOOPBACK.test(url.hostname)) {
      out.push(issue("OBSERVABILITY_ENDPOINT_LOOPBACK", where("otlp/endpoint"), { host: url.hostname }));
    }
  }
  if (o.traces === false && o.metrics === false && o.audit === false && !logsOn(o)) out.push(issue("OBSERVABILITY_NOTHING", where("")));
  if (typeof o.logs === "object" && o.logs !== null) {
    const m = o.logs.address === undefined ? null : LOGS_ADDRESS.exec(o.logs.address);
    if (m === null || Number(m[3]) < 1 || Number(m[3]) > 65535) {
      out.push(
        issue("OBSERVABILITY_LOGS_INVALID", where("logs/address"), {
          reason: 'write the address the Docker daemon sends to as host:port, such as "127.0.0.1:24224" (no scheme, no path)',
        }),
      );
    }
  }
  return out;
}

/** Whether the settings send the logs: `true`, or an address. */
const logsOn = (o: ObservabilitySettings): boolean => o.logs === true || (typeof o.logs === "object" && o.logs !== null);

/** The text without the slashes at its end: a loop, since a regular expression on an address of any length can be slow. */
export function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
}

/** The collector's address split for the router, which takes an origin and a path: `https://c.example/otel` gives `/otel`. */
function parts(endpoint: string): { origin: string; base: string } {
  const url = new URL(endpoint);
  return { origin: url.origin, base: withoutTrailingSlashes(url.pathname) };
}

/**
 * Puts the settings in the plan: the router's router.yaml gets its `telemetry` section after what it already holds (the
 * token check of D19, whose keys do not overlap), and `plan.observability` tells the drivers what each service is given.
 * Without settings, the plan is returned as it is.
 */
export function applyObservabilitySettings(plan: Plan, settings: { observability?: ObservabilitySettings }, environment?: string): Plan {
  const o = settings.observability;
  const configured = o?.otlp?.endpoint;
  const endpoint = configured === undefined ? undefined : withoutTrailingSlashes(configured);
  if (!o || endpoint === undefined) return plan;
  const traces = o.traces !== false;
  const metrics = o.metrics !== false;
  const samplingRate = o.samplingRate ?? 1;
  const logs = logsOf(plan, o);
  const observability: PlanObservability = {
    endpoint,
    traces,
    metrics,
    samplingRate,
    ...(environment !== undefined ? { environment } : {}),
    ...(logs ? { logs } : {}),
    // `logs` joins the hash only when there is one, so that a platform without them keeps the hash it had.
    sha256: createHash("sha256")
      .update(JSON.stringify({ endpoint, traces, metrics, samplingRate, environment, ...(logs ? { logs } : {}) }))
      .digest("hex"),
  };
  if (!plan.router) return { ...plan, observability };

  const { origin, base } = parts(endpoint);
  const telemetry = {
    telemetry: {
      service_name: plan.router.name,
      resource_attributes: resourceAttributes(plan, environment).map(([key, value]) => ({ key, value })),
      tracing: traces
        ? { enabled: true, sampling_rate: samplingRate, exporters: [{ exporter: "http", endpoint: origin, path: `${base}/v1/traces` }] }
        : { enabled: false },
      metrics: {
        otlp: metrics
          ? { enabled: true, exporters: [{ exporter: "http", endpoint: origin, path: `${base}/v1/metrics` }] }
          : { enabled: false },
      },
    },
  };
  // router.yaml: what the token check wrote (it starts with its version), or the version alone.
  const head = plan.router.file?.yaml ?? 'version: "1"\n';
  const yaml = `${head.endsWith("\n") ? head : `${head}\n`}${toYaml(telemetry)}`;
  return {
    ...plan,
    observability,
    router: { ...plan.router, file: { yaml, sha256: createHash("sha256").update(yaml).digest("hex") } },
  };
}

/** Where the logs go: an address that is given, or the service of a brick that says it receives them (an extra port named fluentd). */
function logsOf(plan: Plan, o: ObservabilitySettings): PlanObservability["logs"] {
  if (!logsOn(o)) return undefined;
  if (typeof o.logs === "object" && o.logs?.address !== undefined) return { address: o.logs.address };
  const intake = plan.services
    .map((s) => ({ service: s.name, port: s.extraPorts.find((p) => p.name === LOG_INTAKE_PORT_NAME)?.port }))
    .find((s): s is { service: string; port: number } => s.port !== undefined);
  if (intake === undefined) throw new PlugbricksError([issue("OBSERVABILITY_LOGS_NO_INTAKE", where("logs"), {})]);
  return { address: `127.0.0.1:${intake.port}`, intake };
}

/**
 * Docker Compose: the logging of one container (the router, or a service by its runtime name), or undefined without logs. The driver
 * is Docker's `fluentd`: the daemon dials the address itself, in the background (`fluentd-async`), so a container starts even when the
 * collector, which may be one of the platform's own, is not up yet, and Docker keeps its own copy for `docker logs`.
 */
export function logsDriver(plan: Plan, name: string): { driver: string; options: Record<string, string> } | undefined {
  const logs = plan.observability?.logs;
  if (!logs) return undefined;
  return {
    driver: "fluentd",
    options: {
      "fluentd-address": logs.address,
      "fluentd-async": "true",
      "fluentd-sub-second-precision": "true",
      tag: `${plan.platform}.${name}`,
    },
  };
}

/** The resource attributes of everything the platform sends: which platform, and which environment of it. */
function resourceAttributes(plan: Plan, environment?: string): [string, string][] {
  return [
    ["service.namespace", plan.platform],
    ...(environment !== undefined ? [["deployment.environment.name", environment] as [string, string]] : []),
  ];
}

/**
 * The OpenTelemetry variables of one service (`name` is its runtime name), as the values its environment holds, to put under
 * what the brick sets itself. Empty without `observability`. Only what the SDKs of a service read: the address, the protocol,
 * the name, the attributes, and which signals leave.
 */
export function observabilityEnvValues(plan: Plan, name: string): Record<string, Value> {
  const o = plan.observability;
  if (!o) return {};
  const env: Record<string, string> = {
    OTEL_EXPORTER_OTLP_ENDPOINT: o.endpoint,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_RESOURCE_ATTRIBUTES: resourceAttributes(plan, o.environment)
      .map(([k, v]) => `${k}=${v}`)
      .join(","),
    OTEL_SERVICE_NAME: name,
  };
  if (!o.traces) env.OTEL_TRACES_EXPORTER = "none";
  if (!o.metrics) env.OTEL_METRICS_EXPORTER = "none";
  if (o.traces && o.samplingRate < 1) {
    env.OTEL_TRACES_SAMPLER = "parentbased_traceidratio";
    env.OTEL_TRACES_SAMPLER_ARG = String(o.samplingRate);
  }
  return Object.fromEntries(
    Object.entries(env)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, [v]]),
  );
}
