import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dependencyScopes } from "./authorization.js";
import { externalOidcOf, OIDC_GIVEN, type ExternalOidc, type IdentityNeed } from "./external-oidc.js";
import { buildRouterConfigFile, type SubgraphInput } from "./federation.js";
import { BACKUP_RUNNER_IMAGE, ROUTER_IMAGE, ROUTER_NAME } from "./drivers/common.js";
import { issue, type Issue } from "./issues.js";
import { validateManifest } from "./manifest.js";
import {
  BRICKS_DIR,
  brickIntegrity,
  isBrickEnabled,
  isBrickExternal,
  listBrickFiles,
  PlugbricksError,
  type Lock,
  type Project,
  type VolumeRef,
} from "./platform.js";
import { MANIFEST_DEFAULTS, PLATFORM_DEFAULTS } from "./schemas.js";
import { parseTemplate, secretsIn, type Segment, type TemplateContext } from "./templates.js";
import { toYaml } from "./yaml.js";
import { applyNetworkSettings } from "./network.js";
import { applyObservabilitySettings, type PlanObservability } from "./observability.js";
import { applyPublishedSubgraphs } from "./router-none.js";
import { applyKubernetesSettings, type PlanEgress, type PlanScheduling, type Resources, type Security } from "./kubernetes-settings.js";
import {
  applyRouterAccess,
  DEFAULT_ROUTER_ADDRESS,
  type RouterGatewaySettings,
  type RouterIngressSettings,
  type RouterTls,
} from "./router-access.js";
import { applyImageSettings, mirrored, unlistedImages } from "./registries.js";
import { endpointProblem, S3_KEY_SECRETS } from "./s3.js";

/**
 * The plan: everything a driver needs, independent of the runtime. Built from platform.lock and
 * the installed copies in .platform/bricks/, never from the brick sources. Drivers are pure
 * functions plan -> files; only the secret values stay out of the plan (they are referenced by
 * their environment variable name).
 */

// ---------- manifest (as validated by the schema) ----------

export interface Healthcheck {
  exec: string[];
  intervalSeconds: number;
  timeoutSeconds: number;
  retries: number;
  startPeriodSeconds: number;
}

export interface BrickManifest {
  name: string;
  version: string;
  /** What `add` tells the person once the brick is installed (D58). */
  notice?: string;
  services: {
    name: string;
    image: string;
    port: number;
    /** Arguments of the image's entrypoint (D41). */
    args?: string[];
    /** Additional ports of the Service (Kubernetes), e.g. a management API (D12). */
    extraPorts?: { name: string; port: number }[];
    volumes?: { name: string; mountPath: string; retention?: "retain" | "delete"; size?: string }[];
    healthcheck?: Partial<Healthcheck> & { exec: string[] };
    env?: Record<string, string>;
    /** Kubernetes (D57): its container's requests and limits. */
    resources?: Resources;
    /** Kubernetes (D57): more than one replica may run at once. */
    scalable?: boolean;
    /** Kubernetes (D57, stage 3): it runs restricted, as this user. */
    security?: Security;
  }[];
  /** One of the brick's services (service, path), one of its gRPC services (service, grpc, D35), or a service that runs elsewhere (url, D33). */
  subgraph?: {
    service?: string;
    url?: string;
    schema: string;
    path?: string;
    forwardAuthorization?: boolean;
    grpc?: { proto: string; mapping: string };
  };
  /** The service that serves web pages (D17). */
  web?: { service: string; path?: string };
  /** On a web brick that provides oidc: what the router needs to check its tokens (D19). */
  oidc?: { issuerPath: string; jwksPath: string; audience: string };
  extends?: { plugin: string; entities: string[] }[];
  /** Plugins this one needs besides its capabilities (the admin shows them; `remove` refuses their target). */
  dependencies?: {
    plugin: string;
    description?: string;
    optional?: boolean;
    operations?: ("queries" | "mutations")[];
    /** Scopes of the target's protected fields this brick's tokens need (D44). */
    scopes?: string[];
  }[];
  /** The client roles that the tokens of the oidc provider need for this API (D22). */
  authorization?: { queries?: string; mutations?: string };
  provides?: Record<
    string,
    {
      service: string;
      ready: { exec: string[]; image?: string; intervalSeconds?: number };
      provision: { image: string; command: string[]; scripts?: string; env?: Record<string, string> };
      inject: Record<string, string>;
      /** D59: the commands that save and put back a consumer's data, in the provider's running service. */
      backup?: DataCommand & { job?: { env: Record<string, string> } };
      restore?: DataCommand;
    }
  >;
  requires?: Record<string, { wait?: "healthy" | "started"; timeoutSeconds?: number; optional?: boolean }>;
  /** How each secret is given a new value by `secrets rotate` (D54): on every start, or by a command in a running service. */
  rotation?: Record<string, ManifestRotation>;
}

/** A secret's rotation, as a manifest declares it (D54). */
export type ManifestRotation = "restart" | { service: string; exec: string[] };

// ---------- plan ----------

/** A value: literal text and secret references (by environment variable name), in order. */
/** How long a backup or restore command may run when its manifest does not say (D59). */
export const DATA_COMMAND_TIMEOUT_SECONDS = 3600;

/** A command of a capability run in its provider's container (D59). */
export interface DataCommand {
  exec: string[];
  timeoutSeconds?: number;
}

export type Part = string | { secret: string };
export type Value = Part[];

export interface PlanService {
  /** Runtime name, `<brick>-<service>`: Compose service, Kubernetes Deployment and Service, DNS name. */
  name: string;
  brick: string;
  service: string;
  image: string;
  port: number;
  /** Arguments of the image's entrypoint, as the manifest writes them (D41). */
  args?: string[];
  /** Extra ports of the runtime Service, beyond the primary one (D12). */
  extraPorts: { name: string; port: number }[];
  env: Record<string, Value>;
  volumes: { volume: string; mountPath: string }[];
  healthcheck?: Healthcheck;
  /** Capabilities this service's brick requires, in name order; see Plan.requirements. */
  requires: string[];
  /**
   * Present on the service that serves a web brick's pages (D17): `port` is its webPort, published on
   * 127.0.0.1 by Compose (and the local port of a kubectl port-forward on Kubernetes); `path` its entry page.
   */
  web?: { port: number; path: string };
  /**
   * Its brick requires a capability served elsewhere (D55), whose address the company gives in a secret: it may be on this
   * machine, at host.docker.internal, which a Linux Docker engine knows only when it is given (Compose's extra_hosts).
   */
  hostGateway?: true;
  /** Kubernetes (D57): its container's requests and limits, the manifest's or platform.json's. */
  resources?: Resources;
  /** Kubernetes (D57): more than one pod, which also gets a PodDisruptionBudget. Absent: one. */
  replicas?: number;
  /** Kubernetes (D57, stage 3): its brick says it runs restricted, as this user. */
  security?: Security;
}

export interface PlanRequirement {
  consumer: string;
  capability: string;
  provider: string;
  /** Runtime name of the provider service. */
  providerService: string;
  /** Present when the consumer waits until the capability is ready (wait: healthy). */
  wait?: { name: string; image: string; exec: string[]; intervalSeconds: number; timeoutSeconds: number };
  provision: { name: string; image: string; command: string[]; env: Record<string, Value>; scripts?: string };
  /** D59: the provider's commands for this consumer's data, templates resolved; absent when the capability has none. */
  data?: {
    backup: Required<DataCommand> & {
      /** D59, stage 5: the variables of the same command run in a pod of its own (a scheduled backup), resolved. */
      jobEnv?: Record<string, Value>;
    };
    restore: Required<DataCommand>;
  };
}

