import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path, { basename, dirname, join, resolve, sep } from "node:path";
import { applyEnvironment, activeEnvironment } from "./environment.js";
import { checkNetworkSettings, type NetworkSettings } from "./network.js";
import { checkAdminSettings, type AdminSettings } from "./admin-settings.js";
import { checkExternalOidc, isExternalSetting, type ExternalSetting } from "./external-oidc.js";
import { checkObservabilitySettings, type ObservabilitySettings } from "./observability.js";
import { checkSopsSettings, type SopsSettings } from "./sops.js";
import { checkImageSettings, mirrored, routerImage, unlistedImages } from "./registries.js";
import { checkRouterAccess, type RouterAccessSettings } from "./router-access.js";
import { checkRouterNone, FIRST_SUBGRAPH_PORT, type RouterNoneSettings } from "./router-none.js";
import { checkTrustSettings, type TrustSettings } from "./trust.js";
import type { BrickKubernetesSettings, EgressSettings, Resources, Toleration } from "./kubernetes-settings.js";
import { dependencyScopes } from "./authorization.js";
import { diffClientSchemas, type SchemaChange } from "./schema-diff.js";
import { clientSchemaOf, composeSubgraphs, composerVersion, type FederationLock, type SubgraphInput } from "./federation.js";
import { writeFileAtomic } from "./fsutil.js";
import { issue, type Issue } from "./issues.js";
import { externalInClear, validateManifest } from "./manifest.js";
import { buildPlan, type BrickManifest } from "./plan.js";
import type { IssueCode, IssueParams } from "./messages.js";
import {
  LOCK_SCHEMA_ID,
  lockSchema,
  MANIFEST_DEFAULTS,
  PLATFORM_DEFAULTS,
  PLATFORM_SCHEMA_ID,
  platformSchema,
  schemaIssues,
} from "./schemas.js";

export const PLATFORM_FILE = "platform.json";
export const LOCK_FILE = "platform.lock";
export const BRICKS_DIR = ".platform/bricks";
/** The project's own folder of bricks to add by name (D25): `plugbricks add postgres` adds bricks/postgres. */
export const BRICK_FOLDER = "bricks";
const NAME = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;

/** Same rule as "name" in platform.schema.json. */
export function isValidPlatformName(name: string): boolean {
  return NAME.test(name);
}

// ---------- types ----------

export interface Platform {
  $schema?: string;
  name: string;
  /** Absent in files written before the router existed: the default port applies. image: the router's own (D51). */
  router?: { port?: number; image?: string } & RouterAccessSettings & RouterNoneSettings;
  /** The registries pulled from with credentials, and the name of each one's credentials in .secrets/registries/ (D51). */
  registries?: Record<string, { secret?: string }>;
  /** OCI repositories where `add <name>` finds a brick that bricks/ does not hold (D62). */
  catalogues?: string[];
  /** Kubernetes: an existing namespace to use as it is, and the prefix "<name>-" on every runtime name (D52). */
  kubernetes?: {
    namespace?: string;
    secret?: string;
    externalSecret?: ExternalSecretSettings;
    /** The router's replicas and resources, and where every pod runs (D57). */
    router?: { replicas?: number; resources?: Resources };
    nodeSelector?: Record<string, string>;
    tolerations?: Toleration[];
    /** One NetworkPolicy per pod, drawn from the plan: each takes in only what the plan connects to it (D57, stage 2). */
    networkPolicies?: boolean;
    /** What goes out of the pods too, beyond what the plan draws: the ranges every pod may reach (D57, stage 4). */
    egress?: EgressSettings;
  };
  /** A mirror per source registry, and whether only the listed registries are allowed (D51). */
  images?: { mirror?: Record<string, string>; onlyListedRegistries?: boolean; trust?: TrustSettings };
  /** The way out of a company network (D63): a proxy and a bundle of certification authorities, given to every container. */
  network?: NetworkSettings;
  /** Where the router and the services send their traces and the router its metrics (D58): a collector of the company's. */
  observability?: ObservabilitySettings;
  /** Where the secrets are kept, besides .secrets/secrets.env (D54): an encrypted file that is committed. */
  secrets?: { sops?: SopsSettings };
  /** Who may use the admin: the groups or roles of the identity provider's token that give each role (D64, stage 4). */
  admin?: AdminSettings;
  /** Where `plugbricks backup` writes (D59): a folder of this machine, relative to the project or absolute. */
  backup?: {
    folder?: string;
    recipients?: string[];
    keep?: number;
    /** An S3 bucket the backups go to, encrypted only (D59, stage 4). */
    objectStorage?: { endpoint: string; bucket: string; prefix?: string; region?: string };
    /** Kubernetes: a CronJob backs up on this schedule, to objectStorage (D59, stage 5). */
    schedule?: string;
  };
  /** webPort: the loopback port of a web brick's pages (D17), written by add. */
  /** kubernetes: the replicas, resources and volumes of its services on Kubernetes (D57). */
  bricks: Record<
    string,
    {
      source: string;
      enabled?: boolean;
      webPort?: number;
      subgraphPort?: number;
      external?: ExternalSetting;
      kubernetes?: BrickKubernetesSettings;
    }
  >;
}

/**
 * An ExternalSecret of the External Secrets Operator (D54, stage 2) that fills the Secret named by kubernetes.secret: from
 * `key`, one property per variable, of the SecretStore (or ClusterSecretStore) `store` that the company set up.
 */
export interface ExternalSecretSettings {
  store: string;
  storeKind?: "SecretStore" | "ClusterSecretStore";
  key: string;
  refreshInterval?: string;
}

/** Whether a brick's capabilities are served by a system of the company's, not run here (D55). Only an own key is read. */
export function isBrickExternal(platform: Platform, name: string): boolean {
  return Object.hasOwn(platform.bricks, name) && isExternalSetting(platform.bricks[name].external);
}

/** A brick is deployed unless platform.json says otherwise; absent means enabled. Only an own key is read. */
export function isBrickEnabled(platform: Platform, name: string): boolean {
  return !Object.hasOwn(platform.bricks, name) || platform.bricks[name].enabled !== false;
}

/**
 * The lock entry of an installed brick, only for an own key. A name such as "__proto__" (from the
 * command line or a library call) must never reach Object.prototype through a plain index access.
 */
function installedBrick(lock: Lock, name: string): LockedBrick | undefined {
  return Object.hasOwn(lock.bricks, name) ? lock.bricks[name] : undefined;
}

export interface VolumeRef {
  brick: string;
  service: string;
  name: string;
}

export type LockedRequirement = { wait: "healthy" | "started"; timeoutSeconds: number } & (
  { provider: string; optional?: undefined } | { optional: true; provider?: undefined }
);

export interface LockedBrick {
  version: string;
  source: string;
  /** Labels of the manifest, sorted; absent when the brick declares none. */
  tags?: string[];
  integrity: string;
  provides: string[];
  /** A requirement records its provider; an optional one (D19) records none, the plan resolves it. */
  requires: Record<string, LockedRequirement>;
  volumes: { service: string; name: string; retention: "retain" | "delete" }[];
}

export interface Lock {
  $schema?: string;
  lockfileVersion: 1;
  bricks: Record<string, LockedBrick>;
  capabilities: Record<string, string>;
  retainedVolumes: VolumeRef[];
  /** The only volumes a driver may delete, and only with --prune-volumes. */
  pendingDeletion: VolumeRef[];
  /** Only when at least one installed brick serves a subgraph. */
  federation?: FederationLock;
}

/** A refusal. Carries one or more issues; the first one gives the headline code. */
export class PlugbricksError extends Error {
  readonly issues: Issue[];
  constructor(issues: Issue[]) {
    super(issues.map((i) => `${i.code}: ${i.message}`).join("\n"));
    this.issues = issues;
  }
  get code(): IssueCode {
    return this.issues[0].code;
  }
}

function fail(code: IssueCode, params: IssueParams = {}, more: Issue[] = []): never {
  throw new PlugbricksError([issue(code, "", params), ...more]);
}

// ---------- files ----------

/** Deterministic JSON: object keys sorted at every level, 2-space indent, trailing newline. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as object)
          .sort()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value), null, 2) + "\n";
}

function readJson(file: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    fail("INVALID_JSON", { file: label, detail: (e as Error).message });
  }
}

/**
 * Relative path from `from` to `to`, always written with "/" so platform.json and
 * platform.lock are identical on Linux, macOS and Windows. `p` is the path flavour of the
 * running OS; tests pass path.win32 to check the Windows behaviour on any machine.
 */
