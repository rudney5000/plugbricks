// Private registries (D51): where the platform's images are pulled from. Three fields of platform.json:
// - `registries`: the registries the platform pulls from with credentials, each with the name of its credentials in
//   .secrets/registries/<secret>.env. Kubernetes gets one dockerconfigjson Secret per registry and imagePullSecrets on
//   every pod that pulls from it; Docker Compose uses the machine's own `docker login`, which doctor checks.
// - `images.mirror`: per source registry, the prefix that replaces it at render time, as a Harbor proxy cache or a
//   GitLab dependency proxy expects; the path, the tag and the digest are kept, so the mirror must serve the same bytes.
//   `images.onlyListedRegistries` refuses an image whose registry, once mirrored, is not one of `registries`.
// - `router.image`: the router's image, for a mirrored or a company-built router; only with a digest.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTER_IMAGE } from "./drivers/common.js";
import { checkImagePin } from "./image.js";
import { issue, type Issue } from "./issues.js";
import type { Plan } from "./plan.js";
import { PlugbricksError } from "./platform.js";
import { SECRETS_DIR } from "./secrets.js";

/** The registry an image names without one, as Docker reads it. */
export const DEFAULT_REGISTRY = "docker.io";
/** The other names of Docker Hub: an image on one of them is on docker.io. */
const DOCKER_HUB_ALIASES = new Set(["docker.io", "index.docker.io", "registry-1.docker.io"]);

/** Where the credentials of a registry are, relative to the platform: `username=` and `password=` lines. */
export const REGISTRY_CREDENTIALS_DIR = `${SECRETS_DIR}/registries`;
export const registryCredentialsFile = (secret: string) => `${REGISTRY_CREDENTIALS_DIR}/${secret}.env`;
/** The Kubernetes Secret of a registry's credentials, in the platform's namespace. */
export const pullSecretName = (secret: string) => `plugbricks-registry-${secret}`;

export interface ImageSettings {
  registries?: Record<string, { secret?: string }>;
  images?: { mirror?: Record<string, string>; onlyListedRegistries?: boolean };
  router?: { image?: string };
}

/**
 * An image split as a registry reads it: the registry host (with its port), the repository path on it, and what
 * follows (`:tag`, `@digest` or both). Docker Hub's one-segment names get their `library/` namespace, which a proxy
 * cache needs in the path (Harbor: "to pull official images, include the library namespace").
 */
export function splitImage(image: string): { registry: string; path: string; rest: string } {
  const at = image.indexOf("@");
  let name = at === -1 ? image : image.slice(0, at);
  let rest = at === -1 ? "" : image.slice(at);
  const colon = name.lastIndexOf(":");
  if (colon > name.lastIndexOf("/")) {
    rest = name.slice(colon) + rest;
    name = name.slice(0, colon);
  }
  const parts = name.split("/");
  let registry = DEFAULT_REGISTRY;
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === "localhost")) registry = parts.shift()!;
  if (DOCKER_HUB_ALIASES.has(registry)) {
    registry = DEFAULT_REGISTRY;
    if (parts.length === 1) parts.unshift("library");
  }
  return { registry, path: parts.join("/"), rest };
}

/**
 * A mirror's prefix without its trailing slashes. A loop, not a regular expression: /\/+$/ backtracks on a prefix
 * made of many slashes (CodeQL, js/polynomial-redos), and platform.json is input.
 */
function trimSlashes(prefix: string): string {
  let end = prefix.length;
  while (end > 0 && prefix[end - 1] === "/") end--;
  return prefix.slice(0, end);
}

/** The registry an image is pulled from: `postgres:16.4` is on docker.io. */
export const registryOf = (image: string) => splitImage(image).registry;

/** The image through the mirror of its registry, or unchanged when its registry has none. */
export function mirrored(image: string, mirror: Record<string, string> | undefined): string {
  if (!mirror) return image;
  const { registry, path, rest } = splitImage(image);
  const prefix = Object.hasOwn(mirror, registry) ? mirror[registry] : undefined;
  return prefix === undefined ? image : `${trimSlashes(prefix)}/${path}${rest}`;
}