export interface PlanScripts {
  /** Kubernetes ConfigMap name. */
  name: string;
  brick: string;
  capability: string;
  /** Folder of the installed copy, relative to the platform root, with "/". */
  hostPath: string;
  files: { path: string; data: Buffer }[];
}

export interface PlanVolume {
  /** Runtime name, `<brick>-<service>-<volume>`. */
  name: string;
  brick: string;
  service: string;
  volume: string;
  retention: "retain" | "delete";
  /** Kubernetes (D57): what its claim asks for, when the manifest or platform.json says (DEFAULT_VOLUME_SIZE otherwise). */
  size?: string;
  /** Kubernetes (D57): its claim's storage class, instead of the cluster's default. */
  storageClass?: string;
}

export interface PlanSecret {
  /** Environment variable that carries the secret: PB_<BRICK>__<NAME> or PB_<PROVIDER>__<CONSUMER>__<NAME>. */
  env: string;
  /** What it is, for messages: "postgres/superuser_password" or "postgres/orders/consumer_password". */
  key: string;
  /**
   * Given by the company, never generated (D55): the value of a variable that a provider served elsewhere injects, such as a
   * DATABASE_URL. It comes from .secrets/secrets.env or from the company's Secret (D54), and `generate` refuses to go on
   * without it.
   */
  given?: true;
  /** How `secrets rotate` gives it a new value (D54), as the manifest of its brick declares it. Absent: it cannot. */
  rotation?: PlanRotation;
}

/**
 * A secret's rotation (D54). `restart`: every start applies the current value, so a new value and a restart of what reads it
 * are enough. `exec`: a command of the brick, run in its running service (runtime name, and the container's name), changes it
 * there first; it reads the current value and the new one on its standard input.
 */
export type PlanRotation = { kind: "restart" } | { kind: "exec"; service: string; container: string; exec: string[] };

/** The Cosmo router, present only when at least one installed brick serves a subgraph. */
export interface PlanRouter {
  /** Runtime name: "router". */
  name: string;
  /** The pinned image, tag and digest. */
  image: string;
  /** Port published by Compose (on `address`), and the port of the Kubernetes Service (platform.json router.port). */
  port: number;
  /** Compose: the host address it is published on (router.address, D56); 127.0.0.1 by default. */
  address: string;
  /** Compose: the certificate and key it serves HTTPS with (router.tls, D56). */
  tls?: RouterTls;
  /** Kubernetes: the Gateway an HTTPRoute attaches it to, and the host name clients call (router.gateway, D56). */
  gateway?: RouterGatewaySettings;
  /** Kubernetes without the Gateway API: an Ingress for the host name clients call (router.ingress, D56, stage 2). */
  ingress?: RouterIngressSettings;
  /** Kubernetes (D57): more than one pod, with a PodDisruptionBudget. Absent: one. */
  replicas?: number;
  /** Kubernetes (D57): its container's requests and limits. */
  resources?: Resources;
  /** Text of router-config.json. */
  config: string;
  /** sha256 of `config`: put on the container (Compose label) and on the pod (Kubernetes annotation) so that a changed configuration recreates it; the router reads its configuration once, at start. */
  configSha256: string;
  /** The subgraph services the router calls; it starts after them. */
  subgraphs: { service: string; brick: string; healthy: boolean }[];
  /** The subgraphs that run elsewhere (D33): called at their address, neither started nor waited for. */
  external: { brick: string; url: string; forwardAuthorization: boolean }[];
  /** Whether an external subgraph is on this machine (host.docker.internal): Compose then gives the router that name. */
  hostGateway: boolean;
  /**
   * Origins a browser may call the router from (its CORS_ALLOW_ORIGINS, D17). Any other Origin is
   * refused with 403 and its request is not run; requests without an Origin header are not affected.
   * With no web brick, only the router's own origin, which no other page has.
   */
  allowedOrigins: string[];
  /**
   * Present when an enabled brick provides oidc (D19): the router then requires a token from that issuer, for that
   * audience, checked with the provider's keys, and starts only once the provider is ready.
   */
  auth?: PlanRouterAuth;
  /**
   * The router.yaml the router is started with (CONFIG_PATH), present when it holds something: the token check (D19) and the
   * telemetry (D58). Its text and sha256, which recreate the router when they change.
   */
  file?: { yaml: string; sha256: string };
}

/**
 * WEB_PORT_MISSING, saying what needs the brick's web origin. `add` gives a webPort only to a brick that declares
 * `web`; for any other brick, adding it again cannot help, so the only fix offered is the field in platform.json.
 */
function webPortMissing(brick: string, m: BrickManifest | undefined, use: string): Issue {
  const field = `bricks.${brick}.webPort`;
  return issue("WEB_PORT_MISSING", `platform.json#/bricks/${brick}`, {
    brick,
    use,
    fix: m?.web ? `add it again (add gives a web brick a webPort), or set ${field} in platform.json` : `set ${field} in platform.json`,
  });
}

/** The token check of the router (D19), and how it waits for its provider. */
export interface PlanRouterAuth {
  provider: string;
  /**
   * An identity provider of the company's (D55): no service of ours to wait for, and its keys are fetched where the company says. The
   * router fails to start while they cannot be read, and the platform's restart policy starts it again; `doctor` says it before.
   */
  external?: true;
  /** Runtime name of the provider's service, which the router waits for. Absent for an external provider. */
  service?: string;
  /** The provider's service has a healthcheck: Compose can wait until it is healthy. Absent for an external provider. */
  healthy?: boolean;
  /** The provider's web origin plus its issuerPath: the issuer its tokens carry (D18). */
  issuer: string;
  /** The keys, fetched inside the platform: the provider's service plus its jwksPath. */
  jwksUrl: string;
  audience: string;
  /** Text of router.yaml, the router configuration file named by CONFIG_PATH. */
  yaml: string;
  /** sha256 of `yaml`: on the container and the pod, so that a change recreates the router. */
  yamlSha256: string;
  /** The provider's ready command, run before the router on Kubernetes (the router cannot start without the keys). Absent for an external provider. */
  wait?: { image: string; exec: string[]; intervalSeconds: number; timeoutSeconds: number };
}

/**
 * What D22 puts on a brick, when the platform has an oidc provider for it: the roles its API asks of a token, per
 * operation class, and the "<brick>/<role>" its own service account is given on the bricks it depends on.
 */
export interface PlanAuthorization {
  brick: string;
  queries?: string;
  mutations?: string;
  grants: string[];
}

/** The settings of the bricks whose oidc is served by the company's own provider, by brick (D55). */
export type ExternalOidcSettings = Readonly<Record<string, ExternalOidc>>;

/** An ExternalSecret (external-secrets.io/v1) of the plan, its defaults applied (D54, stage 2). */
export interface PlanExternalSecret {
  store: string;
  storeKind: "SecretStore" | "ClusterSecretStore";
  key: string;
  refreshInterval: string;
}

