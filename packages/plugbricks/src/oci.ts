// Bricks in an OCI registry (D62): the Distribution API (the one Harbor, GitLab, GitHub, Artifactory, Docker Hub and the
// CNCF registry speak), with Node alone, so that neither oras nor anything else has to be installed. A brick is an OCI 1.1
// artifact: an empty config, artifactType application/vnd.plugbricks.brick.v1, and one layer, the brick's folder as a tar
// compressed with gzip, of the standard layer media type that every registry stores.
//
// plugbricks runs synchronously, and an HTTP request does not: brick-oci.ts runs this module as a child Node process, one
// operation per run, as backup.ts runs s3.ts. The operation and the credentials come on its standard input as JSON (never
// on a command line, D6); the result goes to its standard output as JSON, and a failure to its standard error with exit
// code 1. This file imports nothing but Node's own modules, so that it runs as it is.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";

export const BRICK_ARTIFACT_TYPE = "application/vnd.plugbricks.brick.v1";
export const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
export const OCI_EMPTY = "application/vnd.oci.empty.v1+json";
export const OCI_LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";
/** The empty config of an artifact: the two bytes `{}`. */
export const EMPTY_CONFIG = { mediaType: OCI_EMPTY, digest: `sha256:${sha256("{}")}`, size: 2 };
/** A brick is a folder of text files: a layer or a manifest bigger than this is not one, and is not downloaded. */
export const MAX_LAYER_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface OciCredentials {
  username: string;
  password: string;
}

/** Where a repository is: the registry's host (with its port), the repository's path, and http on this machine only. */
export interface OciRepository {
  registry: string;
  repository: string;
  insecure: boolean;
  caFile?: string;
  credentials?: OciCredentials;
}

export interface OciDescriptor {
  mediaType: string;
  digest: string;
  size: number;
  annotations?: Record<string, string>;
}

export interface OciManifest {
  schemaVersion: 2;
  mediaType: string;
  artifactType?: string;
  config: OciDescriptor;
  layers: OciDescriptor[];
  annotations?: Record<string, string>;
}

/** What one run of the child process does. */
export type OciRequest =
  | { op: "push"; tag: string; blobs: { digest: string; size: number; file?: string; text?: string }[]; manifest: string }
  | { op: "pull"; reference: string; layerFile: string }
  | { op: "tags" }
  | { op: "attestations"; reference: string };

export type OciOperation = OciRepository & OciRequest;

export interface OciPushed {
  digest: string;
}
export interface OciPulled {
  digest: string;
  manifest: OciManifest;
}
export interface OciTags {
  /** False when the registry does not know the repository. */
  found: boolean;
  tags: string[];
}

interface Answer {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
  url: URL;
}

