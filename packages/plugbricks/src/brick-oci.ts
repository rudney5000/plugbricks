// Bricks in an OCI registry (D62): `plugbricks brick push <dir> oci://…` publishes a brick's folder as an OCI artifact,
// and `add oci://…` (or a name found in the `catalogues` of platform.json) installs it. The artifact holds the same files
// `add` copies and hashes, in a tar written the same way every time: the same brick gives the same digest. The digest is
// recorded with the reference, in the lock and in platform.json, so the brick installed is the one that was pulled.
//
// The requests are made by oci.ts in a child Node process (plugbricks runs synchronously); its credentials come from the
// platform's `registries` (D51) or from the machine's `docker login`, on the child's standard input.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { issue, type Issue } from "./issues.js";
import {
  BRICK_ARTIFACT_TYPE,
  EMPTY_CONFIG,
  MAX_LAYER_BYTES,
  OCI_LAYER,
  OCI_MANIFEST,
  sha256,
  type OciCredentials,
  type OciManifest,
  type OciPulled,
  type OciPushed,
  type OciRepository,
  type OciRequest,
  type OciTags,
} from "./oci.js";
import {
  compareVersions,
  listBrickFiles,
  normalizeLineEndings,
  PlugbricksError,
  readBrickFolder,
  readProject,
  type Project,
} from "./platform.js";
import { readRegistryCredentials } from "./registries.js";
import { defaultExec, type Exec } from "./runtime.js";
import { judge, verifyImages, type TrustResult } from "./trust.js";

export const OCI_SCHEME = "oci://";

/** What a brick reference names: oci://<registry>/<repository>[:<tag>][@sha256:<digest>]. */
export interface BrickReference {
  registry: string;
  repository: string;
  tag?: string;
  digest?: string;
}

export interface OciDeps {
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  /** Where the folders of pulled bricks are made; the system's temporary folder by default. */
  tmp?: string;
}

const REPOSITORY = /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

export const isOciReference = (arg: string) => arg.startsWith(OCI_SCHEME);

const invalid = (reference: string, detail: string) => new PlugbricksError([issue("OCI_REFERENCE_INVALID", "", { reference, detail })]);

/** Reads a brick reference; `repositoryOnly` is a catalogue's: a registry and a path, with neither tag nor digest. */
export function parseBrickReference(reference: string, repositoryOnly = false): BrickReference {
  if (!isOciReference(reference)) throw invalid(reference, `it does not start with ${OCI_SCHEME}`);
  let rest = reference.slice(OCI_SCHEME.length);
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at !== -1) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) throw invalid(reference, `"${digest}" is not a sha256 digest`);
  }
  const slash = rest.indexOf("/");
  if (slash <= 0) throw invalid(reference, "it names a registry and a path on it, such as oci://harbor.example.com/bricks/postgres");
  const registry = rest.slice(0, slash);
  let repository = rest.slice(slash + 1);
  let tag: string | undefined;
  const colon = repository.lastIndexOf(":");
  if (colon !== -1) {
    tag = repository.slice(colon + 1);
    repository = repository.slice(0, colon);
    if (!TAG.test(tag)) throw invalid(reference, `"${tag}" is not a tag`);
  }
  if (!/^[A-Za-z0-9.-]+(:\d+)?$/.test(registry) && !/^\[[0-9a-fA-F:]+\](:\d+)?$/.test(registry))
    throw invalid(reference, `"${registry}" is not a registry's host`);
  if (!REPOSITORY.test(repository))
    throw invalid(reference, `"${repository}" is not a repository path (lowercase letters, digits, . _ - and /)`);
  if (repositoryOnly && (tag !== undefined || digest !== undefined))
    throw invalid(reference, "a catalogue is a registry and a path, without a tag or a digest: the bricks are found under it by name");
  return { registry, repository, ...(tag !== undefined ? { tag } : {}), ...(digest !== undefined ? { digest } : {}) };
}

export const formatReference = (r: BrickReference) =>
  `${OCI_SCHEME}${r.registry}/${r.repository}${r.tag !== undefined ? `:${r.tag}` : ""}${r.digest !== undefined ? `@${r.digest}` : ""}`;