export interface Plan {
  platform: string;
  /**
   * Kubernetes: the namespace everything goes in. The platform's name by default, which `up` creates; or an existing
   * one that platform.json (kubernetes.namespace) or --namespace names, which plugbricks never creates nor deletes (D52).
   */
  namespace: string;
  /**
   * Put before every runtime name (services, volumes, ConfigMaps, Secrets, the router): `<platform>-` when the
   * namespace is given, since it may be shared (D52); empty otherwise, and always on Docker Compose.
   */
  namePrefix: string;
  /**
   * Kubernetes: a Secret that the company creates and that holds every secret of the plan (D54, platform.json
   * kubernetes.secret). plugbricks generates no value, renders no Secret for them and the pods read this one. Absent: its own.
   */
  existingSecret?: string;
  /**
   * Kubernetes: the ExternalSecret that fills existingSecret from the company's vault (D54, stage 2, platform.json
   * kubernetes.externalSecret). Rendered when the plan reads at least one secret; up applies it and waits for it.
   */
  externalSecret?: PlanExternalSecret;
  services: PlanService[];
  authorization: PlanAuthorization[];
  /**
   * With an identity provider of the company's (D55): for each service that is a client of it, what the provider must hold for the
   * tokens to work. plugbricks creates none of it; `generate` and `doctor` print it. Absent without such a provider.
   */
  identity?: IdentityNeed[];
  router?: PlanRouter;
  requirements: PlanRequirement[];
  scripts: PlanScripts[];
  volumes: PlanVolume[];
  secrets: PlanSecret[];
  /**
   * The registries with credentials that the plan's images are on (D51, platform.json registries): Kubernetes gets
   * one pull Secret per registry and imagePullSecrets on the pods that pull from it. Absent or empty: none.
   */
  registries?: { host: string; secret: string }[];
  /**
   * The network settings of platform.json (D63): the proxy every container is given, and the bundle of certification
   * authorities that every container mounts. Absent without `network`: nothing is added to any container.
   */
  network?: PlanNetwork;
  /**
   * The observability settings of platform.json (D58): the collector that the router and the services send their traces (and the
   * router its metrics) to. Absent without `observability`: nothing is sent.
   */
  observability?: PlanObservability;
  /**
   * With a router of one's own (D67, `router.kind: "none"`): the subgraphs that plugbricks publishes for it, each by the service that serves
   * it, its container port, and the port it is published on at 127.0.0.1 on Docker Compose. Absent otherwise: only plugbricks' router is.
   */
  published?: { brick: string; service: string; port: number; hostPort: number; path: string }[];
  /** Kubernetes with NetworkPolicies, and a router of one's own (D67): the pods that may call the published subgraphs. */
  routerCallers?: { namespace?: string; podLabels?: Record<string, string> }[];
  /** Kubernetes (D57): the nodes every pod runs on, and the taints it tolerates. */
  scheduling?: PlanScheduling;
  /** Kubernetes (D57, stage 2): one NetworkPolicy per pod, which takes in only what the plan connects to it. */
  networkPolicies?: true;
  /** Kubernetes (D57, stage 4): the policies restrict what goes out too, to what the plan draws and these ranges. */
  egress?: PlanEgress;
  /** Kubernetes (D59, stage 5): the CronJob of backup.schedule. */
  backupSchedule?: PlanBackupSchedule;
}

/** A scheduled backup (D59, stage 5): a CronJob that dumps each consumer's data, then encrypts and sends it to the bucket. */
export interface PlanBackupSchedule {
  /** The CronJob, its ConfigMap of programs, and the label of its pods. */
  name: string;
  configMap: string;
  schedule: string;
  keep?: number;
  recipients: string[];
  storage: { endpoint: string; bucket: string; prefix: string; region: string };
  /** The Node image of the last step, through the mirror. */
  runnerImage: string;
  /** One dump per consumer and capability: the provider's command in a pod of its image, writing `file`. */
  dumps: {
    consumer: string;
    capability: string;
    provider: string;
    providerVersion: string;
    /** The provider's service, which the dump reaches over the network. */
    service: string;
    image: string;
    exec: string[];
    env: Record<string, Value>;
    file: string;
    timeoutSeconds: number;
  }[];
}

export interface PlanNetwork {
  proxy?: { http?: string; https?: string; noProxy: string[] };
  /** `path` is what platform.json says; `data` is the bundle read from it (certificates only, LF), `sha256` of `data`. */
  ca?: { path: string; data: string; sha256: string; count: number };
}

// ---------- names ----------

/** DNS-1035 label: what Kubernetes accepts for a Service name, and safe everywhere else. */
const LABEL = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;
const MAX_LABEL = 63;

export const serviceName = (brick: string, service: string) => `${brick}-${service}`;
export const volumeName = (r: VolumeRef) => `${r.brick}-${r.service}-${r.name}`;
export const waitName = (consumer: string, capability: string) => `${consumer}-wait-${capability}`;
export const provisionName = (consumer: string, capability: string) => `${consumer}-provision-${capability}`;
export const scriptsName = (provider: string, capability: string) => `${provider}-${capability}-scripts`;
/** Names of the init containers inside a consumer pod (Kubernetes). */
export const initContainerName = (kind: "wait" | "provision", capability: string) => `${kind}-${capability}`;

const envPart = (s: string) => s.toUpperCase().replace(/-/g, "_");
export const brickSecretEnv = (brick: string, name: string) => `PB_${envPart(brick)}__${envPart(name)}`;
export const consumerSecretEnv = (provider: string, consumer: string, name: string) =>
  `PB_${envPart(provider)}__${envPart(consumer)}__${envPart(name)}`;

/**
 * Collects runtime names and reports two different things sharing one name: two services, a
 * service and a task, two volumes (including the volumes kept after a removal, which a new brick
 * must never attach by accident), two secrets, two ConfigMaps.
 */
class Names {
  private seen = new Map<string, Map<string, { owner: string; what: string }>>();
  issues: Issue[] = [];
  add(space: string, name: string, owner: string, what: string, label = true): void {
    if (label) {
      const detail = !LABEL.test(name)
        ? "only lowercase letters, digits and dashes, starting with a letter and not ending with a dash"
        : name.length > MAX_LABEL
          ? `it is ${name.length} characters long; the limit is ${MAX_LABEL}`
          : undefined;
      if (detail) this.issues.push(issue("RUNTIME_NAME_INVALID", "", { name, what, detail }));
    }
    const s = this.seen.get(space) ?? new Map<string, { owner: string; what: string }>();
    this.seen.set(space, s);
    const first = s.get(name);
    if (first !== undefined && first.owner !== owner) {
      this.issues.push(issue("RUNTIME_NAME_CONFLICT", "", { name, first: first.what, second: what }));
    } else s.set(name, { owner, what });
  }
}

// ---------- loading the installed bricks ----------

/** Reads every installed copy, checks it against the lock, and validates its manifest. */
export function loadInstalledBricks(project: Project): Map<string, BrickManifest> {
  const out = new Map<string, BrickManifest>();
  const problems: Issue[] = [];
  for (const name of Object.keys(project.lock.bricks).sort()) {
    const dir = join(project.root, BRICKS_DIR, name);
    const file = join(dir, "plugin.json");
    if (!existsSync(file)) {
      problems.push(issue("BRICK_MISSING", "", { brick: name }));
      continue;
    }
    try {
      if (brickIntegrity(dir, name) !== project.lock.bricks[name].integrity) {
        problems.push(issue("BRICK_MODIFIED", "", { brick: name }));
        continue;
      }
      const raw = JSON.parse(readFileSync(file, "utf8"));
      const v = validateManifest(raw);
      const shown = `${BRICKS_DIR}/${name}/plugin.json`;
      if (!v.ok) {
        problems.push(issue("MANIFEST_INVALID", "", { path: shown }), ...v.issues.map((i) => ({ ...i, path: `${shown}#${i.path}` })));
        continue;
      }
      out.set(name, raw as BrickManifest);
    } catch (e) {
      if (e instanceof PlugbricksError) problems.push(...e.issues);
      else problems.push(issue("BRICK_UNREADABLE", "", { brick: name, detail: (e as Error).message }));
    }
  }
  if (problems.length) throw new PlugbricksError(problems);
  return out;
}

