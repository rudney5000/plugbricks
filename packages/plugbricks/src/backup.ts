// `plugbricks backup` and `plugbricks restore` (D59, stage 1). A provider says how a consumer's data is saved and put back
// (`provides.<cap>.backup` and `restore` in its manifest): a command run in its running service, which writes the backup on
// its standard output, or reads it on its standard input. Each command is run once per consumer, on Docker Compose with
// `docker exec` and on Kubernetes with `kubectl exec`; the bytes go to a file, never through memory. A backup is a dated
// folder with one file per consumer and capability and a backup.json that holds the sha256 of each one, in a folder of the
// machine restricted to the current user, like .secrets/. Restoring stops the consumer's services first, so that nothing
// writes meanwhile, and starts them again whatever happens.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decryptFile, encryptFile, generateIdentity, identitiesOf } from "./age.js";
import { composeContainer } from "./attach.js";
import { SERVICE_LABEL } from "./drivers/k8s.js";
import { issue } from "./issues.js";
import { planProject, type Plan, type PlanRequirement } from "./plan.js";
import { writeFileAtomic } from "./fsutil.js";
import { nodeProgram } from "./standalone.js";
import { PlugbricksError, readProject } from "./platform.js";
import {
  defaultExec,
  failed,
  k8sPlacement,
  k8sTargetFlags,
  kubectl,
  kubectlBase,
  requireKubectl,
  waitForRollout,
  type ExecResult,
  type Runtime,
  type RuntimeDeps,
} from "./runtime.js";
import { endpointProblem, S3_KEY_SECRETS, type S3Keys, type S3Listing, type S3Location, type S3Request } from "./s3.js";
import { isRestrictedToCurrentUser, readSecrets, restrictToCurrentUser, SECRETS_DIR, SECRETS_FILE } from "./secrets.js";

/** Where backups go when neither --to nor backup.folder of platform.json says. */
export const DEFAULT_BACKUP_FOLDER = ".backups";
/** The description of a backup, in its folder. */
export const BACKUP_FILE = "backup.json";
/** How long the services of a consumer are given to stop before a restore (Kubernetes). */
const STOP_TIMEOUT_SECONDS = 120;

export interface BackupEntry {
  /** "age" when the file is encrypted for the recipients of backup.json (D59, stage 2). */
  encrypted?: "age";
  consumer: string;
  capability: string;
  provider: string;
  /** The provider's version when the backup was made: what wrote it. */
  providerVersion: string;
  file: string;
  bytes: number;
  sha256: string;
}

export interface BackupDescription {
  format: 1;
  platform: string;
  createdAt: string;
  runtime: Runtime;
  /** The age recipients the files are encrypted for; absent when they are not. */
  recipients?: string[];
  entries: BackupEntry[];
}

export interface BackupResult {
  /** The backup's folder, as the user would type it: relative to the project when it is inside; s3://… in a bucket. */
  folder: string;
  entries: BackupEntry[];
  /** The older backups deleted by --keep or backup.keep, by folder name. */
  removed: string[];
}

export interface RestoreResult {
  consumer: string;
  restored: { capability: string; provider: string }[];
  /** The services stopped during the restore and started again. */
  restarted: string[];
}

function planFor(root: string, runtime: Runtime, deps: RuntimeDeps): { plan: Plan; target: string[]; versions: Record<string, string> } {
  const target = runtime === "k8s" ? k8sTargetFlags(deps.k8s) : [];
  const project = readProject(root);
  const plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, deps.k8s) : {});
  const versions = Object.fromEntries(Object.entries(project.lock.bricks).map(([name, b]) => [name, b.version]));
  return { plan, target, versions };
}

/**
 * `plugbricks backup-key <file>`: a new age key, written as age-keygen writes one, into a file that did not exist and that
 * only its owner reads. The public key goes into backup.recipients; the file is what `restore --identity` reads.
 */
