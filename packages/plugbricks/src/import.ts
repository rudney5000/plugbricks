// `plugbricks import <supergraph.yaml>` (D66): a team that runs Apollo Federation brings its subgraphs without moving them. The file
// that Rover reads names each subgraph, its address and where its schema is; plugbricks writes one brick per subgraph in bricks/ (no
// service, the address and the schema, as D33 federates a subgraph that runs elsewhere) and adds it, with the check that the subgraphs
// compose (with Cosmo's composition, not Apollo's). A subgraph that cannot be imported is named with its reason and the others go on.
//
// What is read, and what is not (checked against the documentation of Rover): `subgraphs.<name>.routing_url`, and `schema.file` or
// `schema.subgraph_url` (the schema read once, with `_service { sdl }`, from this machine). `${env.VAR}` and `${env.VAR:-default}` are
// expanded; the headers of an introspection are used for that one call and written nowhere. A GraphOS graph ref (`schema.graphref`)
// is not read: it needs an Apollo API key, which plugbricks does not keep. `federation_version` is not used: Apollo's composition
// is not run here.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { issue } from "./issues.js";
import { addBrick, BRICK_FOLDER, isBrickName, PlugbricksError, readProject } from "./platform.js";
import { fetchServiceSdl } from "./schemacheck.js";

export interface ImportedSubgraph {
  /** The name in supergraph.yaml. */
  subgraph: string;
  /** The brick written and added. */
  brick: string;
  /** The address the router calls. */
  url: string;
  /** What was changed from what the file said, said to the person: a name, a loopback address. */
  notes: string[];
  /** Where the schema came from. */
  schema: "file" | "introspection";
}

export interface ImportReport {
  imported: ImportedSubgraph[];
  skipped: { subgraph: string; reason: string }[];
  /** The file itself: what it said that plugbricks does not use. */
  notes: string[];
}

const MAX_SCHEMA_BYTES = 5 * 1024 * 1024;
const LOOPBACK = /^(localhost|0\.0\.0\.0|127(\.\d{1,3}){3}|\[?::1\]?)$/i;
/** What a brick named in the project may be called here; a number or a dash cannot start one. */
const brickNameOf = (subgraph: string): string =>
  subgraph
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** `${env.VAR}` and `${env.VAR:-default}`, as Rover expands them; anything else between `${` and `}` is not understood. */
function expand(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(/\$\{([^}]*)\}/g, (whole, inner: string) => {
    const m = /^env\.([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/s.exec(inner);
    if (!m) throw new Error(`${whole} is not understood (only \${env.NAME} and \${env.NAME:-default} are)`);
    const value = env[m[1]] ?? m[2];
    if (value === undefined) throw new Error(`the variable ${m[1]} is not set`);
    return value;
  });
}

/** What one entry of `subgraphs` gives, or why it cannot be imported. */
function read(
  entry: unknown,
  dir: string,
  env: NodeJS.ProcessEnv,
): { url: string; sdl: string; schema: "file" | "introspection"; notes: string[] } {
  const e = entry as { routing_url?: unknown; schema?: Record<string, unknown> } | null;
  if (typeof e !== "object" || e === null || typeof e.schema !== "object" || e.schema === null) throw new Error("it has no schema section");
  const notes: string[] = [];
  const source = e.schema;
  const file = source.file;
  const introspect = source.subgraph_url;
  if (source.graphref !== undefined) {
    throw new Error(
      "its schema is a GraphOS graph ref, which needs an Apollo API key that plugbricks does not keep: give a schema.file instead",
    );
  }
  if ((typeof file === "string") === (typeof introspect === "string"))
    throw new Error("its schema must be a file or a subgraph_url, one of the two");

  const rawUrl = typeof e.routing_url === "string" ? e.routing_url : typeof introspect === "string" ? introspect : undefined;
  if (rawUrl === undefined) throw new Error("it has no routing_url");
  let url: URL;
  let written: string;
  try {
    written = expand(rawUrl, env);
    url = new URL(written);
  } catch (err) {
    throw new Error(`its routing_url is not usable: ${(err as Error).message}`, { cause: err });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`its routing_url is not an http or https address`);
  if (url.username !== "" || url.password !== "")
    throw new Error("its routing_url carries a user name or a password, which must not be written in a brick");
  if (LOOPBACK.test(url.hostname)) {
    // Inside its container the router's loopback is the router: a service of this machine is host.docker.internal (D33).
    notes.push(`${url.hostname} became host.docker.internal: the router, in its container, reaches this machine by that name`);
    url.hostname = "host.docker.internal";
  }

  let sdl: string;
  if (typeof file === "string") {
    const path = resolve(dir, expand(file, env));
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`its schema file ${file} does not exist`);
    if (statSync(path).size > MAX_SCHEMA_BYTES) throw new Error(`its schema file ${file} is larger than ${MAX_SCHEMA_BYTES} bytes`);
    sdl = readFileSync(path, "utf8");
  } else {
    const headers = source.introspection_headers;
    const expanded =
      typeof headers === "object" && headers !== null
        ? Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, expand(String(v), env)]))
        : undefined;
    const got = fetchServiceSdl(expand(introspect as string, env), expanded);
    if ("error" in got) throw new Error(`its schema could not be read from ${introspect as string}: ${got.error}`);
    sdl = got.sdl;
  }
  if (sdl.trim() === "") throw new Error("its schema is empty");
  // The address as it was written: URL adds a slash to a bare origin, which nobody wrote.
  const address = url.pathname === "/" && !written.endsWith("/") && !url.search && !url.hash ? url.href.slice(0, -1) : url.href;
  return { url: address, sdl, schema: typeof file === "string" ? "file" : "introspection", notes };
}