/** The router's image: router.image when platform.json gives one, else the pinned one; through the mirror either way. */
export function routerImage(settings: ImageSettings): string {
  return mirrored(settings.router?.image ?? ROUTER_IMAGE, settings.images?.mirror);
}

/** The version a router image names (its tag), or undefined; `doctor` compares it with the pinned one. */
export const imageTag = (image: string) => /^:([^@]+)/.exec(splitImage(image).rest)?.[1];

/**
 * What platform.json's image settings get wrong, before anything is rendered: a router.image without a digest, a
 * mirror prefix that is not a registry path, a mirror whose target registry onlyListedRegistries would refuse.
 */
export function checkImageSettings(settings: ImageSettings): Issue[] {
  const out: Issue[] = [];
  const image = settings.router?.image;
  if (image !== undefined) {
    const pin = checkImagePin(image);
    if (!pin.ok || !pin.ref.digest) out.push(issue("ROUTER_IMAGE_NOT_DIGEST", "platform.json#/router/image", { image }));
  }
  for (const [from, prefix] of Object.entries(settings.images?.mirror ?? {})) {
    const target = splitImage(`${trimSlashes(prefix)}/x:0.0`);
    if (target.registry === DEFAULT_REGISTRY && !DOCKER_HUB_ALIASES.has(prefix.split("/")[0]))
      out.push(issue("IMAGE_MIRROR_INVALID", `platform.json#/images/mirror/${from}`, { registry: from, prefix }));
  }
  return out;
}

/** The registries of `images` that onlyListedRegistries refuses, with the images that name them. */
export function unlistedImages(images: { image: string; where: string }[], settings: ImageSettings): Issue[] {
  if (!settings.images?.onlyListedRegistries) return [];
  const listed = settings.registries ?? {};
  return images
    .filter(({ image }) => !Object.hasOwn(listed, registryOf(image)))
    .map(({ image, where }) =>
      issue("IMAGE_REGISTRY_NOT_LISTED", "", {
        image,
        where,
        registry: registryOf(image),
        listed: Object.keys(listed).sort().join(", ") || "none",
      }),
    );
}

/** Every image of a plan, with what uses it, in a stable order. */
export function planImages(plan: Plan): { image: string; where: string }[] {
  const out: { image: string; where: string }[] = [];
  for (const s of plan.services) out.push({ image: s.image, where: `the service ${s.name}` });
  for (const r of plan.requirements) {
    if (r.wait) out.push({ image: r.wait.image, where: `the wait of ${r.consumer} for ${r.capability}` });
    out.push({ image: r.provision.image, where: `the provision of ${r.consumer} for ${r.capability}` });
  }
  if (plan.router) {
    out.push({ image: plan.router.image, where: "the router" });
    if (plan.router.auth?.wait) out.push({ image: plan.router.auth.wait.image, where: "the router's wait for oidc" });
  }
  return out;
}

/**
 * Applies the image settings to a plan: every image through the mirror, the router's own image, and the registries
 * with credentials that its images use (`plan.registries`). Refuses what onlyListedRegistries does not allow.
 */
export function applyImageSettings(plan: Plan, settings: ImageSettings): Plan {
  const m = (image: string) => mirrored(image, settings.images?.mirror);
  const out: Plan = {
    ...plan,
    services: plan.services.map((s) => ({ ...s, image: m(s.image) })),
    requirements: plan.requirements.map((r) => ({
      ...r,
      ...(r.wait ? { wait: { ...r.wait, image: m(r.wait.image) } } : {}),
      provision: { ...r.provision, image: m(r.provision.image) },
    })),
    ...(plan.router
      ? {
          router: {
            ...plan.router,
            image: routerImage(settings),
            ...(plan.router.auth?.wait
              ? { auth: { ...plan.router.auth, wait: { ...plan.router.auth.wait, image: m(plan.router.auth.wait.image) } } }
              : {}),
          },
        }
      : {}),
  };
  const refused = unlistedImages(planImages(out), settings);
  if (refused.length) throw new PlugbricksError(refused);
  const used = new Set(planImages(out).map(({ image }) => registryOf(image)));
  out.registries = Object.entries(settings.registries ?? {})
    .filter(([host, r]) => r.secret !== undefined && used.has(host))
    .map(([host, r]) => ({ host, secret: r.secret! }))
    .sort((a, b) => a.host.localeCompare(b.host));
  return out;
}