export function portableRelative(from: string, to: string, p: typeof path = path): string | undefined {
  const rel = p.relative(from, to);
  // On Windows, two paths on different drives have no relative path: path.relative returns the
  // absolute target ("D:\\bricks\\pg"), which would be meaningless on another machine or OS.
  if (p.isAbsolute(rel)) return undefined;
  return rel.split(p.sep).join(path.posix.sep);
}

/**
 * The `source` recorded for a brick: its folder relative to the platform root, with "/".
 * Refuses (BRICK_PATH_NOT_PORTABLE) a folder on another Windows drive, and a folder name that
 * contains a backslash (legal on Linux and macOS, a separator on Windows).
 */
export function brickSource(root: string, brickDir: string, brick: string, p: typeof path = path): string {
  const rel = portableRelative(root, brickDir, p);
  if (rel === undefined) {
    // The separators at the end of the root are cut one by one: a regular expression on a library's string is flagged
    // as slow on long runs of "/" (CodeQL js/polynomial-redos), and a drive root is two or three characters.
    let drive = p.parse(p.resolve(brickDir)).root;
    while (drive.endsWith("/") || drive.endsWith("\\")) drive = drive.slice(0, -1);
    fail("BRICK_PATH_NOT_PORTABLE", {
      brick,
      detail: `its folder is on another drive (${drive}) than the platform; copy the brick under the platform folder`,
    });
  }
  if (rel.includes("\\")) {
    fail("BRICK_PATH_NOT_PORTABLE", {
      brick,
      detail: `its folder "${rel}" has a backslash in its name, which is a path separator on Windows; rename it`,
    });
  }
  return rel || ".";
}

// ---------- brick contents ----------

/** Every regular file of a brick, as sorted posix paths. Refuses symbolic links. */
export function listBrickFiles(dir: string, brick: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${entry}` : entry;
      if (entry.includes("\\")) {
        fail("BRICK_PATH_NOT_PORTABLE", {
          brick,
          detail: `the file "${r}" inside the brick has a backslash in its name, which is a path separator on Windows; rename it`,
        });
      }
      const st = lstatSync(join(dir, r));
      if (st.isSymbolicLink()) fail("BRICK_SYMLINK", { brick, file: r });
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) out.push(r);
    }
  };
  walk("");
  return out.sort();
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * A file is text when, over its whole length, it is valid UTF-8 and contains no control byte
 * other than tab, LF, form feed and CR. Anything else (certificates, compressed data, images,
 * even without a NUL byte) is binary and is never modified.
 */
export function isText(data: Buffer): boolean {
  for (const b of data) {
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d) return false;
    if (b === 0x7f) return false;
  }
  try {
    utf8.decode(data);
    return true;
  } catch {
    return false;
  }
}

/**
 * Text files get CRLF turned into LF, so a brick checked out on Windows (git autocrlf) has the
 * same integrity as on Linux, and its installed copy has LF. Binary files (see isText) are
 * returned unchanged, byte for byte. A buffer without CR is returned as is, without any copy.
 */
export function normalizeLineEndings(data: Buffer): Buffer {
  if (data.indexOf(0x0d) === -1) return data;
  if (!isText(data)) return data;
  const out = Buffer.allocUnsafe(data.length);
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0d && data[i + 1] === 0x0a) continue;
    out[n++] = data[i];
  }
  return n === data.length ? data : out.subarray(0, n);
}

/** sha256 over (path, size, content) of every file, in sorted path order, after normalizeLineEndings. */
export function brickIntegrity(dir: string, brick: string): string {
  const h = createHash("sha256");
  for (const f of listBrickFiles(dir, brick)) {
    const data = normalizeLineEndings(readFileSync(join(dir, f)));
    h.update(`${f}\0${data.length}\0`);
    h.update(data);
  }
  return `sha256-${h.digest("hex")}`;
}

export interface Manifest {
  name: string;
  version: string;
  notice?: string;
  tags?: string[];
  services: { name: string; port: number; volumes?: { name: string; retention?: "retain" | "delete" }[] }[];
  provides?: Record<string, { provision: { command: string[]; scripts?: string } }>;
  requires?: Record<string, { wait?: "healthy" | "started"; timeoutSeconds?: number; optional?: boolean }>;
  subgraph?: {
    service?: string;
    url?: string;
    schema: string;
    path?: string;
    forwardAuthorization?: boolean;
    grpc?: { proto: string; mapping: string };
  };
  web?: { service: string; path?: string };
  extends?: { plugin: string; entities: string[] }[];
  dependencies?: {
    plugin: string;
    description?: string;
    optional?: boolean;
    operations?: ("queries" | "mutations")[];
    scopes?: string[];
  }[];
  /** The client roles that the tokens of the oidc provider need for this API (D22). */
  authorization?: { queries?: string; mutations?: string };
}

/** Files a manifest points at must ship with the brick. */
function checkReferencedFiles(dir: string, m: Manifest): void {
  const missing: Issue[] = [];
  const need = (file: string, path: string) => {
    if (!existsSync(join(dir, file))) missing.push(issue("BRICK_FILE_MISSING", path, { brick: m.name, file }));
  };
  if (m.subgraph) need(m.subgraph.schema, "/subgraph/schema");
  if (m.subgraph?.grpc) {
    need(m.subgraph.grpc.proto, "/subgraph/grpc/proto");
    need(m.subgraph.grpc.mapping, "/subgraph/grpc/mapping");
  }
  for (const [cap, p] of Object.entries(m.provides ?? {})) {
    const scripts = p.provision.scripts;
    if (scripts !== undefined) need(scripts, `/provides/${cap}/provision/scripts`);
    for (const arg of p.provision.command) {
      if (arg.startsWith("/provision/")) {
        if (scripts === undefined) need("<provision.scripts>", `/provides/${cap}/provision/scripts`);
        else need(`${scripts}/${arg.slice("/provision/".length)}`, `/provides/${cap}/provision/command`);
      }
    }
  }
  if (missing.length) throw new PlugbricksError(missing);
}

// ---------- project ----------

export interface Project {
  root: string;
  /** platform.json, with the overlay of `environment` on top when there is one (D53). */
  platform: Platform;
  lock: Lock;
  /** The environment platform.json is read with (D53). A project read with one is never written back: see save. */
  environment?: string;
}

function emptyLock(): Lock {
  return { $schema: LOCK_SCHEMA_ID, lockfileVersion: 1, bricks: {}, capabilities: {}, retainedVolumes: [], pendingDeletion: [] };
}

/** Creates platform.json, platform.lock and .platform/bricks/. Refuses to overwrite an existing platform. */
export function initPlatform(root: string, name?: string): { name: string; created: string[] } {
  const dir = resolve(root);
  if (existsSync(join(dir, PLATFORM_FILE))) fail("PLATFORM_ALREADY_INITIALIZED", { dir });
  const platformName = name ?? basename(dir);
  if (!NAME.test(platformName)) fail("PLATFORM_INVALID_NAME", { name: platformName });

  mkdirSync(join(dir, BRICKS_DIR), { recursive: true });
  // .platform/lock (D16) exists only while a command runs, and is never committed.
  writeFileAtomic(join(dir, ".platform/.gitignore"), "# Written by plugbricks: the lock exists only while a command runs.\n/lock\n");
  const platform: Platform = {
    $schema: PLATFORM_SCHEMA_ID,
    name: platformName,
    router: { port: PLATFORM_DEFAULTS.routerPort },
    bricks: {},
  };
  writeFileAtomic(join(dir, LOCK_FILE), canonicalJson(emptyLock()));
  writeFileAtomic(join(dir, PLATFORM_FILE), canonicalJson(platform));
  return { name: platformName, created: [PLATFORM_FILE, LOCK_FILE, `${BRICKS_DIR}/`] };
}

/**
 * Reads and validates platform.json and platform.lock, and checks that they list the same bricks. With an environment
 * (D53; by default the one `withEnvironment` made active), platform.json is read with the overlay of
 * environments/<name>.json on top, and what comes out is validated as a whole.
 */
export function readProject(root: string, environment: string | undefined = activeEnvironment()): Project {
  const dir = resolve(root);
  const platform = readJson(join(dir, PLATFORM_FILE), PLATFORM_FILE);
  if (platform === undefined) fail("PLATFORM_NOT_INITIALIZED", { dir });
  const pIssues = schemaIssues(platformSchema.validate, platform, `${PLATFORM_FILE}#`);
  if (pIssues.length) fail("PLATFORM_FILE_INVALID", { file: PLATFORM_FILE }, pIssues);

  const lock = readJson(join(dir, LOCK_FILE), LOCK_FILE);
  if (lock === undefined) fail("LOCK_MISSING", { dir });
  const lIssues = schemaIssues(lockSchema.validate, lock, `${LOCK_FILE}#`);
  if (lIssues.length) fail("PLATFORM_FILE_INVALID", { file: LOCK_FILE }, lIssues);

  let p = platform as Platform;
  if (environment !== undefined) {
    const merged = applyEnvironment(dir, p, environment);
    const mIssues = schemaIssues(platformSchema.validate, merged, `${PLATFORM_FILE}#`);
    if (mIssues.length) fail("PLATFORM_FILE_INVALID", { file: `${PLATFORM_FILE} with environments/${environment}.json` }, mIssues);
    p = merged as Platform;
  }
  const l = lock as Lock;
  for (const b of Object.keys(p.bricks)) {
    if (!l.bricks[b]) fail("LOCK_OUT_OF_SYNC", { brick: b, detail: "it is in platform.json but not in platform.lock" });
  }
  for (const b of Object.keys(l.bricks)) {
    if (!p.bricks[b]) fail("LOCK_OUT_OF_SYNC", { brick: b, detail: "it is in platform.lock but not in platform.json" });
  }
  checkVolumeLists(l);
  checkWebPorts(p);
  const imageIssues = [
    ...checkImageSettings(p),
    ...checkNetworkSettings(p),
    ...checkObservabilitySettings(p),
    ...checkAdminSettings(p),
    ...checkSopsSettings(p),
    ...checkExternalOidc(p),
    ...checkRouterAccess(p),
    ...checkRouterNone(p),
    ...checkTrustSettings(p),
  ];
  if (imageIssues.length) throw new PlugbricksError(imageIssues);
  return { root: dir, platform: p, lock: l, ...(environment !== undefined ? { environment } : {}) };
}

