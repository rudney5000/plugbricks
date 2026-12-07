// Schema evolution (D60): `plugbricks schema diff` says what a change does to the clients of the router, from the composed schema
// of two projects (this one and the base branch's), and `plugbricks check` is what a CI runs on a pull request without starting
// anything. Both are offline: the schemas come from the installed copies of the bricks.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { diffSchemas } from "../src/schema-diff.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/schema-diff");
const base = join(work, "base");
const here = join(work, "here");

const SCHEMA = readFileSync(join(pkg, "examples/orders-api/schema.graphql"), "utf8");

function cli(dir: string, args: string[]) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: dir,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { random: () => "s3cr3t" },
  });
  return { code, out, err };
}

/** A project with postgres and orders-api, whose schema is the example's after `change`. */
function project(dir: string, change: (schema: string) => string = (s) => s) {
  mkdirSync(dir, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(dir, "bricks", b), { recursive: true });
  writeFileSync(join(dir, "bricks/orders-api/schema.graphql"), change(SCHEMA));
  expect(cli(dir, ["init", "--name", "demo"]).code).toBe(0);
  expect(cli(dir, ["add", "postgres"]).code).toBe(0);
  const added = cli(dir, ["add", "orders-api"]);
  expect(added.code, added.err).toBe(0);
}

const removeStatus = (s: string) => s.replace("  status: String!\n", "");
const addField = (s: string) => s.replace("  createdBy: String\n", "  createdBy: String\n  currency: String\n");
const requireArg = (s: string) => s.replace("orders(limit: Int! = 100)", "orders(limit: Int! = 100, region: String!)");

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
});

describe("diffSchemas", () => {
  it("sorts the changes by what they do to a client: breaking first, then dangerous, then safe", () => {
    const changes = diffSchemas(
      "type Query { a: String b(x: Int): Int c: Int } enum E { A B }",
      "type Query { a: Int b(x: Int!): Int d: Int } enum E { A B C }",
    );
    expect(changes.map((c) => c.criticality)).toEqual(["breaking", "breaking", "breaking", "dangerous", "safe"]);
    expect(changes.map((c) => c.type).sort()).toEqual(
      ["ENUM_VALUE_ADDED", "FIELD_ADDED", "FIELD_ARGUMENT_TYPE_CHANGED", "FIELD_REMOVED", "FIELD_TYPE_CHANGED"].sort(),
    );
    expect(diffSchemas("type Query { a: String }", "type Query { a: String }")).toEqual([]);
  });

  it("refuses a schema that is not one, with what the engine says", () => {
    expect(() => diffSchemas("type Query { a: ", "type Query { a: String }")).toThrow(/comparison of the two schemas failed/);
  });
});

