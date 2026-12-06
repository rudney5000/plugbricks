// The router in front of clients (D56, stage 1). Four optional fields of platform.json's `router`, usually set by an
// environment (D53):
// - Docker Compose: `tls`, a certificate and its key, files of the project that the router serves HTTPS with (it
//   refuses plain HTTP then), and `address`, where Compose publishes it. The loopback address stays the default; any
//   other is refused without `tls`, so that GraphQL never goes in clear over a network.
// - Kubernetes: `gateway`, a Gateway of the cluster (the company's, which holds the certificate) and the host name
//   clients use; plugbricks renders an HTTPRoute that sends only /graphql to the router's Service.
// - Kubernetes without the Gateway API: `ingress`, an Ingress for the host name, /graphql only, served by the cluster's
//   Ingress controller (stage 2).
// - Both: `allowedOrigins`, the origins of pages served elsewhere that may call the router from a browser (D17).
// Inside the platform the services still talk in plain text: mutual TLS between them is a service mesh's job.
import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { issue, type Issue } from "./issues.js";
import type { Plan, PlanRouter } from "./plan.js";
import { PlugbricksError } from "./platform.js";

export interface RouterTlsSettings {
  /** A PEM file of the project: the router's certificate first, then its chain. */
  certificate: string;
  /** A PEM file of the project: the certificate's private key, unencrypted. Never copied: the router reads it in place. */
  key: string;
}

export interface RouterGatewaySettings {
  /** The Gateway the HTTPRoute attaches to. */
  name: string;
  /** Its namespace, when it is not the platform's: the Gateway must then allow routes from the platform's namespace. */
  namespace?: string;
  /** One listener of the Gateway, by its name. */
  sectionName?: string;
  /** The host name clients call: https://<hostname>/graphql. */
  hostname: string;
}

/** An Ingress for the router, on a cluster without the Gateway API (D56, stage 2). */
export interface RouterIngressSettings {
  /** The host name clients call: https://<hostname>/graphql. */
  hostname: string;
  /** The IngressClass of the controller that serves it; the cluster's default class without it. */
  className?: string;
  /** A Secret of the platform's namespace that holds the certificate (kubernetes.io/tls); the controller's own without it. */
  tlsSecret?: string;
  /** Annotations the controller or a certificate manager reads, such as cert-manager.io/cluster-issuer. */
  annotations?: Record<string, string>;
}

export interface RouterAccessSettings {
  address?: string;
  tls?: RouterTlsSettings;
  gateway?: RouterGatewaySettings;
  ingress?: RouterIngressSettings;
  allowedOrigins?: string[];
}

/** Where Compose publishes the router without router.address: this machine only. */
export const DEFAULT_ROUTER_ADDRESS = "127.0.0.1";
/** The only path the HTTPRoute sends to the router: its health and metrics endpoints stay inside the cluster. */
export const ROUTER_PUBLIC_PATH = "/graphql";
/** The API of the HTTPRoute that plugbricks renders. */
export const GATEWAY_API = "gateway.networking.k8s.io/v1";
/** Where the router finds its certificate and key in its container (Compose). */
export const ROUTER_TLS_DIR = "/config/tls";
export const ROUTER_TLS_CERTIFICATE_PATH = `${ROUTER_TLS_DIR}/certificate.pem`;
export const ROUTER_TLS_KEY_PATH = `${ROUTER_TLS_DIR}/key.pem`;

const where = (path: string) => `platform.json#/router/${path}`;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
/** A certificate and its chain, or a key, is a few kilobytes; a file much larger than that is not one. */
const MAX_BYTES = 256 * 1024;
/** RFC 1123 host name, without a wildcard: one router, one name. */
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** The name of a Kubernetes object (a DNS subdomain) and of a namespace (a DNS label). */
const SUBDOMAIN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Whether an address of router.address is this machine only. */
export const isLoopback = (address: string): boolean => address === "::1" || /^127\./.test(address);

/** Whether a host is this machine, for an origin that may stay http. */
const loopbackHost = (host: string) => host === "localhost" || host === "[::1]" || /^127\./.test(host);

function pathInvalid(path: string): boolean {
  const segments = path.split("/");
  return (
    path === "" || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.includes("\\") || segments.includes("..") || segments.includes("")
  );
}

/**
 * What platform.json's router access gets wrong, before anything is read or rendered: an address that is not an IP
 * address, an address beyond this machine without TLS, a path that leaves the project, a Gateway or a host name that
 * Kubernetes would refuse, an origin that is not one.
 */
