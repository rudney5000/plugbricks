// `plugbricks secrets rotate` (D54, stage 3): a new value for one secret, applied as the brick's manifest says ("rotation":
// on every start, or by a command in its running service, with both values on standard input), then the platform restarted
// with it. With a fake docker and kubectl; the real runtimes are in e2e-compose-core and e2e-k8s-secrets.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { validateManifest } from "../src/manifest.js";
import type { Exec, ExecResult } from "../src/runtime.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/rotate");
const root = join(work, "demo");
const k8s = ["--runtime", "k8s", "--context", "corp"];
const SUPERUSER = "PB_POSTGRES__SUPERUSER_PASSWORD";
const CONSUMER = "PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD";

let counter = 0;
function cli(args: string[], exec?: Exec) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { ...(exec ? { exec } : {}), random: () => `value${++counter}` },
  });
  return { code, out, err };
}
const secrets = () =>
  new Map(
    readFileSync(join(root, ".secrets/secrets.env"), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("PB_"))
      .map((l) => l.split("=") as [string, string]),
  );
const setPlatform = (change: (p: Record<string, unknown>) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" }) as ExecResult;

interface Call {
  line: string;
  input?: string;
}
/** A docker and a kubectl that answer every call (a running container for `docker ps`), and record them with their input. */
function fake(calls: Call[], o: { execFails?: boolean } = {}): Exec {
  return (cmd, args, opts) => {
    calls.push({ line: [cmd, ...args].join(" "), ...(opts.input !== undefined ? { input: opts.input } : {}) });
    if (cmd === "docker" && args[0] === "ps") return ok("c0ffee\n");
    if (cmd === "docker" && args[0] === "compose" && args.includes("ps")) return ok("");
    if (args.includes("exec") && o.execFails)
      return { status: 2, stdout: "", stderr: "psql: password authentication failed" } as ExecResult;
    if (args.includes("get") && args.includes("secret")) return ok(`${CONSUMER}\n${SUPERUSER}\n`);
    return ok();
  };
}

beforeEach(() => {
  counter = 0;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
  expect(cli(["generate"]).code).toBe(0);
});

describe("secrets rotate on Docker Compose", () => {
  it("gives a consumer's password a new value, keeps the others, and runs up, which recreates what reads it", () => {
    const before = secrets();
    const calls: Call[] = [];
    const r = cli(["secrets", "rotate", "postgres/orders-api/consumer_password"], fake(calls));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`postgres/orders-api/consumer_password (${CONSUMER}) has a new value`);
    const after = secrets();
    expect(after.get(CONSUMER)).not.toBe(before.get(CONSUMER));
    expect(after.get(SUPERUSER)).toBe(before.get(SUPERUSER));
    // No command in a service: the provision task sets the password again when up recreates it.
    expect(calls.some((c) => c.line.startsWith("docker exec"))).toBe(false);
    expect(calls.some((c) => c.line.includes(" up --detach"))).toBe(true);
    // Never a value on a command line.
    expect(calls.some((c) => c.line.includes(after.get(CONSUMER)!))).toBe(false);
  });

  it("changes the superuser's password in the running database first, both values on standard input only", () => {
    const before = secrets().get(SUPERUSER)!;
    const calls: Call[] = [];
    const r = cli(["secrets", "rotate", SUPERUSER], fake(calls));
    expect(r.code, r.err).toBe(0);
    const next = secrets().get(SUPERUSER)!;
    expect(next).not.toBe(before);
    const exec = calls.find((c) => c.line.startsWith("docker exec -i c0ffee /bin/sh -c"))!;
    expect(exec.input).toBe(`${before}\n${next}\n`);
    expect(calls.some((c) => c.line.includes(before) || c.line.includes(next))).toBe(false);
    expect(calls.indexOf(exec)).toBeLessThan(calls.findIndex((c) => c.line.includes(" up --detach")));
    expect(existsSync(join(root, ".secrets/rotation.env"))).toBe(false);
  });

  it("keeps the old value, and starts nothing, when the command fails in the service", () => {
    const before = secrets();
    const calls: Call[] = [];
    const r = cli(["secrets", "rotate", SUPERUSER], fake(calls, { execFails: true }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("ROTATION_EXEC_FAILED");
    expect(r.err).toContain("password authentication failed");
    expect(secrets()).toEqual(before);
    expect(calls.some((c) => c.line.includes(" up "))).toBe(false);
    expect(existsSync(join(root, ".secrets/rotation.env"))).toBe(false);
  });

  it("refuses while a rotation did not finish, and a secret the manifest says nothing of", () => {
    writeFileSync(join(root, ".secrets/rotation.env"), "# left\n");
    expect(cli(["secrets", "rotate", SUPERUSER], fake([])).err).toContain("ROTATION_UNFINISHED");
    rmSync(join(root, ".secrets/rotation.env"));
    // A brick whose manifest has no "rotation": plugbricks cannot know how the value is applied.
    const manifest = join(root, "bricks/postgres/plugin.json");
    const m = JSON.parse(readFileSync(manifest, "utf8"));
    delete m.rotation;
    writeFileSync(manifest, JSON.stringify(m, null, 2) + "\n");
    for (const args of [["remove", "orders-api"], ["remove", "postgres"], ["add", "postgres"], ["add", "orders-api"], ["generate"]])
      expect(cli(args).code).toBe(0);
    const before = secrets();
    const r = cli(["secrets", "rotate", CONSUMER], fake([]));
    expect(r.err).toContain("ROTATION_NOT_DECLARED");
    expect(secrets()).toEqual(before);
  });

  it("names the secrets it knows when the name is unknown, and refuses --restart-only", () => {
    const r = cli(["secrets", "rotate", "postgres/nothing"], fake([]));
    expect(r.err).toContain("SECRET_UNKNOWN");
    expect(r.err).toContain("postgres/superuser_password");
    expect(cli(["secrets", "rotate", CONSUMER, "--restart-only"], fake([])).err).toContain("ROTATION_RESTART_ONLY_COMPOSE");
    expect(cli(["secrets", "list", "--restart-only"]).code).toBe(2);
    expect(cli(["secrets", "rotate"]).code).toBe(2);
  });
});

describe("secrets rotate on Kubernetes", () => {
  it("applies the Secret through up, then restarts the Deployments that read the value, and waits for them", () => {
    const calls: Call[] = [];
    const r = cli(["secrets", "rotate", CONSUMER, ...k8s], fake(calls));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Restarted: orders-api-app");
    const lines = calls.map((c) => c.line);
    const applied = lines.findIndex((l) => l.includes("apply --filename .secrets/k8s-secret.yaml"));
    const restart = lines.indexOf("kubectl --context corp --namespace demo rollout restart deployment/orders-api-app");
    expect(applied).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(applied);
    expect(lines.slice(restart).some((l) => l.includes("rollout status deployment/orders-api-app"))).toBe(true);
  });

  it("runs the superuser's command in the database's Deployment, then restarts the database and its consumers", () => {
    const calls: Call[] = [];
    const before = secrets().get(SUPERUSER)!;
    const r = cli(["secrets", "rotate", "postgres/superuser_password", ...k8s], fake(calls));
    expect(r.code, r.err).toBe(0);
    const exec = calls.find((c) => c.line.includes(" exec -i deployment/postgres-db --container db -- /bin/sh -c"))!;
    expect(exec.input).toBe(`${before}\n${secrets().get(SUPERUSER)}\n`);
    expect(calls.map((c) => c.line)).toContain(
      "kubectl --context corp --namespace demo rollout restart deployment/orders-api-app deployment/postgres-db",
    );
  });

  it("with the company's Secret: refuses to make a value, and --restart-only restarts what reads it", () => {
    setPlatform((p) => (p.kubernetes = { secret: "shop-secrets" }));
    const refused = cli(["secrets", "rotate", CONSUMER, ...k8s], fake([]));
    expect(refused.err).toContain("ROTATION_IN_COMPANY_SECRET");
    expect(refused.err).toContain("--restart-only");
    const calls: Call[] = [];
    const r = cli(["secrets", "rotate", CONSUMER, "--restart-only", ...k8s], fake(calls));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("its new value is read");
    expect(calls.map((c) => c.line)).toContain("kubectl --context corp --namespace demo rollout restart deployment/orders-api-app");
    expect(calls.some((c) => c.line.includes("k8s-secret.yaml"))).toBe(false);
  });
});

describe("rotation in a manifest", () => {
  const base = JSON.parse(readFileSync(join(pkg, "examples/postgres/plugin.json"), "utf8"));
  const codes = (rotation: unknown) => {
    const r = validateManifest({ ...base, rotation });
    return r.ok ? [] : r.issues.map((i) => `${i.code} ${i.path}`);
  };

  it("accepts the examples' declarations", () => {
    expect(codes(base.rotation)).toEqual([]);
  });

  it("refuses a secret the manifest does not use, an unknown service, and a command for a secret generated per consumer", () => {
    expect(codes({ nothing: "restart" })).toEqual(["ROTATION_INVALID /rotation/nothing"]);
    expect(codes({ superuser_password: { service: "cache", exec: ["true"] } })).toEqual([
      "UNKNOWN_SERVICE /rotation/superuser_password/service",
    ]);
    expect(codes({ consumer_password: { service: "db", exec: ["true"] } })).toEqual(["ROTATION_INVALID /rotation/consumer_password"]);
    expect(codes({ consumer_password: "always" }).length).toBeGreaterThan(0);
  });
});
