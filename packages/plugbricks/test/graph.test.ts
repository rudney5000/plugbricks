// `plugbricks graph` (D70): the platform drawn from platform.json, the lock and the installed manifests. No Docker: the project is
// made with the CLI in-process, and the picture compared. The guide's picture of the example platform is this command's output, and
// stays so: set PLUGBRICKS_UPDATE_GUIDE=1 to write it again after a change of the examples or of the drawing.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { platformGraph, toDot, toMermaid, type PlatformGraph } from "../src/graph.js";
import { planProject, type BrickManifest } from "../src/plan.js";
import { readProject, type Project } from "../src/platform.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/graph");
const root = join(work, "shop");
const guide = join(pkg, "../../docs/guide/graph.md");
const EXAMPLE = ["postgres", "keycloak", "orders-api", "shipping-api", "orders-web"];

function cli(args: string[]) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { random: () => "s3cr3t" },
  });
  return { code, out, err };
}
const editPlatform = (change: (p: { router?: Record<string, unknown> }) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const json = (...args: string[]) => {
  const r = cli(["graph", "--json", ...args]);
  expect(r.code, r.err).toBe(0);
  return JSON.parse(r.out) as PlatformGraph;
};
const edge = (g: PlatformGraph, from: string, to: string) => g.edges.filter((e) => e.from === from && e.to === to);

describe("plugbricks graph (D70)", () => {
  // The example platform of the guide: a database, an identity provider, two subgraphs and a web page.
  beforeEach(() => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    for (const b of EXAMPLE) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
    expect(cli(["init", "--name", "shop"]).code).toBe(0);
    for (const b of EXAMPLE) {
      const r = cli(["add", b, "--yes"]);
      expect(r.code, r.err).toBe(0);
    }
  }, 120_000);

  it("draws the example platform as the guide shows it", () => {
    const r = cli(["graph"]);
    expect(r.code, r.err).toBe(0);
    const page = readFileSync(guide, "utf8");
    const block = /<!-- graph:example -->\n\n```mermaid\n([\s\S]*?)\n```\n\n<!-- \/graph:example -->/.exec(page);
    expect(block, "the guide holds the example's picture between its markers").not.toBeNull();
    if (process.env.PLUGBRICKS_UPDATE_GUIDE === "1") {
      writeFileSync(guide, page.replace(block![1], r.out.trimEnd()));
      return;
    }
    expect(r.out.trimEnd(), "run with PLUGBRICKS_UPDATE_GUIDE=1 to write the guide's picture again").toBe(block![1]);
  });

  it("says what each brick provides and uses, the router's subgraphs and its token check", () => {
    const g = json();
    expect(g.platform).toBe("shop");
    expect(g.nodes.map((n) => n.id)).toEqual([
      "clients",
      "router",
      "brick:keycloak",
      "brick:orders-api",
      "brick:orders-web",
      "brick:postgres",
      "brick:shipping-api",
    ]);
    expect(g.nodes.find((n) => n.id === "brick:postgres")).toMatchObject({ roles: ["provider"], provides: ["database"] });
    expect(g.nodes.find((n) => n.id === "brick:keycloak")).toMatchObject({ roles: ["web", "provider"], provides: ["oidc"] });
    expect(edge(g, "clients", "router")).toEqual([{ from: "clients", to: "router", kind: "graphql" }]);
    expect(edge(g, "router", "brick:orders-api")).toEqual([{ from: "router", to: "brick:orders-api", kind: "graphql" }]);
    expect(edge(g, "clients", "brick:orders-web")).toEqual([{ from: "clients", to: "brick:orders-web", kind: "pages" }]);
    expect(edge(g, "brick:orders-api", "brick:postgres")).toEqual([
      { from: "brick:orders-api", to: "brick:postgres", kind: "capability", label: "database" },
    ]);
    expect(edge(g, "brick:keycloak", "brick:postgres").map((e) => e.label)).toEqual(["database"]);
    // A web brick calls the subgraphs through the router: its manifest's dependencies, the optional one said so.
    expect(edge(g, "brick:orders-web", "brick:orders-api")).toEqual([{ from: "brick:orders-web", to: "brick:orders-api", kind: "uses" }]);
    expect(edge(g, "brick:orders-web", "brick:shipping-api")).toEqual([
      { from: "brick:orders-web", to: "brick:shipping-api", kind: "uses", optional: true },
    ]);
    expect(edge(g, "router", "brick:keycloak")).toEqual([{ from: "router", to: "brick:keycloak", kind: "tokens", label: "oidc" }]);
    // A subgraph that adds fields to another's entities (federation).
    expect(edge(g, "brick:shipping-api", "brick:orders-api")).toEqual([
      { from: "brick:shipping-api", to: "brick:orders-api", kind: "extends", label: "Order" },
    ]);
  });

  it("draws the router's token check exactly when the plan gives the router one (D19)", () => {
    const tokens = (p: Project) => platformGraph(p).edges.some((e) => e.kind === "tokens");
    const project = readProject(root);
    expect(tokens(project)).toBe(true);
    expect(planProject(project).router?.auth).toBeDefined();
    for (const b of ["orders-web", "shipping-api", "orders-api"]) {
      const r = cli(["remove", b]);
      expect(r.code, r.err).toBe(0);
    }
    const without = readProject(root);
    expect(tokens(without)).toBe(planProject(without).router?.auth !== undefined);
  });

  it("shows a disabled brick as such, with nothing going to it or from it", () => {
    expect(cli(["disable", "shipping-api"]).code).toBe(0);
    const g = json();
    expect(g.nodes.find((n) => n.id === "brick:shipping-api")).toMatchObject({ state: "disabled" });
    expect(g.edges.filter((e) => e.from === "brick:shipping-api" || e.to === "brick:shipping-api")).toEqual([]);
    expect(cli(["graph"]).out).toMatch(/classDef disabled .*\n {2}class brick_shipping_api disabled/);
  });

  it("with a router of one's own (D67): the team's router, and no token check of plugbricks'", () => {
    editPlatform((p) => (p.router = { ...p.router, kind: "none" }));
    const g = json();
    expect(g.nodes.find((n) => n.id === "router")).toMatchObject({ label: "your router", state: "external" });
    expect(g.edges.some((e) => e.kind === "tokens")).toBe(false);
    expect(cli(["graph"]).out).toContain('router{{"your router<br/>router.kind none"}}');
  });

  it("--env reads the environment's overlay (D53)", () => {
    mkdirSync(join(root, "environments"));
    writeFileSync(join(root, "environments/staging.json"), JSON.stringify({ bricks: { "orders-web": { enabled: false } } }));
    const g = json("--env", "staging");
    expect(g.environment).toBe("staging");
    expect(g.nodes.find((n) => n.id === "brick:orders-web")?.state).toBe("disabled");
    expect(json().nodes.find((n) => n.id === "brick:orders-web")?.state).toBeUndefined();
  });

  it("--services: each brick's services and volumes, in a box of the brick's (Mermaid) or a cluster (DOT)", () => {
    const g = json("--services");
    expect(g.nodes.find((n) => n.id === "service:postgres/db")).toMatchObject({ kind: "service", brick: "postgres" });
    expect(edge(g, "service:postgres/db", "volume:postgres/db/data")).toEqual([
      { from: "service:postgres/db", to: "volume:postgres/db/data", kind: "stores" },
    ]);
    const mermaid = cli(["graph", "--services"]).out;
    expect(mermaid).toContain('  subgraph brick_postgres ["postgres');
    expect(mermaid).toContain('    volume_postgres_db_data[("data")]');
    expect(mermaid).not.toContain("brick_postgres --> service_postgres_db");
    const dot = cli(["graph", "--services", "--format", "dot"]).out;
    expect(dot).toContain('  subgraph "cluster_postgres" {');
    expect(dot).toContain('"brick:postgres" -> "service:postgres/db";');
  });

  it("--format dot: a digraph of the same nodes and edges", () => {
    const r = cli(["graph", "--format", "dot"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^digraph "shop" \{\n {2}rankdir=LR;/);
    expect(r.out).toContain('"brick:orders-api" -> "brick:postgres" [label="database"];');
    expect(r.out).toContain('"brick:orders-web" -> "brick:shipping-api" [label="uses (optional)", style="dashed"];');
    const version = json().nodes.find((n) => n.id === "brick:postgres")!.version;
    expect(r.out).toContain(`"brick:postgres" [label="postgres ${version}\\nprovides database", shape=cylinder];`);
    expect(r.out.trimEnd().endsWith("}")).toBe(true);
  });

  it("refuses a format it does not know, --format with --json, its options on another command, and an argument", () => {
    for (const args of [
      ["graph", "--format", "png"],
      ["graph", "--format", "dot", "--json"],
      ["status", "--services"],
      ["status", "--format", "dot"],
      ["graph", "extra"],
    ]) {
      const r = cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err, args.join(" ")).toMatch(/^error USAGE_/);
    }
  });
});

describe("the graph of a project made by hand", () => {
  const manifest = (m: Partial<BrickManifest> & { name: string }): BrickManifest => ({ version: "1.0.0", services: [], ...m });
  const project = (bricks: Record<string, Record<string, unknown>>): Project =>
    ({
      root: "/nowhere",
      platform: { name: "p", bricks },
      lock: {
        lockfileVersion: 1,
        bricks: {
          db: { version: "1.0.0", source: "bricks/db", integrity: "", provides: ["database"], requires: {}, volumes: [] },
          legacy: { version: "2.0.0", source: "bricks/legacy", integrity: "", provides: [], requires: {}, volumes: [] },
          api: {
            version: "1.0.0",
            source: "bricks/api",
            integrity: "",
            provides: [],
            requires: { database: { provider: "db", wait: "healthy", timeoutSeconds: 60 } },
            volumes: [],
          },
        },
        capabilities: { database: "db" },
        retainedVolumes: [],
        pendingDeletion: [],
        federation: { composer: { name: "c", version: "1" }, routerCompatibilityVersion: "1", subgraphs: [], schemaSha256: "" },
      },
    }) as unknown as Project;
  const manifests = new Map<string, BrickManifest>([
    ["db", manifest({ name: "db", services: [{ name: "db", image: "i", port: 5432, volumes: [{ name: "data", mountPath: "/d" }] }] })],
    [
      "legacy",
      manifest({ name: "legacy", version: "2.0.0", subgraph: { url: "https://legacy.example.com/graphql", schema: "s.graphql" } }),
    ],
    [
      "api",
      manifest({ name: "api", services: [{ name: "app", image: "i", port: 4000 }], subgraph: { service: "app", schema: "s.graphql" } }),
    ],
  ]);

  it("a database the company runs (D55) and a subgraph served elsewhere (D33): drawn as served elsewhere, running nothing here", () => {
    const g = platformGraph(project({ db: { external: true } }), { manifests, services: true });
    expect(g.nodes.find((n) => n.id === "brick:db")).toMatchObject({ state: "external" });
    expect(g.nodes.find((n) => n.id === "brick:legacy")).toMatchObject({ state: "external", url: "https://legacy.example.com/graphql" });
    expect(edge(g, "router", "brick:legacy")).toHaveLength(1);
    expect(edge(g, "brick:api", "brick:db").map((e) => e.label)).toEqual(["database"]);
    // No services of theirs: nothing of them runs on the platform.
    expect(g.nodes.some((n) => n.brick === "db" || n.brick === "legacy")).toBe(false);
    expect(g.nodes.some((n) => n.id === "service:api/app")).toBe(true);
    const mermaid = toMermaid(g);
    expect(mermaid).toContain('brick_legacy["legacy 2.0.0<br/>subgraph<br/>at https://legacy.example.com/graphql"]');
    expect(mermaid).toContain('brick_db[("db 1.0.0<br/>provides database<br/>served elsewhere")]');
    expect(mermaid).toMatch(/classDef external stroke-dasharray: 5 5\n {2}class brick_db,brick_legacy external/);
    expect(toDot(g)).toContain('"brick:db" [label="db 1.0.0\\nprovides database\\nserved elsewhere", shape=cylinder, style="dashed"];');
  });

  it("escapes what Mermaid and DOT would read as their own syntax", () => {
    const g: PlatformGraph = {
      platform: 'a "b"',
      nodes: [{ id: "brick:x", kind: "brick", label: "x", version: '1 "q"', roles: [] }],
      edges: [],
    };
    expect(toMermaid(g)).toContain('brick_x["x 1 #quot;q#quot;"]');
    expect(toDot(g)).toContain('digraph "a \\"b\\"" {');
    expect(toDot(g)).toContain('[label="x 1 \\"q\\"", shape=box];');
  });
});
