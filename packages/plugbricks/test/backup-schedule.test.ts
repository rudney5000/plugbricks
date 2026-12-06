// Scheduled backups (D59, stage 5): backup.schedule renders a CronJob whose init containers dump each consumer's data in
// their provider's image over the network (backup.job of the manifest), and whose last container, Node from a pinned
// image, encrypts with age, writes backup.json and sends everything to the bucket from plugbricks' own programs in a
// ConfigMap. With a fake kubectl and a fake bucket: e2e-k8s-core runs the CronJob in a real cluster.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { decryptFile, encryptFile, generateIdentity, identitiesOf } from "../src/age.js";
import { scheduledBackup, type RunnerConfig } from "../src/backup-runner.js";
import { main } from "../src/cli.js";
import { BACKUP_RUNNER_IMAGE } from "../src/drivers/common.js";
import { backupDocs, networkPolicies } from "../src/drivers/k8s.js";
import { planProject, type Plan } from "../src/plan.js";
import { readProject } from "../src/platform.js";
import { ensureSecretsDir } from "../src/secrets.js";
import type { Exec, ExecResult } from "../src/runtime.js";
import type { S3Request } from "../src/s3.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/backup-schedule");
const root = join(work, "demo");
const RECIPIENT = `age1${"q".repeat(58)}`;
const STORAGE = { endpoint: "https://s3.example.test", bucket: "company-backups", prefix: "plugbricks/production" };

const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });
function cli(args: string[], exec: Exec = () => ok()) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { exec, random: () => "s3cr3t" },
  });
  return { code, out, err };
}
type Json = ReturnType<typeof JSON.parse>;
const codes = (err: string) => [...err.matchAll(/^error (\w+)/gm)].map((m) => m[1]);
const edit = (change: (p: Json) => void) => {
  const file = join(root, "platform.json");
  const p = JSON.parse(readFileSync(file, "utf8"));
  change(p);
  writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
};
const schedule = (extra: Record<string, unknown> = {}) =>
  edit((p) => (p.backup = { recipients: [RECIPIENT], objectStorage: STORAGE, schedule: "30 2 * * *", keep: 7, ...extra }));
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return (e as { issues: { code: string }[] }).issues.map((i) => i.code);
  }
  throw new Error("expected a refusal");
};
const plan = (): Plan => planProject(readProject(root), { namespace: "demo", prefix: "" });

/** A platform with postgres and orders-api; `postgres` changes the provider's manifest before it is added. */
function setup(postgres?: (m: Json) => void) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  if (postgres) {
    const file = join(root, "bricks/postgres/plugin.json");
    const m = JSON.parse(readFileSync(file, "utf8"));
    postgres(m);
    writeFileSync(file, JSON.stringify(m, null, 2) + "\n");
  }
  for (const args of [
    ["init", "--name", "demo"],
    ["add", "postgres"],
    ["add", "orders-api"],
  ])
    expect(cli(args).code).toBe(0);
}
beforeEach(() => setup());

describe("the plan", () => {
  it("has no CronJob without backup.schedule", () => {
    edit((p) => (p.backup = { recipients: [RECIPIENT], objectStorage: STORAGE }));
    expect(plan().backupSchedule).toBeUndefined();
    expect(backupDocs(plan())).toEqual([]);
  });

  it("dumps each consumer with its provider's command and image, and the bucket's keys are secrets given by the user", () => {
    schedule();
    const p = plan();
    const b = p.backupSchedule!;
    expect(b).toMatchObject({
      name: "backup",
      configMap: "backup-runner",
      schedule: "30 2 * * *",
      keep: 7,
      recipients: [RECIPIENT],
      storage: { endpoint: "https://s3.example.test", bucket: "company-backups", prefix: "plugbricks/production/", region: "us-east-1" },
      runnerImage: BACKUP_RUNNER_IMAGE,
    });
    expect(b.dumps).toHaveLength(1);
    const d = b.dumps[0];
    expect(d).toMatchObject({ consumer: "orders-api", capability: "database", provider: "postgres", file: "orders-api.database.backup" });
    expect(d.image).toBe(p.services.find((s) => s.name === d.service)!.image);
    expect(Object.keys(d.env).sort()).toEqual(["PGHOST", "PGPASSWORD", "PGPORT"]);
    expect(p.secrets.filter((s) => s.env.startsWith("PB_BACKUP_S3_"))).toEqual([
      { env: "PB_BACKUP_S3_ACCESS_KEY_ID", key: "backup/s3_access_key_id", given: true },
      { env: "PB_BACKUP_S3_SECRET_ACCESS_KEY", key: "backup/s3_secret_access_key", given: true },
    ]);
  });

  it("refuses a provider that cannot be dumped from another pod, and an endpoint it cannot use", () => {
    schedule({ objectStorage: { ...STORAGE, endpoint: "http://s3.example.test" } });
    expect(refusal(plan)).toEqual(["BACKUP_OBJECT_STORAGE_ENDPOINT_INVALID"]);
    setup((m) => delete m.provides.database.backup.job);
    schedule();
    expect(refusal(plan)).toEqual(["BACKUP_SCHEDULE_NOT_POSSIBLE"]);
    // A backup from this machine still works without backup.job: it execs into the provider.
    edit((p) => delete p.backup.schedule);
    expect(plan().backupSchedule).toBeUndefined();
  });
});