export function checkRouterAccess(settings: { router?: RouterAccessSettings }): Issue[] {
  const r = settings.router;
  if (!r) return [];
  const out: Issue[] = [];
  if (r.address !== undefined) {
    if (isIP(r.address) === 0) out.push(issue("ROUTER_ADDRESS_INVALID", where("address"), { address: r.address }));
    else if (!isLoopback(r.address) && r.tls === undefined)
      out.push(issue("ROUTER_ADDRESS_WITHOUT_TLS", where("address"), { address: r.address }));
  }
  for (const field of ["certificate", "key"] as const) {
    const path = r.tls?.[field];
    if (path !== undefined && pathInvalid(path)) out.push(issue("ROUTER_TLS_PATH_INVALID", where(`tls/${field}`), { field, path }));
  }
  const g = r.gateway;
  if (g) {
    const bad = (field: string, value: string, reason: string) =>
      out.push(issue("ROUTER_GATEWAY_INVALID", where(`gateway/${field}`), { field, value, reason }));
    if (!SUBDOMAIN.test(g.name)) bad("name", g.name, "a Kubernetes name is lower-case letters, digits, '-' and '.'");
    if (g.namespace !== undefined && !LABEL.test(g.namespace))
      bad("namespace", g.namespace, "a namespace is at most 63 lower-case letters, digits and '-'");
    if (g.sectionName !== undefined && !SUBDOMAIN.test(g.sectionName))
      bad("sectionName", g.sectionName, "a listener's name is lower-case letters, digits, '-' and '.'");
    if (!HOSTNAME.test(g.hostname))
      bad("hostname", g.hostname, "write the full host name clients call, in lower case and without a wildcard, such as api.example.com");
  }
  const n = r.ingress;
  if (n) {
    const bad = (field: string, value: string, reason: string) =>
      out.push(issue("ROUTER_INGRESS_INVALID", where(`ingress/${field}`), { field, value, reason }));
    if (!HOSTNAME.test(n.hostname))
      bad("hostname", n.hostname, "write the full host name clients call, in lower case and without a wildcard, such as api.example.com");
    if (n.className !== undefined && !SUBDOMAIN.test(n.className))
      bad("className", n.className, "an IngressClass's name is lower-case letters, digits, '-' and '.'");
    if (n.tlsSecret !== undefined && !SUBDOMAIN.test(n.tlsSecret))
      bad("tlsSecret", n.tlsSecret, "a Secret's name is lower-case letters, digits, '-' and '.'");
    if (g) out.push(issue("ROUTER_GATEWAY_AND_INGRESS", where("ingress"), {}));
  }
  for (const [i, origin] of (r.allowedOrigins ?? []).entries()) {
    const reason = originProblem(origin);
    if (reason) out.push(issue("ROUTER_ORIGIN_INVALID", where(`allowedOrigins/${i}`), { origin, reason }));
  }
  return out;
}

function originProblem(origin: string): string | undefined {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "write it as https://host or https://host:port";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "write it as https://host or https://host:port";
  if (url.origin !== origin) return `an origin has no path, no trailing slash and a lower-case host: ${url.origin}`;
  if (url.protocol === "http:" && !loopbackHost(url.hostname)) return "only this machine's pages may be http: use https";
  return undefined;
}

export interface RouterTls {
  /** The paths of platform.json, relative to the project root. */
  certificate: string;
  key: string;
  /** sha256 of the certificate file: a renewed certificate recreates the router, which reads it once, at start. */
  sha256: string;
  /** When the first certificate (the router's) expires, as an ISO date. */
  notAfter: string;
  /**
   * Linux: the owner of the key, as "uid:gid", that the router runs as, so that it reads a key only its owner may read.
   * Absent elsewhere: Docker Desktop shows the project's files to every user of a container.
   */
  user?: string;
}

/**
 * Reads router.tls: two regular files inside the project, a certificate (and its chain) and the unencrypted private key
 * of that certificate. On Linux the key must not belong to root, since the router runs as its owner and never as root.
 */