/** First port tried for a web brick's pages; the next free one is taken (D17). */
export const FIRST_WEB_PORT = 8080;

/**
 * The ports a platform publishes on the host, each with who uses it: router.port, then each webPort in
 * brick-name order. A port already taken is reported with WEB_PORT_CONFLICT (D17), naming its first user.
 */
function hostPorts(platform: Platform): { used: Map<number, string>; conflicts: Issue[] } {
  // With a router of one's own (D67) plugbricks publishes none: the port of the router is no one's.
  const used = new Map<number, string>(
    platform.router?.kind === "none" ? [] : [[platform.router?.port ?? PLATFORM_DEFAULTS.routerPort, "router.port"]],
  );
  const conflicts: Issue[] = [];
  for (const [brick, b] of Object.entries(platform.bricks).sort(([a], [c]) => a.localeCompare(c))) {
    for (const [field, port, who] of [
      ["webPort", b.webPort, `the webPort of "${brick}"`],
      ["subgraphPort", b.subgraphPort, `the subgraphPort of "${brick}"`],
    ] as const) {
      if (port === undefined) continue;
      const other = used.get(port);
      if (other) {
        conflicts.push(issue("WEB_PORT_CONFLICT", `${PLATFORM_FILE}#/bricks/${brick}/${field}`, { port: String(port), brick, other }));
      } else {
        used.set(port, who);
      }
    }
  }
  return { used, conflicts };
}

/** Every command refuses a webPort that the router or another web brick already uses (D17). */
function checkWebPorts(platform: Platform): void {
  const { conflicts } = hostPorts(platform);
  if (conflicts.length) throw new PlugbricksError(conflicts);
}

/** The first port from FIRST_WEB_PORT that the platform does not publish yet. */
/** The first port from FIRST_SUBGRAPH_PORT (D67) that the platform does not publish yet. */
export function nextSubgraphPort(platform: Platform): number {
  const { used } = hostPorts(platform);
  let port = FIRST_SUBGRAPH_PORT;
  while (used.has(port)) port++;
  return port;
}

function nextWebPort(platform: Platform): number {
  const { used } = hostPorts(platform);
  let port = FIRST_WEB_PORT;
  while (used.has(port)) port++;
  return port;
}

const volumeKey = (r: VolumeRef) => `${r.brick}/${r.service}/${r.name}`;
const byKey = (a: VolumeRef, b: VolumeRef) => volumeKey(a).localeCompare(volumeKey(b));

/**
 * The two volume lists must never contradict each other or the installed bricks: a volume
 * pending deletion that is also retained, or that belongs to an installed brick, would let a
 * driver delete live data.
 */
function checkVolumeLists(lock: Lock): void {
  const retained = new Set(lock.retainedVolumes.map(volumeKey));
  for (const v of lock.pendingDeletion) {
    if (retained.has(volumeKey(v))) {
      fail("LOCK_INCONSISTENT", { volume: volumeKey(v), detail: "both in retainedVolumes and in pendingDeletion" });
    }
  }
  for (const [list, entries] of [
    ["retainedVolumes", lock.retainedVolumes],
    ["pendingDeletion", lock.pendingDeletion],
  ] as const) {
    for (const v of entries) {
      if (lock.bricks[v.brick]) {
        fail("LOCK_INCONSISTENT", { volume: volumeKey(v), detail: `in ${list} although brick "${v.brick}" is installed` });
      }
    }
  }
}

/**
 * Volumes a driver may delete when run with --prune-volumes: exactly lock.pendingDeletion.
 * Never derived from what is missing from the lock: a volume in neither list is kept.
 */
export function volumesToPrune(lock: Lock): VolumeRef[] {
  checkVolumeLists(lock);
  return [...lock.pendingDeletion].sort(byKey);
}

/**
 * Called by a driver after it deleted volumes with --prune-volumes: removes exactly those
 * entries from pendingDeletion. An entry that is not pending (any more) is ignored.
 */
export function confirmPruned(root: string, deleted: VolumeRef[]): void {
  if (!deleted.length) return;
  const project = readProject(root);
  const gone = new Set(deleted.map(volumeKey));
  project.lock.pendingDeletion = project.lock.pendingDeletion.filter((v) => !gone.has(volumeKey(v)));
  // Only the lock changes: platform.json stays what it is, so this works with an environment selected (up --env).
  if (project.environment !== undefined) writeFileAtomic(join(project.root, LOCK_FILE), canonicalJson(project.lock));
  else save(project);
}

/** The federation section exists only while at least one subgraph is installed. */
function setFederation(lock: Lock, federation: FederationLock | undefined): void {
  if (federation) lock.federation = federation;
  else delete lock.federation;
}

function save(project: Project): void {
  // platform.json is the same for every environment: what was read with an overlay must never be written back into it.
  if (project.environment !== undefined) fail("ENVIRONMENT_READ_ONLY", { name: project.environment });
  project.lock.retainedVolumes.sort(byKey);
  project.lock.pendingDeletion.sort(byKey);
  // Lock first: if the second write fails, readProject reports LOCK_OUT_OF_SYNC instead of silently drifting.
  writeFileAtomic(join(project.root, LOCK_FILE), canonicalJson(project.lock));
  writeFileAtomic(join(project.root, PLATFORM_FILE), canonicalJson(project.platform));
}

// ---------- federation ----------

/** Where the router will reach a brick's subgraph: the runtime name of its service, its port, the manifest's path. */
function subgraphUrl(brick: string, m: Manifest): string {
  // A subgraph that runs elsewhere is called at its own address (D33).
  if (m.subgraph!.url !== undefined) return m.subgraph!.url;
  const service = m.services.find((s) => s.name === m.subgraph!.service);
  // A gRPC service is reached at a target, host:port (D35).
  if (m.subgraph!.grpc) return `${brick}-${m.subgraph!.service}:${service?.port ?? 80}`;
  return `http://${brick}-${m.subgraph!.service}:${service?.port ?? 80}${m.subgraph!.path ?? "/graphql"}`;
}

/** The subgraph of a brick, or undefined when it has none. `dir` is where its files are, `file` how messages name them. */
function subgraphOf(brick: string, m: Manifest, dir: string, shown: (rel: string) => string): SubgraphInput | undefined {
  if (!m.subgraph) return undefined;
  return {
    brick,
    file: shown(m.subgraph.schema),
    sdl: readFileSync(join(dir, m.subgraph.schema), "utf8"),
    url: subgraphUrl(brick, m),
    extends: m.extends ?? [],
    ...(m.subgraph.grpc
      ? {
          grpc: {
            protoFile: shown(m.subgraph.grpc.proto),
            proto: readFileSync(join(dir, m.subgraph.grpc.proto), "utf8"),
            mappingFile: shown(m.subgraph.grpc.mapping),
            mapping: readFileSync(join(dir, m.subgraph.grpc.mapping), "utf8"),
          },
        }
      : {}),
  };
}

/**
 * The subgraphs of the installed bricks (read from their copies in .platform/bricks), without
 * `leaving`, plus `joining`. A copy that cannot be read is listed in `unreadable` and left out,
 * like in the runtime name check: "status" says which brick it is.
 */
