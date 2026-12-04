// Company networks (D63): the way out goes through an HTTP proxy, and internal services present certificates of the
// company's own authority. Two optional fields of platform.json, `network.proxy` and `network.caCertificates`, reach every
// service of the platform (the bricks', the provision and wait tasks, the router):
// - the proxy variables (HTTPS_PROXY and NO_PROXY in both spellings, since some tools read one and some the other), with
//   the platform's own services always in NO_PROXY so that what stays inside the platform never goes through the proxy.
//   HTTP_PROXY is given in capitals only: the wget of BusyBox, which the health checks of the bricks run against
//   localhost, reads http_proxy in lower case and ignores NO_PROXY, so that variable would send every health check
//   to the proxy and no service would ever be healthy (checked with busybox 1.36 and 1.37). curl is the other way
//   round, it reads only the lower-case http_proxy for an http:// address: it needs the brick's own http_proxy there;
// - the file of authorities, mounted read-only in every container, and the variables that name it for Node, for OpenSSL
//   (Go, Python's ssl, curl) and for Python's requests.
// A brick's own environment wins over what is given here. Nothing changes in what is rendered without `network`.
import { createHash, X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { issue, type Issue } from "./issues.js";
import type { Plan, Value } from "./plan.js";
import { PlugbricksError } from "./platform.js";

export interface NetworkSettings {
  proxy?: { http?: string; https?: string; noProxy?: string[] };
  /** A PEM file of the project, with every authority that a service must trust (it replaces the system's list for OpenSSL). */
  caCertificates?: string;
}

/** The folder of the bundle beside compose.yaml, mounted whole: the same shape as the ConfigMap of Kubernetes. */
export const NETWORK_CA_DIR = "network";
export const NETWORK_CA_FILE = "ca-bundle.pem";
/** Where the containers find it. */
export const NETWORK_CA_MOUNT = "/etc/plugbricks/ca";
export const NETWORK_CA_PATH = `${NETWORK_CA_MOUNT}/${NETWORK_CA_FILE}`;
/** The generated copy of the bundle, relative to the platform root (Compose mounts its folder). */
export const COMPOSE_NETWORK_CA = `.generated/compose/${NETWORK_CA_DIR}/${NETWORK_CA_FILE}`;
/** The ConfigMap of Kubernetes that holds it, and the pod volume that mounts it. */
export const NETWORK_CA_CONFIGMAP = "plugbricks-network-ca";
export const NETWORK_CA_VOLUME = "plugbricks-network-ca";
/** The label (Compose) and the annotation (Kubernetes) that make a changed bundle recreate the containers. */
export const NETWORK_CA_LABEL = "plugbricks.network-ca-sha256";
export const NETWORK_CA_ANNOTATION = "plugbricks/network-ca-sha256";

/** A ConfigMap holds at most 1 MiB, keys and metadata included. */
const CA_MAX_BYTES = 900_000;
const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

const where = (path: string) => `platform.json#/network/${path}`;

/**
 * What platform.json's network settings get wrong, before anything is rendered: a proxy that is not an http or https
 * address, a proxy address that carries credentials (platform.json is read by everyone who reads the project), a
 * no-proxy entry that the variable could not hold, a bundle path that leaves the project.
 */
export function checkNetworkSettings(settings: { network?: NetworkSettings }): Issue[] {
  const n = settings.network;
  if (!n) return [];
  const out: Issue[] = [];
  const proxy = n.proxy;
  if (proxy) {
    if (proxy.http === undefined && proxy.https === undefined)
      out.push(
        issue("NETWORK_PROXY_INVALID", where("proxy"), {
          field: "proxy",
          reason: 'give "http", "https" or both: noProxy alone proxies nothing',
        }),
      );
    for (const field of ["http", "https"] as const) {
      const value = proxy[field];
      if (value === undefined) continue;
      let url: URL | undefined;
      try {
        url = new URL(value);
      } catch {
        // reported below
      }
      if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
        out.push(
          issue("NETWORK_PROXY_INVALID", where(`proxy/${field}`), { field, reason: "write it as http://host:port or https://host:port" }),
        );
      } else if (url.username !== "" || url.password !== "") {
        // The value is not repeated: it holds a password.
        out.push(issue("NETWORK_PROXY_CREDENTIALS", where(`proxy/${field}`), { field }));
      }
    }
    for (const [i, entry] of (proxy.noProxy ?? []).entries()) {
      if (!/^[^\s,]+$/.test(entry)) out.push(issue("NETWORK_NO_PROXY_INVALID", where(`proxy/noProxy/${i}`), { entry }));
    }
  }
  const ca = n.caCertificates;
  if (ca !== undefined) {
    const segments = ca.split("/");
    if (ca === "" || isAbsolute(ca) || /^[A-Za-z]:/.test(ca) || ca.includes("\\") || segments.includes("..") || segments.includes(""))
      out.push(issue("NETWORK_CA_PATH_INVALID", where("caCertificates"), { path: ca }));
  }
  return out;
}

