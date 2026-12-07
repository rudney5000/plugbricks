// A registry of the Distribution API for the tests of D62, in a process of its own (plugbricks waits on its child
// synchronously, so the registry cannot share the test's event loop). It asks for a Bearer token as Harbor, GitLab and
// Docker Hub do, with the scope of each request, and gives a token only for the user and password of its environment; it
// sends blobs through a redirect, as a registry backed by object storage does; it pages its tags two by two. Its port is
// printed on its first line. /_tamper/<digest> makes it answer other bytes for that manifest, once.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const USER = process.env.FAKE_REGISTRY_USER ?? "";
const PASSWORD = process.env.FAKE_REGISTRY_PASSWORD ?? "";
const blobs = new Map<string, Buffer>();
const manifests = new Map<string, { body: Buffer; type: string }>();
const uploads = new Map<string, string>();
const tampered = new Set<string>();
let port = 0;

const digestOf = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const body = (req: IncomingMessage) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
const error = (res: ServerResponse, status: number, code: string, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ errors: [{ code, message: code.toLowerCase().replace(/_/g, " ") }] }));
};

/** Whether the request carries a token for this repository and action; a 401 with the challenge otherwise. */
function allowed(req: IncomingMessage, res: ServerResponse, repo: string, push: boolean): boolean {
  if (!USER) return true;
  const scope = `repository:${repo}:${push ? "pull,push" : "pull"}`;
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  const granted = token ? Buffer.from(token, "base64url").toString("utf8") : "";
  if (granted === scope || (!push && granted === `repository:${repo}:pull,push`)) return true;
  error(res, 401, "UNAUTHORIZED", {
    "www-authenticate": `Bearer realm="http://127.0.0.1:${port}/token",service="fake-registry",scope="${scope}"`,
  });
  return false;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const method = req.method ?? "GET";
  if (url.pathname === "/token") {
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!basic || Buffer.from(basic, "base64").toString("utf8") !== `${USER}:${PASSWORD}`) return error(res, 401, "UNAUTHORIZED");
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ token: Buffer.from(url.searchParams.get("scope") ?? "").toString("base64url") }));
  }
  if (url.pathname.startsWith("/_tamper/")) {
    tampered.add(url.pathname.slice("/_tamper/".length));
    return res.end();
  }
  if (url.pathname.startsWith("/storage/")) {
    const b = blobs.get(url.pathname.slice("/storage/".length));
    if (!b) return error(res, 404, "BLOB_UNKNOWN");
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": b.length });
    return res.end(b);
  }
  if (url.pathname.startsWith("/upload/") && method === "PUT") {
    const repo = uploads.get(url.pathname.slice("/upload/".length));
    const data = await body(req);
    const digest = url.searchParams.get("digest");
    if (!repo || url.searchParams.get("state") !== "kept") return error(res, 404, "BLOB_UPLOAD_UNKNOWN");
    if (digest !== digestOf(data)) return error(res, 400, "DIGEST_INVALID");
    blobs.set(digest, data);
    res.writeHead(201, { location: `/v2/${repo}/blobs/${digest}` });
    return res.end();
  }
  if (url.pathname === "/v2/") return res.end("{}");
  const m = /^\/v2\/(.+)\/(blobs\/uploads\/|blobs|manifests|tags)\/?(.*)$/.exec(url.pathname);
  if (!m) return error(res, 404, "NAME_UNKNOWN");
  const [, repo, kind, ref] = m;
  const push = method === "POST" || method === "PUT";
  if (!allowed(req, res, repo, push)) return;
  if (kind === "blobs/uploads/" && method === "POST") {
    const id = randomUUID();
    uploads.set(id, repo);
    // A relative location with a query of its own: the digest is added to it.
    res.writeHead(202, { location: `/upload/${id}?state=kept` });
    return res.end();
  }
  if (kind === "blobs") {
    if (!blobs.has(ref)) return error(res, 404, "BLOB_UNKNOWN");
    if (method === "HEAD") {
      res.writeHead(200, { "content-length": blobs.get(ref)!.length });
      return res.end();
    }
    res.writeHead(307, { location: `http://127.0.0.1:${port}/storage/${ref}` });
    return res.end();
  }
  if (kind === "manifests" && method === "PUT") {
    const data = await body(req);
    const entry = { body: data, type: req.headers["content-type"] ?? "" };
    manifests.set(`${repo}@${digestOf(data)}`, entry);
    manifests.set(`${repo}:${ref}`, entry);
    res.writeHead(201, { "docker-content-digest": digestOf(data) });
    return res.end();
  }
  if (kind === "manifests") {
    const entry = manifests.get(ref.startsWith("sha256:") ? `${repo}@${ref}` : `${repo}:${ref}`);
    if (!entry) return error(res, 404, "MANIFEST_UNKNOWN");
    // Other bytes for the same JSON: a space after it, so a digest computed by the client differs.
    // Once: the registry is shared by the tests, and the same brick has the same digest in each.
    const tamper = tampered.delete(digestOf(entry.body));
    const sent = tamper ? Buffer.concat([entry.body, Buffer.from(" ")]) : entry.body;
    res.writeHead(200, { "content-type": entry.type, "docker-content-digest": digestOf(entry.body) });
    return res.end(method === "HEAD" ? undefined : sent);
  }
  if (kind === "tags") {
    const all = [...manifests.keys()]
      .filter((k) => k.startsWith(`${repo}:`))
      .map((k) => k.slice(repo.length + 1))
      .sort();
    if (!all.length) return error(res, 404, "NAME_UNKNOWN");
    const last = url.searchParams.get("last");
    const from = last ? all.indexOf(last) + 1 : 0;
    const page = all.slice(from, from + 2);
    const more = from + 2 < all.length;
    res.writeHead(200, {
      "content-type": "application/json",
      ...(more ? { link: `</v2/${repo}/tags/list?n=2&last=${page[page.length - 1]}>; rel="next"` } : {}),
    });
    return res.end(JSON.stringify({ name: repo, tags: page }));
  }
  error(res, 405, "UNSUPPORTED");
});

server.listen(0, "127.0.0.1", () => {
  port = (server.address() as { port: number }).port;
  process.stdout.write(`${port}\n`);
});