// ---------- building the plan ----------

/** The template context of a service's env: a web brick's own service may also use ${web.origin} (D18). */
function envContext(m: BrickManifest, service: string): TemplateContext {
  return m.web?.service === service ? "webServiceEnv" : "serviceEnv";
}

function resolveValue(
  value: string,
  context: TemplateContext,
  vars: {
    "provider.host"?: string;
    "provider.port"?: string;
    "provider.web.origin"?: string;
    "consumer.name"?: string;
    "consumer.roles"?: string;
    "consumer.grants"?: string;
    "consumer.scopes"?: string;
    "web.origin"?: string;
  },
  secret: (name: string) => string,
  /** A service of the same brick (D58): its runtime name for `host`, its port for `port`. */
  sibling: (name: string, field: "host" | "port") => string = () => {
    throw new Error("unexpected service template");
  },
): Value {
  const r = parseTemplate(value, context);
  // validateManifest already refused unknown templates; this only guards against a bypass.
  if ("unknown" in r) throw new Error(`unexpected template ${r.unknown} in ${context}`);
  const out: Value = [];
  const push = (p: Part) => {
    const last = out[out.length - 1];
    if (typeof p === "string" && typeof last === "string") out[out.length - 1] = last + p;
    else if (p !== "") out.push(p);
  };
  for (const s of r.segments as Segment[]) {
    if ("text" in s) push(s.text);
    else if ("var" in s) push(vars[s.var]!);
    else if ("sibling" in s) push(sibling(s.sibling, s.field));
    else push({ secret: secret(s.secret) });
  }
  return out;
}

/** Text of a value that holds no secret (commands, ready probes). */
function textOf(v: Value): string {
  return v.map((p) => (typeof p === "string" ? p : "")).join("");
}

function sortedRecord<T>(r: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.keys(r)
      .sort()
      .map((k) => [k, r[k]]),
  );
}

/**
 * Builds the plan. `readScripts` returns the files of a provision scripts folder of an installed
 * copy; it is injectable so the plan can be built from manifests in memory.
 */