export function writeBackupKey(file: string, now: () => Date = () => new Date()): { file: string; recipient: string } {
  const k = generateIdentity();
  const text = `# created: ${now()
    .toISOString()
    .replace(/\.\d+Z$/, "Z")}\n# public key: ${k.recipient}\n${k.identity}\n`;
  try {
    // "wx": never over a key that exists, which may be the only one that opens older backups.
    writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new PlugbricksError([
      code === "EEXIST" ? issue("BACKUP_KEY_EXISTS", "", { file }) : issue("BACKUP_KEY_WRITE_FAILED", "", { file, detail: String(code) }),
    ]);
  }
  return { file, recipient: k.recipient };
}

/** An error of age's format, said after a colon, as `why` says a command's. */
const ageDetail = (e: unknown) => `: ${e instanceof Error ? e.message : String(e)}`;

/** sha256 and size of a file, read in pieces: a backup may be larger than memory. */
function digest(file: string): { sha256: string; bytes: number } {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  const buffer = Buffer.alloc(1 << 20);
  let bytes = 0;
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      hash.update(buffer.subarray(0, n));
      bytes += n;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hash.digest("hex"), bytes };
}

/** The bucket of backup.objectStorage, checked, with its keys and where its backups go. */
interface ObjectStorage {
  location: S3Location;
  keys: S3Keys;
  /** The folder of the bucket backups go in: "" or "<prefix>/". */
  prefix: string;
  /** The company's authorities (D63), for a server they signed. */
  caFile?: string;
  /** As the user reads it: s3://<bucket>/<prefix>. */
  shown: string;
}

/** backup.objectStorage of platform.json, its endpoint checked and its keys read; undefined without it. */
function objectStorage(root: string, runtime: Runtime, plan: Plan, target: string[], deps: RuntimeDeps): ObjectStorage | undefined {
  const project = readProject(root);
  const o = project.platform.backup?.objectStorage;
  if (!o) return undefined;
  const reason = endpointProblem(o.endpoint);
  if (reason)
    throw new PlugbricksError([
      issue("BACKUP_OBJECT_STORAGE_ENDPOINT_INVALID", "platform.json#/backup/objectStorage/endpoint", { endpoint: o.endpoint, reason }),
    ]);
  const url = new URL(o.endpoint);
  const keys = s3Keys(root, runtime, plan, target, deps);
  const prefix = o.prefix ? `${o.prefix}/` : "";
  return {
    location: { endpoint: url.origin, region: o.region ?? "us-east-1", bucket: o.bucket },
    keys,
    prefix,
    ...(project.platform.network?.caCertificates ? { caFile: resolve(root, project.platform.network.caCertificates) } : {}),
    shown: `s3://${o.bucket}/${prefix}`,
  };
}

/** The keys of the bucket: from .secrets/secrets.env, or on Kubernetes from the company's Secret (D54). */
function s3Keys(root: string, runtime: Runtime, plan: Plan, target: string[], deps: RuntimeDeps): S3Keys {
  const file = join(root, SECRETS_DIR, SECRETS_FILE);
  const values = new Map<string, string>();
  if (existsSync(file)) {
    const read = readSecrets(file);
    if (!read.ok) throw new PlugbricksError([read.issue]);
    for (const k of S3_KEY_SECRETS) if (read.values.has(k)) values.set(k, read.values.get(k)!);
  }
  if (runtime === "k8s" && plan.existingSecret !== undefined)
    for (const k of S3_KEY_SECRETS) {
      if (values.has(k)) continue;
      const args = [...kubectlBase(plan), "get", "secret", plan.existingSecret, "--output", `jsonpath={.data.${k}}`];
      const r = kubectl(deps, root, target, args);
      if (r.status === 0 && r.stdout.trim()) values.set(k, Buffer.from(r.stdout.trim(), "base64").toString("utf8"));
    }
  const missing = S3_KEY_SECRETS.filter((k) => !values.get(k));
  if (missing.length)
    throw new PlugbricksError([
      issue("BACKUP_OBJECT_STORAGE_KEYS_MISSING", "", {
        keys: missing.join(" and "),
        where: runtime === "k8s" && plan.existingSecret !== undefined ? `, or in the Secret ${plan.existingSecret}` : "",
      }),
    ]);
  return { accessKeyId: values.get(S3_KEY_SECRETS[0])!, secretAccessKey: values.get(S3_KEY_SECRETS[1])! };
}