export function readRouterTls(root: string, tls: RouterTlsSettings, os: NodeJS.Platform = process.platform): RouterTls {
  const file = (field: "certificate" | "key") => {
    const path = tls[field];
    const full = resolve(root, path);
    const inside = relative(resolve(root), full);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside) || inside.split(sep).includes(".."))
      throw new PlugbricksError([issue("ROUTER_TLS_PATH_INVALID", where(`tls/${field}`), { field, path })]);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      throw new PlugbricksError([issue("ROUTER_TLS_FILE_MISSING", where(`tls/${field}`), { field, path })]);
    }
    const invalid = (reason: string) => new PlugbricksError([issue("ROUTER_TLS_INVALID", where(`tls/${field}`), { field, path, reason })]);
    if (!stat.isFile()) throw invalid("it is not a regular file (a link or a folder)");
    if (stat.size > MAX_BYTES) throw invalid("it is too large for a certificate or a key");
    return { text: readFileSync(full, "utf8"), stat, invalid };
  };
  const cert = file("certificate");
  const blocks = cert.text.match(PEM_CERTIFICATE) ?? [];
  if (blocks.length === 0) throw cert.invalid("it holds no certificate (a PEM file has -----BEGIN CERTIFICATE----- blocks)");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(cert.text)) throw cert.invalid("it holds a private key: give the key in router.tls.key");
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(blocks[0]!);
    for (const b of blocks.slice(1)) new X509Certificate(b);
  } catch {
    throw cert.invalid("a certificate in it cannot be read");
  }
  const key = file("key");
  let privateKey;
  try {
    privateKey = createPrivateKey(key.text);
  } catch {
    throw key.invalid("it is not an unencrypted PEM private key");
  }
  if (!leaf.checkPrivateKey(privateKey))
    throw new PlugbricksError([issue("ROUTER_TLS_KEY_MISMATCH", where("tls/key"), { key: tls.key, certificate: tls.certificate })]);
  if (os === "linux" && key.stat.uid === 0) throw new PlugbricksError([issue("ROUTER_TLS_KEY_ROOT", where("tls/key"), { path: tls.key })]);
  return {
    certificate: tls.certificate,
    key: tls.key,
    sha256: createHash("sha256").update(cert.text).digest("hex"),
    notAfter: new Date(leaf.validTo).toISOString(),
    ...(os === "linux" ? { user: `${key.stat.uid}:${key.stat.gid}` } : {}),
  };
}

/**
 * Puts router access in the plan: the address, the certificate read from the project, the Gateway, and the origins
 * clients call from (the Gateway's own host name among them: a page served there sends its Origin too).
 */
export function applyRouterAccess(plan: Plan, settings: { router?: RouterAccessSettings }, root: string): Plan {
  const r = settings.router;
  if (!plan.router || !r) return plan;
  const router: PlanRouter = { ...plan.router };
  if (r.address !== undefined) router.address = r.address;
  if (r.tls) router.tls = readRouterTls(root, r.tls);
  if (r.gateway) router.gateway = { ...r.gateway };
  if (r.ingress) router.ingress = { ...r.ingress, ...(r.ingress.annotations ? { annotations: { ...r.ingress.annotations } } : {}) };
  const entry = r.gateway?.hostname ?? r.ingress?.hostname;
  const extra = [...(entry ? [`https://${entry}`] : []), ...(r.allowedOrigins ?? [])];
  if (extra.length) router.allowedOrigins = [...new Set([...router.allowedOrigins, ...extra])];
  return { ...plan, router };
}

/**
 * What one runtime cannot do with the router's access: on Kubernetes the Gateway holds the certificate and the Service
 * is not published; on Compose there is no Gateway. Each environment says what its runtime needs (D53).
 */
export function checkRouterRuntime(plan: Plan, runtime: "compose" | "k8s"): void {
  const r = plan.router;
  if (!r) return;
  if (runtime === "k8s") {
    const fields = [...(r.tls ? ["router.tls"] : []), ...(r.address !== DEFAULT_ROUTER_ADDRESS ? ["router.address"] : [])];
    if (fields.length) throw new PlugbricksError([issue("ROUTER_COMPOSE_ONLY", where(""), { fields: fields.join(" and ") })]);
  } else if (r.gateway || r.ingress) {
    const field = r.gateway ? "gateway" : "ingress";
    throw new PlugbricksError([issue("ROUTER_GATEWAY_KUBERNETES_ONLY", where(field), { field: `router.${field}` })]);
  }
}

/** The address a client calls the router at: what the router and its pages tell, and what `status` shows. */
export function routerPublicUrl(r: PlanRouter, runtime: "compose" | "k8s"): string {
  const entry = r.gateway?.hostname ?? r.ingress?.hostname;
  if (runtime === "k8s" && entry) return `https://${entry}${ROUTER_PUBLIC_PATH}`;
  const host = isLoopback(r.address) || r.address === "0.0.0.0" || r.address === "::" ? "127.0.0.1" : r.address;
  return `${r.tls ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}:${r.port}${ROUTER_PUBLIC_PATH}`;
}