export function buildPlan(
  platform: string,
  lock: Lock,
  manifests: Map<string, BrickManifest>,
  readScripts: (brick: string, dir: string) => { path: string; data: Buffer }[],
  /** With it, a platform that has a subgraph also gets its router: the port to publish, and a reader for each brick's SDL. */
  router?: { port: number; readSchema: (brick: string, file: string) => string },
  /** Volumes of disabled bricks: their names stay theirs even though they are not rendered. */
  reservedVolumes: VolumeRef[] = [],
  /** webPort of each web brick, from platform.json (D17); a web brick without one is not published. */
  webPorts: Record<string, number> = {},
  /** Kubernetes in a namespace that is given (D52): where, and the prefix of every runtime name. */
  placement: { namespace?: string; prefix?: string } = {},
  /** Bricks whose capabilities are served by a system of the company's, not run here (D55): no service, task or wait. */
  externals: ReadonlySet<string> = new Set(),
  /** Where the tokens of an external identity provider come from (D55), by brick. */
  externalOidc: ExternalOidcSettings = {},
): Plan {
  const P = placement.prefix ?? "";
  const names = new Names();
  /**
   * How a secret is rotated (D54), from the manifest of the brick that owns it: "<brick>/<name>", or "<provider>/<consumer>/<name>"
   * for one generated per consumer, which the provider's manifest declares. A command runs in one of the owner's services.
   */
  const rotationOf = (key: string): PlanRotation | undefined => {
    const parts = key.split("/");
    const owner = parts[0];
    const r = manifests.get(owner)?.rotation?.[parts[parts.length - 1]];
    if (r === undefined) return undefined;
    if (r === "restart") return { kind: "restart" };
    return { kind: "exec", service: P + serviceName(owner, r.service), container: r.service, exec: r.exec };
  };
  const secrets = new Map<string, string>();
  const givenSecrets = new Set<string>();
  const useSecret = (env: string, key: string, given = false) => {
    names.add("secret", env, key, `secret ${key}`, false);
    secrets.set(env, key);
    if (given) givenSecrets.add(env);
    return env;
  };
  /** Secret names a brick's own services use: those stay the brick's, even inside provision and inject. */
  const brickSecrets = (m: BrickManifest) =>
    new Set(m.services.flatMap((s) => Object.values(s.env ?? {}).flatMap((v) => secretsIn(v, envContext(m, s.name)))));

  const services: PlanService[] = [];
  const requirements: PlanRequirement[] = [];
  const scripts = new Map<string, PlanScripts>();
  const volumes: PlanVolume[] = [];
  const authorization: PlanAuthorization[] = [];
  const identity: IdentityNeed[] = [];

  /**
   * The provider of each requirement of a brick. An optional one (D19) records none: it is wired to the brick that
   * provides the capability now, when that brick is in the plan (installed and enabled), and left out otherwise.
   */
  const wiredProviders = (brick: string, m: BrickManifest): Map<string, string> => {
    const providers = new Map<string, string>();
    for (const cap of Object.keys(m.requires ?? {}).sort()) {
      const locked = lock.bricks[brick].requires[cap];
      const provider = locked.provider ?? (Object.hasOwn(lock.capabilities, cap) ? lock.capabilities[cap] : undefined);
      if (locked.optional && (provider === undefined || !manifests.has(provider))) continue;
      providers.set(cap, provider!);
    }
    return providers;
  };

  // A brick that is in the plan needs its providers in it: a provider that is switched off (by "enabled": false in
  // platform.json, or in an environment, D53) is refused here, as "enable" refuses it, instead of failing deeper in.
  const providerOff: Issue[] = [];
  for (const [brick, m] of [...manifests].sort(([a], [b]) => a.localeCompare(b))) {
    for (const cap of Object.keys(m.requires ?? {}).sort()) {
      const locked = lock.bricks[brick].requires[cap];
      if (locked.optional) continue;
      const provider = locked.provider ?? (Object.hasOwn(lock.capabilities, cap) ? lock.capabilities[cap] : undefined);
      if (provider !== undefined && !manifests.has(provider)) {
        providerOff.push(issue("PROVIDER_DISABLED", "", { capability: cap, provider }));
      }
    }
  }
  if (providerOff.length) throw new PlugbricksError(providerOff);

  // A brick served elsewhere (D55) must be one whose whole contract is variables to inject: a database, a cache, a bucket.
  const notExternal: Issue[] = [];
  for (const brick of [...externals].sort()) {
    const m = manifests.get(brick);
    if (!m) continue;
    const providesOidc = Object.hasOwn(m.provides ?? {}, "oidc");
    // The pages of an identity provider are the company's own (its console), so a brick that provides oidc may serve some.
    const reason =
      Object.keys(m.provides ?? {}).length === 0
        ? "it provides no capability, so there is nothing for a company's system to serve"
        : m.subgraph
          ? "it serves a subgraph (a subgraph that runs elsewhere is declared in its manifest, D33)"
          : m.web && !providesOidc
            ? "it serves web pages"
            : undefined;
    if (reason) notExternal.push(issue("EXTERNAL_NOT_SUPPORTED", "", { brick, reason }));
    else if (providesOidc && externalOidc[brick] === undefined) notExternal.push(issue("EXTERNAL_OIDC_MISSING", "", { brick }));
    else if (!providesOidc && externalOidc[brick] !== undefined) {
      notExternal.push(
        issue("EXTERNAL_OIDC_INVALID", `platform.json#/bricks/${brick}/external/oidc`, {
          brick,
          reason: 'the brick does not provide "oidc"',
        }),
      );
    }
  }
  if (notExternal.length) throw new PlugbricksError(notExternal);

  for (const [brick, m] of [...manifests].sort(([a], [b]) => a.localeCompare(b))) {
    // Served elsewhere (D55): no service, no volume, no task of its own; its consumers read what the company gives.
    if (externals.has(brick)) continue;
    const own = (name: string) => useSecret(brickSecretEnv(brick, name), `${brick}/${name}`);
    const providers = wiredProviders(brick, m);
    const requires = [...providers.keys()];
    // D22: the roles this brick's API asks of a token, and the roles its own service account must hold. Only with an
    // oidc provider in the plan: without one there is no token and nothing to enforce.
    const roles = providers.has("oidc")
      ? authorizationRoles(brick, m, manifests, (b) => wiredProviders(b, manifests.get(b)!).has("oidc"))
      : undefined;
    // D44: the scopes of its dependencies' protected fields. Read from their schemas, which a plan without a router
    // (a check of the web ports) does not open, and gives none.
    let scopes: string[] = [];
    if (providers.has("oidc") && router) {
      const found = dependencyScopes(brick, m.dependencies, (target) => {
        const t = manifests.get(target);
        return t && (t.subgraph ? router.readSchema(target, t.subgraph.schema) : null);
      });
      if (found.issues.length) throw new PlugbricksError(found.issues);
      scopes = found.given;
    }
    if (roles && (m.authorization || roles.granted.length > 0)) {
      authorization.push({ brick, ...m.authorization, grants: roles.granted });
    }
    // Variables injected by every required capability; the brick's own env wins on a clash.
    const injected: Record<string, Value> = {};
    for (const cap of requires) {
      const locked = lock.bricks[brick].requires[cap];
      const provider = providers.get(cap)!;
      const pm = manifests.get(provider)!;
      const p = pm.provides![cap];
      if (externals.has(provider)) {
        // Served elsewhere (D55): every variable the provider would inject is given whole, as a secret of the company's,
        // under the name of the variable. No address to build, no role or database to create, nothing to wait for.
        // Of an identity provider, the issuer, the keys, the audience and the token address are given in platform.json: addresses, which
        // the router needs when its configuration is written, and every service reads the same. The id and the secret of its client are
        // the company's, as any other variable.
        const given = cap === "oidc" ? externalOidc[provider] : undefined;
        for (const k of Object.keys(p.inject)) {
          const field = given !== undefined && Object.hasOwn(OIDC_GIVEN, k) ? OIDC_GIVEN[k] : undefined;
          injected[k] =
            field !== undefined
              ? [given![field]]
              : [{ secret: useSecret(consumerSecretEnv(provider, brick, k), `${provider}/${brick}/${k}`, true) }];
        }
        if (given !== undefined) identity.push({ brick, roles: roles?.defined ?? [], grants: roles?.granted ?? [], scopes });
        continue;
      }
      const providerSvc = pm.services.find((s) => s.name === p.service)!;
      const vars = {
        "provider.host": P + serviceName(provider, p.service),
        "provider.port": String(providerSvc.port),
        "consumer.name": brick,
        "consumer.roles": roles?.defined.join(" ") ?? "",
        "consumer.grants": roles?.granted.join(" ") ?? "",
        "consumer.scopes": scopes.join(" "),
      };
      const providerOwn = brickSecrets(pm);
      const secret = (name: string) =>
        providerOwn.has(name)
          ? useSecret(brickSecretEnv(provider, name), `${provider}/${name}`)
          : useSecret(consumerSecretEnv(provider, brick, name), `${provider}/${brick}/${name}`);

      let scriptsKey: string | undefined;
      if (p.provision.scripts !== undefined) {
        scriptsKey = P + scriptsName(provider, cap);
        if (!scripts.has(scriptsKey)) {
          names.add("configmap", scriptsKey, `${provider}/provides/${cap}`, `provision scripts of ${provider} for ${cap}`);
          scripts.set(scriptsKey, {
            name: scriptsKey,
            brick: provider,
            capability: cap,
            hostPath: `${BRICKS_DIR}/${provider}/${p.provision.scripts}`,
            files: readScripts(provider, p.provision.scripts),
          });
        }
      }

      const wait =
        locked.wait === "healthy"
          ? {
              name: P + waitName(brick, cap),
              image: p.ready.image ?? providerSvc.image,
              exec: p.ready.exec.map((a) => textOf(resolveValue(a, "readyExec", vars, secret))),
              intervalSeconds: p.ready.intervalSeconds ?? MANIFEST_DEFAULTS.readyIntervalSeconds,
              timeoutSeconds: locked.timeoutSeconds,
            }
          : undefined;
      if (wait) {
        names.add("service", wait.name, `${brick}/requires/${cap}`, `wait task of ${brick} for ${cap}`);
        names.add(`container/${brick}`, initContainerName("wait", cap), `wait/${cap}`, `init container of ${brick}`);
      }
      const provision = {
        name: P + provisionName(brick, cap),
        image: p.provision.image,
        command: p.provision.command.map((a) => textOf(resolveValue(a, "provisionCommand", vars, secret))),
        env: sortedRecord(
          Object.fromEntries(Object.entries(p.provision.env ?? {}).map(([k, v]) => [k, resolveValue(v, "provisionEnv", vars, secret)])),
        ),
        ...(scriptsKey ? { scripts: scriptsKey } : {}),
      };
      names.add("service", provision.name, `${brick}/requires/${cap}`, `provision task of ${brick} for ${cap}`);
      names.add(`container/${brick}`, initContainerName("provision", cap), `provision/${cap}`, `init container of ${brick}`);
      const command = (c: DataCommand): Required<DataCommand> => ({
        exec: c.exec.map((a) => textOf(resolveValue(a, "dataCommand", vars, secret))),
        timeoutSeconds: c.timeoutSeconds ?? DATA_COMMAND_TIMEOUT_SECONDS,
      });
      const jobEnv = p.backup?.job
        ? sortedRecord(
            Object.fromEntries(Object.entries(p.backup.job.env).map(([k, v]) => [k, resolveValue(v, "provisionEnv", vars, secret)])),
          )
        : undefined;
      const data =
        p.backup && p.restore
          ? { backup: { ...command(p.backup), ...(jobEnv ? { jobEnv } : {}) }, restore: command(p.restore) }
          : undefined;
      requirements.push({
        consumer: brick,
        capability: cap,
        provider,
        providerService: vars["provider.host"],
        wait,
        provision,
        ...(data ? { data } : {}),
      });
      // The provider's web origin (D20), for what a consumer must compare with what the browser sees, e.g. an issuer.
      const providerOrigin = webPorts[provider] !== undefined ? `http://127.0.0.1:${webPorts[provider]}` : undefined;
      for (const [k, v] of Object.entries(p.inject)) {
        if (providerOrigin === undefined && v.includes("${provider.web.origin}")) {
          throw new PlugbricksError([
            webPortMissing(provider, manifests.get(provider), `"${brick}" is given \${provider.web.origin} (${k})`),
          ]);
        }
        injected[k] = resolveValue(v, "inject", { ...vars, "provider.web.origin": providerOrigin }, secret);
      }
    }

    // The API reads its own rules from its env (D22): the roles a token needs, per operation class. Next to the OIDC_*
    // variables of the provider, which also name the client the roles belong to (OIDC_CLIENT_ID).
    if (roles && m.authorization) {
      if (m.authorization.queries !== undefined) injected[AUTHORIZATION_ENV.queries] = [m.authorization.queries];
      if (m.authorization.mutations !== undefined) injected[AUTHORIZATION_ENV.mutations] = [m.authorization.mutations];
    }

    for (const s of m.services) {
      const name = P + serviceName(brick, s.name);
      names.add("service", name, `${brick}/${s.name}`, `service ${s.name} of ${brick}`);
      names.add(`container/${brick}`, s.name, `service/${s.name}`, `container of ${brick}`);
      const env: Record<string, Value> = { ...injected };
      // The address the browser uses for a web brick (D18): known only once the platform gave it a webPort.
      const webOrigin = m.web?.service === s.name && webPorts[brick] !== undefined ? `http://127.0.0.1:${webPorts[brick]}` : undefined;
      for (const [k, v] of Object.entries(s.env ?? {})) {
        const context = envContext(m, s.name);
        if (context === "webServiceEnv" && webOrigin === undefined && v.includes("${web.origin}")) {
          throw new PlugbricksError([webPortMissing(brick, m, `its service "${s.name}" uses \${web.origin} (${k})`)]);
        }
        env[k] = resolveValue(v, context, { "web.origin": webOrigin }, own, (service, field) =>
          field === "host" ? P + serviceName(brick, service) : String(m.services.find((x) => x.name === service)!.port),
        );
      }
      const vols = (s.volumes ?? []).map((v) => {
        const ref = { brick, service: s.name, name: v.name };
        const vname = P + volumeName(ref);
        names.add("volume", vname, `${brick}/${s.name}/${v.name}`, `volume ${v.name} of ${brick}/${s.name}`);
        volumes.push({
          name: vname,
          brick,
          service: s.name,
          volume: v.name,
          retention: v.retention ?? MANIFEST_DEFAULTS.retention,
          ...(v.size !== undefined ? { size: v.size } : {}),
        });
        return { volume: vname, mountPath: v.mountPath };
      });
      services.push({
        name,
        brick,
        service: s.name,
        image: s.image,
        port: s.port,
        ...(s.args ? { args: [...s.args] } : {}),
        extraPorts: (s.extraPorts ?? []).map((p) => ({ name: p.name, port: p.port })),
        env: sortedRecord(env),
        volumes: vols,
        ...(s.healthcheck ? { healthcheck: { ...MANIFEST_DEFAULTS.healthcheck, ...s.healthcheck } } : {}),
        // What a provider served elsewhere gives has no task and no wait to depend on.
        requires: requires.filter((cap) => !externals.has(providers.get(cap)!)),
        ...(m.web?.service === s.name && webPorts[brick] !== undefined
          ? { web: { port: webPorts[brick], path: m.web.path ?? MANIFEST_DEFAULTS.webPath } }
          : {}),
        // A system of the company's (D55) may run on this machine, at host.docker.internal: Compose gives that name.
        ...(requires.some((cap) => externals.has(providers.get(cap)!)) ? { hostGateway: true as const } : {}),
        ...(s.resources ? { resources: s.resources } : {}),
        ...(s.security ? { security: { ...s.security } } : {}),
      });
    }
  }
  // Volumes kept after a removal still own their name: a new brick must not attach them by accident.
  for (const v of [...lock.retainedVolumes, ...lock.pendingDeletion]) {
    names.add("volume", P + volumeName(v), `${v.brick}/${v.service}/${v.name}`, `kept volume ${v.name} of ${v.brick}/${v.service}`, false);
  }
  for (const v of reservedVolumes) {
    names.add("volume", P + volumeName(v), `${v.brick}/${v.service}/${v.name}`, `volume of disabled ${v.brick}`, false);
  }
  const planRouter = router ? buildRouter(manifests, services, router, names, webPorts, P, externalOidc) : undefined;
  if (names.issues.length) throw new PlugbricksError(names.issues);

  return {
    platform,
    namespace: placement.namespace ?? platform,
    namePrefix: P,
    services: services.sort((a, b) => a.name.localeCompare(b.name)),
    authorization: authorization.sort((a, b) => a.brick.localeCompare(b.brick)),
    ...(identity.length ? { identity: identity.sort((a, b) => a.brick.localeCompare(b.brick)) } : {}),
    ...(planRouter ? { router: planRouter } : {}),
    requirements: requirements.sort((a, b) => a.consumer.localeCompare(b.consumer) || a.capability.localeCompare(b.capability)),
    scripts: [...scripts.values()].sort((a, b) => a.name.localeCompare(b.name)),
    volumes: volumes.sort((a, b) => a.name.localeCompare(b.name)),
    secrets: [...secrets]
      .map(([env, key]) => {
        if (givenSecrets.has(env)) return { env, key, given: true as const };
        const rotation = rotationOf(key);
        return { env, key, ...(rotation ? { rotation } : {}) };
      })
      .sort((a, b) => a.env.localeCompare(b.env)),
  };
}