/** s3.js beside this file once built; s3.ts in the sources, which Node runs as it is. */
function s3Program(): string {
  const built = fileURLToPath(new URL("./s3.js", import.meta.url));
  return existsSync(built) ? built : fileURLToPath(new URL("./s3.ts", import.meta.url));
}

/** One operation on the bucket, in a child Node process: the keys go on its standard input, never on a command line. */
function s3<T>(root: string, storage: ObjectStorage, action: string, op: S3Request, deps: RuntimeDeps): T {
  const input = { ...storage.location, ...storage.keys, ...(storage.caFile ? { caFile: storage.caFile } : {}), ...op };
  const program = nodeProgram("s3", s3Program());
  const r = (deps.exec ?? defaultExec)(program.cmd, program.args, {
    cwd: root,
    timeoutMs: 3_600_000,
    input: JSON.stringify(input),
  });
  if (r.status !== 0 || r.error)
    throw new PlugbricksError([
      issue("BACKUP_OBJECT_STORAGE_FAILED", "", { location: storage.shown, action, detail: why(r).replace(/^: /, "") || "no answer" }),
    ]);
  return JSON.parse(r.stdout || "{}") as T;
}

/** The last lines a command printed, for a message. */
const why = (r: ExecResult) => {
  const text = (r.stderr || r.stdout || r.error || "").trim().split("\n").slice(-3).join(" ");
  return text ? `: ${text}` : "";
};

/** Runs a capability's command in its provider's running service, its output to `stdoutFile` or its input from `stdinFile`. */
function inProvider(
  root: string,
  runtime: Runtime,
  plan: Plan,
  r: PlanRequirement,
  command: { exec: string[]; timeoutSeconds: number },
  files: { stdoutFile?: string; stdinFile?: string },
  target: string[],
  deps: RuntimeDeps,
): ExecResult {
  const exec = deps.exec ?? defaultExec;
  const opts = { cwd: root, timeoutMs: command.timeoutSeconds * 1000, ...files };
  const input = files.stdinFile !== undefined ? ["-i"] : [];
  if (runtime === "compose") {
    const id = composeContainer(exec, root, plan.platform, r.providerService, true);
    deps.log?.(`$ docker exec ${[...input, id, ...command.exec].join(" ")}`);
    return exec("docker", ["exec", ...input, id, ...command.exec], opts);
  }
  const service = plan.services.find((s) => s.name === r.providerService)!;
  const args = [...target, ...kubectlBase(plan), "exec", ...input, `deployment/${service.name}`, "--container", service.service, "--"];
  deps.log?.(`$ kubectl ${[...args, ...command.exec].join(" ")}`);
  return exec("kubectl", [...args, ...command.exec], opts);
}

/** The folder backups go to, created restricted to the current user, and its path as shown. */
function backupFolder(root: string, folder: string, deps: RuntimeDeps): string {
  const dir = resolve(root, folder);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    const r = restrictToCurrentUser(dir, deps.restrict);
    if (!r.ok) throw new PlugbricksError([issue("BACKUP_FOLDER_NOT_RESTRICTED", "", { folder, detail: r.detail })]);
  } else {
    const r = isRestrictedToCurrentUser(dir, deps.restrict);
    if (!r.ok) throw new PlugbricksError([issue("BACKUP_FOLDER_NOT_RESTRICTED", "", { folder, detail: r.detail })]);
  }
  // Inside the project, it is never committed, whatever the project's own .gitignore says.
  const inside = relative(root, dir);
  if (!inside.startsWith("..") && !isAbsolute(inside))
    writeFileAtomic(join(dir, ".gitignore"), "# Written by plugbricks: backups hold the platform's data, never committed.\n*\n");
  return dir;
}

/** The name of a backup's folder: the platform and the time, without the colons Windows refuses. */
export function backupName(platform: string, now: Date): string {
  return `${platform}-${now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-")}`;
}

/**
 * Saves the data of every consumer of a capability whose provider says how (`provides.<cap>.backup`), or of the bricks
 * named: a consumer's data, or what a provider keeps for its consumers. The platform must be running. A failed command
 * leaves no backup behind: a partial one would be restored as if it were whole.
 */