describe("the CronJob", () => {
  it("dumps in the provider's image, sends with the pinned Node, restricted, and holds no account of the cluster", () => {
    schedule();
    const [configMap, cronJob] = backupDocs(plan()) as Json[];
    expect(configMap.kind).toBe("ConfigMap");
    expect(configMap.metadata.labels["plugbricks/component"]).toBe("backup");
    const programs = Object.keys(configMap.data).sort();
    expect(programs.map((f) => f.replace(/\.(ts|js)$/, ""))).toEqual(["age", "backup-runner", "s3"]);
    expect(configMap.data[programs[1]]).toBe(readFileSync(join(pkg, "src", programs[1]), "utf8"));

    expect(cronJob.kind).toBe("CronJob");
    expect(cronJob.spec).toMatchObject({ schedule: "30 2 * * *", concurrencyPolicy: "Forbid" });
    expect(cronJob.spec.jobTemplate.spec.backoffLimit).toBe(0);
    const pod = cronJob.spec.jobTemplate.spec.template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.restartPolicy).toBe("Never");
    const [dump] = pod.initContainers;
    expect(dump.image).toBe(plan().backupSchedule!.dumps[0].image);
    // Doubled for Kubernetes, which turns $$ back into $.
    expect(dump.command.slice(0, 4)).toEqual(["sh", "-c", 'exec "$$@" > "$$PB_BACKUP_FILE"', "sh"]);
    const env = Object.fromEntries(dump.env.map((e: Json) => [e.name, e]));
    expect(env.PB_BACKUP_FILE.value).toBe("/backup/orders-api.database.backup");
    // The password from the platform's Secret, never in the CronJob.
    expect(env.PGPASSWORD.value).toMatch(/^\$\(PB_[A-Z_]+\)$/);
    expect(env[env.PGPASSWORD.value.slice(2, -1)].valueFrom.secretKeyRef.name).toBeTruthy();
    const [send] = pod.containers;
    expect(send.image).toBe(BACKUP_RUNNER_IMAGE);
    expect(send.command).toEqual(["node", "--no-warnings", `/plugbricks/${programs[1]}`]);
    expect(send.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 1000,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
    });
    const sendEnv = Object.fromEntries(send.env.map((e: Json) => [e.name, e]));
    expect(sendEnv.PB_BACKUP_S3_SECRET_ACCESS_KEY.valueFrom.secretKeyRef.key).toBe("PB_BACKUP_S3_SECRET_ACCESS_KEY");
    const config = JSON.parse(sendEnv.PB_BACKUP_CONFIG.value) as RunnerConfig;
    expect(config).toMatchObject({ platform: "demo", recipients: [RECIPIENT], keep: 7 });
    expect(config.entries.map((e) => e.file)).toEqual(["orders-api.database.backup"]);
    expect(JSON.stringify(cronJob)).not.toContain("s3cr3t");
  });

  it("lets the backup pod reach the providers it dumps, and nothing reach it", () => {
    schedule();
    edit((p) => (p.kubernetes = { ...p.kubernetes, networkPolicies: true, egress: { to: [{ cidr: "10.20.0.0/16", ports: [443] }] } }));
    const p = plan();
    const policies = networkPolicies(p) as Json[];
    const provider = policies.find((n) => n.metadata.name === p.backupSchedule!.dumps[0].service);
    expect(JSON.stringify(provider.spec.ingress)).toContain('"plugbricks/component":"backup"');
    const consumer = policies.find((n) => n.metadata.name.startsWith("orders-api"));
    expect(JSON.stringify(consumer.spec.ingress)).not.toContain('"plugbricks/component":"backup"');
    const own = policies.find((n) => n.metadata.name === "backup");
    expect(own.spec.ingress).toEqual([]);
    expect(own.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    const out = JSON.stringify(own.spec.egress);
    expect(out).toContain(`"plugbricks/service":"${p.backupSchedule!.dumps[0].service}"`);
    expect(out).toContain("10.20.0.0/16");
  });

  it("is refused on Docker Compose, and generated with the platform on Kubernetes", () => {
    schedule();
    const compose = cli(["generate"]);
    expect(codes(compose.err)).toEqual(["BACKUP_SCHEDULE_KUBERNETES_ONLY"]);
    // The bucket's keys are the user's to give, in .secrets/secrets.env (or the company's Secret).
    expect(codes(cli(["generate", "--runtime", "k8s"]).err)).toEqual(["EXTERNAL_SECRETS_MISSING"]);
    expect(ensureSecretsDir(root).ok).toBe(true);
    const env = join(root, ".secrets/secrets.env");
    writeFileSync(
      env,
      (existsSync(env) ? readFileSync(env, "utf8") : "") +
        "PB_BACKUP_S3_ACCESS_KEY_ID=AKIDEXAMPLE\nPB_BACKUP_S3_SECRET_ACCESS_KEY=s3-secret\n",
    );
    expect(cli(["generate", "--runtime", "k8s"]).err).toBe("");
    const resources = readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8");
    expect(resources).toContain("kind: CronJob");
    expect(resources).toContain("name: backup-runner");
    // up keeps the CronJob it applies; once backup.schedule is gone, it deletes it.
    const ran: string[] = [];
    const kubectl: Exec = (cmd, args) => {
      ran.push([cmd, ...args].join(" "));
      return ok(args.includes("get-contexts") ? "corp\n" : "");
    };
    const stale = (c: string) => c.includes("delete cronjob,configmap") && c.includes("plugbricks/component=backup");
    expect(cli(["up", "--runtime", "k8s", "--context", "corp"], kubectl).err).toBe("");
    expect(ran.filter(stale)).toEqual([]);
    edit((p) => delete p.backup.schedule);
    ran.length = 0;
    expect(cli(["up", "--runtime", "k8s", "--context", "corp"], kubectl).err).toBe("");
    expect(ran.filter(stale)).toHaveLength(1);
  });
});

