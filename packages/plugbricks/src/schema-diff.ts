// Schema evolution (D60): what a change does to the clients of the router. `plugbricks schema diff` compares the schema the
// clients see (the composed one, D8) of this project with that of another project, usually the base branch of a pull request, and
// sorts every change as breaking, dangerous or safe by the rules of GraphQL Inspector. The comparison is offline: both schemas are
// composed from the installed copies of the bricks, as `generate` does.
//
// GraphQL Inspector's `diff` is asynchronous and the CLI is not: the comparison runs in a child process of Node, as the reading of
// a served schema does (schemacheck.ts), and only the changes come back.
import { spawnSync } from "node:child_process";
import { nodeResolve } from "./node-require.js";
import { internalCommand, isStandalone, nodeEval } from "./standalone.js";
import { issue } from "./issues.js";
import { composedClientSchema, PlugbricksError } from "./platform.js";

export type Criticality = "breaking" | "dangerous" | "safe";

export interface SchemaChange {
  criticality: Criticality;
  /** GraphQL Inspector's name of the change: FIELD_REMOVED, FIELD_ARGUMENT_TYPE_CHANGED, ENUM_VALUE_ADDED, ... */
  type: string;
  message: string;
  /** Where in the schema, such as `Order.total`. */
  path?: string;
}

export interface SchemaDiff {
  changes: SchemaChange[];
  breaking: number;
  dangerous: number;
  safe: number;
  /** Why there is nothing to compare, when that is so: a platform with no GraphQL schema. */
  note?: string;
}

/** Runs in the child: reads {from, to} on stdin, writes the changes as JSON. Its arguments are the paths of the two libraries. */
const WORKER = `
const [corePath, graphqlPath] = process.argv.slice(1);
const { diff } = require(corePath);
const { buildSchema } = require(graphqlPath);
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (text += d)).on("end", async () => {
  try {
    const { from, to } = JSON.parse(text);
    const options = { assumeValidSDL: true };
    const changes = await diff(buildSchema(from, options), buildSchema(to, options));
    process.stdout.write(JSON.stringify(changes.map((c) => ({ level: c.criticality.level, type: c.type, message: c.message, path: c.path }))));
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
});
`;

/**
 * The same worker, as the executable's own program (D64, stage 3): its two libraries are inside it, and it has no `node -e`. It reads
 * {from, to} on standard input and writes the changes as JSON, as the script above does.
 */
export function runDiffProgram(): void {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin
    .on("data", (d: string) => (text += d))
    .on("end", async () => {
      try {
        const { diff } = await import("@graphql-inspector/core");
        const { buildSchema } = await import("graphql");
        const { from, to } = JSON.parse(text) as { from: string; to: string };
        const options = { assumeValidSDL: true };
        const changes = await diff(buildSchema(from, options), buildSchema(to, options));
        process.stdout.write(
          JSON.stringify(changes.map((c) => ({ level: c.criticality.level, type: c.type, message: c.message, path: c.path }))),
        );
      } catch (e) {
        process.stderr.write(String((e as Error)?.message ?? e));
        process.exit(1);
      }
    });
}

const LEVEL: Record<string, Criticality> = { BREAKING: "breaking", DANGEROUS: "dangerous", NON_BREAKING: "safe" };
const ORDER: Record<Criticality, number> = { breaking: 0, dangerous: 1, safe: 2 };

/** The changes from the schema `from` to the schema `to`, both in SDL, most serious first. */
export function diffSchemas(from: string, to: string): SchemaChange[] {
  const run = isStandalone()
    ? internalCommand("schema-diff")
    : nodeEval(WORKER, nodeResolve("@graphql-inspector/core"), nodeResolve("graphql"));
  const r = spawnSync(run.cmd, run.args, {
    input: JSON.stringify({ from, to }),
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new PlugbricksError([issue("SCHEMA_DIFF_FAILED", "", { detail: (r.stderr || r.error?.message || "no answer").trim() })]);
  const raw = JSON.parse(r.stdout) as { level: string; type: string; message: string; path?: string }[];
  return raw
    .map((c): SchemaChange => ({
      criticality: LEVEL[c.level] ?? "dangerous",
      type: c.type,
      message: c.message,
      ...(c.path ? { path: c.path } : {}),
    }))
    .sort((a, b) => ORDER[a.criticality] - ORDER[b.criticality] || a.message.localeCompare(b.message));
}

const counted = (changes: SchemaChange[]) => ({
  changes,
  breaking: changes.filter((c) => c.criticality === "breaking").length,
  dangerous: changes.filter((c) => c.criticality === "dangerous").length,
  safe: changes.filter((c) => c.criticality === "safe").length,
});

/** The schema of a project, or why it cannot be read: the base is another folder, so what is wrong with it is said by name. */
function schemaOf(root: string, label: string): string | undefined {
  try {
    const r = composedClientSchema(root);
    if (!r.ok) throw new PlugbricksError(r.issues);
    return r.sdl;
  } catch (e) {
    if (!(e instanceof PlugbricksError)) throw e;
    throw new PlugbricksError([
      issue("SCHEMA_DIFF_PROJECT_UNUSABLE", "", { which: label, dir: root, detail: e.issues.map((i) => i.message).join("; ") }),
    ]);
  }
}

/**
 * The changes from the schema `from` to the schema `to`, either of which may be absent (a platform with no subgraph). Nothing
 * the base had can break when it had no schema, and a schema that disappears is one breaking change.
 */
export function diffClientSchemas(from: string | undefined, to: string | undefined): SchemaDiff {
  if (from === undefined && to === undefined) return { ...counted([]), note: "neither project serves a GraphQL schema" };
  if (from === undefined) return { ...counted([]), note: "the base serves no GraphQL schema: nothing it had can break" };
  if (to === undefined) {
    return counted([
      {
        criticality: "breaking",
        type: "SCHEMA_REMOVED",
        message: "The platform no longer serves a GraphQL schema: every query of its clients breaks",
      },
    ]);
  }
  return counted(diffSchemas(from, to));
}

/** What the project at `root` changes for the clients of the router, compared with the project at `baseRoot`. */
export function schemaDiff(root: string, baseRoot: string): SchemaDiff {
  return diffClientSchemas(schemaOf(baseRoot, "the base"), schemaOf(root, "this project"));
}