export function backup(
  root: string,
  runtime: Runtime,
  bricks: string[],
  opts: { to?: string; keep?: number; now?: () => Date } = {},
  deps: RuntimeDeps = {},
): BackupResult {
  const { plan, target, versions } = planFor(root, runtime, deps);
  const known = new Set([...plan.services.map((s) => s.brick), ...plan.requirements.map((r) => r.consumer)]);
  const unknown = bricks.filter((b) => !known.has(b));
  if (unknown.length)
    throw new PlugbricksError(
      unknown.map((brick) => issue("BACKUP_UNKNOWN_BRICK", "", { brick, known: [...known].sort().join(", ") || "none" })),
    );
  const chosen = plan.requirements.filter(
    (r) => r.data && (bricks.length === 0 || bricks.includes(r.consumer) || bricks.includes(r.provider)),
  );
  if (chosen.length === 0)
    throw new PlugbricksError([issue("BACKUP_NOTHING", "", { bricks: bricks.length ? bricks.join(", ") : "the platform" })]);
  if (runtime === "k8s") requireKubectl(deps, root, target);

  const project = readProject(root);
  const recipients = project.platform.backup?.recipients ?? [];
  // A bucket only without --to, and only encrypted: the schema requires the recipients with it (the owner's rule).
  const storage = opts.to === undefined ? objectStorage(project.root, runtime, plan, target, deps) : undefined;
  const folder = opts.to ?? project.platform.backup?.folder ?? DEFAULT_BACKUP_FOLDER;
  // A backup for the bucket is made in a folder of this user's, then sent and removed.
  const base = storage ? mkdtempSync(join(tmpdir(), "plugbricks-backup-")) : backupFolder(project.root, folder, deps);
  try {
    return made(project.root, runtime, plan, target, versions, chosen, recipients, base, storage, opts, deps);
  } finally {
    if (storage) rmSync(base, { recursive: true, force: true });
  }
}