describe("the runner in the pod", () => {
  const NOW = new Date("2026-12-06T02:30:00.789Z");
  const NAME = "demo-2026-12-06T02-30-00Z";
  const config = (keep?: number): RunnerConfig => ({
    platform: "demo",
    recipients: [RECIPIENT],
    ...(keep !== undefined ? { keep } : {}),
    storage: { endpoint: "https://s3.example.test", bucket: "b", prefix: "p/", region: "us-east-1" },
    entries: [
      {
        consumer: "orders-api",
        capability: "database",
        provider: "postgres",
        providerVersion: "1.0.0",
        file: "orders-api.database.backup",
      },
    ],
  });
  const fakeBucket = (bucket: Map<string, Buffer>, failPut?: string) => async (op: S3Request) => {
    switch (op.op) {
      case "put":
        if (failPut && op.key.endsWith(failPut)) throw new Error(`PUT ${op.key}: HTTP 507`);
        bucket.set(op.key, readFileSync(op.file));
        return {};
      case "get":
        if (!bucket.has(op.key)) throw new Error("404");
        writeFileSync(op.file, bucket.get(op.key)!);
        return {};
      case "list": {
        const keys = [...bucket.keys()].filter((k) => k.startsWith(op.prefix)).sort();
        if (!op.delimiter) return { keys, prefixes: [] };
        const prefixes = [
          ...new Set(
            keys
              .map((k) => k.slice(op.prefix.length))
              .filter((k) => k.includes("/"))
              .map((k) => op.prefix + k.split("/")[0] + "/"),
          ),
        ];
        return { keys: keys.filter((k) => !k.slice(op.prefix.length).includes("/")), prefixes };
      }
      case "delete":
        for (const k of op.keys) bucket.delete(k);
        return {};
    }
  };
  const dumped = (content = "PGDMP orders") => {
    const dir = mkdtempSync(join(work, "dumps-"));
    writeFileSync(join(dir, "orders-api.database.backup"), content);
    return dir;
  };
  const old = (bucket: Map<string, Buffer>, name: string, entries = config().entries) => {
    bucket.set(`p/${name}/orders-api.database.backup.age`, Buffer.from("x"));
    bucket.set(`p/${name}/backup.json`, Buffer.from(JSON.stringify({ format: 1, platform: "demo", entries })));
  };

  it("encrypts each dump with age, removes the clear copy, and sends the files then backup.json", async () => {
    const identity = generateIdentity();
    const c = { ...config(), recipients: [identity.recipient] };
    const bucket = new Map<string, Buffer>();
    const dir = dumped();
    const r = await scheduledBackup(c, dir, { s3: fakeBucket(bucket), encrypt: encryptFile, now: NOW, log: () => undefined });
    expect(r).toEqual({ name: NAME, removed: [] });
    expect([...bucket.keys()]).toEqual([`p/${NAME}/orders-api.database.backup.age`, `p/${NAME}/backup.json`]);
    expect(readdirSync(dir)).toEqual([]);
    const description = JSON.parse(bucket.get(`p/${NAME}/backup.json`)!.toString());
    expect(description).toMatchObject({ format: 1, platform: "demo", runtime: "k8s", recipients: [identity.recipient] });
    expect(description.entries[0]).toMatchObject({ encrypted: "age", file: "orders-api.database.backup.age", provider: "postgres" });
    // What a machine restores: the age file opens with the identity.
    const enc = join(work, "sent.age");
    const plain = join(work, "sent");
    writeFileSync(enc, bucket.get(`p/${NAME}/orders-api.database.backup.age`)!);
    decryptFile(enc, plain, identitiesOf(identity.identity));
    expect(readFileSync(plain, "utf8")).toBe("PGDMP orders");
  });

  it("runs from a mounted ConfigMap, whose files are links, as the CronJob starts it", () => {
    // What the kubelet mounts: <dir>/<file> -> ..data/<file> -> ..<timestamp>/<file>.
    const [configMap] = backupDocs((schedule(), plan())) as Json[];
    const dir = join(work, "programs");
    mkdirSync(join(dir, "..2026_12_07"), { recursive: true });
    symlinkSync("..2026_12_07", join(dir, "..data"));
    for (const [file, text] of Object.entries(configMap.data as Record<string, string>)) {
      writeFileSync(join(dir, "..2026_12_07", file), text);
      symlinkSync(join("..data", file), join(dir, file));
    }
    const runner = Object.keys(configMap.data).find((f) => f.startsWith("backup-runner"))!;
    const run = spawnSync(process.execPath, ["--no-warnings", join(dir, runner)], {
      encoding: "utf8",
      env: { ...process.env, PB_BACKUP_CONFIG: JSON.stringify({ ...config(), recipients: [] }) },
    });
    // It ran: a program that took itself for an import would have done nothing, and exited with 0.
    expect(run.stderr).toContain("no recipient");
    expect(run.status).toBe(1);
  });

  it("refuses an empty dump, and deletes what it sent when the sending stops", async () => {
    const bucket = new Map<string, Buffer>();
    const deps = { encrypt: (i: string, o: string) => cpSync(i, o), now: NOW, log: () => undefined };
    await expect(scheduledBackup(config(), dumped(""), { ...deps, s3: fakeBucket(bucket) })).rejects.toThrow(/empty/);
    await expect(scheduledBackup(config(), dumped(), { ...deps, s3: fakeBucket(bucket, "backup.json") })).rejects.toThrow(/507/);
    expect([...bucket.keys()]).toEqual([]);
  });

  it("keeps the newest `keep` backups of the same bricks, and leaves the others alone", async () => {
    const bucket = new Map<string, Buffer>();
    for (const day of ["01", "02", "03"]) old(bucket, `demo-2026-12-${day}T02-30-00Z`);
    old(bucket, "demo-2026-11-30T02-30-00Z", [{ ...config().entries[0], consumer: "billing" }]);
    bucket.set("p/notes.txt", Buffer.from("mine"));
    const r = await scheduledBackup(config(2), dumped(), {
      s3: fakeBucket(bucket),
      encrypt: (i, o) => cpSync(i, o),
      now: NOW,
      log: () => undefined,
    });
    expect(r.removed).toEqual(["demo-2026-12-01T02-30-00Z", "demo-2026-12-02T02-30-00Z"]);
    const left = [...new Set([...bucket.keys()].map((k) => k.split("/")[1]))].sort();
    expect(left).toEqual(["demo-2026-11-30T02-30-00Z", "demo-2026-12-03T02-30-00Z", NAME, "notes.txt"]);
    expect(existsSync(join(work))).toBe(true);
  });
});