/** The variables an API reads its roles from (D22), set from its "authorization" block when the platform has an oidc provider. */
export const AUTHORIZATION_ENV = { queries: "AUTHORIZATION_QUERIES_ROLE", mutations: "AUTHORIZATION_MUTATIONS_ROLE" } as const;

/**
 * What the oidc provider's provision task must know about a brick (D22), sorted and without duplicates.
 * `defined`: the roles of its own "authorization" block, to create on its own client. `granted`: "<brick>/<role>" for the
 * role of each operation class that it declares to use ("operations" of a dependency, queries by default), when the
 * dependency is installed, has a block and is itself wired to an oidc provider (its client exists then, or is created).
 */
function authorizationRoles(
  brick: string,
  m: BrickManifest,
  manifests: Map<string, BrickManifest>,
  hasOidc: (brick: string) => boolean,
): { defined: string[]; granted: string[] } {
  const defined = new Set(Object.values(m.authorization ?? {}));
  const granted = new Set<string>();
  for (const d of m.dependencies ?? []) {
    const target = manifests.get(d.plugin);
    if (d.plugin === brick || !target?.authorization || !hasOidc(d.plugin)) continue;
    for (const op of d.operations ?? MANIFEST_DEFAULTS.dependencyOperations) {
      const role = target.authorization[op];
      if (role !== undefined) granted.add(`${d.plugin}/${role}`);
    }
  }
  return { defined: [...defined].sort(), granted: [...granted].sort() };
}