/** The pull secrets a pod needs: those of the registries its images are on. */
export function pullSecretsFor(images: string[], plan: Plan): string[] {
  const hosts = new Set(images.map(registryOf));
  return [
    ...new Set((plan.registries ?? []).filter((r) => hosts.has(r.host)).map((r) => plan.namePrefix + pullSecretName(r.secret))),
  ].sort();
}

export interface RegistryCredentials {
  username: string;
  password: string;
}

/**
 * Reads .secrets/registries/<secret>.env: `username=` and `password=` lines, the value being everything after the
 * first `=` (a robot account of Harbor is named `robot$...`, a GitLab token has dashes). Blank lines and `#` lines are
 * ignored.
 */
export function readRegistryCredentials(
  root: string,
  host: string,
  secret: string,
): { ok: true; value: RegistryCredentials } | { ok: false; issue: Issue } {
  const file = registryCredentialsFile(secret);
  const missing = () => ({ ok: false as const, issue: issue("REGISTRY_CREDENTIALS_MISSING", "", { registry: host, secret, file }) });
  if (!existsSync(join(root, file))) return missing();
  const values = new Map<string, string>();
  for (const line of readFileSync(join(root, file), "utf8").split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq > 0) values.set(line.slice(0, eq).trim(), line.slice(eq + 1));
  }
  const username = values.get("username");
  const password = values.get("password");
  if (!username || !password) return missing();
  return { ok: true, value: { username, password } };
}

/** The `.dockerconfigjson` of registries: what `docker login` writes, and what a kubernetes.io/dockerconfigjson holds. */
export function dockerConfigJson(hosts: string[], c: RegistryCredentials): string {
  const auth = Buffer.from(`${c.username}:${c.password}`).toString("base64");
  return JSON.stringify({
    auths: Object.fromEntries([...hosts].sort().map((h) => [h, { username: c.username, password: c.password, auth }])),
  });
}

/**
 * The `.dockerconfigjson` of each pull Secret of the plan, by secret name: one secret may serve several registries
 * (one account on a registry and its mirror). `credentials` reads them; `example` gives placeholders instead.
 */
export function registryConfigs(root: string, plan: Plan, example?: string): Map<string, string> {
  const bySecret = new Map<string, string[]>();
  for (const r of plan.registries ?? []) bySecret.set(r.secret, [...(bySecret.get(r.secret) ?? []), r.host]);
  const out = new Map<string, string>();
  const problems: Issue[] = [];
  for (const [secret, hosts] of [...bySecret].sort(([a], [b]) => a.localeCompare(b))) {
    if (example !== undefined) {
      out.set(secret, dockerConfigJson(hosts, { username: example, password: example }));
      continue;
    }
    const c = readRegistryCredentials(root, hosts[0], secret);
    if (c.ok) out.set(secret, dockerConfigJson(hosts, c.value));
    else problems.push(c.issue);
  }
  if (problems.length) throw new PlugbricksError(problems);
  return out;
}

/**
 * Whether the machine's Docker client has credentials for a registry, from its config.json: an `auths` entry (with a
 * credential store the entry is there, empty) or a `credHelpers` entry. Read-only; `docker login` is the fix.
 */
export function dockerLoggedIn(host: string, env: NodeJS.ProcessEnv = process.env, home = env.HOME ?? env.USERPROFILE ?? ""): boolean {
  const file = join(env.DOCKER_CONFIG ?? join(home, ".docker"), "config.json");
  let config: { auths?: Record<string, unknown>; credHelpers?: Record<string, unknown> };
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
  const names = host === DEFAULT_REGISTRY ? [host, "https://index.docker.io/v1/", "index.docker.io"] : [host, `https://${host}`];
  return names.some((n) => Object.hasOwn(config.auths ?? {}, n) || Object.hasOwn(config.credHelpers ?? {}, n));
}