function installedSubgraphs(
  project: Project,
  leaving?: string,
  joining?: SubgraphInput,
  /** true for the checks that must also see disabled bricks (removal, disabling). */
  includeDisabled = false,
): { inputs: SubgraphInput[]; manifests: Map<string, Manifest>; unreadable: Issue[] } {
  const inputs: SubgraphInput[] = [];
  const manifests = new Map<string, Manifest>();
  const unreadable: Issue[] = [];
  for (const brick of Object.keys(project.lock.bricks).sort()) {
    if (brick === leaving) continue;
    if (!includeDisabled && !isBrickEnabled(project.platform, brick)) continue;
    const dir = join(project.root, BRICKS_DIR, brick);
    try {
      const m = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")) as Manifest;
      const input = subgraphOf(brick, m, dir, (rel) => `${BRICKS_DIR}/${brick}/${rel}`);
      manifests.set(brick, m);
      if (input) inputs.push(input);
    } catch (e) {
      unreadable.push(issue("BRICK_UNREADABLE", "", { brick, detail: (e as Error).message }));
    }
  }
  if (joining) inputs.push(joining);
  return { inputs, manifests, unreadable };
}

/**
 * The schema that the clients of the router see (D60), composed from the installed copies of the bricks of the project at
 * `root`: what `plugbricks schema diff` compares. Undefined when no enabled brick serves a subgraph. Throws the refusals of
 * reading the project; returns those of an unreadable copy or of the composition.
 */
export function composedClientSchema(root: string): { ok: true; sdl?: string } | { ok: false; issues: Issue[] } {
  const project = readProject(root);
  const { inputs, unreadable } = installedSubgraphs(project);
  if (unreadable.length) return { ok: false, issues: unreadable };
  return clientSchemaOf(inputs);
}

/**
 * D44: the scopes the dependencies of each brick list must be asked by the schemas the platform would have. `inputs` are
 * those schemas and `manifests` the bricks that stay or join.
 */
function checkDependencyScopes(manifests: Map<string, Manifest>, inputs: SubgraphInput[]): void {
  const schemas = new Map(inputs.map((i) => [i.brick, i.sdl]));
  const issues = [...manifests].flatMap(
    ([brick, m]) =>
      dependencyScopes(brick, m.dependencies, (target) => (manifests.has(target) ? (schemas.get(target) ?? null) : undefined)).issues,
  );
  if (issues.length) throw new PlugbricksError(issues);
}

/**
 * Composes the subgraphs the platform would have; throws the refusals, returns what the lock records.
 * An unreadable installed copy only matters when there is a federation to get right: a subgraph is
 * joining, or the lock already records one (the broken brick may be one of its subgraphs).
 */
function checkFederation(
  project: Project,
  leaving?: string,
  joining?: SubgraphInput,
  /** The manifest of the brick that joins (or is refreshed), with or without a subgraph. */
  newcomer?: Manifest,
): FederationLock | undefined {
  const { inputs, manifests, unreadable } = installedSubgraphs(project, leaving, joining);
  if (unreadable.length && (joining || project.lock.federation)) throw new PlugbricksError(unreadable);
  const result = composeSubgraphs(inputs);
  if (!result.ok) throw new PlugbricksError(result.issues);
  if (newcomer) manifests.set(newcomer.name, newcomer);
  checkDependencyScopes(manifests, inputs);
  return result.federation;
}

/**
 * Writes .platform/bricks/<name> from the brick folder `from`, whose integrity is `integrity`: through a temp dir and a
 * rename, so that the copy is never half-written.
 */
function installCopy(root: string, from: string, name: string, integrity: string): void {
  const dest = join(root, BRICKS_DIR, name);
  const tmp = join(root, BRICKS_DIR, `.${name}.tmp-${process.pid}`);
  mkdirSync(join(root, BRICKS_DIR), { recursive: true });
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp);
  // The copy is exactly what was hashed: text files are written with LF (a CRLF shell script
  // would fail in a Linux container), binary files byte for byte. File modes are kept.
  for (const f of listBrickFiles(from, name)) {
    mkdirSync(dirname(join(tmp, f)), { recursive: true });
    const mode = statSync(join(from, f)).mode & 0o777;
    writeFileSync(join(tmp, f), normalizeLineEndings(readFileSync(join(from, f))), { mode });
    chmodSync(join(tmp, f), mode);
  }
  if (brickIntegrity(tmp, name) !== integrity) {
    rmSync(tmp, { recursive: true, force: true });
    fail("BRICK_MODIFIED", { brick: name });
  }
  // A leftover copy can only exist after a crash between copy and save: it is not in the lock, so replace it.
  rmSync(dest, { recursive: true, force: true });
  renameSync(tmp, dest);
}

// ---------- refreshing the contract of an installed brick (D37) ----------

export interface ContractRefresh {
  /** The contract files that differ between the brick's folder and the installed copy; none when nothing changed. */
  changed: string[];
  /** Replaces the installed copy and records it in the lock. Does nothing when nothing changed. */
  apply: () => void;
}

/**
 * What "dev" may take from the folder an installed brick came from (D37): its contract, the schema of its subgraph and,
 * for a gRPC one, the proto and the mapping. Any other difference, the manifest first, is refused: it changes what the
 * platform is made of, which "remove" then "add" does. Checks that the new contract still composes, and writes nothing
 * before apply.
 */
export function contractRefresh(root: string, brick: string): ContractRefresh {
  const project = readProject(root);
  const entry = project.lock.bricks[brick];
  if (!entry) fail("BRICK_NOT_INSTALLED", { name: brick });
  const copy = join(project.root, BRICKS_DIR, brick);
  // The copy is what the lock says, or nothing is built on it.
  if (!existsSync(copy) || brickIntegrity(copy, brick) !== entry.integrity) fail("BRICK_MODIFIED", { brick });
  if (entry.source.startsWith("oci://")) fail("DEV_BRICK_FROM_REGISTRY", { brick, source: entry.source });
  const from = resolve(project.root, entry.source.endsWith(".json") ? dirname(entry.source) : entry.source);
  if (!existsSync(join(from, "plugin.json"))) fail("BRICK_NOT_FOUND", { path: entry.source });
  const integrity = brickIntegrity(from, brick);
  if (integrity === entry.integrity) return { changed: [], apply: () => {} };

  const installed = readJson(join(copy, "plugin.json"), `${BRICKS_DIR}/${brick}/plugin.json`) as Manifest;
  const g = installed.subgraph;
  const contract = new Set((g ? [g.schema, ...(g.grpc ? [g.grpc.proto, g.grpc.mapping] : [])] : []).map((f) => path.posix.normalize(f)));
  const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? normalizeLineEndings(readFileSync(join(dir, f))) : undefined);
  const changed = [...new Set([...listBrickFiles(copy, brick), ...listBrickFiles(from, brick)])].sort().filter((f) => {
    const [a, b] = [read(copy, f), read(from, f)];
    return a === undefined || b === undefined || !a.equals(b);
  });
  const others = changed.filter((f) => !contract.has(f) || !existsSync(join(from, f)));
  if (others.length) fail("DEV_BRICK_CHANGED", { brick, files: others.join(", "), source: entry.source });

  const shown = (rel: string) => portableRelative(project.root, join(from, rel)) || rel;
  const federation = checkFederation(project, brick, subgraphOf(brick, installed, from, shown), installed);
  return {
    changed,
    apply: () => {
      installCopy(project.root, from, brick, integrity);
      project.lock.bricks[brick].integrity = integrity;
      setFederation(project.lock, federation);
      save(project);
    },
  };
}

// ---------- add ----------

/** images.onlyListedRegistries (D51): every image of the brick, once mirrored, is on a registry of platform.json. */
function checkBrickRegistries(project: Project, m: BrickManifest): void {
  const mirror = project.platform.images?.mirror;
  const images = [
    ...m.services.map((s) => ({ image: s.image, where: `the service ${s.name} of ${m.name}` })),
    ...Object.entries(m.provides ?? {}).flatMap(([cap, p]) => [
      ...(p.ready.image ? [{ image: p.ready.image, where: `the ready command of ${cap} of ${m.name}` }] : []),
      { image: p.provision.image, where: `the provision of ${cap} of ${m.name}` },
    ]),
  ].map((i) => ({ ...i, image: mirrored(i.image, mirror) }));
  const refused = unlistedImages(images, project.platform);
  if (refused.length) throw new PlugbricksError(refused);
}

/**
 * Builds the plan the platform would have with `name` added and keeps only its naming problems.
 * Installed copies that cannot be read are left out: "status" and "generate" report them.
 */
