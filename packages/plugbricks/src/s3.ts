// The object storage of backups (D59, stage 4): an S3 API (AWS, MinIO, SeaweedFS, a cloud's), spoken with Node alone, so
// that nothing has to be installed. Requests are signed with AWS Signature Version 4 and addressed path-style
// (<endpoint>/<bucket>/<key>), which every S3-compatible server takes. A file's bytes are streamed between the disk and the
// network, never held in memory.
//
// plugbricks runs synchronously, and an HTTP request does not: backup.ts runs this module as a child Node process, one
// operation per run. The operation and the keys come on its standard input as JSON (never on a command line, D6); the result
// goes to its standard output as JSON, and a failure to its standard error with exit code 1. This file imports nothing but
// Node's own modules, so that it runs as it is.
import { createHash, createHmac } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";

/** The secrets that hold the keys of backup.objectStorage (D59, stages 4 and 5). */
export const S3_KEY_SECRETS = ["PB_BACKUP_S3_ACCESS_KEY_ID", "PB_BACKUP_S3_SECRET_ACCESS_KEY"] as const;

export interface S3Location {
  /** https://host[:port], or http:// on this machine only. */
  endpoint: string;
  region: string;
  bucket: string;
}

export interface S3Keys {
  accessKeyId: string;
  secretAccessKey: string;
}

/** What one run of the child process does. */
export type S3Request =
  | { op: "put"; key: string; file: string; sha256: string; bytes: number }
  | { op: "get"; key: string; file: string }
  | { op: "list"; prefix: string; delimiter?: string }
  | { op: "delete"; keys: string[] };

/** One operation of the child process, as it reads it on its standard input. */
export type S3Operation = S3Location & S3Keys & { caFile?: string } & S3Request;

/** What `list` answers: the keys under the prefix, and the "folders" when a delimiter is given. */
export interface S3Listing {
  keys: string[];
  prefixes: string[];
}

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

/**
 * Why an endpoint cannot be used, or undefined: https, or http only on this machine or inside the cluster (a Service's
 * name), where the backups' names do not cross a network in clear; never keys, a path, a query.
 */
export function endpointProblem(endpoint: string): string | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "write an https:// address, such as https://s3.eu-west-1.amazonaws.com";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "write an https:// address, such as https://s3.eu-west-1.amazonaws.com";
  if (url.username || url.password) return "the keys go in the secrets, never in the address";
  if (url.pathname !== "/" || url.search || url.hash)
    return "write the server's address only: the bucket and the prefix have their own fields";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  const inCluster = !host.includes(".") || /\.svc(\.cluster\.local)?$/.test(host);
  if (url.protocol === "http:" && !loopback && !inCluster)
    return "http:// is for a server on this machine or a Service of the cluster only: elsewhere the backups' names would travel in clear";
  return undefined;
}

/** RFC 3986 encoding, as Signature Version 4 wants it: everything but A-Z a-z 0-9 - _ . ~ (and "/" in a path). */
export function uriEncode(value: string, keepSlash = false): string {
  return [...Buffer.from(value, "utf8")]
    .map((b) => {
      const c = String.fromCharCode(b);
      if (/[A-Za-z0-9\-_.~]/.test(c) || (keepSlash && c === "/")) return c;
      return `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data, "utf8").digest();

/**
 * The Authorization header of a request, by AWS Signature Version 4 for S3. `headers` are those sent, host and
 * x-amz-date and x-amz-content-sha256 included; every one of them is signed.
 */
export function signature(
  req: { method: string; path: string; query: Record<string, string>; headers: Record<string, string> },
  keys: S3Keys,
  region: string,
): string {
  const amzDate = req.headers["x-amz-date"];
  const day = amzDate.slice(0, 8);
  const names = Object.keys(req.headers)
    .map((h) => h.toLowerCase())
    .sort();
  const lower = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const canonical = [
    req.method,
    uriEncode(req.path, true),
    Object.keys(req.query)
      .sort()
      .map((k) => `${uriEncode(k)}=${uriEncode(req.query[k])}`)
      .join("&"),
    names.map((h) => `${h}:${lower[h].trim().replace(/\s+/g, " ")}\n`).join(""),
    names.join(";"),
    lower["x-amz-content-sha256"],
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical, "utf8").digest("hex")].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${keys.secretAccessKey}`, day), region), "s3"), "aws4_request");
  const sig = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${keys.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
}

/** 20130524T000000Z */
export const amzDate = (now: Date) =>
  now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

/** The path of a key, path-style: /<bucket>/<key>. */
const objectPath = (bucket: string, key: string) => `/${bucket}/${key}`;

interface Sent {
  status: number;
  body: string;
}