/** http on this machine only, as a registry for tests or a local cache; everywhere else https. */
export function isLoopbackRegistry(registry: string): boolean {
  const host = registry.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

// ---------- the tar of a brick ----------

const BLOCK = 512;

function header(name: string, size: number, mode: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  let prefix = "";
  let short = name;
  if (Buffer.byteLength(name) > 100) {
    // ustar keeps a long path in two fields: a prefix of up to 155 bytes and a name of up to 100, cut at a "/".
    const cut = name.lastIndexOf("/", name.length - 1);
    let i = cut;
    while (i > 0 && (Buffer.byteLength(name.slice(0, i)) > 155 || Buffer.byteLength(name.slice(i + 1)) > 100))
      i = name.lastIndexOf("/", i - 1);
    if (i <= 0)
      throw new PlugbricksError([
        issue("BRICK_PATH_NOT_PORTABLE", "", {
          brick: name.split("/")[0],
          detail: `the path "${name}" is too long for the brick's archive; shorten it`,
        }),
      ]);
    prefix = name.slice(0, i);
    short = name.slice(i + 1);
  }
  const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, "0") + "\0";
  h.write(short, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii");
  h.write(octal(0, 8), 116, 8, "ascii");
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(0, 12), 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write("0", 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

/**
 * The brick's folder as a tar compressed with gzip: the files `add` copies, with the line endings it writes, in sorted
 * order, with no owner, no time and a mode of 644 or 755. The same files give the same bytes, so the same digest.
 */
export function packBrick(dir: string, brick: string): Buffer {
  const parts: Buffer[] = [];
  for (const f of listBrickFiles(dir, brick)) {
    const data = normalizeLineEndings(readFileSync(join(dir, f)));
    const mode = statSync(join(dir, f)).mode & 0o111 ? 0o755 : 0o644;
    parts.push(header(f, data.length, mode), data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  const gz = gzipSync(Buffer.concat(parts), { level: 9 });
  // The operating system byte of the gzip header says "unknown", so that Windows and Linux give the same bytes.
  gz[9] = 0xff;
  return gz;
}

/** Writes the files of a brick's archive into `dest`; anything but plain files with safe relative paths is refused. */
export function unpackBrick(gz: Buffer, dest: string, reference: string): void {
  const bad = (detail: string) => new PlugbricksError([issue("OCI_BRICK_INVALID", "", { reference, detail })]);
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: MAX_LAYER_BYTES * 4 });
  } catch (e) {
    throw bad(`its layer is not a gzip archive of a brick (${(e as Error).message})`);
  }
  const seen = new Set<string>();
  const text = (b: Buffer) => {
    const z = b.indexOf(0);
    return b.subarray(0, z === -1 ? b.length : z).toString("utf8");
  };
  for (let at = 0; at + BLOCK <= tar.length;) {
    const h = tar.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (parseInt(text(h.subarray(148, 156)).trim(), 8) !== sum) throw bad("its archive is damaged (a header's checksum is wrong)");
    const prefix = text(h.subarray(345, 500));
    const name = (prefix ? `${prefix}/` : "") + text(h.subarray(0, 100));
    const size = parseInt(text(h.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 0x30);
    at += BLOCK;
    if (!Number.isInteger(size) || size < 0 || at + size > tar.length) throw bad(`its archive is cut short at "${name}"`);
    if (type === "5") {
      at += Math.ceil(size / BLOCK) * BLOCK;
      continue;
    }
    if (type !== "0") throw bad(`"${name}" is not a plain file (a link, a device or an extension header): a brick holds files only`);
    const parts = name.split("/");
    if (
      !name ||
      name.startsWith("/") ||
      name.includes("\\") ||
      name.includes("\0") ||
      /^[A-Za-z]:/.test(name) ||
      parts.some((p) => p === "" || p === "." || p === "..")
    )
      throw bad(`"${name}" is not a path inside the brick`);
    if (seen.has(name)) throw bad(`"${name}" is twice in its archive`);
    seen.add(name);
    const file = join(dest, ...parts);
    mkdirSync(dirname(file), { recursive: true });
    const mode = parseInt(text(h.subarray(100, 108)).trim() || "644", 8) & 0o111 ? 0o755 : 0o644;
    writeFileSync(file, tar.subarray(at, at + size), { mode });
    chmodSync(file, mode);
    at += Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!seen.has("plugin.json")) throw bad("its archive has no plugin.json at its root");
}

// ---------- credentials ----------

/** The names a registry has in Docker's config.json. */
const dockerNames = (registry: string) => [registry, `https://${registry}`, `http://${registry}`];

/**
 * The credentials of a registry: those the platform names in `registries` (D51), or the machine's `docker login` (its
 * config.json, or the credential helper it names). None: the registry is asked without, as a public one is.
 */
export function registryCredentials(project: Project | undefined, registry: string, deps: OciDeps = {}): OciCredentials | undefined {
  const secret = project?.platform.registries?.[registry]?.secret;
  if (project && secret !== undefined) {
    const c = readRegistryCredentials(project.root, registry, secret);
    if (!c.ok) throw new PlugbricksError([c.issue]);
    return c.value;
  }
  const env = deps.env ?? process.env;
  const home = env.HOME ?? env.USERPROFILE ?? "";
  let config: {
    auths?: Record<string, { auth?: string; username?: string; password?: string; identitytoken?: string }>;
    credHelpers?: Record<string, string>;
    credsStore?: string;
  };
  try {
    config = JSON.parse(readFileSync(join(env.DOCKER_CONFIG ?? join(home, ".docker"), "config.json"), "utf8"));
  } catch {
    return undefined;
  }
  for (const n of dockerNames(registry)) {
    const a = config.auths?.[n];
    if (a?.username && a.password) return { username: a.username, password: a.password };
    if (a?.auth) {
      const text = Buffer.from(a.auth, "base64").toString("utf8");
      const colon = text.indexOf(":");
      if (colon > 0) return { username: text.slice(0, colon), password: text.slice(colon + 1) };
    }
  }
  const helper = dockerNames(registry)
    .map((n) => config.credHelpers?.[n])
    .find((h) => h !== undefined);
  const store = helper ?? (dockerNames(registry).some((n) => config.auths?.[n] !== undefined) ? config.credsStore : undefined);
  if (!store || !/^[A-Za-z0-9._-]+$/.test(store)) return undefined;
  // Docker's credential helper protocol: the registry on standard input, {"Username","Secret"} on standard output.
  for (const n of dockerNames(registry).slice(0, 2)) {
    const r = (deps.exec ?? defaultExec)(`docker-credential-${store}`, ["get"], { cwd: tmpdir(), input: n, timeoutMs: 30_000 });
    if (r.status !== 0) continue;
    try {
      const c = JSON.parse(r.stdout) as { Username?: string; Secret?: string };
      // "<token>" is an identity token, for an OAuth exchange plugbricks does not make: the registry is asked without.
      if (c.Username && c.Secret && c.Username !== "<token>") return { username: c.Username, password: c.Secret };
    } catch {
      // Not the protocol's answer: as if there were no credentials.
    }
  }
  return undefined;
}

// ---------- the child process ----------

function ociProgram(): string {
  const built = fileURLToPath(new URL("./oci.js", import.meta.url));
  return existsSync(built) ? built : fileURLToPath(new URL("./oci.ts", import.meta.url));
}

function caFileOf(project: Project | undefined): string | undefined {
  const ca = (project?.platform as { network?: { caCertificates?: string } } | undefined)?.network?.caCertificates;
  return project && ca ? join(project.root, ca) : undefined;
}

function oci<T>(project: Project | undefined, r: BrickReference, action: string, op: OciRequest, deps: OciDeps): T {
  const credentials = registryCredentials(project, r.registry, deps);
  const repo: OciRepository = {
    registry: r.registry,
    repository: r.repository,
    insecure: isLoopbackRegistry(r.registry),
    ...(caFileOf(project) ? { caFile: caFileOf(project) } : {}),
    ...(credentials ? { credentials } : {}),
  };
  const res = (deps.exec ?? defaultExec)(process.execPath, ["--no-warnings", ociProgram()], {
    cwd: project?.root ?? tmpdir(),
    timeoutMs: 600_000,
    input: JSON.stringify({ ...repo, ...op }),
  });
  if (res.status !== 0 || res.error) {
    const detail = (res.stderr || res.error || res.stdout || "").trim().split("\n").slice(-3).join(" ") || "no answer";
    throw new PlugbricksError([issue("OCI_FAILED", "", { action, reference: formatReference(r), detail })]);
  }
  return JSON.parse(res.stdout || "{}") as T;
}

const projectAt = (root: string): Project | undefined => {
  try {
    return readProject(root);
  } catch {
    return undefined;
  }
};

// ---------- push ----------

export interface PushResult {
  name: string;
  version: string;
  /** The reference with its tag and digest, as `add` records it. */
  reference: string;
  digest: string;
  bytes: number;
}

/**
 * Publishes the brick of `dir` at `target`: its tag is the brick's version (given or not), and the last segment of the
 * path its name, so that a catalogue finds it by name and version. `root` is where the credentials of a platform are.
 */
export function pushBrick(root: string, dir: string, target: string, deps: OciDeps = {}): PushResult {
  const ref = parseBrickReference(target);
  if (ref.digest !== undefined) throw invalid(target, "a digest is what the registry gives: push to a tag, or to the path alone");
  const { m } = readBrickFolder(dir);
  const last = ref.repository.split("/").pop()!;
  const problems: Issue[] = [];
  if (last !== m.name) problems.push(issue("BRICK_REPOSITORY_NOT_NAME", "", { reference: target, last, brick: m.name }));
  if (ref.tag !== undefined && ref.tag !== m.version)
    problems.push(issue("BRICK_TAG_NOT_VERSION", "", { tag: ref.tag, brick: m.name, version: m.version }));
  if (problems.length) throw new PlugbricksError(problems);
  const tag = m.version;
  const layer = packBrick(dir, m.name);
  const layerDigest = `sha256:${sha256(layer)}`;
  const manifest: OciManifest = {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    artifactType: BRICK_ARTIFACT_TYPE,
    config: EMPTY_CONFIG,
    layers: [
      {
        mediaType: OCI_LAYER,
        digest: layerDigest,
        size: layer.length,
        annotations: { "org.opencontainers.image.title": `${m.name}.tar.gz` },
      },
    ],
    annotations: { "org.opencontainers.image.title": m.name, "org.opencontainers.image.version": m.version },
  };
  const tmp = mkdtempSync(join(deps.tmp ?? tmpdir(), "plugbricks-push-"));
  try {
    const file = join(tmp, "layer.tar.gz");
    writeFileSync(file, layer, { mode: 0o600 });
    const pushed = oci<OciPushed>(
      projectAt(root),
      { ...ref, tag },
      "push",
      {
        op: "push",
        tag,
        blobs: [
          { digest: EMPTY_CONFIG.digest, size: EMPTY_CONFIG.size, text: "{}" },
          { digest: layerDigest, size: layer.length, file },
        ],
        manifest: JSON.stringify(manifest),
      },
      deps,
    );
    return {
      name: m.name,
      version: m.version,
      reference: formatReference({ ...ref, tag, digest: pushed.digest }),
      digest: pushed.digest,
      bytes: layer.length,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- pull ----------

export interface PulledBrick {
  /** A folder of this user's with the brick's files; `remove` deletes it. */
  dir: string;
  /** The reference with its tag (when it had one) and the digest pulled: what the lock records. */
  source: string;
  digest: string;
  remove: () => void;
}

/** Pulls the brick a reference names into a new folder. A reference with a digest gets those bytes or nothing. */
export function pullBrick(root: string, reference: string | BrickReference, deps: OciDeps = {}): PulledBrick {
  const ref = typeof reference === "string" ? parseBrickReference(reference) : reference;
  if (ref.tag === undefined && ref.digest === undefined)
    throw invalid(formatReference(ref), "name a version (:1.2.0) or a digest (@sha256:…), or add the brick by its name from a catalogue");
  const dir = mkdtempSync(join(deps.tmp ?? tmpdir(), "plugbricks-brick-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    const layerFile = join(dir, ".layer.tar.gz");
    const pulled = oci<OciPulled>(projectAt(root), ref, "pull", { op: "pull", reference: ref.digest ?? ref.tag!, layerFile }, deps);
    const brick = join(dir, "brick");
    mkdirSync(brick);
    unpackBrick(readFileSync(layerFile), brick, formatReference(ref));
    rmSync(layerFile, { force: true });
    return { dir: brick, source: formatReference({ ...ref, digest: pulled.digest }), digest: pulled.digest, remove };
  } catch (e) {
    remove();
    throw e;
  }
}

// ---------- catalogues ----------

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * The brick `name` in the catalogues of platform.json (D62, stage 2), at `version` or at its highest version that is not
 * a pre-release. Found in none: CATALOGUE_BRICK_NOT_FOUND; in more than one: CATALOGUE_AMBIGUOUS, never one picked silently.
 */
export function findInCatalogues(root: string, name: string, version: string | undefined, deps: OciDeps = {}): BrickReference {
  const project = readProject(root);
  const catalogues = project.platform.catalogues ?? [];
  const found: BrickReference[] = [];
  const looked: string[] = [];
  for (const c of catalogues) {
    const base = parseBrickReference(c, true);
    const ref: BrickReference = { registry: base.registry, repository: `${base.repository}/${name}` };
    const t = oci<OciTags>(project, ref, "list the versions of", { op: "tags" }, deps);
    const versions = t.tags.filter((v) => VERSION.test(v));
    const pick =
      version !== undefined
        ? versions.find((v) => v === version)
        : versions
            .filter((v) => !v.includes("-"))
            .sort(compareVersions)
            .pop();
    looked.push(
      `${formatReference(ref)} (${!t.found ? "no such repository" : versions.length ? versions.sort(compareVersions).join(", ") : "no version"})`,
    );
    if (pick !== undefined) found.push({ ...ref, tag: pick });
  }
  if (found.length > 1)
    throw new PlugbricksError([
      issue("CATALOGUE_AMBIGUOUS", "", { name, found: found.map(formatReference).join(", "), example: formatReference(found[0]) }),
    ]);
  if (found.length === 0)
    throw new PlugbricksError([
      issue("CATALOGUE_BRICK_NOT_FOUND", "", {
        name: version !== undefined ? `${name}@${version}` : name,
        detail: looked.length ? `looked in ${looked.join("; ")}` : "platform.json names no catalogue",
      }),
    ]);
  return found[0];
}

// ---------- upgrade (stage 3) ----------

/**
 * Where `upgrade <brick>` finds the next version of a brick of a registry (D62, stage 3): the same repository, at
 * `version` when one is asked for, or at its highest version above `installed` that is not a pre-release. Undefined
 * when there is none: the brick has the latest version.
 */
export function nextInRepository(
  root: string,
  source: string,
  installed: string,
  version: string | undefined,
  deps: OciDeps = {},
): BrickReference | undefined {
  const at = parseBrickReference(source);
  const ref: BrickReference = { registry: at.registry, repository: at.repository };
  const t = oci<OciTags>(projectAt(root), ref, "list the versions of", { op: "tags" }, deps);
  const versions = t.tags.filter((v) => VERSION.test(v));
  if (version !== undefined) {
    if (!versions.includes(version))
      throw new PlugbricksError([
        issue("CATALOGUE_BRICK_NOT_FOUND", "", {
          name: `${at.repository.split("/").pop()}@${version}`,
          detail: `looked in ${formatReference(ref)} (${versions.length ? versions.sort(compareVersions).join(", ") : "no version"})`,
        }),
      ]);
    return { ...ref, tag: version };
  }
  const next = versions
    .filter((v) => !v.includes("-") && compareVersions(v, installed) > 0)
    .sort(compareVersions)
    .pop();
  return next === undefined ? undefined : { ...ref, tag: next };
}

/** Whether an argument of upgrade is a version (1.3.0), for a brick of a registry. */
export const isVersion = (arg: string) => VERSION.test(arg);

// ---------- signatures (stage 4) ----------

/** The artifact of a brick's source as cosign names it: `<registry>/<repository>@<digest>`, the bytes that were pulled. */
export function signedReference(source: string): string | undefined {
  const r = parseBrickReference(source);
  return r.digest === undefined ? undefined : `${r.registry}/${r.repository}@${r.digest}`;
}

/** The signatures of the bricks of registries a platform has installed, against `images.trust` (D61), for `verify`. */
export function verifyInstalledBricks(project: Project, exec: Exec = defaultExec): TrustResult[] {
  const trust = project.platform.images?.trust;
  if (!trust) return [];
  return Object.entries(project.lock.bricks)
    .filter(([, b]) => isOciReference(b.source))
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([name, b]) => {
      const ref = signedReference(b.source);
      return ref ? verifyImages(project.root, trust, [ref], exec).map((r) => ({ ...r, brick: name })) : [];
    });
}

/**
 * A brick just pulled, checked as an image is (D62, stage 4): the rule of `images.trust` that names its repository says who
 * must have signed it. With `required`, a brick that does not verify is refused (TRUST_BRICK_REFUSED) before it is installed;
 * without, a rule that names it and fails is a warning. Nothing to check: no `images.trust`, or none of its rules names it
 * and `required` is off.
 */
export function checkBrickSignature(root: string, source: string, deps: OciDeps = {}): TrustResult | undefined {
  const trust = readProject(root).platform.images?.trust;
  const ref = signedReference(source);
  if (!trust || !ref) return undefined;
  const [result] = verifyImages(root, trust, [ref], deps.exec ?? defaultExec);
  const { refused } = judge(trust, [result]);
  if (refused.length)
    throw new PlugbricksError([issue("TRUST_BRICK_REFUSED", "", { reference: source, status: result.status, detail: result.detail })]);
  return result.status === "unlisted" ? undefined : result;
}
