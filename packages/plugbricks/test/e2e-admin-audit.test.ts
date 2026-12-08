// The admin's audit log sent to a collector (D64, stage 4), with the real thing at each end: the built `plugbricks admin`, started as a
// person starts it, and the OpenTelemetry collector of the observability brick (its image, 0.166.0) receiving over OTLP/HTTP and writing what
// it gets to a file. What the fakes of admin.test.ts cannot say: that the request is one a real collector accepts and reads as log records
// with the attributes they carry, and that the address in platform.json (`observability.otlp.endpoint`) is the one the admin sends to.
//
// The collector's port is published on the address of Docker's bridge, since platform.json refuses a loopback address for the endpoint
// (it would be the container's own for the router and the services). The admin runs with --dev: the sign-in is admin.test.ts's.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pkg, ready, why, workRoot } from "./helpers/compose-e2e.js";
import { main } from "../src/cli.js";

const IMAGE = "otel/opentelemetry-collector-contrib:0.166.0";
const bridge = spawnSync("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], {
  encoding: "utf8",
});
const gateway = bridge.status === 0 ? bridge.stdout.trim() : "";
const can = ready && /^\d+(\.\d+){3}$/.test(gateway);
const missing = can ? "" : " (skipped: needs a Linux Docker engine with a bridge network)";

const work = join(workRoot, "admin-audit");
const project = join(work, "demo");
const out = join(work, "collector-out");
const name = `pbtest-audit-${process.pid}`;
let collectorPort = 0;
let adminPort = 0;
let admin: ChildProcess | undefined;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

const CONFIG = `
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  file:
    path: /out/logs.jsonl
service:
  pipelines:
    logs:
      receivers: [otlp]
      exporters: [file]
`;

function cli(args: string[]) {
  let text = "";
  const code = main(args, { cwd: project, stdout: (s) => (text += `${s}\n`), stderr: (s) => (text += `${s}\n`) });
  return { code, text };
}

/** Every log record the collector wrote: one JSON document per line, each with resourceLogs. */
function received(): { resource: Record<string, string>; record: Record<string, unknown>; attrs: Record<string, string> }[] {
  let text: string;
  try {
    text = readFileSync(join(out, "logs.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const doc = JSON.parse(line) as {
        resourceLogs: {
          resource: { attributes: { key: string; value: { stringValue: string } }[] };
          scopeLogs: { logRecords: { attributes: { key: string; value: { stringValue: string } }[] }[] }[];
        }[];
      };
      return doc.resourceLogs.flatMap((r) => {
        const resource = Object.fromEntries(r.resource.attributes.map((a) => [a.key, a.value.stringValue]));
        return r.scopeLogs.flatMap((s) =>
          s.logRecords.map((record) => ({
            resource,
            record,
            attrs: Object.fromEntries(record.attributes.map((a) => [a.key, a.value.stringValue])),
          })),
        );
      });
    });
}

beforeAll(async () => {
  if (!can) return;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  chmodSync(out, 0o777);
  writeFileSync(join(work, "collector.yaml"), CONFIG);
  collectorPort = await freePort();
  adminPort = await freePort();
  const run = spawnSync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--user",
      `${process.getuid?.() ?? 1000}`,
      "-p",
      `${gateway}:${collectorPort}:4318`,
      "-v",
      `${join(work, "collector.yaml")}:/etc/otel.yaml:ro`,
      "-v",
      `${out}:/out`,
      IMAGE,
      "--config=/etc/otel.yaml",
    ],
    { encoding: "utf8" },
  );
  expect(run.status, run.stderr).toBe(0);
  for (let i = 0; i < 100; i++) {
    // The receiver answers a GET with 405 once it listens.
    const up = await fetch(`http://${gateway}:${collectorPort}/v1/logs`).then(
      (r) => r.status > 0,
      () => false,
    );
    if (up) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  mkdirSync(project, { recursive: true });
  const brick = join(project, "postgres");
  spawnSync("cp", ["-r", join(pkg, "examples/postgres"), brick]);
  expect(cli(["init", "--name", "audit-demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  const file = join(project, "platform.json");
  const platform = JSON.parse(readFileSync(file, "utf8"));
  platform.observability = { otlp: { endpoint: `http://${gateway}:${collectorPort}` }, traces: false, metrics: false };
  writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

  // The admin needs a page to serve; this test does not look at it.
  const ui = join(work, "ui");
  mkdirSync(ui, { recursive: true });
  writeFileSync(join(ui, "index.html"), "<!doctype html><title>admin</title>");
  // The built CLI, as a person runs it.
  const build = spawnSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: pkg, encoding: "utf8", shell: process.platform === "win32" });
  expect(build.status, build.stdout + build.stderr).toBe(0);
  admin = spawn(
    process.execPath,
    [join(pkg, "dist/bin.js"), "admin", "--dev", "--port", String(adminPort), "--dir", project, "--ui-dir", ui],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}, 300_000);

afterAll(() => {
  admin?.kill();
  if (!can) return;
  spawnSync("docker", ["rm", "-f", name], { encoding: "utf8" });
});

describe("the admin's audit log, received by a real collector (D64, stage 4)", () => {
  it.skipIf(!can)(
    `reaches the collector of platform.json as log records, with the person, the action and the result${missing}${why}`,
    async () => {
      const base = `http://127.0.0.1:${adminPort}`;
      for (
        let i = 0;
        i < 100 &&
        !(await fetch(`${base}/api/session`).then(
          (r) => r.ok,
          () => false,
        ));
        i++
      )
        await new Promise((r) => setTimeout(r, 200));
      const post = await fetch(`${base}/api/actions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "disable", brick: "postgres" }),
      });
      expect(post.status).toBe(202);
      const id = ((await post.json()) as { id: string }).id;
      let records = received().filter((r) => r.attrs["plugbricks.details"]?.includes(id));
      for (let i = 0; i < 150 && records.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 200));
        records = received().filter((r) => r.attrs["plugbricks.details"]?.includes(id));
      }
      expect(records.map((r) => r.attrs["plugbricks.result"])).toEqual(["Accepted", expect.stringMatching(/^(Success|Failed|Refused)$/)]);
      for (const r of records) {
        expect(r.resource).toMatchObject({ "service.name": "plugbricks-admin", "service.namespace": "audit-demo" });
        expect(r.attrs).toMatchObject({
          "event.name": "plugbricks.admin.action",
          "plugbricks.action": "disable",
          "plugbricks.brick": "postgres",
          "enduser.role": "admin",
          "user.name": "dev",
        });
        expect(String(r.record.timeUnixNano)).toMatch(/^\d{19}$/);
      }
      // What the collector holds is what the file holds.
      const lines = readFileSync(join(project, ".admin/audit.log"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { result: string; details: string });
      expect(lines.filter((l) => l.details.includes(id)).map((l) => l.result)).toEqual(records.map((r) => r.attrs["plugbricks.result"]));
    },
    120_000,
  );
});
