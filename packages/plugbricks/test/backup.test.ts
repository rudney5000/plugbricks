// Backup and restore (D59, stage 1): a provider's commands, run in its running service for each consumer, save the data
// into a dated folder restricted to the user, with the sha256 of each file; restoring checks them, stops the consumer,
// runs the provider's restore command on the file, and starts the consumer again whatever happens. With a fake Docker and a
// fake kubectl: e2e-compose-core and e2e-k8s-core run the real PostgreSQL.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { decryptFile, generateIdentity, identitiesOf } from "../src/age.js";
import { backup, backupName, restore } from "../src/backup.js";
import { main } from "../src/cli.js";
import { validateManifest } from "../src/manifest.js";
import type { Exec, ExecResult } from "../src/runtime.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/backup");
const root = join(work, "demo");
const NOW = new Date("2026-12-06T10:20:30.456Z");
const NAME = "demo-2026-12-06T10-20-30Z";

const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });
const fail = (stderr: string): ExecResult => ({ status: 1, stdout: "", stderr });

interface Fake {
  calls: string[];
  /** What the provider's backup command writes; "" writes nothing. */
  dump?: string;
  /** The backup or restore command fails. */
  failing?: boolean;
  /** What each restore read. */
  restored: string[];
}

function fakeDocker(f: Fake): Exec {
  return (cmd, args, opts) => {
    const line = [cmd, ...args].join(" ");
    f.calls.push(line);
    if (cmd === "docker" && args[0] === "ps") {
      const service = args.find((a) => a.startsWith("label=com.docker.compose.service="))!.split("=")[2];
      return ok(`${service}-id\n`);
    }
    if (cmd === "docker" && args[0] === "exec") {
      if (f.failing) return fail("pg_dump: error: connection to server failed");
      if (opts.stdoutFile) writeFileSync(opts.stdoutFile, f.dump ?? "PGDMP orders");
      if (opts.stdinFile) f.restored.push(readFileSync(opts.stdinFile, "utf8"));
      return ok();
    }
    return ok();
  };
}

function fakeKubectl(f: Fake): Exec {
  return (cmd, args, opts) => {
    f.calls.push([cmd, ...args].join(" "));
    if (args.includes("get-contexts")) return ok("corp\n");
    if (args.includes("exec")) {
      if (opts.stdoutFile) writeFileSync(opts.stdoutFile, f.dump ?? "PGDMP orders");
      if (opts.stdinFile) f.restored.push(readFileSync(opts.stdinFile, "utf8"));
    }
    return ok();
  };
}

function cli(args: string[], exec: Exec) {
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
const codes = (e: unknown) => (e as { issues: { code: string }[] }).issues.map((i) => i.code);
const thrown = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return e;
  }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  const none: Exec = () => ok();
  for (const args of [
    ["init", "--name", "demo"],
    ["add", "postgres"],
    ["add", "orders-api"],
  ])
    expect(cli(args, none).code).toBe(0);
});

describe("the manifest", () => {
  const manifest = (database: Record<string, unknown>) => {
    const m = JSON.parse(readFileSync(join(pkg, "examples/postgres/plugin.json"), "utf8"));
    m.provides.database = { ...m.provides.database, ...database };
    return validateManifest(m);
  };
  it("takes backup and restore together, with ${consumer.name} and no secret", () => {
    expect(manifest({}).ok).toBe(true);
    const restoreAlone = manifest({ backup: undefined });
    expect(restoreAlone.ok).toBe(false);
    const secret = manifest({ backup: { exec: ["pg_dump", "--password=${secrets.superuser_password}"] } });
    expect(secret.ok ? [] : secret.issues.map((i) => i.path)).toEqual(["/provides/database/backup/exec/1"]);
  });
});