export interface CaBundle {
  /** The certificates only, one block after the other, with LF line ends: what the containers read. */
  data: string;
  sha256: string;
  count: number;
}

/**
 * Reads the file `network.caCertificates` names: a regular file inside the project, small enough for a ConfigMap, with
 * at least one certificate and every certificate valid. A file that holds a private key is refused: the bundle is
 * copied into .generated/, into a ConfigMap and into an export, none of which is a place for one. What is not a
 * certificate in the file (comments, `subject=` lines) is dropped, so the same authorities give the same bytes whatever
 * the system that wrote the file.
 */
export function readCaBundle(root: string, path: string): { ok: true; value: CaBundle } | { ok: false; issue: Issue } {
  const fail = (
    code: "NETWORK_CA_MISSING" | "NETWORK_CA_INVALID" | "NETWORK_CA_PRIVATE_KEY" | "NETWORK_CA_TOO_LARGE",
    params: Record<string, string> = {},
  ) => ({
    ok: false as const,
    issue: issue(code, where("caCertificates"), { path, ...params }),
  });
  const file = resolve(root, path);
  const inside = relative(resolve(root), file);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside) || inside.split(sep).includes("..")) {
    return { ok: false, issue: issue("NETWORK_CA_PATH_INVALID", where("caCertificates"), { path }) };
  }
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return fail("NETWORK_CA_MISSING");
  }
  if (!stat.isFile()) return fail("NETWORK_CA_INVALID", { reason: "it is not a regular file (a link or a folder)" });
  if (stat.size > CA_MAX_BYTES) return fail("NETWORK_CA_TOO_LARGE", { size: String(stat.size), max: String(CA_MAX_BYTES) });
  const text = readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return fail("NETWORK_CA_PRIVATE_KEY");
  const blocks = text.match(PEM_BLOCK) ?? [];
  if (blocks.length === 0)
    return fail("NETWORK_CA_INVALID", { reason: "it holds no certificate (a PEM file has -----BEGIN CERTIFICATE----- blocks)" });
  for (const [i, block] of blocks.entries()) {
    try {
      new X509Certificate(block);
    } catch {
      return fail("NETWORK_CA_INVALID", { reason: `certificate ${i + 1} of ${blocks.length} cannot be read` });
    }
  }
  const data = `${blocks.join("\n")}\n`;
  return { ok: true, value: { data, sha256: createHash("sha256").update(data).digest("hex"), count: blocks.length } };
}

/** The certificates of the file `network.caCertificates` names, for `doctor`: their subject and when they expire. */
export function caCertificates(root: string, path: string): { subject: string; validTo: Date }[] {
  const read = readCaBundle(root, path);
  if (!read.ok) return [];
  return (read.value.data.match(PEM_BLOCK) ?? []).map((block) => {
    const c = new X509Certificate(block);
    return { subject: c.subject.replace(/\n/g, ", "), validTo: new Date(c.validTo) };
  });
}

/**
 * Puts the network settings in the plan: the proxy addresses, and the bundle read from the project. Refuses a bundle that
 * is missing or not valid. Without `network`, the plan is returned as it is.
 */
export function applyNetworkSettings(plan: Plan, settings: { network?: NetworkSettings }, root: string): Plan {
  const n = settings.network;
  if (!n || (n.proxy === undefined && n.caCertificates === undefined)) return plan;
  const out: Plan = { ...plan, network: {} };
  if (n.proxy) {
    out.network = {
      proxy: {
        ...(n.proxy.http !== undefined ? { http: n.proxy.http } : {}),
        ...(n.proxy.https !== undefined ? { https: n.proxy.https } : {}),
        noProxy: [...(n.proxy.noProxy ?? [])],
      },
    };
  }
  if (n.caCertificates !== undefined) {
    const bundle = readCaBundle(root, n.caCertificates);
    if (!bundle.ok) throw new PlugbricksError([bundle.issue]);
    out.network = { ...out.network, ca: { path: n.caCertificates, ...bundle.value } };
  }
  return out;
}

/**
 * What stays inside the platform and never goes through the proxy: this machine, every service of the plan and the
 * router, and on Kubernetes the names the cluster gives its Services; then what platform.json adds.
 */
