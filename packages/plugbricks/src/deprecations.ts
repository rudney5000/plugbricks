// Deprecations (D64): what the contract still accepts but will drop. A field of platform.json or of a brick's plugin.json
// is announced here one minor version before the major that removes it; until then every command warns of it on standard
// error and `check` reports it, so that a CI sees it before the major comes. Each says what to write instead.
//
// The list is empty: nothing is deprecated yet. An entry is added with the change that deprecates, never removed before
// the major version named in `removedIn`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { issue, type Issue } from "./issues.js";

export type ContractFile = "platform.json" | "plugin.json";

export interface Deprecation {
  file: ContractFile;
  /** A JSON pointer; a segment `*` stands for any key of an object or any index of an array (`/bricks/*` is every brick). */
  path: string;
  /** The version that deprecated it, and the major that removes it. */
  since: string;
  removedIn: string;
  /** What to write instead. */
  instead: string;
}

export const DEPRECATIONS: Deprecation[] = [];

/** The concrete pointers of a document that a pattern names, `*` matching any key or index. */
export function matchPointer(doc: unknown, pattern: string): string[] {
  const segments = pattern.split("/").slice(1);
  const out: string[] = [];
  const walk = (node: unknown, i: number, at: string) => {
    if (i === segments.length) {
      out.push(at);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const key = segments[i].replace(/~1/g, "/").replace(/~0/g, "~");
    const keys = key === "*" ? Object.keys(node) : Object.hasOwn(node, key) ? [key] : [];
    for (const k of keys) walk((node as Record<string, unknown>)[k], i + 1, `${at}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`);
  };
  walk(doc, 0, "");
  return out;
}

/** The deprecated fields a document holds, as warnings: `shown` is how the file is named in them. */
export function deprecatedFields(file: ContractFile, doc: unknown, shown: string, list: Deprecation[] = DEPRECATIONS): Issue[] {
  return list
    .filter((d) => d.file === file)
    .flatMap((d) =>
      matchPointer(doc, d.path).map((at) =>
        issue("DEPRECATED_FIELD", `${shown}#${at}`, { since: d.since, removedIn: d.removedIn, instead: d.instead }),
      ),
    );
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

/**
 * The deprecated fields of a project: its platform.json, its environments and the manifests of its installed bricks. Nothing when it is not
 * a project, or a file cannot be read: the command says that itself.
 */
export function projectDeprecations(root: string, list: Deprecation[] = DEPRECATIONS): Issue[] {
  if (list.length === 0 || !existsSync(join(root, "platform.json"))) return [];
  const out = deprecatedFields("platform.json", readJson(join(root, "platform.json")), "platform.json", list);
  // An environment (D53) is written as platform.json is, and merged over it.
  const environments = join(root, "environments");
  if (existsSync(environments))
    for (const f of readdirSync(environments)
      .filter((n) => n.endsWith(".json"))
      .sort())
      out.push(...deprecatedFields("platform.json", readJson(join(environments, f)), `environments/${f}`, list));
  const bricks = join(root, ".platform/bricks");
  if (existsSync(bricks))
    for (const name of readdirSync(bricks).sort()) {
      const manifest = join(bricks, name, "plugin.json");
      if (existsSync(manifest))
        out.push(...deprecatedFields("plugin.json", readJson(manifest), `.platform/bricks/${name}/plugin.json`, list));
    }
  return out;
}