/**
 * Writes one brick per subgraph of `supergraphFile` in the project's bricks/ and adds it. The subgraphs are added until none more
 * can be: one that extends another's entity only composes once that one is in, so a refusal is tried again after the others.
 */
export function importSupergraph(root: string, supergraphFile: string, env: NodeJS.ProcessEnv = process.env): ImportReport {
  const project = readProject(root);
  const file = resolve(supergraphFile);
  if (!existsSync(file) || !statSync(file).isFile())
    throw new PlugbricksError([issue("IMPORT_FILE_UNREADABLE", "", { file: supergraphFile, detail: "it does not exist" })]);
  let doc: unknown;
  try {
    doc = parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new PlugbricksError([
      issue("IMPORT_FILE_UNREADABLE", "", {
        file: supergraphFile,
        detail: `it is not valid YAML (${(e as Error).message.split("\n")[0]})`,
      }),
    ]);
  }
  const subgraphs = (doc as { subgraphs?: unknown } | null)?.subgraphs;
  if (typeof subgraphs !== "object" || subgraphs === null || Array.isArray(subgraphs) || Object.keys(subgraphs).length === 0) {
    throw new PlugbricksError([issue("IMPORT_FILE_UNREADABLE", "", { file: supergraphFile, detail: 'it has no "subgraphs" to import' })]);
  }

  const report: ImportReport = { imported: [], skipped: [], notes: [] };
  const version = (doc as { federation_version?: unknown }).federation_version;
  if (version !== undefined) {
    report.notes.push(
      `federation_version ${String(version)} is not used: the subgraphs are composed here with Cosmo's composition, not Apollo's`,
    );
  }

  const candidates: { subgraph: string; brick: string; dir: string; item: ImportedSubgraph }[] = [];
  const taken = new Set(Object.keys(project.lock.bricks));
  for (const [subgraph, entry] of Object.entries(subgraphs).sort(([a], [b]) => a.localeCompare(b))) {
    const skip = (reason: string) => report.skipped.push({ subgraph, reason });
    const brick = brickNameOf(subgraph);
    if (!isBrickName(brick)) {
      skip(`"${subgraph}" cannot become a brick name (lowercase letters, digits and dashes, starting with a letter)`);
      continue;
    }
    if (taken.has(brick)) {
      skip(`a brick named ${brick} exists already`);
      continue;
    }
    const folder = join(project.root, BRICK_FOLDER, brick);
    if (existsSync(folder)) {
      skip(`${BRICK_FOLDER}/${brick} exists already: it is not overwritten`);
      continue;
    }
    let got;
    try {
      got = read(entry, dirname(file), env);
    } catch (e) {
      skip((e as Error).message);
      continue;
    }
    taken.add(brick);
    const notes = brick !== subgraph ? [`named ${brick}: a brick name is lowercase letters, digits and dashes`, ...got.notes] : got.notes;
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "schema.graphql"), got.sdl.endsWith("\n") ? got.sdl : `${got.sdl}\n`);
    writeFileSync(
      join(folder, "plugin.json"),
      JSON.stringify(
        {
          name: brick,
          version: "0.1.0",
          description: `The subgraph "${subgraph}" of an Apollo federation, imported from ${supergraphFile} (D66): it runs where it ran, and the router calls it at ${got.url}.`,
          tags: ["imported"],
          services: [],
          subgraph: { url: got.url, schema: "schema.graphql" },
        },
        null,
        2,
      ) + "\n",
    );
    candidates.push({ subgraph, brick, dir: folder, item: { subgraph, brick, url: got.url, notes, schema: got.schema } });
  }

  // Added until no more can be: an entity extended by one subgraph exists in another that must be in first.
  let pending = candidates;
  const reasons = new Map<string, string>();
  for (let progress = true; progress && pending.length;) {
    progress = false;
    for (const c of [...pending]) {
      try {
        addBrick(root, c.dir, { byName: c.brick });
      } catch (e) {
        if (!(e instanceof PlugbricksError)) throw e;
        reasons.set(c.subgraph, e.issues.map((i) => i.message).join("; "));
        continue;
      }
      report.imported.push(c.item);
      pending = pending.filter((p) => p !== c);
      progress = true;
    }
  }
  for (const c of pending) {
    rmSync(c.dir, { recursive: true, force: true });
    report.skipped.push({ subgraph: c.subgraph, reason: reasons.get(c.subgraph) ?? "it was not added" });
  }
  report.imported.sort((a, b) => a.subgraph.localeCompare(b.subgraph));
  report.skipped.sort((a, b) => a.subgraph.localeCompare(b.subgraph));
  return report;
}
