// The last step of a scheduled backup (D59, stage 5), run by Node in the CronJob's pod from a ConfigMap, beside age and s3:
// the init containers have dumped each consumer's data into the work folder; this encrypts each file for the recipients,
// writes backup.json as `plugbricks backup` does, sends the files then backup.json to the bucket, and deletes the older
// backups of the same bricks beyond `keep`. A backup made here is restored from a machine like any other:
// `plugbricks restore <brick> <name> --identity <file>`.
//
// It imports nothing of plugbricks but age and s3, found beside it (.ts in the sources, .js once built), so that the three
// files of the ConfigMap run as they are.
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { S3Listing, S3Operation, S3Request } from "./s3.js";

/** What the CronJob gives this program, in PB_BACKUP_CONFIG. */
export interface RunnerConfig {
  platform: string;
  recipients: string[];
  keep?: number;
  storage: { endpoint: string; bucket: string; prefix: string; region: string };
  entries: { consumer: string; capability: string; provider: string; providerVersion: string; file: string }[];
}

export interface RunnerDeps {
  /** One operation on the bucket (s3's run, or a fake). */
  s3: (op: S3Request) => Promise<unknown>;
  encrypt: (input: string, output: string, recipients: string[]) => void;
  now: Date;
  log: (line: string) => void;
}

const BACKUP_FILE = "backup.json";

/** The same name as `plugbricks backup` gives: the platform and the time, without colons. */
const backupName = (platform: string, now: Date) =>
  `${platform}-${now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-")}`;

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

const holds = (entries: { consumer: string; capability: string }[]) =>
  entries
    .map((e) => `${e.consumer}/${e.capability}`)
    .sort()
    .join(",");

/** Encrypts, describes, sends and prunes; returns the backup's name and the older ones deleted. */
export async function scheduledBackup(c: RunnerConfig, dir: string, deps: RunnerDeps): Promise<{ name: string; removed: string[] }> {
  if (!c.recipients.length) throw new Error("no recipient: a backup sent to a bucket is encrypted only");
  const name = backupName(c.platform, deps.now);
  const out = mkdtempSync(join(tmpdir(), "plugbricks-scheduled-"));
  const sent: string[] = [];
  try {
    const entries = c.entries.map((e) => {
      const plain = join(dir, e.file);
      // A dump that wrote nothing saved nothing, whatever its exit code said.
      if (statSync(plain).size === 0) throw new Error(`the backup of ${e.consumer}'s ${e.capability} is empty`);
      const file = `${e.file}.age`;
      deps.encrypt(plain, join(out, file), c.recipients);
      rmSync(plain, { force: true });
      return { encrypted: "age" as const, ...e, file, ...digest(join(out, file)) };
    });
    const description = {
      format: 1,
      platform: c.platform,
      createdAt: deps.now.toISOString(),
      runtime: "k8s",
      recipients: [...c.recipients],
      entries: entries.map((e) => ({
        encrypted: e.encrypted,
        consumer: e.consumer,
        capability: e.capability,
        provider: e.provider,
        providerVersion: e.providerVersion,
        file: e.file,
        bytes: e.bytes,
        sha256: e.sha256,
      })),
    };
    writeFileSync(join(out, BACKUP_FILE), JSON.stringify(description, null, 2) + "\n", { mode: 0o600 });
    // The files, then backup.json: a backup whose sending stopped has none, and is never taken for one.
    for (const file of [...entries.map((e) => e.file), BACKUP_FILE]) {
      const key = `${c.storage.prefix}${name}/${file}`;
      deps.log(`sending ${file} to s3://${c.storage.bucket}/${c.storage.prefix}${name}/`);
      await deps.s3({ op: "put", key, file: join(out, file), ...digest(join(out, file)) });
      sent.push(key);
    }
  } catch (e) {
    if (sent.length) await deps.s3({ op: "delete", keys: sent }).catch(() => undefined);
    throw e;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  return { name, removed: c.keep === undefined ? [] : await prune(c, name, deps) };
}

/** The older backups of the same bricks beyond `keep`, deleted whole (backup.json first); never the one just made. */
async function prune(c: RunnerConfig, made: string, deps: RunnerDeps): Promise<string[]> {
  const pattern = new RegExp(`^${c.platform}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z$`);
  const listing = (await deps.s3({ op: "list", prefix: c.storage.prefix, delimiter: "/" })) as S3Listing;
  const names = listing.prefixes
    .map((p) => p.slice(c.storage.prefix.length).replace(/\/$/, ""))
    .filter((n) => pattern.test(n) && n !== made)
    .sort();
  const tmp = mkdtempSync(join(tmpdir(), "plugbricks-prune-"));
  const same: string[] = [];
  try {
    for (const n of names) {
      const file = join(tmp, `${n}.json`);
      try {
        await deps.s3({ op: "get", key: `${c.storage.prefix}${n}/${BACKUP_FILE}`, file });
        const d = JSON.parse(readFileSync(file, "utf8")) as {
          format: number;
          platform: string;
          entries: { consumer: string; capability: string }[];
        };
        if (d.format === 1 && d.platform === c.platform && holds(d.entries) === holds(c.entries)) same.push(n);
      } catch {
        // Not a whole backup of this platform: left alone.
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const old = same.slice(0, Math.max(0, same.length - (c.keep! - 1)));
  for (const n of old) {
    const keys = ((await deps.s3({ op: "list", prefix: `${c.storage.prefix}${n}/` })) as S3Listing).keys;
    keys.sort((a, b) => Number(b.endsWith(`/${BACKUP_FILE}`)) - Number(a.endsWith(`/${BACKUP_FILE}`)));
    await deps.s3({ op: "delete", keys });
  }
  return old;
}

// In the CronJob's pod: the configuration and the keys in the environment, the dumps in PB_BACKUP_DIR.
// Run as a program, not imported: Node gives import.meta.url its real path, and a file of a mounted ConfigMap is a link
// (<dir>/<file> → ..data/<file>), so the path it was started with is resolved first.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const ext = extname(fileURLToPath(import.meta.url));
  const main = async () => {
    const age = (await import(new URL(`./age${ext}`, import.meta.url).href)) as typeof import("./age.js");
    const s3 = (await import(new URL(`./s3${ext}`, import.meta.url).href)) as typeof import("./s3.js");
    const c = JSON.parse(process.env.PB_BACKUP_CONFIG ?? "") as RunnerConfig;
    const keys = {
      accessKeyId: process.env.PB_BACKUP_S3_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.PB_BACKUP_S3_SECRET_ACCESS_KEY ?? "",
    };
    const caFile = process.env.PB_BACKUP_CA_FILE;
    const location = { endpoint: c.storage.endpoint, region: c.storage.region, bucket: c.storage.bucket };
    const r = await scheduledBackup(c, process.env.PB_BACKUP_DIR ?? "/backup", {
      s3: (op) => s3.run({ ...location, ...keys, ...(caFile ? { caFile } : {}), ...op } as S3Operation),
      encrypt: age.encryptFile,
      now: new Date(),
      log: (line) => console.log(line),
    });
    console.log(`Backup in s3://${c.storage.bucket}/${c.storage.prefix}${r.name}`);
    if (r.removed.length) console.log(`Older backups deleted: ${r.removed.join(", ")}`);
  };
  main().catch((e: unknown) => {
    console.error(`the scheduled backup failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