/** The router of a platform: its configuration from the subgraphs of the installed bricks, and the services it waits for. */
function buildRouter(
  manifests: Map<string, BrickManifest>,
  services: PlanService[],
  router: { port: number; readSchema: (brick: string, file: string) => string },
  names: Names,
  webPorts: Record<string, number>,
  prefix: string,
  externalOidc: ExternalOidcSettings,
): PlanRouter | undefined {
  const inputs: SubgraphInput[] = [];
  const subgraphs: PlanRouter["subgraphs"] = [];
  const external: PlanRouter["external"] = [];
  for (const [brick, m] of manifests) {
    if (!m.subgraph) continue;
    if (m.subgraph.url !== undefined) {
      inputs.push({
        brick,
        file: `${BRICKS_DIR}/${brick}/${m.subgraph.schema}`,
        sdl: router.readSchema(brick, m.subgraph.schema),
        url: m.subgraph.url,
        extends: m.extends ?? [],
      });
      external.push({ brick, url: m.subgraph.url, forwardAuthorization: m.subgraph.forwardAuthorization === true });
      continue;
    }
    const service = services.find((s) => s.brick === brick && s.service === m.subgraph!.service)!;
    const g = m.subgraph.grpc;
    inputs.push({
      brick,
      file: `${BRICKS_DIR}/${brick}/${m.subgraph.schema}`,
      sdl: router.readSchema(brick, m.subgraph.schema),
      // A gRPC service is reached at a target, host:port, with no scheme and no path (D35).
      url: g ? `${service.name}:${service.port}` : `http://${service.name}:${service.port}${m.subgraph.path ?? "/graphql"}`,
      extends: m.extends ?? [],
      ...(g
        ? {
            grpc: {
              protoFile: `${BRICKS_DIR}/${brick}/${g.proto}`,
              proto: router.readSchema(brick, g.proto),
              mappingFile: `${BRICKS_DIR}/${brick}/${g.mapping}`,
              mapping: router.readSchema(brick, g.mapping),
            },
          }
        : {}),
    });
    subgraphs.push({ service: service.name, brick, healthy: service.healthcheck !== undefined });
  }
  if (inputs.length === 0) return undefined;
  names.add("service", prefix + ROUTER_NAME, "router", "the router");
  names.add("configmap", `${prefix}${ROUTER_NAME}-config`, "router", "the router configuration");
  const built = buildRouterConfigFile(inputs);
  if (!built.ok) throw new PlugbricksError(built.issues);
  // The token goes to the platform's own subgraphs, and to an external one only when its manifest asks (D33).
  const withToken = inputs.map((i) => i.brick).filter((b) => external.every((e) => e.brick !== b || e.forwardAuthorization));
  const auth = routerAuth(manifests, services, webPorts, { withToken, all: withToken.length === inputs.length }, externalOidc);
  return {
    name: prefix + ROUTER_NAME,
    image: ROUTER_IMAGE,
    port: router.port,
    address: DEFAULT_ROUTER_ADDRESS,
    config: built.json,
    configSha256: createHash("sha256").update(built.json).digest("hex"),
    subgraphs: subgraphs.sort((a, b) => a.service.localeCompare(b.service)),
    external: external.sort((a, b) => a.brick.localeCompare(b.brick)),
    hostGateway:
      external.some((e) => new URL(e.url).hostname === "host.docker.internal") ||
      // An identity provider on this machine (D55): the router fetches its keys at that name.
      (auth?.external === true && new URL(auth.jwksUrl).hostname === "host.docker.internal"),
    allowedOrigins: allowedOrigins(router.port, services),
    ...(auth ? { auth, file: { yaml: auth.yaml, sha256: auth.yamlSha256 } } : {}),
  };
}

/** The issuer of an oidc provider's tokens: its web origin, which the browser and the tokens use (D18), plus its issuerPath. */
const oidcIssuer = (webPort: number, issuerPath: string) => `http://127.0.0.1:${webPort}${issuerPath}`;

/**
 * The issuer of the platform's own oidc provider (D19, point 7): an enabled brick that provides oidc and describes it,
 * with its webPort. The admin uses it when --issuer is not given. Undefined when there is none.
 */
export function platformOidcIssuer(project: Project): { brick: string; issuer: string } | undefined {
  for (const [brick, m] of loadInstalledBricks(project)) {
    if (!isBrickEnabled(project.platform, brick) || !m.oidc || !m.provides?.oidc) continue;
    // The company's own provider (D55): the issuer it gave.
    const given = externalOidcOf(project.platform.bricks[brick]?.external);
    if (given !== undefined) return { brick, issuer: given.issuer };
    const webPort = Object.hasOwn(project.platform.bricks, brick) ? project.platform.bricks[brick].webPort : undefined;
    if (webPort !== undefined) return { brick, issuer: oidcIssuer(webPort, m.oidc.issuerPath) };
  }
  return undefined;
}

/** How long the router waits for its oidc provider on Kubernetes: a first start of Keycloak took about 2 minutes (D18). */
export const ROUTER_OIDC_WAIT_SECONDS = 300;

/** The router's token check (D19), from the enabled brick that provides oidc and describes it; none without one. */
function routerAuth(
  manifests: Map<string, BrickManifest>,
  services: PlanService[],
  webPorts: Record<string, number>,
  token: { withToken: string[]; all: boolean },
  externalOidc: ExternalOidcSettings,
): PlanRouterAuth | undefined {
  const found = [...manifests].find(([, m]) => m.oidc !== undefined && m.provides?.oidc !== undefined);
  if (!found) return undefined;
  const [provider, m] = found;
  const given = externalOidc[provider];
  // The router's headers for the token, the same whoever issues it.
  const headers = token.all
    ? { headers: { all: { request: [{ op: "propagate", named: "Authorization" }] } } }
    : token.withToken.length
      ? {
          headers: {
            subgraphs: Object.fromEntries(
              [...token.withToken].sort().map((b) => [b, { request: [{ op: "propagate", named: "Authorization" }] }]),
            ),
          },
        }
      : {};
  if (given !== undefined) {
    // An identity provider of the company's (D55): its issuer, keys and audience are what platform.json says; nothing of ours to wait for.
    const yaml = toYaml({
      version: "1",
      authentication: {
        jwt: { jwks: [{ url: given.jwksUrl, issuers: [given.issuer], audiences: [given.audience], algorithms: ["RS256"] }] },
      },
      authorization: { require_authentication: true },
      ...headers,
    });
    return {
      provider,
      external: true,
      issuer: given.issuer,
      jwksUrl: given.jwksUrl,
      audience: given.audience,
      yaml,
      yamlSha256: createHash("sha256").update(yaml).digest("hex"),
    };
  }
  if (webPorts[provider] === undefined) {
    throw new PlugbricksError([webPortMissing(provider, m, "the router checks the tokens of its issuer, which is its web origin (D19)")]);
  }
  const p = m.provides!.oidc;
  const svc = services.find((s) => s.brick === provider && s.service === p.service)!;
  const vars = { "provider.host": svc.name, "provider.port": String(svc.port) };
  const issuer = oidcIssuer(webPorts[provider], m.oidc!.issuerPath);
  const jwksUrl = `http://${svc.name}:${svc.port}${m.oidc!.jwksPath}`;
  const yaml = toYaml({
    version: "1",
    authentication: { jwt: { jwks: [{ url: jwksUrl, issuers: [issuer], audiences: [m.oidc!.audience], algorithms: ["RS256"] }] } },
    authorization: { require_authentication: true },
    // The token goes on to the subgraphs, which check it themselves (D20): by default the router passes nothing on.
    // One rule for all, unless an external subgraph is left out (D33): then one rule per subgraph that gets it.
    ...headers,
  });
  return {
    provider,
    service: svc.name,
    healthy: svc.healthcheck !== undefined,
    issuer,
    jwksUrl,
    audience: m.oidc!.audience,
    yaml,
    yamlSha256: createHash("sha256").update(yaml).digest("hex"),
    wait: {
      image: p.ready.image ?? svc.image,
      exec: p.ready.exec.map((a) => textOf(resolveValue(a, "readyExec", vars, () => ""))),
      intervalSeconds: p.ready.intervalSeconds ?? MANIFEST_DEFAULTS.readyIntervalSeconds,
      timeoutSeconds: ROUTER_OIDC_WAIT_SECONDS,
    },
  };
}

