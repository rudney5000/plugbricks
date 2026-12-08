// The single executable (D64, stage 3), built and run: `node scripts/build-standalone.mjs` makes it, PLUGBRICKS_BINARY names it, and
// the CI does both on each platform (the "standalone" job). Without PLUGBRICKS_BINARY the file is skipped.
//
// It is started with no PATH at all, so that nothing it needs can be found on the machine: not Node, not anything else. What it must
// do is what the package does: the same files from the same commands (compared with the package's own CLI, run in this process), and
// each of the programs it starts as its own, through `__internal`: the diff of two schemas, the reading of a served schema, the
// registry's client, a one-line script, and the admin's page, which is an asset it copies out for its own run and removes after.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";

const binary = process.env.PLUGBRICKS_BINARY;
const can = !!binary;
const skipped = can ? "" : " (skipped: PLUGBRICKS_BINARY names the built executable)";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/standalone");
const EXAMPLES = join(pkg, "examples");
const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version as string;

/** The environment of the executable: nothing, but what the system itself needs to start a program. */
function bareEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = process.platform === "win32" ? ["SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"] : ["HOME"];
  return { ...Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!])), ...extra };
}

function run(args: string[], cwd: string, env: Record<string, string> = {}, input?: string) {
  const r = spawnSync(binary!, args, {
    cwd,
    env: bareEnv(env),
    encoding: "utf8",
    timeout: 120_000,
    ...(input !== undefined ? { input } : {}),
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

/** The same command, by the package's own CLI in this process. */
function viaPackage(args: string[], cwd: string) {
  let out = "";
  let err = "";
  const code = main(args, { cwd, stdout: (s) => (out += `${s}\n`), stderr: (s) => (err += `${s}\n`) });
  return { code, out, err };
}

/** Every file of a project but its secrets (random) and its Git-less caches, with its text. */
function filesOf(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === ".secrets") continue;
    if (e.isDirectory()) Object.assign(out, filesOf(dir, r));
    else out[r] = readFileSync(join(dir, r), "utf8");
  }
  return out;
}

function project(name: string, bricks: string[]): string {
  const dir = join(work, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const b of bricks) cpSync(join(EXAMPLES, b), join(dir, b), { recursive: true });
  return dir;
}

beforeAll(() => {
  mkdirSync(work, { recursive: true });
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("the single executable, started with no PATH", () => {
  it.skipIf(!can)(
    `says its version, and refuses an internal program it does not have${skipped}`,
    () => {
      const v = run(["--version"], work);
      expect(v.code, v.err).toBe(0);
      expect(v.out.trim()).toBe(version);
      const bogus = run(["__internal", "bogus"], work);
      expect(bogus.code).toBe(2);
      expect(bogus.err).toContain('unknown internal program "bogus"');
      // Not a command of the CLI either.
      expect(run(["bogus"], work).code).toBe(2);
    },
    120_000,
  );

  it.skipIf(!can)(
    `writes what the package writes: a project, its composition and its router configuration, a created service${skipped}`,
    () => {
      const steps = [
        ["init", "--name", "sa"],
        ["add", "postgres"],
        ["add", "orders-api", "--yes"],
        ["create", "invoice", "--kind", "api"],
        ["generate"],
      ];
      const a = project("exe", ["postgres", "orders-api"]);
      const b = project("pkg", ["postgres", "orders-api"]);
      for (const args of steps) {
        const x = run(args, a);
        const y = viaPackage(args, b);
        expect(x.code, `${args.join(" ")}: ${x.err}`).toBe(0);
        expect(y.code, `${args.join(" ")}: ${y.err}`).toBe(0);
      }
      const exe = filesOf(a);
      const pkgFiles = filesOf(b);
      // The router configuration comes from the composition libraries inside the bundle, and the service from the templates.
      expect(Object.keys(exe)).toContain(".generated/compose/router-config.json");
      expect(Object.keys(exe).some((f) => f.startsWith("services/invoice-api/"))).toBe(true);
      expect(Object.keys(exe).sort()).toEqual(Object.keys(pkgFiles).sort());
      for (const f of Object.keys(pkgFiles)) expect(exe[f], f).toBe(pkgFiles[f]);
    },
    240_000,
  );

  it.skipIf(!can)(
    `compares two schemas in its own child: a field taken out of the base's schema is breaking${skipped}`,
    () => {
      const base = project("base", ["postgres", "orders-api"]);
      const head = project("head", ["postgres", "orders-api"]);
      for (const dir of [base, head]) {
        expect(run(["init", "--name", "sa"], dir).code).toBe(0);
      }
      // The head's schema loses a field the clients may read.
      const schema = join(head, "orders-api/schema.graphql");
      writeFileSync(schema, readFileSync(schema, "utf8").replace(/^\s*"Who created it[^\n]*\n\s*createdBy: String\n/m, ""));
      for (const dir of [base, head]) {
        expect(run(["add", "postgres"], dir).code).toBe(0);
        expect(run(["add", "orders-api", "--yes"], dir).code).toBe(0);
      }
      const diff = run(["schema", "diff", "--base", base], head);
      expect(diff.code, diff.out + diff.err).toBe(1);
      expect(diff.out).toMatch(/BREAKING\s+.*createdBy/);
      expect(diff.out).toContain("1 breaking");
      // And the same schema is no change.
      expect(run(["schema", "diff", "--base", base], base).code).toBe(0);
    },
    240_000,
  );

  describe("a schema served elsewhere", () => {
    // In a process of its own: the executable is waited for synchronously, and a server of this process could not answer it.
    let server: ChildProcess;
    let port = 0;
    const SDL = 'extend schema @link(url: "https://specs.apollo.dev/federation/v2.5", import: ["@key"])\n\ntype Query { hello: String }\n';
    beforeAll(async () => {
      const script = `
        const sdl = ${JSON.stringify(SDL)};
        require("http").createServer((req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { _service: { sdl } } }));
          req.resume();
        }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
      server = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      port = await new Promise<number>((resolve, reject) => {
        server.stdout!.once("data", (d: Buffer) => resolve(Number(d.toString().trim())));
        server.once("error", reject);
      });
    });
    afterAll(() => server?.kill());

    it.skipIf(!can)(
      `is read by its own one-line script (schema check), and doctor reads the Node it needs from the package's assets${skipped}`,
      () => {
        const dir = project("external", []);
        mkdirSync(join(dir, "hello"), { recursive: true });
        writeFileSync(
          join(dir, "hello/plugin.json"),
          JSON.stringify({
            name: "hello",
            version: "0.1.0",
            services: [],
            subgraph: { url: `http://host.docker.internal:${port}/graphql`, schema: "schema.graphql" },
          }),
        );
        writeFileSync(join(dir, "hello/schema.graphql"), SDL);
        expect(run(["init", "--name", "sa"], dir).code).toBe(0);
        expect(run(["add", "hello"], dir).code).toBe(0);
        const check = run(["schema", "check", "hello", "--url", `http://127.0.0.1:${port}/graphql`], dir);
        expect(check.code, check.out + check.err).toBe(0);
        expect(check.out).toMatch(/the schema served at http:\/\/127\.0\.0\.1:\d+\/graphql says what \S*schema\.graphql says/);
        // doctor reads the Node it needs from the package.json asset. What it says of Docker depends on the machine (none found with no PATH,
        // Windows containers on a Windows runner), and it may stop there before the ports: only its first lines and its summary are asked.
        const doctor = run(["doctor"], dir);
        expect(doctor.out).toMatch(/ok\s+Node \S+ \(plugbricks needs >=/);
        expect(doctor.out).toMatch(/\d+ problems?, \d+ warnings?|no problem/);
      },
      120_000,
    );
  });
});

describe("the registry's client, in the executable", () => {
  let registry: ChildProcess;
  let host = "";
  beforeAll(async () => {
    if (!can) return;
    registry = spawn(process.execPath, ["--no-warnings", join(pkg, "test/helpers/fake-registry.ts")], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    host = await new Promise<string>((resolve, reject) => {
      registry.stdout!.once("data", (d: Buffer) => resolve(`127.0.0.1:${d.toString().trim()}`));
      registry.once("error", reject);
    });
  });
  afterAll(() => registry?.kill());

  it.skipIf(!can)(
    `pushes a brick and adds it by its reference, through its own oci program${skipped}`,
    () => {
      const dir = project("registry", ["postgres"]);
      const docker = join(work, "docker-config");
      mkdirSync(docker, { recursive: true });
      const env = { DOCKER_CONFIG: docker };
      expect(run(["init", "--name", "sa"], dir, env).code).toBe(0);
      const pushed = run(["brick", "push", "postgres", `oci://${host}/bricks/postgres`, "--json"], dir, env);
      expect(pushed.code, pushed.err).toBe(0);
      const r = JSON.parse(pushed.out) as { reference: string; digest: string };
      const added = run(["add", `oci://${host}/bricks/postgres:1.0.0`], dir, env);
      expect(added.code, added.err).toBe(0);
      expect(added.out).toContain(`Added postgres 1.0.0 from ${r.reference}`);
      // What the package pushes, the executable pushes: the same artifact, so the same digest.
      const other = project("registry-pkg", ["postgres"]);
      expect(viaPackage(["init", "--name", "sa"], other).code).toBe(0);
      const same = viaPackage(["brick", "push", "postgres", `oci://${host}/bricks/postgres`, "--json"], other);
      expect(JSON.parse(same.out).digest).toBe(r.digest);
    },
    120_000,
  );

  it.skipIf(!can)(
    `starts the S3 program for a scheduled backup's own use, and does not mistake it for the CLI${skipped}`,
    () => {
      const r = run(["__internal", "s3"], work, {}, "this is not an operation");
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/JSON/);
    },
    60_000,
  );
});

describe("the admin's page", () => {
  it.skipIf(!can)(
    `is served from the executable's assets, and leaves nothing behind when it is stopped${skipped}`,
    async () => {
      const dir = project("admin", []);
      expect(run(["init", "--name", "sa"], dir).code).toBe(0);
      const temp = mkdtempSync(join(tmpdir(), "pb-admin-tmp-"));
      const port = 18_900 + Math.floor(Math.random() * 90);
      const child = spawn(binary!, ["admin", "--dev", "--port", String(port)], {
        cwd: dir,
        env: bareEnv({ TMPDIR: temp, TEMP: temp, TMP: temp }),
        stdio: "ignore",
      });
      try {
        let html = "";
        for (let i = 0; i < 100 && !html; i++) {
          html = await fetch(`http://127.0.0.1:${port}/`).then(
            (r) => (r.ok ? r.text() : ""),
            () => "",
          );
          if (!html) await new Promise((r) => setTimeout(r, 200));
        }
        expect(html).toContain("<title>plugbricks admin</title>");
        // The page's own script is an asset too.
        const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
        expect(script).toBeTruthy();
        expect((await fetch(`http://127.0.0.1:${port}${script}`)).status).toBe(200);
        expect(readdirSync(temp).some((e) => e.startsWith("plugbricks-"))).toBe(true);
      } finally {
        const ended = new Promise<void>((r) => child.once("exit", () => r()));
        child.kill("SIGTERM");
        await ended;
      }
      // A signal ends the process without an exit event: the copy is removed by its own handler. Windows ends it without either.
      if (process.platform !== "win32") expect(readdirSync(temp).filter((e) => e.startsWith("plugbricks-"))).toEqual([]);
      expect(existsSync(temp)).toBe(true);
      rmSync(temp, { recursive: true, force: true });
    },
    120_000,
  );
});
