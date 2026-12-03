// The helpers of the Docker Compose end-to-end tests (e2e-compose-*.test.ts): a project folder, the CLI, the router of a
// project, and the example images, built once per file. The work dir is under the package: Docker installed as a snap
// cannot see /tmp. Each test file has its own copy of this module (and so of `projects`), and its own projects and ports.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import { main } from "../../src/cli.js";
import { get, until } from "./graphql.js";
import { exampleImage } from "./images.js";

export const pkg = fileURLToPath(new URL("../../", import.meta.url));
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
export const workRoot = join(pkg, ".test-work/e2e");
const docker = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
const compose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
export const ready = docker.status === 0 && docker.stdout.trim() === "linux" && compose.status === 0;
export const why = ready ? "" : " (skipped: needs a Linux Docker engine with the Compose v2 plugin)";

const projects: string[] = [];

/** Call once at the top of a test file: its test projects go, volumes included, when the file is done. */
export function removeProjectsAfterAll(): void {
  afterAll(() => {
    // Test projects only: their volumes go too.
    for (const p of projects)
      spawnSync("docker", ["compose", "--project-name", p, "down", "--volumes", "--remove-orphans"], { encoding: "utf8" });
  });
}

export function project(name: string, bricks: string[]): string {
  const work = join(workRoot, name);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  cpSync(join(pkg, "examples/postgres"), join(work, "postgres"), { recursive: true });
  for (const b of bricks) cpSync(join(pkg, "test/fixtures/e2e", b), join(work, b), { recursive: true });
  projects.push(name);
  // A project left over by an interrupted run would keep its volume and its old passwords.
  spawnSync("docker", ["compose", "--project-name", name, "down", "--volumes", "--remove-orphans"], { encoding: "utf8" });
  return work;
}

/**
 * A platform with a subgraph gets a router published on 127.0.0.1:<router.port>. These projects stay up
 * until the end of the file, so each one gets its own port: two routers on 4000 would collide.
 */
export function routerPort(work: string, port: number): void {
  const file = join(work, "platform.json");
  const platform = JSON.parse(readFileSync(file, "utf8"));
  platform.router = { port };
  writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
}

export function cli(work: string, args: string[]): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, { cwd: work, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

export const routerReady = (port: number) => until(`the router on ${port}`, async () => (await get(port, "/health/ready")) === 200);

/** The router container of a project: its id and the configuration hash it was created with. */
export function routerContainer(project: string): { id: string; hash: string } | undefined {
  const ps = spawnSync("docker", ["compose", "--project-name", project, "ps", "--all", "--quiet", "router"], { encoding: "utf8" });
  const id = ps.stdout.trim().split("\n")[0];
  if (!id) return undefined;
  const hash = spawnSync("docker", ["inspect", "--format", '{{index .Config.Labels "plugbricks.router-config-sha256"}}', id], {
    encoding: "utf8",
  });
  return { id, hash: hash.stdout.trim() };
}

export const containersOf = (project: string, ...extra: string[]) =>
  spawnSync("docker", ["ps", "--all", "--filter", `label=com.docker.compose.project=${project}`, ...extra], { encoding: "utf8" }).stdout;

/** sha256 of every file of a folder: two equal snapshots mean nothing was written, changed or removed. */
export function folderHash(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${entry}` : entry;
    if (statSync(join(dir, r)).isDirectory()) Object.assign(out, folderHash(dir, r));
    else
      out[r] = createHash("sha256")
        .update(readFileSync(join(dir, r)))
        .digest("hex");
  }
  return out;
}

let apisBuilt = false;
export function buildExampleApis(): void {
  if (apisBuilt) return;
  for (const api of ["orders-api", "shipping-api", "orders-web"]) {
    const build = spawnSync("docker", ["build", "--quiet", "--tag", exampleImage(api), join(repo, "apis", api)], {
      encoding: "utf8",
    });
    expect(build.status, build.stderr).toBe(0);
  }
  apisBuilt = true;
}

let queueConsumerBuilt = false;
/** Builds the consumer image once: its /health describes a real publish/consume through the broker. */
export function buildQueueConsumer(): void {
  if (queueConsumerBuilt) return;
  const build = spawnSync("docker", ["build", "--quiet", "--tag", exampleImage("queue-consumer"), join(repo, "apis/queue-consumer")], {
    encoding: "utf8",
  });
  expect(build.status, build.stderr).toBe(0);
  queueConsumerBuilt = true;
}