function checkRuntimeNames(project: Project, name: string, manifest: BrickManifest, entry: LockedBrick): void {
  const manifests = new Map<string, BrickManifest>();
  for (const b of Object.keys(project.lock.bricks)) {
    try {
      const raw = JSON.parse(readFileSync(join(project.root, BRICKS_DIR, b, "plugin.json"), "utf8"));
      if (validateManifest(raw).ok) manifests.set(b, raw as BrickManifest);
    } catch {
      // reported by status and generate
    }
  }
  manifests.set(name, manifest);
  // Leave out consumers whose provider could not be read: their requirements cannot be planned.
  // Repeated until stable: leaving out a provider can leave out one of its own consumers.
  for (let changed = true; changed;) {
    changed = false;
    for (const [b, m] of [...manifests]) {
      const requires = (b === name ? entry : project.lock.bricks[b]).requires;
      const unplannable = (cap: string) => {
        const r = requires[cap];
        return r?.optional ? false : !manifests.has(r?.provider ?? "");
      };
      if (Object.keys(m.requires ?? {}).some(unplannable)) {
        manifests.delete(b);
        changed = true;
      }
    }
  }
  if (!manifests.has(name)) return;
  // The plan must see the wiring the new brick adds: its capabilities resolve the optional requirements of
  // installed consumers (D19), and its webPort (or the one it will get) resolves ${web.origin} (D17, D18).
  // Without them buildPlan throws WEB_PORT_MISSING before the name checks, and the catch below swallows it.
  const capabilities = { ...project.lock.capabilities };
  for (const cap of Object.keys(manifest.provides ?? {})) capabilities[cap] = name;
  const webPorts: Record<string, number> = {};
  for (const [brick, b] of Object.entries(project.platform.bricks)) if (b.webPort !== undefined) webPorts[brick] = b.webPort;
  if (manifest.web) webPorts[name] = nextWebPort(project.platform);
  const lock: Lock = { ...project.lock, capabilities, bricks: { ...project.lock.bricks, [name]: entry } };
  try {
    buildPlan(project.platform.name, lock, manifests, () => [], undefined, undefined, webPorts);
  } catch (e) {
    if (!(e instanceof PlugbricksError)) throw e;
    const naming = e.issues.filter((i) => i.code === "RUNTIME_NAME_CONFLICT" || i.code === "RUNTIME_NAME_INVALID");
    if (naming.length) throw new PlugbricksError(naming);
  }
}

export interface AddResult {
  name: string;
  version: string;
  status: "added" | "unchanged";
  reattachedVolumes: VolumeRef[];
  /** Volumes of this brick that were pending deletion; adding the brick back cancels that. */
  cancelledDeletions: VolumeRef[];
  /** Declared dependencies (D21), except the optional ones, that are not installed; "add" prints one warning line per name. */
  missingDependencies: string[];
  /** A GraphQL API that requires oidc but declares no "authorization" block (D22): any valid token may call it. */
  openApi: boolean;
  /** An external subgraph called over http outside this machine and its private network (D33): "add" warns. */
  inClear?: string;
  /** What the brick's manifest tells the person to do next (D58): printed once, when the brick is added. */
  notice?: string;
}

/** Declared dependencies of `m` that no installed brick provides, sorted (the "add" warning, D21). */
function missingDeclaredDependencies(m: Manifest, lock: Lock): string[] {
  const needed = (m.dependencies ?? []).filter((d) => !d.optional).map((d) => d.plugin);
  return [...new Set(needed)].filter((dep) => !Object.hasOwn(lock.bricks, dep)).sort();
}

/**
 * Whether an argument of "add" is a brick name (D25) rather than a path: the brick name rule, so no separator, no dot
 * and nothing that could be a file. `postgres` is a name; `./postgres`, `bricks/postgres` and `plugin.json` are paths.
 */
export function isBrickName(arg: string): boolean {
  return NAME.test(arg);
}

/** Where "add" takes a brick from, for an argument that is a name (D25). */
export interface BrickByName {
  /** The brick's folder. */
  dir: string;
  /** Set when the brick comes from bricks/: its manifest must then carry this name. */
  byName?: string;
}

/**
 * Finds the brick an argument of "add" names (D25): bricks/<name> of the project, or the folder <name> where the
 * command was typed, as before bricks/ existed. Never picks one silently: when both hold a brick, BRICK_NAME_AMBIGUOUS
 * asks for a path; when neither does, BRICK_NOT_IN_FOLDER says what bricks/ holds.
 */
export function brickByName(root: string, name: string, cwd: string = root): BrickByName {
  const project = resolve(root);
  const inFolder = join(project, BRICK_FOLDER, name);
  const here = join(resolve(cwd), name);
  const isBrick = (dir: string) => existsSync(join(dir, "plugin.json"));
  if (isBrick(inFolder) && isBrick(here) && inFolder !== here) {
    fail("BRICK_NAME_AMBIGUOUS", { name, folder: `${BRICK_FOLDER}/` });
  }
  if (isBrick(inFolder)) return { dir: inFolder, byName: name };
  if (isBrick(here)) return { dir: here };
  const folder = join(project, BRICK_FOLDER);
  const names = existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .filter((e) => e.isDirectory() && isBrick(join(folder, e.name)))
        .map((e) => e.name)
        .sort()
    : [];
  const detail = !existsSync(folder)
    ? `the project has no ${BRICK_FOLDER}/ folder, and there is no brick folder "${name}" here`
    : names.length
      ? `${BRICK_FOLDER}/ holds ${names.join(", ")}`
      : `${BRICK_FOLDER}/ holds no brick`;
  fail("BRICK_NOT_IN_FOLDER", { name, folder: `${BRICK_FOLDER}/`, detail });
}

/**
 * Reads the brick folder (or plugin.json) at `brickPath` for `add` and `upgrade`: it must be there, its manifest must be valid, the
 * files it refers to must exist, and when it was asked for by name the folder must hold the brick of that name.
 */
function loadBrick(
  project: Project,
  brickPath: string,
  byName?: string,
): { raw: unknown; m: Manifest; brickDir: string; shown: string; integrity: string } {
  const target = resolve(project.root, brickPath);
  const manifestFile = target.endsWith(".json") ? target : join(target, "plugin.json");
  const shown = portableRelative(project.root, manifestFile) || manifestFile.split(path.sep).join("/");
  return checkBrick(manifestFile, shown, byName);
}

/**
 * A brick's folder read and checked as `add` reads it, outside any platform: what `brick push` sends (D62). `shown` is how
 * its plugin.json is named in a message.
 */
export function readBrickFolder(
  dir: string,
  shown = join(dir, "plugin.json"),
): { raw: unknown; m: Manifest; brickDir: string; shown: string; integrity: string } {
  return checkBrick(join(dir, "plugin.json"), shown);
}

function checkBrick(
  manifestFile: string,
  shown: string,
  byName?: string,
): { raw: unknown; m: Manifest; brickDir: string; shown: string; integrity: string } {
  const brickDir = dirname(manifestFile);
  if (!existsSync(manifestFile) || !statSync(manifestFile).isFile()) fail("BRICK_NOT_FOUND", { path: shown });

  const raw = readJson(manifestFile, shown);
  const v = validateManifest(raw);
  if (!v.ok)
    fail(
      "MANIFEST_INVALID",
      { path: shown },
      v.issues.map((i) => ({ ...i, path: `${shown}#${i.path}` })),
    );
  const m = raw as Manifest;
  // Asked for by name, the folder must hold the brick of that name: otherwise "add postgres" would install another
  // name, and "remove postgres" would then fail.
  if (byName !== undefined && m.name !== byName) {
    fail("BRICK_NAME_MISMATCH", { name: byName, path: shown, actual: m.name });
  }
  checkReferencedFiles(brickDir, m);
  return { raw, m, brickDir, shown, integrity: brickIntegrity(brickDir, m.name) };
}

/** The lock entry of a brick: what it provides and requires (wired to the providers `capabilities` names), its volumes. */
function lockedEntry(m: Manifest, source: string, integrity: string, capabilities: Record<string, string>): LockedBrick {
  return {
    version: m.version,
    source,
    ...(m.tags?.length ? { tags: [...m.tags].sort() } : {}),
    integrity,
    provides: Object.keys(m.provides ?? {}).sort(),
    requires: Object.fromEntries(
      Object.entries(m.requires ?? {}).map(([cap, r]): [string, LockedRequirement] => [
        cap,
        {
          ...(r.optional ? { optional: true as const } : { provider: capabilities[cap] }),
          wait: r.wait ?? MANIFEST_DEFAULTS.wait,
          timeoutSeconds: r.timeoutSeconds ?? MANIFEST_DEFAULTS.timeoutSeconds,
        },
      ]),
    ),
    volumes: m.services.flatMap((s) =>
      (s.volumes ?? []).map((vol) => ({ service: s.name, name: vol.name, retention: vol.retention ?? MANIFEST_DEFAULTS.retention })),
    ),
  };
}

