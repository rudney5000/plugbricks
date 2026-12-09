// The backup and the restore of a SeaweedFS bucket (D59, stage 6): two shell scripts that run in the image of the example brick `seaweedfs`.
// What is checked here is what does not need the image: that the manifests hold the scripts as they are written in
// scripts/seaweedfs-backup/, that the manifest is valid (a script holds no template), that each script is valid shell, and what a
// scheduled backup makes of them (the CronJob's init container). The scripts running against a real SeaweedFS, on Docker Compose and on
// k3d: the e2e tests of the cache and object-storage capabilities.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { command, embedded, MANIFESTS, script } from "../scripts/embed-seaweedfs-backup.mjs";
import { main } from "../src/cli.js";
import { validateManifest } from "../src/manifest.js";
import { planProject } from "../src/plan.js";
import { readProject } from "../src/platform.js";
import { backupDocs } from "../src/drivers/k8s.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/seaweedfs-backup");
const root = join(work, "demo");
type Json = ReturnType<typeof JSON.parse>;
const manifest = (file: string): Json => JSON.parse(readFileSync(file, "utf8"));

describe("the manifests", () => {
  it("hold the scripts as they are written, in both copies of the brick", () => {
    expect(MANIFESTS).toHaveLength(2);
    for (const file of MANIFESTS) {
      const text = readFileSync(file, "utf8");
      expect(JSON.parse(embedded(text)), file).toEqual(JSON.parse(text));
    }
    const [example, shipped] = MANIFESTS.map(manifest);
    expect(shipped.provides, "the copy that new projects get").toEqual(example.provides);
  });

  it("give the bucket (the consumer's name) to the script and nothing else, and let the job reach the service over the network", () => {
    const storage = manifest(MANIFESTS[0]).provides["object-storage"];
    expect(storage.backup.exec).toEqual(command("backup"));
    expect(storage.restore.exec).toEqual(command("restore"));
    for (const mode of ["backup", "restore"] as const) {
      const [sh, c, text, name, arg, ...rest] = command(mode);
      expect([sh, c, name, arg, rest]).toEqual(["/bin/sh", "-c", `bucket-${mode}`, "${consumer.name}", []]);
      // A manifest template is ${...}: the script holds none, so that nothing in it is read as one.
      expect(text).not.toContain("${");
      expect(text.startsWith(`mode=${mode}\n`)).toBe(true);
    }
    // A pod of the image has no environment of the service: the address and the administrator's keys, from the platform's secrets.
    expect(storage.backup.job.env).toEqual({
      AWS_ENDPOINT_URL_S3: "http://${provider.host}:${provider.port}",
      AWS_ACCESS_KEY_ID: "${secrets.admin_access_key}",
      AWS_SECRET_ACCESS_KEY: "${secrets.admin_secret_key}",
    });
  });

  it("are valid manifests", () => {
    for (const file of MANIFESTS) expect(validateManifest(manifest(file)), file).toEqual({ ok: true });
  });
});

describe("the scripts", () => {
  it.skipIf(process.platform === "win32")("are valid shell, and the keys are never on a command line", () => {
    for (const mode of ["backup", "restore"] as const) {
      const text = script(mode);
      const check = spawnSync("sh", ["-n", "-c", text], { encoding: "utf8" });
      expect(check.status, `${mode}: ${check.stderr}`).toBe(0);
      // The keys reach curl in a private file (-K), never as --user on a command line, which a process listing shows.
      expect(text).not.toMatch(/--user|-u "/);
      expect(text).toContain('curl -K "$dir/curl"');
    }
  });

  it("restore refuses a backup that stops early, and one whose count is wrong", () => {
    const text = script("restore");
    expect(text).toContain("the backup stops before its end");
    expect(text).toContain("the backup holds $n objects and says $name");
    // A restore reads the whole backup before it ends well: the end line is the only way to know it was not cut.
    expect(text).toMatch(/\[ -n "\$seen" \]/);
  });
});

describe("a scheduled backup", () => {
  beforeAll(() => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    cpSync(join(pkg, "examples/seaweedfs"), join(root, "bricks/seaweedfs"), { recursive: true });
    cpSync(join(pkg, "test/fixtures/e2e/store-a"), join(root, "bricks/store-a"), { recursive: true });
    cpSync(join(pkg, "examples/redis"), join(root, "bricks/redis"), { recursive: true });
    const run = (args: string[]) =>
      main(args, { cwd: root, stdout: () => undefined, stderr: () => undefined, runtime: { random: () => "s3cr3t" } });
    for (const args of [
      ["init", "--name", "demo"],
      ["add", "redis"],
      ["add", "seaweedfs"],
      ["add", "store-a"],
    ])
      expect(run(args)).toBe(0);
    const file = join(root, "platform.json");
    const p = JSON.parse(readFileSync(file, "utf8"));
    p.backup = {
      recipients: [`age1${"q".repeat(58)}`],
      objectStorage: { endpoint: "https://s3.example.test", bucket: "company-backups" },
      schedule: "30 2 * * *",
    };
    writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
  });

  it("dumps the bucket of a consumer in the SeaweedFS image, over the network, with the administrator's keys from the Secret", () => {
    const plan = planProject(readProject(root), { namespace: "demo", prefix: "" });
    const dumps = plan.backupSchedule!.dumps;
    expect(dumps.map((d) => `${d.consumer}.${d.capability}`)).toEqual(["store-a.object-storage"]);
    const [cronJob] = (backupDocs(plan) as Json[]).filter((d) => d.kind === "CronJob");
    const [dump] = cronJob.spec.jobTemplate.spec.template.spec.initContainers;
    expect(dump.image).toBe(manifest(MANIFESTS[0]).services[0].image);
    // The script, then its arguments: sh -c <script> bucket-backup store-a, run as `exec "$@" > file`.
    expect(dump.command.slice(0, 4)).toEqual(["sh", "-c", 'exec "$$@" > "$$PB_BACKUP_FILE"', "sh"]);
    expect(dump.command.slice(4, 6)).toEqual(["/bin/sh", "-c"]);
    expect(dump.command.slice(7)).toEqual(["bucket-backup", "store-a"]);
    expect(dump.command[6]).toContain("each send");
    const env = Object.fromEntries(dump.env.map((e: Json) => [e.name, e]));
    expect(env.AWS_ENDPOINT_URL_S3.value).toBe("http://seaweedfs-s3:8333");
    expect(env.PB_BACKUP_FILE.value).toBe("/backup/store-a.object-storage.backup");
    for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
      expect(env[key].value, key).toMatch(/^\$\(PB_SEAWEEDFS__[A-Z_]+\)$/);
      expect(env[env[key].value.slice(2, -1)].valueFrom.secretKeyRef.name, key).toBeTruthy();
    }
    expect(JSON.stringify(cronJob)).not.toContain("s3cr3t");
  });
});