/** One signed request; the body is a file streamed, or nothing. The answer's body goes to `toFile` when given. */
function send(
  o: S3Location & S3Keys & { caFile?: string },
  method: string,
  path: string,
  query: Record<string, string>,
  body?: { file: string; sha256: string; bytes: number },
  toFile?: string,
): Promise<Sent> {
  const url = new URL(o.endpoint);
  const headers: Record<string, string> = {
    host: url.host,
    "x-amz-date": amzDate(new Date()),
    "x-amz-content-sha256": body?.sha256 ?? EMPTY_SHA256,
    ...(body ? { "content-length": String(body.bytes), "content-type": "application/octet-stream" } : {}),
  };
  headers.authorization = signature({ method, path, query, headers }, o, o.region);
  const search = Object.keys(query).length
    ? "?" +
      Object.keys(query)
        .sort()
        .map((k) => `${uriEncode(k)}=${uriEncode(query[k])}`)
        .join("&")
    : "";
  const https = url.protocol === "https:";
  // The company's authorities (D63) as well as Node's own, for a server signed by them.
  const ca = https && o.caFile ? [...rootCertificates, readFileSync(o.caFile, "utf8")] : undefined;
  return new Promise((resolvePromise, reject) => {
    const req = (https ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || (https ? 443 : 80),
        method,
        path: uriEncode(path, true) + search,
        headers,
        ...(ca ? { ca } : {}),
        timeout: 60_000,
      },
      (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        if (toFile !== undefined && status === 200) {
          const out = createWriteStream(toFile, { mode: 0o600 });
          res.pipe(out);
          out.on("finish", () => resolvePromise({ status, body: "" }));
          out.on("error", reject);
          res.on("error", reject);
          return;
        }
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () => resolvePromise({ status, body: text }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("no answer in 60s")));
    req.on("error", reject);
    if (body) {
      const input = createReadStream(body.file);
      input.on("error", (e) => req.destroy(e));
      input.pipe(req);
    } else req.end();
  });
}

/** The S3 error of an answer, without its request id: "403 AccessDenied: Access Denied". */
function failure(what: string, r: Sent): Error {
  const code = /<Code>([^<]*)<\/Code>/.exec(r.body)?.[1];
  const message = /<Message>([^<]*)<\/Message>/.exec(r.body)?.[1];
  return new Error(`${what}: HTTP ${r.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`);
}

const xmlText = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** Runs one operation and gives its result. */
export async function run(o: S3Operation): Promise<unknown> {
  switch (o.op) {
    case "put": {
      const r = await send(o, "PUT", objectPath(o.bucket, o.key), {}, { file: o.file, sha256: o.sha256, bytes: o.bytes });
      if (r.status !== 200) throw failure(`PUT ${o.key}`, r);
      return {};
    }
    case "get": {
      const r = await send(o, "GET", objectPath(o.bucket, o.key), {}, undefined, o.file);
      if (r.status !== 200) {
        rmSync(o.file, { force: true });
        throw failure(`GET ${o.key}`, r);
      }
      return {};
    }
    case "list": {
      const listing: S3Listing = { keys: [], prefixes: [] };
      let token: string | undefined;
      do {
        const query: Record<string, string> = {
          "list-type": "2",
          prefix: o.prefix,
          ...(o.delimiter ? { delimiter: o.delimiter } : {}),
          ...(token ? { "continuation-token": token } : {}),
        };
        const r = await send(o, "GET", `/${o.bucket}`, query);
        if (r.status !== 200) throw failure(`LIST ${o.prefix}`, r);
        for (const m of r.body.matchAll(/<Contents>[\s\S]*?<Key>([^<]*)<\/Key>[\s\S]*?<\/Contents>/g)) listing.keys.push(xmlText(m[1]));
        for (const m of r.body.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>\s*<\/CommonPrefixes>/g))
          listing.prefixes.push(xmlText(m[1]));
        token = /<IsTruncated>true<\/IsTruncated>/.test(r.body)
          ? xmlText(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(r.body)?.[1] ?? "")
          : undefined;
      } while (token);
      return listing;
    }
    case "delete": {
      for (const key of o.keys) {
        const r = await send(o, "DELETE", objectPath(o.bucket, key), {});
        if (r.status !== 204 && r.status !== 200) throw failure(`DELETE ${key}`, r);
      }
      return {};
    }
  }
}

/** The program: the operation on standard input, the result on standard output, a failure on standard error with exit code 1. */
export function runAsProgram(): void {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c: string) => (input += c));
  process.stdin.on("end", () => {
    run(JSON.parse(input) as S3Operation).then(
      (result) => process.stdout.write(JSON.stringify(result)),
      (e: unknown) => {
        process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
        process.exitCode = 1;
      },
    );
  });
}

// Run as a program, not imported: Node gives import.meta.url its real path, and a file of a mounted ConfigMap is a link
// (<dir>/<file> → ..data/<file>), so the path it was started with is resolved first. The single executable starts it through internal.ts.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) runAsProgram();