describe("backup", () => {
  it("runs the provider's command for each consumer into a dated folder restricted to you, with the sha256 of each file", () => {
    const f: Fake = { calls: [], restored: [] };
    const r = backup(root, "compose", [], { now: () => NOW }, { exec: fakeDocker(f) });
    expect(r.folder).toBe(join(".backups", NAME));
    expect(f.calls).toContain("docker exec postgres-db-id pg_dump --username=postgres --format=custom --no-password --dbname=orders-api");
    const dir = join(root, r.folder);
    expect(readdirSync(dir).sort()).toEqual(["backup.json", "orders-api.database.backup"]);
    const description = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8"));
    expect(description).toEqual({
      format: 1,
      platform: "demo",
      createdAt: NOW.toISOString(),
      runtime: "compose",
      entries: [
        {
          consumer: "orders-api",
          capability: "database",
          provider: "postgres",
          providerVersion: "1.0.0",
          file: "orders-api.database.backup",
          bytes: 12,
          sha256: createHash("sha256").update("PGDMP orders").digest("hex"),
        },
      ],
    });
    expect(readFileSync(join(root, ".backups/.gitignore"), "utf8")).toContain("*\n");
    if (process.platform !== "win32") {
      expect(statSync(join(root, ".backups")).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "orders-api.database.backup")).mode & 0o077).toBe(0);
    }
  });

  it("chooses the bricks named (a consumer or a provider), and refuses a brick that is not there or that has nothing to save", () => {
    const f: Fake = { calls: [], restored: [] };
    expect(backup(root, "compose", ["postgres"], { now: () => NOW }, { exec: fakeDocker(f) }).entries).toHaveLength(1);
    expect(codes(thrown(() => backup(root, "compose", ["postgress"], {}, { exec: fakeDocker(f) })))).toEqual(["BACKUP_UNKNOWN_BRICK"]);
    // The router-less provider alone: nothing consumes it.
    expect(cli(["remove", "orders-api"], fakeDocker(f)).code).toBe(0);
    expect(codes(thrown(() => backup(root, "compose", [], {}, { exec: fakeDocker(f) })))).toEqual(["BACKUP_NOTHING"]);
  });

  it("keeps no backup when a command fails or writes nothing", () => {
    const failing: Fake = { calls: [], restored: [], failing: true };
    const e = thrown(() => backup(root, "compose", [], { now: () => NOW }, { exec: fakeDocker(failing) }));
    expect(codes(e)).toEqual(["BACKUP_FAILED"]);
    expect((e as Error).message).toContain("connection to server failed");
    expect(existsSync(join(root, ".backups", NAME))).toBe(false);
    const empty: Fake = { calls: [], restored: [], dump: "" };
    expect(codes(thrown(() => backup(root, "compose", [], { now: () => NOW }, { exec: fakeDocker(empty) })))).toEqual(["BACKUP_EMPTY"]);
    expect(existsSync(join(root, ".backups", NAME))).toBe(false);
  });

  it("writes where --to, or backup.folder of an environment, says", () => {
    const f: Fake = { calls: [], restored: [] };
    const other = join(work, "elsewhere");
    const r = cli(["backup", "--to", other], fakeDocker(f));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`Backup in ${join(other, "demo-")}`);
    // Outside the project: no .gitignore of ours.
    expect(existsSync(join(other, ".gitignore"))).toBe(false);
    mkdirSync(join(root, "environments"));
    writeFileSync(join(root, "environments/production.json"), JSON.stringify({ backup: { folder: "../prod-backups" } }));
    const p = cli(["backup", "--env", "production", "--json"], fakeDocker(f));
    expect(p.code, p.err).toBe(0);
    expect(JSON.parse(p.out).folder).toMatch(/prod-backups/);
    expect(cli(["up", "--to", other], fakeDocker(f)).err).toContain('--to only applies to "plugbricks backup"');
  });

  it("keeps the n newest backups of the same bricks, and touches nothing else in the folder", () => {
    const f: Fake = { calls: [], restored: [] };
    const at = (minute: number) => () => new Date(`2026-12-06T10:${String(minute).padStart(2, "0")}:00Z`);
    for (const minute of [1, 2, 3]) backup(root, "compose", [], { now: at(minute) }, { exec: fakeDocker(f) });
    const base = join(root, ".backups");
    // Not ours to delete: another platform's backup, a folder of the user's, and a backup of other data.
    mkdirSync(join(base, "other-2026-12-06T09-00-00Z"));
    mkdirSync(join(base, "notes"));
    mkdirSync(join(base, "demo-2026-12-06T09-00-00Z"));
    writeFileSync(
      join(base, "demo-2026-12-06T09-00-00Z/backup.json"),
      JSON.stringify({ format: 1, platform: "demo", entries: [{ consumer: "keycloak", capability: "database" }] }),
    );
    const r = cli(["backup", "--keep", "2"], fakeDocker(f));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Older backups deleted: demo-2026-12-06T10-01-00Z, demo-2026-12-06T10-02-00Z");
    const left = readdirSync(base);
    expect(left).toHaveLength(6);
    expect(left).toEqual(
      expect.arrayContaining([
        ".gitignore",
        "demo-2026-12-06T09-00-00Z",
        "demo-2026-12-06T10-03-00Z",
        basename(/Backup in (.+)$/m.exec(r.out)![1]),
        "notes",
        "other-2026-12-06T09-00-00Z",
      ]),
    );
    // From platform.json (or an environment) too, and refused when it is not a number of backups.
    const file = join(root, "platform.json");
    const p = JSON.parse(readFileSync(file, "utf8"));
    p.backup = { keep: 1 };
    writeFileSync(file, JSON.stringify(p, null, 2));
    expect(backup(root, "compose", [], { now: at(59) }, { exec: fakeDocker(f) }).removed).toHaveLength(2);
    expect(cli(["backup", "--keep", "0"], fakeDocker(f)).err).toContain("--keep must be a whole number of backups");
    expect(cli(["restore", "orders-api", base, "--keep", "1"], fakeDocker(f)).err).toContain('--keep only applies to "plugbricks backup"');
  });

  it("on Kubernetes, runs the command in the provider's Deployment", () => {
    const f: Fake = { calls: [], restored: [] };
    const r = backup(root, "k8s", [], { now: () => NOW }, { exec: fakeKubectl(f), k8s: { context: "corp" } });
    expect(r.entries).toHaveLength(1);
    expect(f.calls).toContain(
      "kubectl --context corp --namespace demo exec deployment/postgres-db --container db -- pg_dump --username=postgres --format=custom --no-password --dbname=orders-api",
    );
  });

  it("names its folder after the platform and the time, without colons", () => {
    expect(backupName("demo", NOW)).toBe(NAME);
  });
});

