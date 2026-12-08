// plugbricks as one executable (D64, stage 3): the CLI, its schemas, templates and admin page, and the Node that runs them, in a single
// file that needs no Node on the machine (Node's single executable applications, built by scripts/build-standalone.mjs).
//
// Three things differ inside it, and this module is where they are told apart:
// - the files that sit next to the code (schemas, templates, package.json, the admin's page, the programs of a scheduled backup)
//   are assets of the executable, not files: `packageFile` and `packageText` give them from the disk when plugbricks is run from
//   its package, and from the executable's assets otherwise (extracted to a folder that is removed when the process ends);
// - the programs that plugbricks starts with `process.execPath` (the registry's client, S3, a few one-line scripts) would start the
//   whole CLI again, since the executable is plugbricks: `nodeEval` and `nodeProgram` say how to start them in each case, and
//   `internal.ts` is what the executable runs when it is started that way;
// - a package that is loaded with a `require` at run time is one the build put inside (node-require.ts).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getAsset, getRawAsset, isSea } from "node:sea";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let forced: boolean | undefined;
/** For the tests: pretend to be, or not to be, the executable. Nothing else calls it. */
export function forceStandalone(value: boolean | undefined): void {
  forced = value;
}

/** Whether this is the single executable, and not plugbricks run from its package. */
export function isStandalone(): boolean {
  if (forced !== undefined) return forced;
  try {
    return isSea();
  } catch {
    return false;
  }
}

/** The first argument of the executable when plugbricks starts it as one of its own programs (see internal.ts). */
export const INTERNAL = "__internal";

// ---------- the files next to the code ----------

/** The package's own folder: this file is in src/ or in dist/, one level below it. */
const packageRoot = () => fileURLToPath(new URL("../", import.meta.url));

/** The keys of the assets: written by the build, so that a folder can be listed. */
function assetKeys(): string[] {
  return JSON.parse(getAsset("asset-index.json", "utf8")) as string[];
}

let extracted: string | undefined;
/** A folder of this process, made when the first asset is needed and removed when the process ends. */
function extractionRoot(): string {
  if (extracted) return extracted;
  const dir = mkdtempSync(join(tmpdir(), "plugbricks-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  process.on("exit", remove);
  // A signal ends the process without an exit event (the admin is stopped with Ctrl-C): remove, then end it as the signal would.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      remove();
      process.kill(process.pid, signal);
    });
  extracted = dir;
  return dir;
}

/**
 * A file or a folder of the package, as a path on the disk: `schemas`, `templates/node/api`, `package.json`. From the package it is
 * where it is; from the executable it is a copy, made once per process.
 */
export function packageFile(rel: string): string {
  if (!isStandalone()) return join(packageRoot(), rel);
  const root = extractionRoot();
  const target = join(root, rel);
  if (existsSync(target)) return target;
  const keys = assetKeys().filter((k) => k === rel || k.startsWith(`${rel}/`));
  if (keys.length === 0) throw new Error(`plugbricks: "${rel}" is not in this executable`);
  for (const key of keys) {
    const file = join(root, key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, new Uint8Array(getRawAsset(key)));
  }
  return target;
}

/** A text file of the package, with the same names as `packageFile`. */
export function packageText(rel: string): string {
  return isStandalone() ? getAsset(rel, "utf8") : readFileSync(join(packageRoot(), rel), "utf8");
}

// ---------- the programs that start the executable again ----------

export interface Command {
  cmd: string;
  args: string[];
}

/** A script of a line or two, with its arguments (`process.argv.slice(1)` in the script): `node -e`, or the executable's own `eval`. */
export function nodeEval(script: string, ...args: string[]): Command {
  return isStandalone()
    ? { cmd: process.execPath, args: [INTERNAL, "eval", script, ...args] }
    : { cmd: process.execPath, args: ["-e", script, ...args] };
}

/** One of the executable's own programs, by its name (see internal.ts). */
export function internalCommand(name: "oci" | "s3" | "schema-diff"): Command {
  return { cmd: process.execPath, args: [INTERNAL, name] };
}

/** One of plugbricks' programs that reads one operation on its standard input (the registry's client, S3): its file, or its name in the executable. */
export function nodeProgram(name: "oci" | "s3", file: string): Command {
  return isStandalone() ? internalCommand(name) : { cmd: process.execPath, args: ["--no-warnings", file] };
}