/**
 * Validates a brick, checks it against the installed ones, copies it to .platform/bricks/<name>
 * and records it. Adding the same brick again changes nothing.
 * `brickPath` is a brick directory or its plugin.json, absolute or relative to `root`. With `byName` (D25), the brick
 * was asked for by that name, and its manifest must carry it (BRICK_NAME_MISMATCH).
 */
export function addBrick(root: string, brickPath: string, options: { byName?: string; source?: string } = {}): AddResult {
  const project = readProject(root);
  const { raw, m, brickDir, integrity } = loadBrick(project, brickPath, options.byName);

  const { lock, platform } = project;
  const missingDependencies = missingDeclaredDependencies(m, lock);
  const openApi = m.subgraph !== undefined && Object.hasOwn(m.requires ?? {}, "oidc") && m.authorization === undefined;
  const inClear = m.subgraph?.url !== undefined && externalInClear(m.subgraph.url) ? m.subgraph.url : undefined;
  const installed = lock.bricks[m.name];
  if (installed) {
    if (installed.integrity === integrity) {
      return {
        name: m.name,
        version: m.version,
        status: "unchanged",
        reattachedVolumes: [],
        cancelledDeletions: [],
        missingDependencies,
        openApi,
        ...(inClear ? { inClear } : {}),
      };
    }
    fail("BRICK_NAME_CONFLICT", { name: m.name, source: installed.source });
  }

  const conflicts = Object.keys(m.provides ?? {})
    .filter((cap) => lock.capabilities[cap])
    .map((cap) =>
      issue("CAPABILITY_ALREADY_PROVIDED", `/provides/${cap}`, { brick: m.name, capability: cap, provider: lock.capabilities[cap] }),
    );
  if (conflicts.length) throw new PlugbricksError(conflicts);

  // A brick of a registry (D62) is recorded by its reference and digest; a folder, by its path.
  const source = options.source ?? brickSource(project.root, brickDir, m.name);

  // An optional requirement (D19) needs no provider now: the plan wires it once there is one.
  const mandatory = Object.keys(m.requires ?? {}).filter((cap) => !m.requires![cap].optional);
  const missing = mandatory
    .filter((cap) => !lock.capabilities[cap])
    .map((cap) => issue("REQUIRED_CAPABILITY_MISSING", `/requires/${cap}`, { brick: m.name, capability: cap }));
  if (missing.length) throw new PlugbricksError(missing);

  // A disabled provider is still installed, but its capability is not deployed: refuse rather than
  // add a consumer that could never start. Enabling the provider is one command away.
  const disabledProviders = mandatory
    .filter((cap) => !isBrickEnabled(platform, lock.capabilities[cap]))
    .map((cap) => issue("PROVIDER_DISABLED", `/requires/${cap}`, { capability: cap, provider: lock.capabilities[cap] }));
  if (disabledProviders.length) throw new PlugbricksError(disabledProviders);

  const entry = lockedEntry(m, source, integrity, lock.capabilities);
  // Runtime names (services, tasks, volumes, secrets) must stay unique with the installed bricks,
  // or "generate" could never succeed. Checked on the plan the platform would have after this add.
  checkRuntimeNames(project, m.name, raw as BrickManifest, entry);
  // A company that pulls from its own registries only refuses an image that none of them serves (D51).
  checkBrickRegistries(project, raw as BrickManifest);
  // The subgraphs must compose with the installed ones, and what `extends` promises must exist.
  const federation = checkFederation(
    project,
    undefined,
    subgraphOf(m.name, m, brickDir, (rel) => portableRelative(project.root, join(brickDir, rel)) || rel),
    m,
  );

  installCopy(project.root, brickDir, m.name, integrity);

  lock.bricks[m.name] = entry;
  for (const cap of Object.keys(m.provides ?? {})) lock.capabilities[cap] = m.name;
  const reattachedVolumes = lock.retainedVolumes.filter((r) => r.brick === m.name);
  lock.retainedVolumes = lock.retainedVolumes.filter((r) => r.brick !== m.name);
  const cancelledDeletions = lock.pendingDeletion.filter((r) => r.brick === m.name);
  lock.pendingDeletion = lock.pendingDeletion.filter((r) => r.brick !== m.name);
  platform.bricks[m.name] = { source, ...(m.web ? { webPort: nextWebPort(platform) } : {}) };
  // With a router of one's own (D67) the subgraph its service serves is published: its port is written, like a webPort.
  if (platform.router?.kind === "none" && m.subgraph?.service !== undefined && m.subgraph.url === undefined && !m.subgraph.grpc) {
    platform.bricks[m.name].subgraphPort = nextSubgraphPort(platform);
  }
  setFederation(lock, federation);
  save(project);
  return {
    name: m.name,
    version: m.version,
    status: "added",
    reattachedVolumes,
    cancelledDeletions,
    missingDependencies,
    openApi,
    ...(inClear ? { inClear } : {}),
    ...(m.notice ? { notice: m.notice } : {}),
  };
}

// ---------- remove ----------

export interface RemoveResult {
  name: string;
  retainedVolumes: VolumeRef[];
  /** Added to lock.pendingDeletion. Nothing is deleted here; a driver deletes them only with --prune-volumes. */
  pendingDeletion: VolumeRef[];
}

/** Uninstalls a brick unless another brick still requires a capability it provides. */
/**
 * The installed bricks that list `name` in their manifest's `dependencies` (D21). `enabledOnly` keeps the ones that
 * are enabled: `disable` uses it (a disabled brick does not run), while `remove` keeps disabled dependers too (they
 * would break when enabled again). An optional dependency does not count: its brick works without it. A copy that
 * cannot be read is left out; "status" reports it.
 */
function declaredDependents(project: Project, name: string, enabledOnly = false): string[] {
  const found: string[] = [];
  for (const other of Object.keys(project.lock.bricks).sort()) {
    if (other === name) continue;
    if (enabledOnly && !isBrickEnabled(project.platform, other)) continue;
    try {
      const m = JSON.parse(readFileSync(join(project.root, BRICKS_DIR, other, "plugin.json"), "utf8")) as Manifest;
      if ((m.dependencies ?? []).some((d) => d.plugin === name && !d.optional)) found.push(`"${other}"`);
    } catch {
      // Unreadable or missing: reported by status, and it cannot be told what it declares.
    }
  }
  return found;
}

// ---------- upgrade ----------

/** Semver precedence (https://semver.org): the numbers, then a version with no pre-release over one with, then the identifiers. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.split("+")[0].split(/-(.*)/s);
    return { nums: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    if (!pn && p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

export interface UpgradeResult {
  name: string;
  from: string;
  to: string;
  /** `unchanged`: the folder holds what is installed. */
  status: "upgraded" | "unchanged";
  /** Nothing was written: --dry-run. */
  dryRun: boolean;
  /** What the change does to the clients of the router. */
  schema: { breaking: number; dangerous: number; safe: number; changes: SchemaChange[]; note?: string };
  /** Capabilities the new version provides and the installed one did not. */
  providesAdded: string[];
  /** Volumes the new version adds (the others stay as they are, with their data). */
  volumesAdded: string[];
}

/**
 * `plugbricks upgrade <brick> [<path or name>]` (D60): replaces an installed brick by a new version in one step. The version must
 * grow; no capability that another brick requires may go, and no volume (its data would be left behind: `remove` keeps it, and
 * `add` puts it back); the new subgraphs must compose; and what the change does to the clients of the router is compared, a break
 * refused unless `allowBreaking`. Volumes, secrets and the port of its pages are the brick's own and stay: they are named after it.
 * Nothing runs: `up` applies it. With `dryRun` everything is checked and nothing is written.
 */
