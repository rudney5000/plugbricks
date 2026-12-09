// Environments (D53): one platform, the values that differ between a laptop, a test cluster and production. A file
// `environments/<name>.json` next to platform.json holds an overlay of the few fields that may differ; `--env <name>`
// (or PLUGBRICKS_ENV) reads platform.json with that overlay on top. The bricks, their versions and the lock stay common:
// the same platform, not three. An overlay can change where and how the platform runs (the router's port and image, the
// registries and the mirror, the namespace, the company network, the port of a web brick), and switch an installed brick
// off (a mail catcher in development only); it can neither add a brick nor change what a brick is.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { issue, type Issue } from "./issues.js";
import { PlugbricksError, type Platform } from "./platform.js";

export const ENVIRONMENTS_DIR = "environments";
const ENVIRONMENT_NAME = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
/** An overlay is a few lines; a file much larger than that is not one. */
const MAX_BYTES = 256 * 1024;
/** What an overlay may hold at the top. `name` and the bricks' sources are what makes this platform this platform. */
const TOP_LEVEL = ["$schema", "router", "registries", "images", "kubernetes", "network", "observability", "secrets", "backup", "bricks"];
/** What an overlay may change in an installed brick: whether it is deployed, where it is served (here or by a system of the company, D55), the port of its pages, and its replicas, resources and volumes on Kubernetes (D57). */
const BRICK_FIELDS = ["enabled", "webPort", "subgraphPort", "external", "kubernetes"];

let active: string | undefined;

/** The environment the commands read now, or undefined: platform.json as it is. */
export const activeEnvironment = (): string | undefined => active;

/**
 * Runs `fn` with the environment `name` active (none when undefined), then puts the previous one back. The commands read
 * the project through readProject, which applies it: nothing else has to know.
 */
export function withEnvironment<T>(name: string | undefined, fn: () => T): T {
  const before = active;
  active = name;
  try {
    return fn();
  } finally {
    active = before;
  }
}

export const isEnvironmentName = (name: string): boolean => ENVIRONMENT_NAME.test(name);

/** The environments of a project: the names of the files of environments/, sorted. */
export function environmentNames(root: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(join(root, ENVIRONMENTS_DIR));
  } catch {
    return [];
  }
  return entries
    .filter((f) => f.endsWith(".json") && isEnvironmentName(f.slice(0, -".json".length)))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

const here = (name: string, pointer = "") => `${ENVIRONMENTS_DIR}/${name}.json#${pointer}`;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The overlay of one environment, read from environments/<name>.json: a regular file, a JSON object. */
export function readEnvironment(root: string, name: string): Record<string, unknown> {
  if (!isEnvironmentName(name)) throw new PlugbricksError([issue("ENVIRONMENT_NAME_INVALID", "", { name })]);
  const file = join(root, ENVIRONMENTS_DIR, `${name}.json`);
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    const known = environmentNames(root);
    throw new PlugbricksError([
      issue("ENVIRONMENT_NOT_FOUND", "", {
        name,
        available: known.length ? known.join(", ") : `none: write ${ENVIRONMENTS_DIR}/${name}.json`,
      }),
    ]);
  }
  if (!stat.isFile())
    throw new PlugbricksError([
      issue("ENVIRONMENT_FILE_INVALID", here(name), { name, reason: "it is not a regular file (a link or a folder)" }),
    ]);
  if (stat.size > MAX_BYTES)
    throw new PlugbricksError([issue("ENVIRONMENT_FILE_INVALID", here(name), { name, reason: "it is too large for an overlay" })]);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new PlugbricksError([
      issue("ENVIRONMENT_FILE_INVALID", here(name), { name, reason: `it is not valid JSON (${(e as Error).message})` }),
    ]);
  }
  if (!isObject(value))
    throw new PlugbricksError([issue("ENVIRONMENT_FILE_INVALID", here(name), { name, reason: "it must be a JSON object" })]);
  return value;
}

/** What an overlay may not hold: a field outside TOP_LEVEL, a brick that is not installed, a field of a brick beyond BRICK_FIELDS. */
export function checkEnvironment(name: string, overlay: Record<string, unknown>, platform: Platform): Issue[] {
  const out: Issue[] = [];
  for (const key of Object.keys(overlay)) {
    if (!TOP_LEVEL.includes(key)) out.push(issue("ENVIRONMENT_FIELD_NOT_ALLOWED", here(name, `/${key}`), { name, field: key }));
  }
  const bricks = overlay.bricks;
  if (bricks === undefined) return out;
  if (!isObject(bricks)) {
    out.push(issue("ENVIRONMENT_FILE_INVALID", here(name, "/bricks"), { name, reason: '"bricks" must be an object' }));
    return out;
  }
  for (const [brick, value] of Object.entries(bricks)) {
    if (!Object.hasOwn(platform.bricks, brick)) {
      out.push(issue("ENVIRONMENT_UNKNOWN_BRICK", here(name, `/bricks/${brick}`), { name, brick }));
      continue;
    }
    if (!isObject(value)) {
      out.push(issue("ENVIRONMENT_FILE_INVALID", here(name, `/bricks/${brick}`), { name, reason: `"${brick}" must be an object` }));
      continue;
    }
    for (const field of Object.keys(value)) {
      if (!BRICK_FIELDS.includes(field)) {
        out.push(
          issue("ENVIRONMENT_FIELD_NOT_ALLOWED", here(name, `/bricks/${brick}/${field}`), { name, field: `bricks.${brick}.${field}` }),
        );
      }
    }
  }
  return out;
}

/** Objects are merged field by field, anything else (a number, a text, a list) is replaced by the overlay's. */
function merge(base: unknown, over: unknown): unknown {
  if (!isObject(base) || !isObject(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = Object.hasOwn(base, k) ? merge(base[k], v) : v;
  return out;
}

/**
 * platform.json with the overlay of the environment `name` on top, as a value to validate and use like platform.json
 * itself. The project's files are never written from it: see readProject.
 */
export function applyEnvironment(root: string, platform: Platform, name: string): unknown {
  const overlay = readEnvironment(root, name);
  const issues = checkEnvironment(name, overlay, platform);
  if (issues.length) throw new PlugbricksError(issues);
  // "$schema" is the editor's business, it never reaches the platform.
  const values = { ...overlay };
  delete values.$schema;
  return merge(platform, values);
}