/** One request; redirects are followed (a registry sends blobs from its storage), without the credentials on another host. */
function send(
  o: OciRepository,
  method: string,
  url: URL,
  headers: Record<string, string>,
  body?: Buffer,
  limit = MAX_MANIFEST_BYTES,
  hops = 0,
): Promise<Answer> {
  const https = url.protocol === "https:";
  // The company's authorities (D63) as well as Node's own, for a registry signed by them.
  const ca = https && o.caFile ? [...rootCertificates, readFileSync(o.caFile, "utf8")] : undefined;
  return new Promise((resolvePromise, reject) => {
    const req = (https ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || (https ? 443 : 80),
        method,
        path: url.pathname + url.search,
        headers: { ...headers, ...(body ? { "content-length": String(body.length) } : {}) },
        ...(ca ? { ca } : {}),
        timeout: 60_000,
      },
      (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && (method === "GET" || method === "HEAD")) {
          res.resume();
          if (hops >= 5) return reject(new Error(`${method} ${url.pathname}: too many redirects`));
          const next = new URL(res.headers.location, url);
          if (next.protocol !== "https:" && !(next.protocol === "http:" && url.protocol === "http:"))
            return reject(new Error(`${method} ${url.pathname}: redirected to ${next.protocol}// from ${url.protocol}//`));
          const kept =
            next.host === url.host ? headers : Object.fromEntries(Object.entries(headers).filter(([k]) => k !== "authorization"));
          send(o, method, next, kept, undefined, limit, hops + 1).then(resolvePromise, reject);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > limit) {
            req.destroy(new Error(`${method} ${url.pathname}: the answer is bigger than ${limit} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolvePromise({ status, headers: res.headers, body: Buffer.concat(chunks), url }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("no answer in 60s")));
    req.on("error", reject);
    req.end(body);
  });
}

/** The parameters of a WWW-Authenticate challenge: `Bearer realm="…",service="…",scope="…"`. */
export function challenge(header: string): { scheme: string; params: Record<string, string> } {
  const space = header.indexOf(" ");
  const scheme = (space < 0 ? header : header.slice(0, space)).toLowerCase();
  const params: Record<string, string> = {};
  for (const m of header.slice(space + 1).matchAll(/([A-Za-z]+)="([^"]*)"/g)) params[m[1].toLowerCase()] = m[2];
  return { scheme, params };
}

/** The error of an answer, as the Distribution API writes it: "HTTP 404 MANIFEST_UNKNOWN: manifest unknown". */
function failure(what: string, a: Answer): Error {
  let detail = "";
  try {
    const e = (JSON.parse(a.body.toString("utf8")) as { errors?: { code?: string; message?: string }[] }).errors?.[0];
    if (e) detail = `${e.code ? ` ${e.code}` : ""}${e.message ? `: ${e.message}` : ""}`;
  } catch {
    // Not the API's JSON: the status says enough.
  }
  return new Error(`${what}: HTTP ${a.status}${detail}`);
}

/** A client of one repository: it answers the registry's challenge once, and keeps the token. */
class Client {
  private authorization?: string;
  /** The challenges answered already: a push is first given a token to pull (HEAD), then asked again to push. */
  private readonly answered = new Set<string>();
  private readonly base: URL;
  // No parameter property: this file runs as it is, with the types stripped, and Node refuses them.
  private readonly o: OciRepository;
  constructor(o: OciRepository) {
    this.o = o;
    this.base = new URL(`${o.insecure ? "http" : "https"}://${o.registry}`);
  }

  url(path: string): URL {
    return new URL(path, this.base);
  }

  async call(method: string, url: URL, headers: Record<string, string> = {}, body?: Buffer, limit?: number): Promise<Answer> {
    const go = () =>
      send(this.o, method, url, { ...headers, ...(this.authorization ? { authorization: this.authorization } : {}) }, body, limit);
    const first = await go();
    if (first.status !== 401) return first;
    const header = first.headers["www-authenticate"];
    const asked = Array.isArray(header) ? header[0] : header;
    // Refused with what answered this very challenge: said by the caller, not asked again.
    if (!asked || this.answered.has(asked)) return first;
    this.answered.add(asked);
    await this.authenticate(asked);
    return go();
  }

  private async authenticate(header: string): Promise<void> {
    const { scheme, params } = challenge(header);
    const basic = this.o.credentials
      ? `Basic ${Buffer.from(`${this.o.credentials.username}:${this.o.credentials.password}`).toString("base64")}`
      : undefined;
    if (scheme === "basic") {
      if (!basic) throw new Error(`${this.o.registry} asks for a user and a password, and none was found for it`);
      this.authorization = basic;
      return;
    }
    if (scheme !== "bearer" || !params.realm)
      throw new Error(`${this.o.registry} asks for an authentication plugbricks does not know (${scheme})`);
    const realm = new URL(params.realm);
    if (realm.protocol !== "https:" && !this.o.insecure) throw new Error(`${this.o.registry} gives its tokens over ${realm.protocol}//`);
    if (params.service) realm.searchParams.set("service", params.service);
    if (params.scope) realm.searchParams.set("scope", params.scope);
    const a = await send(this.o, "GET", realm, { accept: "application/json", ...(basic ? { authorization: basic } : {}) });
    if (a.status !== 200) throw failure(`the token of ${realm.host}`, a);
    const t = JSON.parse(a.body.toString("utf8")) as { token?: string; access_token?: string };
    const token = t.token ?? t.access_token;
    if (!token) throw new Error(`the token service of ${realm.host} gave no token`);
    this.authorization = `Bearer ${token}`;
  }
}

const path = (o: OciRepository, rest: string) => `/v2/${o.repository}/${rest}`;

async function push(o: OciRepository, r: Extract<OciRequest, { op: "push" }>): Promise<OciPushed> {
  const c = new Client(o);
  for (const b of r.blobs) {
    const data = b.file !== undefined ? readFileSync(b.file) : Buffer.from(b.text ?? "", "utf8");
    if (`sha256:${sha256(data)}` !== b.digest || data.length !== b.size) throw new Error(`the blob ${b.digest} changed before it was sent`);
    // A blob the registry has already (the empty config, a brick pushed again) is not sent twice.
    const head = await c.call("HEAD", c.url(path(o, `blobs/${b.digest}`)));
    if (head.status === 200) continue;
    const started = await c.call("POST", c.url(path(o, "blobs/uploads/")), { "content-length": "0" });
    if (started.status !== 202 || !started.headers.location) throw failure(`starting the upload of ${b.digest}`, started);
    const at = new URL(started.headers.location, started.url);
    at.searchParams.set("digest", b.digest);
    const put = await c.call("PUT", at, { "content-type": "application/octet-stream" }, data);
    if (put.status !== 201) throw failure(`uploading ${b.digest}`, put);
  }
  const manifest = Buffer.from(r.manifest, "utf8");
  const put = await c.call("PUT", c.url(path(o, `manifests/${r.tag}`)), { "content-type": OCI_MANIFEST }, manifest);
  if (put.status !== 201) throw failure(`the manifest of ${o.repository}:${r.tag}`, put);
  return { digest: `sha256:${sha256(manifest)}` };
}

async function pull(o: OciRepository, r: Extract<OciRequest, { op: "pull" }>): Promise<OciPulled> {
  const c = new Client(o);
  const named = `${o.repository}${r.reference.startsWith("sha256:") ? "@" : ":"}${r.reference}`;
  const a = await c.call("GET", c.url(path(o, `manifests/${r.reference}`)), { accept: OCI_MANIFEST });
  if (a.status !== 200) throw failure(`the manifest of ${named}`, a);
  // The digest is the one of the bytes received, never the one a header says.
  const digest = `sha256:${sha256(a.body)}`;
  if (r.reference.startsWith("sha256:") && r.reference !== digest)
    throw new Error(`${named}: the registry sent a manifest whose digest is ${digest}`);
  let manifest: OciManifest;
  try {
    manifest = JSON.parse(a.body.toString("utf8")) as OciManifest;
  } catch {
    throw new Error(`${named}: the manifest is not JSON`);
  }
  if (manifest.artifactType !== BRICK_ARTIFACT_TYPE)
    throw new Error(
      `${named} is not a brick: its artifactType is ${manifest.artifactType ?? `missing (a ${manifest.mediaType ?? "manifest"} of type ${manifest.config?.mediaType ?? "unknown"})`}, not ${BRICK_ARTIFACT_TYPE}`,
    );
  const layers = manifest.layers ?? [];
  if (layers.length !== 1 || layers[0].mediaType !== OCI_LAYER) throw new Error(`${named}: a brick has one layer of type ${OCI_LAYER}`);
  const layer = layers[0];
  if (!/^sha256:[a-f0-9]{64}$/.test(layer.digest) || !Number.isInteger(layer.size) || layer.size < 0 || layer.size > MAX_LAYER_BYTES)
    throw new Error(`${named}: the layer's digest or size is not one a brick has`);
  const b = await c.call("GET", c.url(path(o, `blobs/${layer.digest}`)), {}, undefined, MAX_LAYER_BYTES);
  if (b.status !== 200) throw failure(`the layer of ${named}`, b);
  if (b.body.length !== layer.size || `sha256:${sha256(b.body)}` !== layer.digest)
    throw new Error(`${named}: the layer received is not the one the manifest names`);
  writeFileSync(r.layerFile, b.body, { mode: 0o600 });
  return { digest, manifest };
}

async function tags(o: OciRepository): Promise<OciTags> {
  const c = new Client(o);
  const out: string[] = [];
  let next: URL | undefined = c.url(path(o, "tags/list"));
  for (let page = 0; next && page < 100; page++) {
    const a = await c.call("GET", next, { accept: "application/json" });
    if (a.status === 404) return { found: false, tags: [] };
    if (a.status !== 200) throw failure(`the tags of ${o.repository}`, a);
    out.push(...((JSON.parse(a.body.toString("utf8")) as { tags?: string[] | null }).tags ?? []));
    // The next page, when there is one: Link: </v2/…/tags/list?last=…&n=…>; rel="next".
    const link = a.headers.link;
    const m = typeof link === "string" ? /<([^>]+)>\s*;\s*rel="?next"?/.exec(link) : null;
    next = m ? new URL(m[1], a.url) : undefined;
  }
  return { found: true, tags: out };
}

/** What BuildKit left in an image's index (D61): the SBOM and the provenance of each image, read, not judged. */
export interface OciAttestations {
  /** The digest of the index that was read: the one asked for. */
  digest: string;
  /** False when the reference is a single image: it has no attestations. */
  index: boolean;
  images: {
    digest: string;
    platform: string;
    attestation?: {
      digest: string;
      /** The type of each statement: https://spdx.dev/Document, https://slsa.dev/provenance/v1... */
      predicateTypes: string[];
      /** The provenance, when there is one of a form that is read (SLSA v1): what it is of, and where it was built from. */
      provenance?: { predicateType: string; subjects: string[]; source?: string; revision?: string };
    };
  }[];
}

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
/** A provenance of mode=max holds the build's steps: a few hundred kilobytes at most for an image; this is generous, not unbounded. */
const MAX_PROVENANCE_BYTES = 16 * 1024 * 1024;
const MAX_ATTESTED = 64;

/** A manifest or a blob of this repository by digest: its bytes must be the digest's, whatever the registry says. */
async function byDigest(c: Client, o: OciRepository, kind: "manifests" | "blobs", digest: string, accept: string, limit: number) {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`"${digest}" is not a sha256 digest`);
  const a = await c.call("GET", c.url(path(o, `${kind}/${digest}`)), accept ? { accept } : {}, undefined, limit);
  if (a.status !== 200) throw failure(`${kind === "manifests" ? "the manifest" : "the blob"} ${o.repository}@${digest}`, a);
  if (`sha256:${sha256(a.body)}` !== digest) throw new Error(`${o.repository}@${digest}: the registry sent bytes whose digest is another`);
  return a.body;
}

function json(body: Buffer, what: string): Record<string, unknown> {
  try {
    const v = JSON.parse(body.toString("utf8")) as unknown;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // Said below.
  }
  throw new Error(`${what} is not a JSON object`);
}

const asArray = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asRecord = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** Where BuildKit says the build came from: the `vcs:source` and `vcs:revision` it records in the request of its provenance (SLSA v1). */
function vcsOf(predicate: unknown): { source?: string; revision?: string } {
  const request = asRecord(asRecord(asRecord(predicate).buildDefinition).externalParameters).request;
  const where = [asRecord(asRecord(request).args), asRecord(asRecord(asRecord(asRecord(request).root).request).args)];
  const find = (key: string) => where.map((a) => asString(a[key])).find((v) => v !== undefined);
  const source = find("vcs:source");
  const revision = find("vcs:revision");
  return { ...(source !== undefined ? { source } : {}), ...(revision !== undefined ? { revision } : {}) };
}

/**
 * The attestations of the index at a digest: for each image, the attestation manifest that BuildKit's index points to it with
 * (`vnd.docker.reference.digest`), the types of its statements, and the provenance read. The SBOM is not downloaded: its type is in the
 * descriptor, which the digest of the manifest, and so of the index, vouches for. Every byte is checked against its digest.
 */
async function attestations(o: OciRepository, r: Extract<OciRequest, { op: "attestations" }>): Promise<OciAttestations> {
  const c = new Client(o);
  const body = await byDigest(
    c,
    o,
    "manifests",
    r.reference,
    [OCI_INDEX, DOCKER_LIST, OCI_MANIFEST, DOCKER_MANIFEST].join(", "),
    MAX_MANIFEST_BYTES,
  );
  const index = json(body, `the manifest ${r.reference}`);
  const mediaType = asString(index.mediaType) ?? "";
  if (mediaType !== OCI_INDEX && mediaType !== DOCKER_LIST) return { digest: r.reference, index: false, images: [] };
  const entries = asArray(index.manifests).slice(0, MAX_ATTESTED);
  const attestationOf = new Map<string, string>();
  for (const e of entries) {
    const a = asRecord(e.annotations);
    if (a["vnd.docker.reference.type"] === "attestation-manifest" && asString(a["vnd.docker.reference.digest"]) && asString(e.digest))
      attestationOf.set(a["vnd.docker.reference.digest"] as string, e.digest as string);
  }
  const images: OciAttestations["images"] = [];
  for (const e of entries) {
    const digest = asString(e.digest);
    if (!digest || asRecord(e.annotations)["vnd.docker.reference.type"] === "attestation-manifest") continue;
    const p = asRecord(e.platform);
    const platform = [asString(p.os), asString(p.architecture), asString(p.variant)].filter(Boolean).join("/") || "unknown";
    const image: OciAttestations["images"][number] = { digest, platform };
    const attestationDigest = attestationOf.get(digest);
    if (attestationDigest) {
      const manifest = json(
        await byDigest(c, o, "manifests", attestationDigest, OCI_MANIFEST, MAX_MANIFEST_BYTES),
        `the manifest ${attestationDigest}`,
      );
      const layers = asArray(manifest.layers);
      const predicateTypes = layers.map((l) => asString(asRecord(l.annotations)["in-toto.io/predicate-type"]) ?? "unknown");
      const out: NonNullable<typeof image.attestation> = { digest: attestationDigest, predicateTypes };
      const at = predicateTypes.findIndex((t) => t.startsWith("https://slsa.dev/provenance/v1"));
      if (at >= 0) {
        const layer = layers[at];
        const size = layer.size;
        if (typeof size !== "number" || size < 0 || size > MAX_PROVENANCE_BYTES)
          throw new Error(`the provenance of ${digest} is larger than ${MAX_PROVENANCE_BYTES} bytes`);
        const statement = json(
          await byDigest(c, o, "blobs", String(layer.digest), "", MAX_PROVENANCE_BYTES),
          `the provenance of ${digest}`,
        );
        const subjects = asArray(statement.subject).flatMap((s) => {
          const sha = asString(asRecord(s.digest).sha256);
          return sha ? [`sha256:${sha}`] : [];
        });
        out.provenance = { predicateType: asString(statement.predicateType) ?? "unknown", subjects, ...vcsOf(statement.predicate) };
      }
      image.attestation = out;
    }
    images.push(image);
  }
  return { digest: r.reference, index: true, images };
}

/** Runs one operation and gives its result. */
export async function run(o: OciOperation): Promise<unknown> {
  switch (o.op) {
    case "push":
      return push(o, o);
    case "pull":
      try {
        return await pull(o, o);
      } catch (e) {
        rmSync(o.layerFile, { force: true });
        throw e;
      }
    case "tags":
      return tags(o);
    case "attestations":
      return attestations(o, o);
  }
}

/** The program: the operation on standard input, the result on standard output, a failure on standard error with exit code 1. */
export function runAsProgram(): void {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c: string) => (input += c));
  process.stdin.on("end", () => {
    run(JSON.parse(input) as OciOperation).then(
      (result) => process.stdout.write(JSON.stringify(result)),
      (e: unknown) => {
        process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
        process.exitCode = 1;
      },
    );
  });
}

// Run as a program, not imported (the single executable starts it through internal.ts).
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) runAsProgram();