export function upgradeBrick(
  root: string,
  name: string,
  brickPath: string,
  options: { allowBreaking?: boolean; dryRun?: boolean; source?: string } = {},
): UpgradeResult {
  const project = readProject(root);
  const { lock, platform } = project;
  const installed = installedBrick(lock, name);
  if (!installed) fail("BRICK_NOT_INSTALLED", { name });
  const { raw, m, brickDir, integrity } = loadBrick(project, brickPath, name);
  const result = (status: UpgradeResult["status"], extra: Partial<UpgradeResult> = {}): UpgradeResult => ({
    name,
    from: installed.version,
    to: m.version,
    status,
    dryRun: options.dryRun === true,
    schema: { breaking: 0, dangerous: 0, safe: 0, changes: [] },
    providesAdded: [],
    volumesAdded: [],
    ...extra,
  });
  if (installed.integrity === integrity) return result("unchanged");
  if (compareVersions(m.version, installed.version) <= 0) {
    fail("UPGRADE_VERSION_NOT_NEWER", { name, installed: installed.version, version: m.version });
  }

  const provides = Object.keys(m.provides ?? {});
  const refusals: Issue[] = [];
  for (const cap of installed.provides.filter((c) => !provides.includes(c))) {
    const consumers = Object.entries(lock.bricks)
      .filter(([b, lb]) => b !== name && lb.requires[cap] !== undefined && !lb.requires[cap].optional)
      .map(([b]) => b);
    if (consumers.length)
      refusals.push(
        issue("UPGRADE_CAPABILITY_DROPPED", `/provides/${cap}`, { brick: name, capability: cap, consumers: consumers.join(", ") }),
      );
  }
  for (const cap of provides.filter((c) => !installed.provides.includes(c) && lock.capabilities[c] !== undefined)) {
    refusals.push(
      issue("CAPABILITY_ALREADY_PROVIDED", `/provides/${cap}`, { brick: name, capability: cap, provider: lock.capabilities[cap] }),
    );
  }
  for (const cap of Object.keys(m.requires ?? {}).filter((c) => !m.requires![c].optional)) {
    const provider = lock.capabilities[cap];
    if (provider === undefined || provider === name) {
      refusals.push(issue("REQUIRED_CAPABILITY_MISSING", `/requires/${cap}`, { brick: name, capability: cap }));
    } else if (!isBrickEnabled(platform, provider)) {
      refusals.push(issue("PROVIDER_DISABLED", `/requires/${cap}`, { capability: cap, provider }));
    }
  }
  const entry = lockedEntry(m, options.source ?? brickSource(project.root, brickDir, name), integrity, lock.capabilities);
  const kept = new Set(entry.volumes.map((v) => `${v.service}/${v.name}`));
  for (const v of installed.volumes.filter((v) => !kept.has(`${v.service}/${v.name}`))) {
    refusals.push(
      issue("UPGRADE_VOLUME_DROPPED", `/services/${v.service}/volumes/${v.name}`, { brick: name, volume: `${v.service}/${v.name}` }),
    );
  }
  if (refusals.length) throw new PlugbricksError(refusals);

  checkRuntimeNames(project, name, raw as BrickManifest, entry);
  checkBrickRegistries(project, raw as BrickManifest);
  const joining = subgraphOf(name, m, brickDir, (rel) => portableRelative(project.root, join(brickDir, rel)) || rel);
  // The subgraphs must compose with the new one in place of the old.
  const federation = checkFederation(project, name, joining, m);

  const before = clientSchemaOf(installedSubgraphs(project).inputs);
  const after = clientSchemaOf(installedSubgraphs(project, name, joining).inputs);
  const diff = before.ok && after.ok ? diffClientSchemas(before.sdl, after.sdl) : { changes: [], breaking: 0, dangerous: 0, safe: 0 };
  if (diff.breaking > 0 && !options.allowBreaking) {
    const first = diff.changes.filter((c) => c.criticality === "breaking").map((c) => c.message);
    fail("UPGRADE_BREAKING", {
      brick: name,
      count: String(diff.breaking),
      changes: `${first.slice(0, 3).join("; ")}${first.length > 3 ? "; ..." : ""}`,
    });
  }
  const done = result("upgraded", {
    schema: {
      breaking: diff.breaking,
      dangerous: diff.dangerous,
      safe: diff.safe,
      changes: diff.changes,
      ...("note" in diff && diff.note ? { note: diff.note } : {}),
    },
    providesAdded: provides.filter((c) => !installed.provides.includes(c)).sort(),
    volumesAdded: entry.volumes
      .filter((v) => !installed.volumes.some((o) => o.service === v.service && o.name === v.name))
      .map((v) => `${v.service}/${v.name}`),
  });
  if (options.dryRun) return done;

  installCopy(project.root, brickDir, name, integrity);
  lock.bricks[name] = entry;
  for (const cap of installed.provides) delete lock.capabilities[cap];
  for (const cap of provides) lock.capabilities[cap] = name;
  const was = platform.bricks[name];
  const next = { ...was, source: entry.source };
  if (m.web) next.webPort = was.webPort ?? nextWebPort(platform);
  else delete next.webPort;
  // With a router of one's own (D67) the subgraph its service serves is published: a port, kept if it had one.
  if (platform.router?.kind === "none" && m.subgraph?.service !== undefined && m.subgraph.url === undefined && !m.subgraph.grpc) {
    next.subgraphPort = was.subgraphPort ?? nextSubgraphPort(platform);
  } else delete next.subgraphPort;
  platform.bricks[name] = next;
  setFederation(lock, federation);
  save(project);
  return done;
}

/**
 * Why `remove <name>` would be refused because of other installed bricks, before composition: the
 * capabilities they still require (CAPABILITY_IN_USE), else the entities they still extend
 * (EXTENDS_IN_USE), else the plugins they declare as dependencies (DEPENDENCY_IN_USE, D21). Empty when nothing
 * depends on it. The admin shows the same list before a removal.
 */
export function removeRefusals(project: Project, name: string): Issue[] {
  const brick = installedBrick(project.lock, name);
  if (!brick) return [];
  const inUse = brick.provides.flatMap((cap) => {
    const consumers = Object.entries(project.lock.bricks)
      .filter(([other, b]) => other !== name && b.requires[cap] && !b.requires[cap].optional)
      .map(([other]) => `"${other}"`)
      .sort();
    return consumers.length ? [issue("CAPABILITY_IN_USE", "", { brick: name, capability: cap, consumers: consumers.join(", ") })] : [];
  });
  if (inUse.length) return inUse;

  // Entities of this brick that an installed brick extends (disabled ones included: they would break
  // when re-enabled).
  const { manifests } = installedSubgraphs(project, name, undefined, true);
  const extenders = [...manifests]
    .filter(([, other]) => (other.extends ?? []).some((e) => e.plugin === name))
    .map(([other]) => `"${other}"`);
  if (extenders.length) return [issue("EXTENDS_IN_USE", "", { brick: name, consumers: extenders.join(", ") })];

  const dependents = declaredDependents(project, name);
  return dependents.length ? [issue("DEPENDENCY_IN_USE", "", { brick: name, consumers: dependents.join(", "), action: "remove" })] : [];
}

export function removeBrick(root: string, name: string): RemoveResult {
  const project = readProject(root);
  const { lock, platform } = project;
  const brick = installedBrick(lock, name);
  if (!brick) fail("BRICK_NOT_INSTALLED", { name });

  const refusals = removeRefusals(project, name);
  if (refusals.length) throw new PlugbricksError(refusals);
  // Then composition of what stays.
  const federation = checkFederation(project, name);

  const ref = (v: LockedBrick["volumes"][number]): VolumeRef => ({ brick: name, service: v.service, name: v.name });
  const retainedVolumes = brick.volumes.filter((v) => v.retention === "retain").map(ref);
  const pendingDeletion = brick.volumes.filter((v) => v.retention === "delete").map(ref);

  delete lock.bricks[name];
  for (const cap of brick.provides) delete lock.capabilities[cap];
  const add = (list: VolumeRef[], entries: VolumeRef[]) => {
    const known = new Set(list.map(volumeKey));
    list.push(...entries.filter((r) => !known.has(volumeKey(r))));
  };
  add(lock.retainedVolumes, retainedVolumes);
  add(lock.pendingDeletion, pendingDeletion);
  delete platform.bricks[name];
  setFederation(lock, federation);
  save(project);

  const copy = join(project.root, BRICKS_DIR, name);
  if (resolve(copy).startsWith(resolve(project.root, BRICKS_DIR) + sep)) rmSync(copy, { recursive: true, force: true });
  return { name, retainedVolumes, pendingDeletion };
}

// ---------- status ----------

/** The address of a brick's external subgraph (D33), from its copy; undefined for any other brick, or an unreadable copy. */
export function externalUrlOf(brickDir: string): string | undefined {
  try {
    const m = JSON.parse(readFileSync(join(brickDir, "plugin.json"), "utf8")) as { subgraph?: { url?: unknown } };
    return typeof m.subgraph?.url === "string" ? m.subgraph.url : undefined;
  } catch {
    return undefined;
  }
}