/**
 * The origins a browser may call the router from (D17): each published web page, by the two names of the
 * loopback address; with none, only the router's own origin, which no other page has.
 */
function allowedOrigins(routerPort: number, services: PlanService[]): string[] {
  const pages = services
    .flatMap((s) => (s.web ? [s.web.port] : []))
    .sort((a, b) => a - b)
    .flatMap((port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  return pages.length ? pages : [`http://127.0.0.1:${routerPort}`];
}

/** How often the External Secrets Operator reads the vault again, without kubernetes.externalSecret.refreshInterval. */
export const DEFAULT_REFRESH_INTERVAL = "1h";

/** The plan of an initialised project, from its lock and installed copies. */
export function planProject(project: Project, placement: { namespace?: string; prefix?: string; secret?: string } = {}): Plan {
  const installed = loadInstalledBricks(project);
  // A disabled brick is installed but not rendered; its volumes keep their names for when it returns.
  const manifests = new Map([...installed].filter(([brick]) => isBrickEnabled(project.platform, brick)));
  // A brick served elsewhere (D55) runs nothing here either: its volumes keep their names, as a disabled brick's do.
  const externals = new Set(
    Object.keys(project.platform.bricks).filter((b) => isBrickEnabled(project.platform, b) && isBrickExternal(project.platform, b)),
  );
  const reservedVolumes = Object.entries(project.lock.bricks)
    .filter(([brick]) => !isBrickEnabled(project.platform, brick) || externals.has(brick))
    .flatMap(([brick, locked]) => locked.volumes.map((v) => ({ brick, service: v.service, name: v.name })));
  const plan = buildPlan(
    project.platform.name,
    project.lock,
    manifests,
    (brick, dir) => {
      const base = join(project.root, BRICKS_DIR, brick, dir);
      return listBrickFiles(base, brick).map((path) => ({ path, data: readFileSync(join(base, path)) }));
    },
    // A router of one's own (D67) is none that plugbricks renders: the subgraphs are published instead, below.
    project.platform.router?.kind === "none"
      ? undefined
      : {
          port: project.platform.router?.port ?? PLATFORM_DEFAULTS.routerPort,
          readSchema: (brick, file) => readFileSync(join(project.root, BRICKS_DIR, brick, file), "utf8"),
        },
    reservedVolumes,
    Object.fromEntries(
      Object.entries(project.platform.bricks).flatMap(([brick, b]) => (b.webPort !== undefined ? [[brick, b.webPort]] : [])),
    ),
    placement,
    externals,
    Object.fromEntries(
      [...externals].flatMap((b) => {
        const given = externalOidcOf(project.platform.bricks[b].external);
        return given !== undefined ? [[b, given]] : [];
      }),
    ),
  );
  // The mirror, the router's image and the registries' credentials (D51), then the proxy and the authorities (D63).
  // Then how clients reach the router (D56), and what Kubernetes gives each pod (D57).
  const settled = applyKubernetesSettings(
    applyRouterAccess(
      // Then where the router and the services send their traces (D58).
      applyObservabilitySettings(
        applyNetworkSettings(applyImageSettings(plan, project.platform), project.platform, project.root),
        project.platform,
        project.environment,
      ),
      project.platform,
      project.root,
    ),
    project.platform,
    installed,
  );
  const scheduled = applyPublishedSubgraphs(withBackupSchedule(settled, project), project.platform, installed);
  if (placement.secret === undefined) return scheduled;
  // The ExternalSecret fills the company's Secret (D54, stage 2): the schema requires kubernetes.secret with it.
  const es = project.platform.kubernetes?.externalSecret;
  return {
    ...scheduled,
    existingSecret: placement.secret,
    ...(es
      ? {
          externalSecret: {
            store: es.store,
            storeKind: es.storeKind ?? "SecretStore",
            key: es.key,
            refreshInterval: es.refreshInterval ?? DEFAULT_REFRESH_INTERVAL,
          },
        }
      : {}),
  };
}

/**
 * backup.schedule (D59, stage 5): the dumps of every consumer whose provider says how to back up from a pod of its own
 * (backup.job), and the keys of the bucket as two secrets the company gives, as those of a brick served elsewhere (D55).
 */
function withBackupSchedule(plan: Plan, project: Project): Plan {
  const b = project.platform.backup;
  if (!b?.schedule || !b.objectStorage) return plan;
  const reason = endpointProblem(b.objectStorage.endpoint);
  if (reason)
    throw new PlugbricksError([
      issue("BACKUP_OBJECT_STORAGE_ENDPOINT_INVALID", "platform.json#/backup/objectStorage/endpoint", {
        endpoint: b.objectStorage.endpoint,
        reason,
      }),
    ]);
  const issues: Issue[] = [];
  const dumps = plan.requirements
    .filter((r) => r.data)
    .flatMap((r) => {
      const env = r.data!.backup.jobEnv;
      if (!env) {
        issues.push(
          issue("BACKUP_SCHEDULE_NOT_POSSIBLE", "platform.json#/backup/schedule", {
            consumer: r.consumer,
            capability: r.capability,
            provider: r.provider,
          }),
        );
        return [];
      }
      return [
        {
          consumer: r.consumer,
          capability: r.capability,
          provider: r.provider,
          providerVersion: project.lock.bricks[r.provider]?.version ?? "unknown",
          service: r.providerService,
          // The provider's own image, as its service runs it (through the mirror).
          image: plan.services.find((s) => s.name === r.providerService)!.image,
          exec: r.data!.backup.exec,
          env,
          file: `${r.consumer}.${r.capability}.backup`,
          timeoutSeconds: r.data!.backup.timeoutSeconds,
        },
      ];
    });
  if (issues.length) throw new PlugbricksError(issues);
  const runnerImage = mirrored(BACKUP_RUNNER_IMAGE, project.platform.images?.mirror);
  const refused = unlistedImages([{ image: runnerImage, where: "the scheduled backup" }], project.platform);
  if (refused.length) throw new PlugbricksError(refused);
  const o = b.objectStorage;
  return {
    ...plan,
    secrets: [
      ...plan.secrets,
      ...S3_KEY_SECRETS.filter((env) => !plan.secrets.some((s) => s.env === env)).map((env) => ({
        env,
        key: `backup/${env.slice("PB_BACKUP_".length).toLowerCase()}`,
        given: true as const,
      })),
    ],
    backupSchedule: {
      name: plan.namePrefix + "backup",
      configMap: plan.namePrefix + "backup-runner",
      schedule: b.schedule,
      ...(b.keep !== undefined ? { keep: b.keep } : {}),
      recipients: [...(b.recipients ?? [])],
      storage: {
        endpoint: new URL(o.endpoint).origin,
        bucket: o.bucket,
        prefix: o.prefix ? `${o.prefix}/` : "",
        region: o.region ?? "us-east-1",
      },
      runnerImage,
      dumps,
    },
  };
}