describe("restore", () => {
  const saved = (exec: Exec, runtime: "compose" | "k8s" = "compose") =>
    join(root, backup(root, runtime, [], { now: () => NOW }, { exec, ...(runtime === "k8s" ? { k8s: { context: "corp" } } : {}) }).folder);

  it("stops the consumer, gives the file to the provider's restore command, and starts the consumer again", () => {
    const f: Fake = { calls: [], restored: [] };
    const folder = saved(fakeDocker(f));
    f.calls.length = 0;
    const r = cli(["restore", "orders-api", folder], fakeDocker(f));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("orders-api: database (postgres) put back");
    expect(f.restored).toEqual(["PGDMP orders"]);
    const steps = f.calls.filter((c) => !c.startsWith("docker ps"));
    expect(steps).toEqual([
      "docker stop orders-api-app-id",
      "docker exec -i postgres-db-id pg_restore --username=postgres --no-password --clean --if-exists --single-transaction --exit-on-error --dbname=orders-api",
      "docker start orders-api-app-id",
    ]);
  });

  it("starts the consumer again when the restore fails, and says so", () => {
    const f: Fake = { calls: [], restored: [] };
    const folder = saved(fakeDocker(f));
    f.failing = true;
    f.calls.length = 0;
    const e = thrown(() => restore(root, "compose", "orders-api", folder, {}, { exec: fakeDocker(f) }));
    expect(codes(e)).toEqual(["RESTORE_FAILED"]);
    expect(f.calls.at(-1)).toBe("docker start orders-api-app-id");
  });

  it("refuses a changed file, a brick the backup does not hold, and a provider that is no longer the one that saved it", () => {
    const f: Fake = { calls: [], restored: [] };
    const folder = saved(fakeDocker(f));
    expect(codes(thrown(() => restore(root, "compose", "postgres", folder, {}, { exec: fakeDocker(f) })))).toEqual(["RESTORE_NOTHING"]);
    const description = JSON.parse(readFileSync(join(folder, "backup.json"), "utf8"));
    description.entries[0].provider = "mysql";
    writeFileSync(join(folder, "backup.json"), JSON.stringify(description));
    expect(codes(thrown(() => restore(root, "compose", "orders-api", folder, {}, { exec: fakeDocker(f) })))).toEqual([
      "RESTORE_PROVIDER_CHANGED",
    ]);
    writeFileSync(join(folder, "orders-api.database.backup"), "PGDMP other");
    const e = thrown(() => restore(root, "compose", "orders-api", folder, {}, { exec: fakeDocker(f) }));
    expect(codes(e)).toEqual(["BACKUP_INVALID"]);
    expect((e as Error).message).toContain("changed since the backup");
    // Nothing was stopped.
    expect(f.calls.some((c) => c.startsWith("docker stop"))).toBe(false);
    expect(codes(thrown(() => restore(root, "compose", "orders-api", work, {}, { exec: fakeDocker(f) })))).toEqual(["BACKUP_INVALID"]);
  });

  it("on Kubernetes, scales the consumer to zero, restores in the provider's Deployment, and scales it back", () => {
    const f: Fake = { calls: [], restored: [] };
    const folder = saved(fakeKubectl(f), "k8s");
    f.calls.length = 0;
    restore(root, "k8s", "orders-api", folder, {}, { exec: fakeKubectl(f), k8s: { context: "corp" } });
    expect(f.restored).toEqual(["PGDMP orders"]);
    expect(f.calls.filter((c) => !c.includes("version --client"))).toEqual([
      "kubectl --context corp --namespace demo scale deployment/orders-api-app --replicas=0",
      "kubectl --context corp --namespace demo wait --for=delete pod --selector plugbricks/service=orders-api-app --timeout=120s",
      "kubectl --context corp --namespace demo exec -i deployment/postgres-db --container db -- pg_restore --username=postgres --no-password --clean --if-exists --single-transaction --exit-on-error --dbname=orders-api",
      "kubectl --context corp --namespace demo scale deployment/orders-api-app --replicas=1",
      expect.stringMatching(/^kubectl --context corp --namespace demo rollout status deployment\/orders-api-app /),
    ]);
  });
});