export function noProxyList(plan: Plan, runtime: "compose" | "k8s"): string[] {
  const own = new Set(["localhost", "127.0.0.1", "::1"]);
  if (runtime === "k8s") for (const suffix of [".svc", ".svc.cluster.local", ".cluster.local"]) own.add(suffix);
  for (const name of [...plan.services.map((s) => s.name), ...(plan.router ? [plan.router.name] : [])].sort()) own.add(name);
  return [...new Set([...own, ...(plan.network?.proxy?.noProxy ?? [])])];
}

/**
 * The variables every container of the plan is given: the proxy (HTTPS_PROXY and NO_PROXY in both spellings, HTTP_PROXY
 * in capitals only) and the bundle. Empty without `network`. Sorted by name.
 */
export function networkEnv(plan: Plan, runtime: "compose" | "k8s"): Record<string, string> {
  const n = plan.network;
  if (!n) return {};
  const env: Record<string, string> = {};
  if (n.proxy) {
    const noProxy = noProxyList(plan, runtime).join(",");
    // Capitals only, see the head of this file: http_proxy in lower case would break the wget of the health checks.
    if (n.proxy.http !== undefined) env.HTTP_PROXY = n.proxy.http;
    if (n.proxy.https !== undefined) env.HTTPS_PROXY = env.https_proxy = n.proxy.https;
    env.NO_PROXY = env.no_proxy = noProxy;
  }
  if (n.ca) env.SSL_CERT_FILE = env.NODE_EXTRA_CA_CERTS = env.REQUESTS_CA_BUNDLE = NETWORK_CA_PATH;
  return Object.fromEntries(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** `networkEnv` as the values a service's environment holds, to put under what the brick sets itself. */
export const networkEnvValues = (plan: Plan, runtime: "compose" | "k8s"): Record<string, Value> =>
  Object.fromEntries(Object.entries(networkEnv(plan, runtime)).map(([k, v]) => [k, [v]]));

// ---------- building the images of `create` (D63, stage 2) ----------

/** The id of the build secret that carries the bundle; the Dockerfiles of `create` mount it while they download. */
export const BUILD_CA_SECRET = "plugbricks-ca";

/**
 * The arguments of `docker build` for a service that `create` wrote (D63, stage 2), the ones `create` and `doctor` print and
 * `dev` runs. Without `network`, the plain command. With it:
 * - the proxy as Docker's predefined build arguments (HTTP_PROXY, HTTPS_PROXY, NO_PROXY and their lower-case spellings):
 *   every RUN sees them without an ARG, and Docker keeps them out of the image's history. NO_PROXY holds the loopback and
 *   the `noProxy` of platform.json: the build runs no service of the platform;
 * - the bundle as a build secret (BuildKit), which the Dockerfiles mount only while `npm ci`, `pip install` or
 *   `go mod download` runs: it is never written into a layer of the image. The file is the one platform.json names,
 *   checked as for the containers (a private key in it is refused).
 * The address of a proxy carries no credentials (D63), so the command may be printed.
 */
export function dockerBuildArgs(
  root: string,
  settings: { network?: NetworkSettings },
  image: string,
  dockerfile: string,
  context = ".",
  /** How the file of the bundle is named in the command: relative to the project by default, as the build runs there. */
  shown: (path: string) => string = (path) => path,
): string[] {
  const out = ["build", "-t", image, "-f", dockerfile];
  const p = settings.network?.proxy;
  if (p) {
    const noProxy = [...new Set(["localhost", "127.0.0.1", "::1", ...(p.noProxy ?? [])])].join(",");
    const args: [string, string | undefined][] = [
      ["HTTP_PROXY", p.http],
      ["http_proxy", p.http],
      ["HTTPS_PROXY", p.https],
      ["https_proxy", p.https],
      ["NO_PROXY", noProxy],
      ["no_proxy", noProxy],
    ];
    for (const [k, v] of args) if (v !== undefined) out.push("--build-arg", `${k}=${v}`);
  }
  const ca = settings.network?.caCertificates;
  if (ca !== undefined) {
    const bundle = readCaBundle(root, ca);
    if (!bundle.ok) throw new PlugbricksError([bundle.issue]);
    out.push("--secret", `id=${BUILD_CA_SECRET},src=${shown(ca)}`);
  }
  out.push(context);
  return out;
}

/** dockerBuildArgs as one line to print, each argument quoted only when a shell would split it. */
export function dockerBuildText(args: string[]): string {
  return ["docker", ...args].map((a) => (/^[A-Za-z0-9_./:=,@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}
