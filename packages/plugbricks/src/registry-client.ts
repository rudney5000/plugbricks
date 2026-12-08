// What every use of a registry shares (D62, D61): the credentials plugbricks finds for it, and the child Node process that speaks
// to it (oci.ts), since plugbricks runs synchronously and an HTTP request does not. Bricks in a registry (brick-oci.ts) and the
// attestations of an image (attestations.ts) both go through here.
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { issue } from "./issues.js";
import type { OciCredentials, OciRepository, OciRequest } from "./oci.js";
import { PlugbricksError, readProject, type Project } from "./platform.js";
import { readRegistryCredentials } from "./registries.js";
import { nodeProgram } from "./standalone.js";
import { defaultExec, type Exec } from "./runtime.js";

export interface OciDeps {
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  /** Where the folders of pulled bricks are made; the system's temporary folder by default. */
  tmp?: string;
}

/** http on this machine only, as a registry for tests or a local cache; everywhere else https. */
export function isLoopbackRegistry(registry: string): boolean {
  const host = registry.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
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

/** One operation of oci.ts, run in a child process. `label` names what it is about, for the message of a failure. */
export function callRegistry<T>(
  project: Project | undefined,
  r: { registry: string; repository: string },
  label: string,
  action: string,
  op: OciRequest,
  deps: OciDeps,
): T {
  const credentials = registryCredentials(project, r.registry, deps);
  const repo: OciRepository = {
    registry: r.registry,
    repository: r.repository,
    insecure: isLoopbackRegistry(r.registry),
    ...(caFileOf(project) ? { caFile: caFileOf(project) } : {}),
    ...(credentials ? { credentials } : {}),
  };
  const program = nodeProgram("oci", ociProgram());
  const res = (deps.exec ?? defaultExec)(program.cmd, program.args, {
    cwd: project?.root ?? tmpdir(),
    timeoutMs: 600_000,
    input: JSON.stringify({ ...repo, ...op }),
  });
  if (res.status !== 0 || res.error) {
    const detail = (res.stderr || res.error || res.stdout || "").trim().split("\n").slice(-3).join(" ") || "no answer";
    throw new PlugbricksError([issue("OCI_FAILED", "", { action, reference: label, detail })]);
  }
  return JSON.parse(res.stdout || "{}") as T;
}

export const projectAt = (root: string): Project | undefined => {
  try {
    return readProject(root);
  } catch {
    return undefined;
  }
};