export interface StatusResult {
  name: string;
  /** Present when platform.json was read with an environment (D53). */
  environment?: string;
  /** webPort: where a web brick's pages are published (D17), from platform.json. */
  /** external: the address of a subgraph that runs elsewhere (D33), read from the brick's copy. */
  bricks: (LockedBrick & {
    name: string;
    enabled: boolean;
    webPort?: number;
    subgraphPort?: number;
    external?: string;
    servedElsewhere?: true;
  })[];
  capabilities: Record<string, string>;
  retainedVolumes: VolumeRef[];
  pendingDeletion: VolumeRef[];
  /** Present when at least one subgraph is installed. The composer version is informational. */
  federation?: { subgraphs: string[]; composer: string; lockedComposer?: string; schemaSha256: string };
  /** Present with the federation: how the router is published, and how clients reach it (D56) when platform.json says so. */
  router?: {
    port: number;
    image: string;
    address?: string;
    tls?: true;
    gateway?: { name: string; namespace?: string; hostname: string };
    ingress?: { hostname: string; className?: string };
  };
  /** Empty when everything matches the lock. */
  problems: Issue[];
}

/**
 * Enables or disables an installed brick. A disabled brick stays installed (its volumes and secrets
 * are kept) but generate and up no longer render it; enabling renders it again. Refused when it would
 * break an enabled consumer: disabling a capability still required, or enabling a consumer whose
 * provider is disabled. The federated schema is recomposed either way.
 */
export function setBrickEnabled(
  root: string,
  name: string,
  enabled: boolean,
): { name: string; enabled: boolean; disabledDependencies: string[] } {
  const project = readProject(root);
  const { lock, platform } = project;
  const brick = installedBrick(lock, name);
  if (!brick) fail("BRICK_NOT_INSTALLED", { name });
  const entry = Object.hasOwn(platform.bricks, name) ? platform.bricks[name] : undefined;
  if (!entry) fail("BRICK_NOT_INSTALLED", { name });
  if (enabled === isBrickEnabled(platform, name)) return { name, enabled, disabledDependencies: [] };

  if (!enabled) {
    const inUse = brick.provides.flatMap((cap) => {
      const consumers = Object.entries(lock.bricks)
        .filter(
          ([other, b]) => other !== name && isBrickEnabled(platform, other) && b.requires[cap] !== undefined && !b.requires[cap].optional,
        )
        .map(([other]) => `"${other}"`)
        .sort();
      return consumers.length ? [issue("CAPABILITY_IN_USE", "", { brick: name, capability: cap, consumers: consumers.join(", ") })] : [];
    });
    if (inUse.length) throw new PlugbricksError(inUse);
    // An enabled brick extending one of its entities would lose its owner.
    const { manifests } = installedSubgraphs(project, undefined, undefined, true);
    const extenders = [...manifests]
      .filter(([other, m]) => other !== name && isBrickEnabled(platform, other) && (m.extends ?? []).some((e) => e.plugin === name))
      .map(([other]) => `"${other}"`)
      .sort();
    if (extenders.length) throw new PlugbricksError([issue("EXTENDS_IN_USE", "", { brick: name, consumers: extenders.join(", ") })]);
    // A declared dependency (D21): only an enabled brick can run, so only it blocks a disable. remove keeps the
    // stricter rule (disabled dependers included).
    const dependents = declaredDependents(project, name, true);
    if (dependents.length)
      throw new PlugbricksError([issue("DEPENDENCY_IN_USE", "", { brick: name, consumers: dependents.join(", "), action: "disable" })]);
  } else {
    const blocked = Object.entries(brick.requires).flatMap(([cap, r]) =>
      r.optional || isBrickEnabled(platform, r.provider) ? [] : [issue("PROVIDER_DISABLED", "", { capability: cap, provider: r.provider })],
    );
    if (blocked.length) throw new PlugbricksError(blocked);
  }

  if (enabled) delete entry.enabled;
  else entry.enabled = false;
  setFederation(lock, checkFederation(project));
  save(project);
  return { name, enabled, disabledDependencies: enabled ? disabledDeclaredDependencies(project, name) : [] };
}

/**
 * The declared dependencies (D21) of `name`, except the optional ones, that are installed but disabled, sorted: "enable"
 * warns about them, as "add" does about the ones that are not installed. It does not refuse, so the bricks can be enabled
 * in any order. A copy that cannot be read says nothing; "status" reports it.
 */
function disabledDeclaredDependencies(project: Project, name: string): string[] {
  try {
    const m = JSON.parse(readFileSync(join(project.root, BRICKS_DIR, name, "plugin.json"), "utf8")) as Manifest;
    const needed = (m.dependencies ?? []).filter((d) => !d.optional).map((d) => d.plugin);
    return [...new Set(needed)].filter((dep) => Object.hasOwn(project.lock.bricks, dep) && !isBrickEnabled(project.platform, dep)).sort();
  } catch {
    return [];
  }
}

export function platformStatus(root: string): StatusResult {
  const { root: dir, platform, lock, environment } = readProject(root);
  const problems: Issue[] = [];
  const bricks = Object.keys(lock.bricks)
    .sort()
    .map((name) => {
      const copy = join(dir, BRICKS_DIR, name);
      // One broken brick is reported for that brick; the others are still checked.
      try {
        if (!existsSync(join(copy, "plugin.json"))) problems.push(issue("BRICK_MISSING", "", { brick: name }));
        else if (brickIntegrity(copy, name) !== lock.bricks[name].integrity) problems.push(issue("BRICK_MODIFIED", "", { brick: name }));
      } catch (e) {
        // Our own refusals keep their code; anything else (EACCES, ENOTDIR, …) is reported as
        // BRICK_UNREADABLE for this brick. Either way the next brick is still checked.
        if (e instanceof PlugbricksError) problems.push(...e.issues);
        else problems.push(issue("BRICK_UNREADABLE", "", { brick: name, detail: (e as Error).message }));
      }
      const webPort = Object.hasOwn(platform.bricks, name) ? platform.bricks[name].webPort : undefined;
      const subgraphPort = Object.hasOwn(platform.bricks, name) ? platform.bricks[name].subgraphPort : undefined;
      const external = externalUrlOf(join(dir, BRICKS_DIR, name));
      return {
        name,
        enabled: isBrickEnabled(platform, name),
        ...lock.bricks[name],
        ...(webPort !== undefined ? { webPort } : {}),
        ...(subgraphPort !== undefined && platform.router?.kind === "none" ? { subgraphPort } : {}),
        ...(external !== undefined ? { external } : {}),
        // D55: its capabilities are served by a system of the company's.
        ...(isBrickExternal(platform, name) ? { servedElsewhere: true as const } : {}),
      };
    });
  const federation = federationStatus({ root: dir, platform, lock }, problems);
  return {
    name: platform.name,
    ...(environment !== undefined ? { environment } : {}),
    bricks,
    capabilities: lock.capabilities,
    retainedVolumes: lock.retainedVolumes,
    pendingDeletion: lock.pendingDeletion,
    ...(federation
      ? {
          federation,
          router: {
            port: platform.router?.port ?? PLATFORM_DEFAULTS.routerPort,
            image: routerImage(platform),
            ...(platform.router?.address !== undefined ? { address: platform.router.address } : {}),
            ...(platform.router?.tls ? { tls: true as const } : {}),
            ...(platform.router?.gateway
              ? {
                  gateway: {
                    name: platform.router.gateway.name,
                    ...(platform.router.gateway.namespace !== undefined ? { namespace: platform.router.gateway.namespace } : {}),
                    hostname: platform.router.gateway.hostname,
                  },
                }
              : {}),
            ...(platform.router?.ingress
              ? {
                  ingress: {
                    hostname: platform.router.ingress.hostname,
                    ...(platform.router.ingress.className !== undefined ? { className: platform.router.ingress.className } : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    problems,
  };
}

/**
 * Composes again and compares the schema hash with the lock. Only a different hash is a problem:
 * a different composer version that produces the same schema is reported, not refused. A broken
 * brick is already reported above, so composition is skipped when its copy cannot be read.
 */
function federationStatus(project: Project, problems: Issue[]): StatusResult["federation"] {
  const locked = project.lock.federation;
  const { inputs, unreadable } = installedSubgraphs(project);
  if (unreadable.length) return undefined;
  const result = composeSubgraphs(inputs);
  if (!result.ok) {
    problems.push(...result.issues);
    return undefined;
  }
  const actual = result.federation;
  if (actual?.schemaSha256 !== locked?.schemaSha256) {
    problems.push(issue("FEDERATION_CHANGED", "", { actual: actual?.schemaSha256 ?? "none", locked: locked?.schemaSha256 ?? "none" }));
  }
  if (!actual) return undefined;
  return {
    subgraphs: actual.subgraphs,
    composer: `${actual.composer.name} ${composerVersion()}`,
    ...(locked && locked.composer.version !== actual.composer.version
      ? { lockedComposer: `${locked.composer.name} ${locked.composer.version}` }
      : {}),
    schemaSha256: actual.schemaSha256,
  };
}