function made(
  root: string,
  runtime: Runtime,
  plan: Plan,
  target: string[],
  versions: Record<string, string>,
  chosen: PlanRequirement[],
  recipients: string[],
  base: string,
  storage: ObjectStorage | undefined,
  opts: { keep?: number; now?: () => Date },
  deps: RuntimeDeps,
): BackupResult {
  const project = readProject(root);
  const now = (opts.now ?? (() => new Date()))();
  const dir = join(base, backupName(plan.platform, now));
  if (existsSync(dir)) throw new PlugbricksError([issue("BACKUP_EXISTS", "", { folder: dir })]);
  mkdirSync(dir, { mode: 0o700 });
  const entries: BackupEntry[] = [];
  try {
    for (const r of chosen) {
      const plain = `${r.consumer}.${r.capability}.backup`;
      const file = recipients.length ? `${plain}.age` : plain;
      const path = join(dir, plain);
      const result = inProvider(project.root, runtime, plan, r, r.data!.backup, { stdoutFile: path }, target, deps);
      if (result.status !== 0 || result.error)
        throw new PlugbricksError([
          issue("BACKUP_FAILED", "", { consumer: r.consumer, capability: r.capability, provider: r.provider, detail: why(result) }),
        ]);
      // Readable by its owner only, whoever wrote it.
      chmodSync(path, 0o600);
      // A command that wrote nothing did not save anything, whatever its exit code says.
      if (statSync(path).size === 0)
        throw new PlugbricksError([issue("BACKUP_EMPTY", "", { consumer: r.consumer, capability: r.capability, provider: r.provider })]);
      if (recipients.length) {
        // Encrypted for every recipient; the clear file, in this folder restricted to you, is removed at once.
        // In the age v1 format, written by plugbricks itself (src/age.ts): the age program reads it, and nothing is installed.
        const encrypted = join(dir, file);
        try {
          encryptFile(path, encrypted, recipients);
        } catch (e) {
          rmSync(encrypted, { force: true });
          throw new PlugbricksError([
            issue("BACKUP_ENCRYPT_FAILED", "", { consumer: r.consumer, capability: r.capability, detail: ageDetail(e) }),
          ]);
        } finally {
          rmSync(path, { force: true });
        }
        chmodSync(encrypted, 0o600);
      }
      const { sha256, bytes } = digest(join(dir, file));
      entries.push({
        ...(recipients.length ? { encrypted: "age" as const } : {}),
        consumer: r.consumer,
        capability: r.capability,
        provider: r.provider,
        providerVersion: versions[r.provider] ?? "unknown",
        file,
        bytes,
        sha256,
      });
    }
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  const description: BackupDescription = {
    format: 1,
    platform: plan.platform,
    createdAt: now.toISOString(),
    runtime,
    ...(recipients.length ? { recipients: [...recipients] } : {}),
    entries,
  };
  writeFileAtomic(join(dir, BACKUP_FILE), JSON.stringify(description, null, 2) + "\n");
  const keep = opts.keep ?? project.platform.backup?.keep;
  if (storage) {
    const name = basename(dir);
    send(project.root, storage, dir, name, description, deps);
    const removed = keep === undefined ? [] : pruneBucket(project.root, storage, name, description, keep, deps);
    return { folder: `${storage.shown}${name}`, entries, removed };
  }
  const removed = keep === undefined ? [] : pruneBackups(base, basename(dir), description, keep);
  const shown = relative(project.root, dir);
  return { folder: shown.startsWith("..") || isAbsolute(shown) ? dir : shown, entries, removed };
}

/**
 * Sends a backup's folder to the bucket: its files, then backup.json, so that a backup whose sending stopped half-way has
 * none and is never taken for one (nor pruned, nor restored). What was sent of it is deleted again on a failure.
 */
function send(root: string, storage: ObjectStorage, dir: string, name: string, d: BackupDescription, deps: RuntimeDeps): void {
  const sent: string[] = [];
  try {
    for (const file of [...d.entries.map((e) => e.file), BACKUP_FILE]) {
      const key = `${storage.prefix}${name}/${file}`;
      const path = join(dir, file);
      const { sha256, bytes } = digest(path);
      deps.log?.(`sending ${file} to ${storage.shown}${name}/`);
      s3(root, storage, `sending ${file}`, { op: "put", key, file: path, sha256, bytes }, deps);
      sent.push(key);
    }
  } catch (e) {
    try {
      if (sent.length) s3(root, storage, "deleting what was sent", { op: "delete", keys: sent }, deps);
    } catch {
      // The failure to send is the one said; a backup without backup.json is never read.
    }
    throw e;
  }
}

/** The backups of this platform in the bucket, by name: those whose backup.json is there. */
function bucketBackups(root: string, storage: ObjectStorage, platform: string, deps: RuntimeDeps): string[] {
  const listing = s3<S3Listing>(root, storage, "listing the backups", { op: "list", prefix: storage.prefix, delimiter: "/" }, deps);
  const name = new RegExp(`^${platform}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z$`);
  return listing.prefixes
    .map((p) => p.slice(storage.prefix.length).replace(/\/$/, ""))
    .filter((n) => name.test(n))
    .sort();
}

/** The same as pruneBackups, in the bucket: each candidate's backup.json is read from it, and the old ones deleted whole. */
function pruneBucket(root: string, storage: ObjectStorage, made: string, d: BackupDescription, keep: number, deps: RuntimeDeps): string[] {
  const tmp = mkdtempSync(join(tmpdir(), "plugbricks-prune-"));
  try {
    const same = bucketBackups(root, storage, d.platform, deps)
      .filter((n) => n !== made)
      .filter((n) => {
        const file = join(tmp, `${n}.json`);
        try {
          s3(root, storage, `reading ${n}/${BACKUP_FILE}`, { op: "get", key: `${storage.prefix}${n}/${BACKUP_FILE}`, file }, deps);
          const other = JSON.parse(readFileSync(file, "utf8")) as BackupDescription;
          return other.format === 1 && other.platform === d.platform && holds(other) === holds(d);
        } catch {
          return false;
        }
      });
    const old = same.slice(0, Math.max(0, same.length - (keep - 1)));
    for (const n of old) {
      const listing = s3<S3Listing>(root, storage, `listing ${n}`, { op: "list", prefix: `${storage.prefix}${n}/` }, deps);
      // backup.json first: a backup half deleted is no longer one.
      const keys = [...listing.keys].sort((a, b) => Number(b.endsWith(`/${BACKUP_FILE}`)) - Number(a.endsWith(`/${BACKUP_FILE}`)));
      s3(root, storage, `deleting ${n}`, { op: "delete", keys }, deps);
    }
    return old;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** What a backup holds: its consumers and capabilities, as one key. */
const holds = (d: BackupDescription) =>
  d.entries
    .map((e) => `${e.consumer}/${e.capability}`)
    .sort()
    .join(",");

/**
 * Keeps the `keep` newest backups of this platform that hold the same data as the one just made, and deletes the older
 * ones. Only folders plugbricks made (the platform's name and a time, with a backup.json of that platform): nothing else in
 * the folder is touched, and a backup of fewer bricks never takes the place of a whole one.
 */
function pruneBackups(base: string, folder: string, made: BackupDescription, keep: number): string[] {
  // A platform's name holds lower-case letters, digits and dashes only: nothing to escape.
  const name = new RegExp(`^${made.platform}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z$`);
  const same = readdirSync(base)
    // The backup just made is always one of those kept, whatever the clock said before.
    .filter((f) => name.test(f) && f !== folder)
    .filter((f) => {
      try {
        const d = JSON.parse(readFileSync(join(base, f, BACKUP_FILE), "utf8")) as BackupDescription;
        return d.format === 1 && d.platform === made.platform && holds(d) === holds(made);
      } catch {
        return false;
      }
    })
    .sort();
  const old = same.slice(0, Math.max(0, same.length - (keep - 1)));
  for (const f of old) rmSync(join(base, f), { recursive: true, force: true });
  return old;
}

/** A backup's description, checked: every file it names is there, unchanged. */
export function readBackup(folder: string): BackupDescription {
  const file = join(folder, BACKUP_FILE);
  let d: BackupDescription;
  try {
    d = JSON.parse(readFileSync(file, "utf8")) as BackupDescription;
  } catch {
    throw new PlugbricksError([issue("BACKUP_INVALID", "", { folder, detail: `${BACKUP_FILE} is missing or not JSON` })]);
  }
  if (d.format !== 1 || !Array.isArray(d.entries))
    throw new PlugbricksError([issue("BACKUP_INVALID", "", { folder, detail: `${BACKUP_FILE} is not a backup of this plugbricks` })]);
  for (const e of d.entries) {
    const path = join(folder, basename(e.file));
    if (!existsSync(path) || !statSync(path).isFile())
      throw new PlugbricksError([issue("BACKUP_INVALID", "", { folder, detail: `${e.file} is missing` })]);
    if (digest(path).sha256 !== e.sha256)
      throw new PlugbricksError([
        issue("BACKUP_INVALID", "", { folder, detail: `${e.file} changed since the backup (its sha256 differs)` }),
      ]);
  }
  return d;
}

/** The running containers (Compose) or the Deployments (Kubernetes) of a brick's services, stopped; returns how to start them. */
function stopServices(root: string, runtime: Runtime, plan: Plan, names: string[], target: string[], deps: RuntimeDeps): () => void {
  const exec = deps.exec ?? defaultExec;
  if (runtime === "compose") {
    const ids: string[] = [];
    for (const name of names) {
      const ps = exec(
        "docker",
        [
          "ps",
          "--filter",
          `label=com.docker.compose.project=${plan.platform}`,
          "--filter",
          `label=com.docker.compose.service=${name}`,
          "--format",
          "{{.ID}}",
        ],
        { cwd: root, timeoutMs: 15_000 },
      );
      if (ps.status !== 0) throw new PlugbricksError([failed("docker", ["ps"], ps)]);
      ids.push(
        ...ps.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
      );
    }
    if (ids.length) {
      deps.log?.(`$ docker stop ${ids.join(" ")}`);
      const r = exec("docker", ["stop", ...ids], { cwd: root, timeoutMs: STOP_TIMEOUT_SECONDS * 1000 });
      if (r.status !== 0) throw new PlugbricksError([failed("docker", ["stop", ...ids], r)]);
    }
    return () => {
      if (!ids.length) return;
      deps.log?.(`$ docker start ${ids.join(" ")}`);
      const r = exec("docker", ["start", ...ids], { cwd: root, timeoutMs: STOP_TIMEOUT_SECONDS * 1000 });
      if (r.status !== 0) throw new PlugbricksError([failed("docker", ["start", ...ids], r)]);
    };
  }
  const scale = (name: string, replicas: number) => {
    const args = [...kubectlBase(plan), "scale", `deployment/${name}`, `--replicas=${replicas}`];
    const r = kubectl(deps, root, target, args);
    if (r.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
  };
  for (const name of names) {
    scale(name, 0);
    const args = [
      ...kubectlBase(plan),
      "wait",
      "--for=delete",
      "pod",
      "--selector",
      `${SERVICE_LABEL}=${name}`,
      `--timeout=${STOP_TIMEOUT_SECONDS}s`,
    ];
    const r = kubectl(deps, root, target, args);
    if (r.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
  }
  return () => {
    for (const name of names) scale(name, plan.services.find((s) => s.name === name)?.replicas ?? 1);
    for (const name of names) waitForRollout(deps, root, target, plan, name);
  };
}

/**
 * Puts a consumer's data back from a backup: for each capability the backup holds for it, the provider's restore command
 * reads the file. The consumer's services are stopped first and started again after, even when a command fails. The
 * provider must be the one that wrote the backup; its version may differ, which the result does not hide.
 */
export function restore(
  root: string,
  runtime: Runtime,
  brick: string,
  folder: string,
  opts: { identity?: string } = {},
  deps: RuntimeDeps = {},
): RestoreResult {
  const { plan, target } = planFor(root, runtime, deps);
  const local = resolve(root, folder);
  // Not a folder here: a backup of the bucket, by its name (D59, stage 4), brought into a folder of this user's first.
  const storage = existsSync(local) ? undefined : objectStorage(root, runtime, plan, target, deps);
  const fetched = storage ? fetchBackup(root, storage, plan.platform, basename(folder), deps) : undefined;
  try {
    return restoreFrom(root, runtime, plan, target, brick, fetched ?? local, folder, opts, deps);
  } finally {
    if (fetched) rmSync(fetched, { recursive: true, force: true });
  }
}

/** A backup of the bucket, downloaded whole into a new folder of this user's. */
function fetchBackup(root: string, storage: ObjectStorage, platform: string, name: string, deps: RuntimeDeps): string {
  const names = bucketBackups(root, storage, platform, deps);
  if (!names.includes(name))
    throw new PlugbricksError([
      issue("RESTORE_NOT_FOUND", "", { name, location: storage.shown, names: names.length ? names.join(", ") : "none" }),
    ]);
  const dir = mkdtempSync(join(tmpdir(), "plugbricks-fetch-"));
  try {
    const listing = s3<S3Listing>(root, storage, `listing ${name}`, { op: "list", prefix: `${storage.prefix}${name}/` }, deps);
    for (const key of listing.keys) {
      const file = key.slice(`${storage.prefix}${name}/`.length);
      // Only the files of the folder itself: nothing may be written outside it.
      if (!file || file.includes("/") || file === "." || file === "..") continue;
      deps.log?.(`fetching ${file} from ${storage.shown}${name}/`);
      s3(root, storage, `fetching ${file}`, { op: "get", key, file: join(dir, file) }, deps);
    }
    return dir;
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function restoreFrom(
  root: string,
  runtime: Runtime,
  plan: Plan,
  target: string[],
  brick: string,
  dir: string,
  folder: string,
  opts: { identity?: string },
  deps: RuntimeDeps,
): RestoreResult {
  const description = readBackup(dir);
  const entries = description.entries.filter((e) => e.consumer === brick);
  if (entries.length === 0)
    throw new PlugbricksError([
      issue("RESTORE_NOTHING", "", {
        brick,
        folder,
        consumers: [...new Set(description.entries.map((e) => e.consumer))].sort().join(", ") || "none",
      }),
    ]);
  const steps = entries.map((e) => {
    const r = plan.requirements.find((x) => x.consumer === brick && x.capability === e.capability);
    if (!r?.data) throw new PlugbricksError([issue("RESTORE_NOT_POSSIBLE", "", { brick, capability: e.capability })]);
    if (r.provider !== e.provider)
      throw new PlugbricksError([
        issue("RESTORE_PROVIDER_CHANGED", "", { brick, capability: e.capability, then: e.provider, now: r.provider }),
      ]);
    return { r, entry: e, file: join(dir, basename(e.file)) };
  });
  if (runtime === "k8s") requireKubectl(deps, root, target);
  // Encrypted files are decrypted first, into a folder of this user's that is removed after: a wrong key stops nothing.
  const clear = decrypted(steps, opts.identity);
  try {
    return restoreSteps(root, runtime, plan, brick, clear.steps, target, deps);
  } finally {
    clear.remove();
  }
}

/** The files of the steps, decrypted where they are encrypted, and how to remove the clear copies. */
function decrypted<T extends { entry: BackupEntry; file: string }>(
  steps: T[],
  identity: string | undefined,
): { steps: T[]; remove: () => void } {
  if (!steps.some((s) => s.entry.encrypted)) return { steps, remove: () => {} };
  if (identity === undefined) throw new PlugbricksError([issue("RESTORE_IDENTITY_REQUIRED", "")]);
  if (!existsSync(identity)) throw new PlugbricksError([issue("RESTORE_IDENTITY_MISSING", "", { file: identity })]);
  // The X25519 keys of the file, as age-keygen writes them; a key behind a passphrase, an SSH key or a plugin's are not read.
  const keys = identitiesOf(readFileSync(identity, "utf8"));
  if (!keys.length)
    throw new PlugbricksError([
      issue("RESTORE_DECRYPT_FAILED", "", {
        file: steps.find((s) => s.entry.encrypted)!.entry.file,
        identity,
        detail: ": the file holds no AGE-SECRET-KEY-1… line",
      }),
    ]);
  const tmp = mkdtempSync(join(tmpdir(), "plugbricks-restore-"));
  const remove = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const out = steps.map((s) => {
      if (!s.entry.encrypted) return s;
      const file = join(tmp, basename(s.file).replace(/\.age$/, ""));
      try {
        decryptFile(s.file, file, keys);
      } catch (e) {
        throw new PlugbricksError([issue("RESTORE_DECRYPT_FAILED", "", { file: s.entry.file, identity, detail: ageDetail(e) })]);
      }
      return { ...s, file };
    });
    return { steps: out, remove };
  } catch (e) {
    remove();
    throw e;
  }
}

function restoreSteps(
  root: string,
  runtime: Runtime,
  plan: Plan,
  brick: string,
  steps: { r: PlanRequirement; file: string }[],
  target: string[],
  deps: RuntimeDeps,
): RestoreResult {
  const services = plan.services.filter((s) => s.brick === brick).map((s) => s.name);
  const start = stopServices(root, runtime, plan, services, target, deps);
  let failure: unknown;
  try {
    for (const { r, file } of steps) {
      const result = inProvider(root, runtime, plan, r, r.data!.restore, { stdinFile: file }, target, deps);
      if (result.status !== 0 || result.error)
        throw new PlugbricksError([
          issue("RESTORE_FAILED", "", { consumer: brick, capability: r.capability, provider: r.provider, detail: why(result) }),
        ]);
    }
  } catch (e) {
    failure = e;
  }
  // Started again whatever happened; a failure to start is said after the restore's own.
  try {
    start();
  } catch (e) {
    if (failure instanceof PlugbricksError && e instanceof PlugbricksError) throw new PlugbricksError([...failure.issues, ...e.issues]);
    throw failure ?? e;
  }
  if (failure) throw failure;
  return { consumer: brick, restored: steps.map(({ r }) => ({ capability: r.capability, provider: r.provider })), restarted: services };
}