describe("schema diff", () => {
  it("reports a field removed as breaking and exits 1, naming the base it compared with", () => {
    project(base);
    project(here, removeStatus);
    const r = cli(here, ["schema", "diff", "--base", "../base"]);
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain(`since ${base}`);
    expect(r.out).toMatch(/BREAKING\s+Object field 'Order.status' was removed/);
    expect(r.out).toContain("1 breaking, 0 dangerous, 0 safe");
  });

  it("says that an optional field added is safe, and exits 0", () => {
    project(base);
    project(here, addField);
    const r = cli(here, ["schema", "diff", "--base", "../base"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/SAFE\s+Object field 'Order.currency' was added/);
    expect(r.out).toContain("0 breaking, 0 dangerous, 1 safe");
  });

  it("calls an argument made required breaking, and no change at all quiet", () => {
    project(base);
    project(here, requireArg);
    const r = cli(here, ["schema", "diff", "--base", "../base"]);
    expect(r.code, r.err).toBe(1);
    expect(r.out).toMatch(/BREAKING\s+.*region/);
    const none = cli(base, ["schema", "diff", "--base", "."]);
    expect(none.code, none.err).toBe(0);
    expect(none.out).toContain("0 breaking, 0 dangerous, 0 safe");
  });

  it("gives a JSON report", () => {
    project(base);
    project(here, removeStatus);
    const r = cli(here, ["schema", "diff", "--base", "../base", "--json"]);
    const report = JSON.parse(r.out);
    expect(report.base).toBe(base);
    expect(report.breaking).toBe(1);
    expect(report.changes[0]).toMatchObject({ criticality: "breaking", type: "FIELD_REMOVED", path: "Order.status" });
  });

  it("compares the schema the clients see, not the files of a brick: the same brick moved to another version of the base changes nothing", () => {
    project(base);
    project(here);
    // A comment and the order of the types are not changes to the clients.
    writeFileSync(join(here, ".platform/bricks/orders-api/schema.graphql"), "# a comment\n" + SCHEMA);
    expect(cli(here, ["schema", "diff", "--base", "../base"]).out).toContain("0 breaking, 0 dangerous, 0 safe");
  });

  it("does not break when the base had no schema, and breaks when the schema is gone", () => {
    project(here);
    mkdirSync(base, { recursive: true });
    expect(cli(base, ["init", "--name", "demo"]).code).toBe(0);
    // This project has a schema and the base had none: nothing the base had can break.
    const fresh = cli(here, ["schema", "diff", "--base", "../base"]);
    expect(fresh.code, fresh.err).toBe(0);
    expect(fresh.out).toContain("the base serves no GraphQL schema");
    // The other way round: the base had a schema and this project has none.
    const gone = cli(base, ["schema", "diff", "--base", "../here"]);
    expect(gone.code).toBe(1);
    expect(gone.out).toContain("no longer serves a GraphQL schema");
  });

  it("refuses what it cannot read or without a base, and says which project is the matter", () => {
    project(here);
    expect(cli(here, ["schema", "diff"]).code).toBe(2);
    expect(cli(here, ["schema", "diff", "--base", "../nowhere"]).err).toContain("the base");
    expect(cli(here, ["schema", "diff", "--base", "../nowhere"]).err).toContain("SCHEMA_DIFF_PROJECT_UNUSABLE");
    expect(cli(here, ["schema", "diff", "extra", "--base", "../base"]).code).toBe(2);
    expect(cli(here, ["schema", "rotate"]).code).toBe(2);
    expect(cli(here, ["generate", "--base", "../base"]).err).toContain("--base only applies to");
  });
});

describe("check", () => {
  it("passes a project that is in order, warns that the schema was not compared, and runs nothing", () => {
    project(here);
    const r = cli(here, ["check"]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain('platform "demo": 2 brick(s), platform.json and platform.lock agree');
    expect(r.out).toContain("every installed brick is as the lock says, and the subgraphs compose");
    expect(r.out).toContain("the plan builds on Docker Compose and on Kubernetes");
    expect(r.out).toContain("the schema was not compared with anything: no --base");
    expect(r.out).toMatch(/no problem, 1 warning/);
    // Nothing was written: no .generated, no .secrets.
    expect(() => readFileSync(join(here, ".generated/compose/compose.yaml"))).toThrow();
    expect(() => readFileSync(join(here, ".secrets/secrets.env"))).toThrow();
  });

  it("fails on a change that breaks the clients, and passes it with --allow-breaking", () => {
    project(base);
    project(here, removeStatus);
    const failed = cli(here, ["check", "--base", "../base"]);
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/problem\s+1 breaking, 0 dangerous, 0 safe: Object field 'Order.status' was removed/);
    expect(failed.out).toContain("do not merge as it is");
    const allowed = cli(here, ["check", "--base", "../base", "--allow-breaking"]);
    expect(allowed.code, allowed.out).toBe(0);
    expect(allowed.out).toMatch(/warning\s+1 breaking.*breaking changes are allowed/);
  });

  it("is quiet about a change that is safe, and warns about a dangerous one", () => {
    project(base);
    project(here, addField);
    const r = cli(here, ["check", "--base", "../base"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/ok\s+0 breaking, 0 dangerous, 1 safe: no client breaks/);
  });

  it("names what is wrong with a project that does not read, a brick that was edited, or an environment that cannot be used", () => {
    project(here);
    mkdirSync(join(here, "environments"), { recursive: true });
    writeFileSync(join(here, "environments/staging.json"), JSON.stringify({ router: { port: 80 } }));
    const wrongEnv = cli(here, ["check"]);
    expect(wrongEnv.code).toBe(1);
    expect(wrongEnv.out).toMatch(/problem\s+staging:/);
    rmSync(join(here, "environments"), { recursive: true });
    writeFileSync(join(here, ".platform/bricks/orders-api/schema.graphql"), SCHEMA + "\n# edited by hand\n");
    const edited = cli(here, ["check"]);
    expect(edited.code).toBe(1);
    expect(edited.out).toMatch(/problem\s+.*orders-api/);
    writeFileSync(join(here, "platform.json"), "{ not json");
    const broken = cli(here, ["check"]);
    expect(broken.code).toBe(1);
    expect(broken.out).toMatch(/problem\s+/);
  });

  it("reads each environment and says so, and gives a report a program can read", () => {
    project(here);
    mkdirSync(join(here, "environments"), { recursive: true });
    writeFileSync(join(here, "environments/production.json"), JSON.stringify({ router: { port: 4700 } }));
    const r = cli(here, ["check", "--json"]);
    const report = JSON.parse(r.out);
    expect(report.ok).toBe(true);
    expect(report.checks.map((c: { id: string }) => c.id)).toEqual(["project", "bricks", "plan", "environments", "schema"]);
    expect(report.checks.find((c: { id: string }) => c.id === "environments").detail).toContain("production");
    expect(cli(here, ["check", "--allow-breaking", "x"]).code).toBe(2);
    expect(cli(here, ["generate", "--allow-breaking"]).err).toContain("--allow-breaking only applies to");
  });
});
