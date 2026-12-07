// The surface of the contract (D64), read from the code: the error codes and, for each published JSON schema, the paths it
// accepts, the fields it requires and the values its enums allow. test/contract.test.ts compares it with contract.json, the
// surface as it was last recorded: within a major version the surface only grows.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MESSAGES } from "../../src/messages.js";

export interface Surface {
  errorCodes: string[];
  /** By schema file: every path ("/router/port", "/bricks/*", "/services/[]/name"), the required ones, the enums. */
  schemas: Record<string, { paths: string[]; required: string[]; enums: Record<string, string[]> }>;
}

export const SCHEMAS = ["plugin-manifest.schema.json", "platform.schema.json", "platform-lock.schema.json", "status-runtime.schema.json"];

type Schema = Record<string, unknown>;

function schemaSurface(root: Schema): Surface["schemas"][string] {
  const paths = new Set<string>();
  const required = new Set<string>();
  const enums = new Map<string, Set<string>>();
  const resolveRef = (ref: string): Schema => {
    // Only references inside the same file: #/$defs/name.
    let node: unknown = root;
    for (const part of ref.replace(/^#\//, "").split("/")) node = (node as Schema)[part];
    return node as Schema;
  };
  const walk = (s: unknown, at: string, seen: Set<string>) => {
    if (s === null || typeof s !== "object") return;
    const schema = s as Schema;
    if (typeof schema.$ref === "string") {
      // A recursive definition is walked once per path.
      if (seen.has(schema.$ref)) return;
      walk(resolveRef(schema.$ref), at, new Set([...seen, schema.$ref]));
    }
    const values = [...(Array.isArray(schema.enum) ? schema.enum : []), ...("const" in schema ? [schema.const] : [])];
    if (values.length) {
      const set = enums.get(at) ?? new Set<string>();
      for (const v of values) set.add(JSON.stringify(v));
      enums.set(at, set);
    }
    for (const r of Array.isArray(schema.required) ? (schema.required as string[]) : []) required.add(`${at}/${r}`);
    for (const [k, v] of Object.entries((schema.properties as Schema | undefined) ?? {})) {
      paths.add(`${at}/${k}`);
      walk(v, `${at}/${k}`, seen);
    }
    for (const v of Object.values((schema.patternProperties as Schema | undefined) ?? {})) {
      paths.add(`${at}/*`);
      walk(v, `${at}/*`, seen);
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      paths.add(`${at}/*`);
      walk(schema.additionalProperties, `${at}/*`, seen);
    }
    if (schema.items && typeof schema.items === "object") {
      paths.add(`${at}/[]`);
      walk(schema.items, `${at}/[]`, seen);
    }
    for (const key of ["allOf", "anyOf", "oneOf"]) for (const b of (schema[key] as unknown[] | undefined) ?? []) walk(b, at, seen);
    // A condition (`if`) requires nothing: what it leads to (`then`, `else`) may.
    for (const key of ["then", "else"]) if (schema[key]) walk(schema[key], at, seen);
  };
  walk(root, "", new Set());
  return {
    paths: [...paths].sort(),
    required: [...required].sort(),
    enums: Object.fromEntries([...enums].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()])),
  };
}

export function currentSurface(pkg: string): Surface {
  return {
    errorCodes: Object.keys(MESSAGES).sort(),
    schemas: Object.fromEntries(
      SCHEMAS.map((f) => [f, schemaSurface(JSON.parse(readFileSync(join(pkg, "schemas", f), "utf8")) as Schema)]),
    ),
  };
}

/** What a change of the surface breaks: something removed, or a field made required on an object that existed. */
export function breakingChanges(recorded: Surface, current: Surface): string[] {
  const out: string[] = [];
  const gone = (was: string[], now: string[]) => was.filter((x) => !now.includes(x));
  for (const c of gone(recorded.errorCodes, current.errorCodes)) out.push(`the error code ${c} is gone`);
  for (const [file, was] of Object.entries(recorded.schemas)) {
    const now = current.schemas[file];
    if (!now) {
      out.push(`the schema ${file} is gone`);
      continue;
    }
    for (const p of gone(was.paths, now.paths)) out.push(`${file}: ${p} is no longer accepted`);
    for (const r of now.required.filter((x) => !was.required.includes(x))) {
      // A required field of an object that is new breaks nothing: a file written before has no such object.
      const parent = r.slice(0, r.lastIndexOf("/"));
      if (parent === "" || was.paths.includes(parent)) out.push(`${file}: ${r} is now required`);
    }
    for (const [at, values] of Object.entries(was.enums))
      for (const v of gone(values, now.enums[at] ?? [])) out.push(`${file}: ${at} no longer allows ${v}`);
  }
  return out;
}

/** What a change of the surface adds: to record in contract.json, with the change. */
export function additions(recorded: Surface, current: Surface): string[] {
  const out: string[] = [];
  const added = (was: string[], now: string[]) => now.filter((x) => !was.includes(x));
  for (const c of added(recorded.errorCodes, current.errorCodes)) out.push(`the error code ${c}`);
  for (const [file, now] of Object.entries(current.schemas)) {
    const was = recorded.schemas[file] ?? { paths: [], required: [], enums: {} };
    for (const p of added(was.paths, now.paths)) out.push(`${file}: ${p}`);
    for (const [at, values] of Object.entries(now.enums))
      for (const v of added(was.enums[at] ?? [], values)) out.push(`${file}: ${at} allows ${v}`);
  }
  return out;
}