describe("encrypted backups (stage 2)", () => {
  // Real keys: plugbricks writes and reads age's format itself (D59, stage 5), checked against the age program in CI.
  const me = generateIdentity();
  const someoneElse = generateIdentity();
  const encrypt = (recipients = [me.recipient]) => {
    const file = join(root, "platform.json");
    const p = JSON.parse(readFileSync(file, "utf8"));
    p.backup = { recipients };
    writeFileSync(file, JSON.stringify(p, null, 2));
  };
  const opened = (file: string, identity = me.identity) => {
    const out = join(work, "opened");
    decryptFile(file, out, identitiesOf(identity));
    return readFileSync(out, "utf8");
  };
  const restoreDirs = () => readdirSync(tmpdir()).filter((d) => d.startsWith("plugbricks-restore-"));

  it("encrypts each file for the recipients of platform.json, with nothing installed, and keeps no clear copy", () => {
    encrypt([me.recipient, someoneElse.recipient]);
    const f: Fake = { calls: [], restored: [] };
    const r = backup(root, "compose", [], { now: () => NOW }, { exec: fakeDocker(f) });
    const dir = join(root, r.folder);
    expect(readdirSync(dir).sort()).toEqual(["backup.json", "orders-api.database.backup.age"]);
    const sealed = join(dir, "orders-api.database.backup.age");
    expect(readFileSync(sealed, "utf8")).not.toContain("PGDMP");
    // Windows has no Unix modes: its files read 0o666, and the folder's ACL is what restricts them.
    if (process.platform !== "win32") expect(statSync(sealed).mode & 0o777).toBe(0o600);
    // Each recipient opens it.
    expect(opened(sealed)).toBe("PGDMP orders");
    expect(opened(sealed, someoneElse.identity)).toBe("PGDMP orders");
    const description = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8"));
    expect(description.recipients).toEqual([me.recipient, someoneElse.recipient]);
    expect(description.entries[0]).toMatchObject({ encrypted: "age", file: "orders-api.database.backup.age" });
    expect(f.calls.some((c) => c.startsWith("age"))).toBe(false);
  });

  it("makes a key with backup-key, as age-keygen does, never over one that exists", () => {
    const r = cli(["backup-key", "../backup.key"], () => ok());
    expect(r.code, r.err).toBe(0);
    const recipient = /^Public key: (age1[0-9a-z]+)$/m.exec(r.out)![1];
    const file = join(work, "backup.key");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, "utf8");
    expect(text).toMatch(new RegExp(`^# created: .+\\n# public key: ${recipient}\\nAGE-SECRET-KEY-1[0-9A-Z]+\\n$`));
    // That key opens a backup made for its public key.
    encrypt([recipient]);
    const f: Fake = { calls: [], restored: [] };
    const folder = join(root, backup(root, "compose", [], { now: () => NOW }, { exec: fakeDocker(f) }).folder);
    expect(opened(join(folder, "orders-api.database.backup.age"), text)).toBe("PGDMP orders");
    const again = cli(["backup-key", "../backup.key"], () => ok());
    expect(again.err).toContain("BACKUP_KEY_EXISTS");
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("refuses a recipient that is not an age public key", () => {
    const f: Fake = { calls: [], restored: [] };
    encrypt(["AGE-SECRET-KEY-1QQQ"]);
    expect(cli(["backup"], fakeDocker(f)).code).not.toBe(0);
    // A key the schema takes but that is no point of the curve: refused, and no backup kept.
    encrypt([`age1${"q".repeat(58)}`]);
    const e = thrown(() => backup(root, "compose", [], { now: () => NOW }, { exec: fakeDocker(f) }));
    expect(codes(e)).toEqual(["BACKUP_ENCRYPT_FAILED"]);
    expect(existsSync(join(root, ".backups", NAME))).toBe(false);
  });

  it("restores with --identity, decrypting before anything stops; a wrong key or none stops nothing", () => {
    encrypt();
    const f: Fake = { calls: [], restored: [] };
    const exec = fakeDocker(f);
    const folder = join(root, backup(root, "compose", [], { now: () => NOW }, { exec }).folder);
    writeFileSync(join(work, "good.key"), `# created: 2026-12-07T00:00:00Z\n# public key: ${me.recipient}\n${me.identity}\n`);
    writeFileSync(join(work, "other.key"), `${someoneElse.identity}\n`);
    writeFileSync(join(work, "empty.key"), "# nothing here\n");
    f.calls.length = 0;
    const before = restoreDirs();
    expect(codes(thrown(() => restore(root, "compose", "orders-api", folder, {}, { exec })))).toEqual(["RESTORE_IDENTITY_REQUIRED"]);
    for (const key of ["other.key", "empty.key"]) {
      const e = thrown(() => restore(root, "compose", "orders-api", folder, { identity: join(work, key) }, { exec }));
      expect(codes(e), key).toEqual(["RESTORE_DECRYPT_FAILED"]);
    }
    expect(f.calls.some((c) => c.startsWith("docker stop"))).toBe(false);
    const r = cli(["restore", "orders-api", folder, "--identity", join(work, "good.key")], exec);
    expect(r.code, r.err).toBe(0);
    expect(f.restored).toEqual(["PGDMP orders"]);
    // The clear copies are gone, whatever happened.
    expect(restoreDirs().filter((d) => !before.includes(d))).toEqual([]);
    expect(cli(["backup", "--identity", "x"], exec).err).toContain('--identity only applies to "plugbricks restore"');
  });
});

describe("backups in an object storage (stage 4)", () => {
  const me = generateIdentity();
  const RECIPIENT = me.recipient;
  const SECRET = "s3-secret-never-on-a-command-line";
  type Bucket = Map<string, Buffer | string>;
  /** A fake bucket behind the child process of s3.ts; `failPut` refuses the PUT of that file. */
  const fakes = (f: Fake, bucket: Bucket, inputs: string[], failPut?: string): Exec => {
    const docker = fakeDocker(f);
    return (cmd, args, opts) => {
      if (cmd !== process.execPath) return docker(cmd, args, opts);
      f.calls.push([cmd, ...args].join(" "));
      inputs.push(opts.input ?? "");
      const o = JSON.parse(opts.input!);
      if (o.secretAccessKey !== SECRET) return fail("LIST : HTTP 403 SignatureDoesNotMatch");
      switch (o.op) {
        case "put":
          if (failPut && o.key.endsWith(failPut)) return fail(`PUT ${o.key}: HTTP 507 InsufficientStorage`);
          expect(createHash("sha256").update(readFileSync(o.file)).digest("hex")).toBe(o.sha256);
          bucket.set(o.key, readFileSync(o.file));
          return ok("{}");
        case "get":
          if (!bucket.has(o.key)) return fail(`GET ${o.key}: HTTP 404 NoSuchKey`);
          writeFileSync(o.file, bucket.get(o.key)!);
          return ok("{}");
        case "list": {
          const keys = [...bucket.keys()].filter((k) => k.startsWith(o.prefix)).sort();
          if (!o.delimiter) return ok(JSON.stringify({ keys, prefixes: [] }));
          const prefixes = [
            ...new Set(
              keys
                .map((k) => k.slice(o.prefix.length))
                .filter((k) => k.includes("/"))
                .map((k) => o.prefix + k.split("/")[0] + "/"),
            ),
          ];
          return ok(JSON.stringify({ keys: keys.filter((k) => !k.slice(o.prefix.length).includes("/")), prefixes }));
        }
        case "delete":
          for (const k of o.keys) bucket.delete(k);
          return ok("{}");
      }
      return fail("unknown operation");
    };
  };
  const configure = (objectStorage: Record<string, unknown> | undefined, recipients = true) => {
    const file = join(root, "platform.json");
    const p = JSON.parse(readFileSync(file, "utf8"));
    p.backup = { ...(recipients ? { recipients: [RECIPIENT] } : {}), ...(objectStorage ? { objectStorage } : {}) };
    writeFileSync(file, JSON.stringify(p, null, 2));
  };
  const keys = (access = "AKIDEXAMPLE", secret = SECRET) =>
    writeFileSync(
      join(root, ".secrets/secrets.env"),
      readFileSync(join(root, ".secrets/secrets.env"), "utf8") +
        `PB_BACKUP_S3_ACCESS_KEY_ID=${access}\nPB_BACKUP_S3_SECRET_ACCESS_KEY=${secret}\n`,
    );
  const STORAGE = { endpoint: "https://s3.example.test", bucket: "company-backups", prefix: "plugbricks/production" };

  beforeEach(() => {
    // The project's secrets exist once generate ran.
    expect(cli(["generate"], () => ok()).code).toBe(0);
  });

  it("sends each file, then backup.json, to the bucket, keeps no copy here, and never puts the keys on a command line", () => {
    configure(STORAGE);
    keys();
    const f: Fake = { calls: [], restored: [] };
    const bucket: Bucket = new Map();
    const inputs: string[] = [];
    const r = backup(root, "compose", [], { now: () => NOW }, { exec: fakes(f, bucket, inputs) });
    expect(r.folder).toBe(`s3://company-backups/plugbricks/production/${NAME}`);
    expect([...bucket.keys()]).toEqual([
      `plugbricks/production/${NAME}/orders-api.database.backup.age`,
      `plugbricks/production/${NAME}/backup.json`,
    ]);
    const sealed = join(work, "sealed.age");
    writeFileSync(sealed, bucket.get(`plugbricks/production/${NAME}/orders-api.database.backup.age`)!);
    decryptFile(sealed, join(work, "opened"), identitiesOf(me.identity));
    expect(readFileSync(join(work, "opened"), "utf8")).toBe("PGDMP orders");
    expect(JSON.parse(bucket.get(`plugbricks/production/${NAME}/backup.json`)!.toString()).recipients).toEqual([RECIPIENT]);
    expect(existsSync(join(root, ".backups"))).toBe(false);
    const runs = f.calls.filter((c) => c.startsWith(process.execPath));
    expect(runs.every((c) => !c.includes(SECRET) && !c.includes("AKIDEXAMPLE"))).toBe(true);
    expect(JSON.parse(inputs[0])).toMatchObject({ endpoint: "https://s3.example.test", region: "us-east-1", accessKeyId: "AKIDEXAMPLE" });
    // --to still writes to a folder.
    const local = backup(
      root,
      "compose",
      [],
      { to: "elsewhere", now: () => new Date("2026-12-06T11:00:00Z") },
      { exec: fakes(f, bucket, inputs) },
    );
    expect(local.folder).toBe(join("elsewhere", "demo-2026-12-06T11-00-00Z"));
  });

  it("deletes what it sent when a file cannot be sent, so that no half backup is left", () => {
    configure(STORAGE);
    keys();
    const f: Fake = { calls: [], restored: [] };
    const bucket: Bucket = new Map();
    const e = thrown(() => backup(root, "compose", [], { now: () => NOW }, { exec: fakes(f, bucket, [], "backup.json") }));
    expect(codes(e)).toEqual(["BACKUP_OBJECT_STORAGE_FAILED"]);
    expect((e as Error).message).toContain("HTTP 507 InsufficientStorage");
    expect([...bucket.keys()]).toEqual([]);
  });

  it("refuses a bucket without recipients, an endpoint it cannot use, and missing keys; a wrong key is said without it", () => {
    configure(STORAGE, false);
    const none: Exec = () => ok();
    expect(cli(["backup"], none).code).not.toBe(0);
    const f: Fake = { calls: [], restored: [] };
    const refused = (endpoint: string) => {
      configure({ ...STORAGE, endpoint });
      return codes(thrown(() => backup(root, "compose", [], { now: () => NOW }, { exec: fakes(f, new Map(), []) })));
    };
    keys();
    for (const endpoint of [
      "http://s3.example.test",
      "https://s3.example.test/company-backups",
      "https://key:secret@s3.example.test",
      "s3.example.test",
    ])
      expect(refused(endpoint), endpoint).toEqual(["BACKUP_OBJECT_STORAGE_ENDPOINT_INVALID"]);
    // http:// on this machine is taken.
    configure({ ...STORAGE, endpoint: "http://127.0.0.1:8333" });
    expect(backup(root, "compose", [], { now: () => NOW }, { exec: fakes(f, new Map(), []) }).folder).toContain("s3://");
    writeFileSync(
      join(root, ".secrets/secrets.env"),
      readFileSync(join(root, ".secrets/secrets.env"), "utf8").replace(/^PB_BACKUP_S3_.*\n/gm, ""),
    );
    configure(STORAGE);
    const missing = thrown(() => backup(root, "compose", [], { now: () => NOW }, { exec: fakes(f, new Map(), []) }));
    expect(codes(missing)).toEqual(["BACKUP_OBJECT_STORAGE_KEYS_MISSING"]);
    keys("AKIDEXAMPLE", "wrong");
    const wrong = thrown(() => backup(root, "compose", [], { now: () => NOW }, { exec: fakes(f, new Map(), []) }));
    expect(codes(wrong)).toEqual(["BACKUP_OBJECT_STORAGE_FAILED"]);
    expect((wrong as Error).message).not.toContain("wrong");
  });

  it("keeps the n newest backups of the same bricks in the bucket, and nothing else is touched", () => {
    configure({ ...STORAGE, prefix: undefined });
    keys();
    const f: Fake = { calls: [], restored: [] };
    const bucket: Bucket = new Map();
    const exec = fakes(f, bucket, []);
    for (const t of ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"])
      backup(root, "compose", [], { now: () => new Date(t) }, { exec });
    bucket.set("demo-2026-11-30T00-00-00Z/orders-api.database.backup.age", "half: no backup.json");
    bucket.set("someone-else/file", "theirs");
    const r = backup(root, "compose", [], { now: () => NOW, keep: 2 }, { exec });
    expect(r.removed).toEqual(["demo-2026-12-01T00-00-00Z", "demo-2026-12-02T00-00-00Z"]);
    expect([...new Set([...bucket.keys()].map((k) => k.split("/")[0]))].sort()).toEqual([
      "demo-2026-11-30T00-00-00Z",
      "demo-2026-12-03T00-00-00Z",
      NAME,
      "someone-else",
    ]);
  });

  it("restores a backup of the bucket by its name, and names those it holds when there is no such backup", () => {
    configure(STORAGE);
    keys();
    const f: Fake = { calls: [], restored: [] };
    const bucket: Bucket = new Map();
    const exec = fakes(f, bucket, []);
    backup(root, "compose", [], { now: () => NOW }, { exec });
    writeFileSync(join(work, "good.key"), `${me.identity}\n`);
    const r = cli(["restore", "orders-api", NAME, "--identity", join(work, "good.key")], exec);
    expect(r.code, r.err).toBe(0);
    expect(f.restored).toEqual(["PGDMP orders"]);
    const missing = cli(["restore", "orders-api", "demo-2026-01-01T00-00-00Z", "--identity", join(work, "good.key")], exec);
    expect(missing.err).toContain(
      `there is no backup "demo-2026-01-01T00-00-00Z" in this folder or in s3://company-backups/plugbricks/production/ (it holds: ${NAME})`,
    );
  });
});
