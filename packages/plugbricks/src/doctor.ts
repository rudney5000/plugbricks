// "plugbricks doctor" (D31): checks what `up` needs and says what to fix, before `up` fails with a Docker or kubectl
// error. Read-only: it writes nothing, starts nothing, and takes no platform lock; every external call is a query.
import { imagesOf as planImages } from "./plan-images.js";
import { verifyImages } from "./trust-check.js";
import { withoutTrailingSlashes } from "./observability.js";
import { decryptSecrets, sopsFileOf, sopsVersion } from "./sops.js";
import { dockerBuildArgs, dockerBuildText } from "./network.js";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { PlugbricksError, readProject, BRICKS_DIR, isBrickEnabled, isBrickExternal, type Project } from "./platform.js";
import { defaultExec, existingSecretState, k8sPlacement, k8sTargetFlags, type Exec, type K8sTarget, type Runtime } from "./runtime.js";
import { planProject, type Plan } from "./plan.js";
import { isRestrictedToCurrentUser, readSecrets, SECRETS_DIR, SECRETS_FILE, type RestrictOptions } from "./secrets.js";
import { externalOidcOf } from "./external-oidc.js";
import { hostAddress } from "./schemacheck.js";
import { formatMessage } from "./messages.js";
import { caCertificates, readCaBundle } from "./network.js";
import { PLATFORM_DEFAULTS } from "./schemas.js";
import { DEFAULT_ROUTER_ADDRESS, GATEWAY_API, readRouterTls } from "./router-access.js";
import { ROUTER_IMAGE } from "./drivers/common.js";
import { EXTERNAL_SECRETS_API, externalSecretDoc } from "./drivers/k8s.js";
import {
  dockerLoggedIn,
  imageTag,
  mirrored,
  readRegistryCredentials,
  REGISTRY_CREDENTIALS_DIR,
  registryCredentialsFile,
  registryOf,
  routerImage,
} from "./registries.js";
import { nodeEval, packageText } from "./standalone.js";

export type CheckState = "ok" | "warning" | "problem";

export interface Check {
  /** Stable identifier of what is checked: tools match on it, never on the text. */
  id:
    | "node"
    | "platform"
    // What `plugbricks check` reports (D60), which runs nothing: the project, its bricks, its plan, its environments, its schema.
    | "project"
    | "bricks"
    | "plan"
    | "environments"
    | "deprecations"
    | "schema"
    | "secrets"
    | "sops"
    | "docker"
    | "compose"
    | "ports"
    | "project-name"
    | "images"
    | "registries"
    | "router-image"
    | "network"
    | "observability"
    | "trust"
    | "rights"
    | "existing-secret"
    | "external-secret"
    | "external-server"
    | "identity"
    | "egress"
    | "router-access"
    | "kubectl"
    | "context"
    | "cluster";
  state: CheckState;
  detail: string;
  /** What to do, for a warning or a problem. */
  fix?: string;
}

export interface DoctorDeps {
  exec?: Exec;
  /** Whether a TCP port of 127.0.0.1 is free; tests pass their own. */
  portFree?: (port: number) => boolean;
  /** Whether a TCP connection to host:port opens from this machine (D55); tests pass their own. */
  reach?: Reach;
  /** One GET of an address, for the identity provider of the company's (D55); tests pass their own. */
  probe?: Probe;
  /** The Node version to check; tests pass their own. */
  nodeVersion?: string;
  k8s?: K8sTarget;
  restrict?: RestrictOptions;
  /** Whether the machine's Docker client is logged in to a registry (D51); tests pass their own. */
  loggedIn?: (host: string) => boolean;
  /** The date the authorities of network.caCertificates are compared with (D63); tests pass their own. */
  now?: () => Date;
}

const ok = (id: Check["id"], detail: string): Check => ({ id, state: "ok", detail });
const warning = (id: Check["id"], detail: string, fix: string): Check => ({ id, state: "warning", detail, fix });
const problem = (id: Check["id"], detail: string, fix: string): Check => ({ id, state: "problem", detail, fix });

/** Free when a server can listen on it; asked in a child process, since the CLI is synchronous. */
function defaultPortFree(port: number): boolean {
  const script = `require("net").createServer().once("error", () => process.exit(1)).listen(${port}, "127.0.0.1", () => process.exit(0));`;
  const run = nodeEval(script);
  return spawnSync(run.cmd, run.args, { timeout: 5000 }).status === 0;
}

/** What a GET of an address answered: its body (the first megabyte), or why it did not answer. */
export type Probe = (url: string) => { ok: true; status: number; body: string } | { ok: false; error: string };

/** In a child process, the CLI being synchronous: 5 s, no redirect followed, the body cut at a megabyte. */
function defaultProbe(url: string): ReturnType<Probe> {
  const script = `
    const [url] = process.argv.slice(1);
    fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error", headers: { accept: "application/json" } })
      .then(async (r) => { const t = (await r.text()).slice(0, 1048576); process.stdout.write(JSON.stringify({ status: r.status, body: t })); })
      .catch((e) => process.stdout.write(JSON.stringify({ error: String(e.cause?.code ?? e.cause?.message ?? e.message) })));`;
  const run = nodeEval(script, url);
  const r = spawnSync(run.cmd, run.args, { encoding: "utf8", timeout: 10_000 });
  try {
    const answer = JSON.parse(r.stdout) as { status?: number; body?: string; error?: string };
    return answer.error !== undefined || answer.status === undefined
      ? { ok: false, error: answer.error ?? "no answer" }
      : { ok: true, status: answer.status, body: answer.body ?? "" };
  } catch {
    return { ok: false, error: r.error ? r.error.message : "no answer" };
  }
}

/** A TCP connection to host:port, opened or refused with the system's code (ECONNREFUSED, ENOTFOUND, ETIMEDOUT). */
export type Reach = (host: string, port: number) => { ok: true } | { ok: false; code: string };

/** In a child process, the CLI being synchronous: 3 s to open the connection, closed at once, nothing sent. */
function defaultReach(host: string, port: number): { ok: true } | { ok: false; code: string } {
  const script = `
    const [host, port] = process.argv.slice(1);
    const s = require("net").connect({ host, port: Number(port), timeout: 3000 });
    s.once("connect", () => { process.stdout.write("ok"); s.destroy(); });
    s.once("timeout", () => { process.stdout.write("ETIMEDOUT"); s.destroy(); });
    s.once("error", (e) => process.stdout.write(String(e.code ?? e.message)));`;
  const run = nodeEval(script, host, String(port));
  const r = spawnSync(run.cmd, run.args, { encoding: "utf8", timeout: 8000 });
  const out = (r.stdout ?? "").trim();
  return out === "ok" ? { ok: true } : { ok: false, code: out || "ETIMEDOUT" };
}

/** The port of an address whose scheme says it, when the address names none. */
const SCHEME_PORTS: Record<string, number> = {
  postgres: 5432,
  postgresql: 5432,
  redis: 6379,
  rediss: 6379,
  amqp: 5672,
  amqps: 5671,
  http: 80,
  https: 443,
};
const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|::1|0\.0\.0\.0)$/i;

/**
 * The systems of the company's (D55): every address given for a consumer must be one a container can reach. Read from
 * .secrets/secrets.env (by its host and port only: never a value, a user or a password in what is printed). A loopback
 * address names the consumer's own container; on Docker Compose the server must accept a connection from this machine,
 * host.docker.internal being the gateway of Docker's bridge. On Kubernetes the cluster's names are not this machine's:
 * nothing is tried, and an address in the company's Secret is not read at all.
 */
function externalServerCheck(
  project: Project,
  runtime: Runtime,
  exec: Exec,
  root: string,
  reach: Reach,
  target: K8sTarget | undefined,
): Check[] {
  let plan: Plan;
  try {
    plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, target) : {});
  } catch (e) {
    if (e instanceof PlugbricksError) return [];
    throw e;
  }
  const given = plan.secrets.filter((s) => s.given);
  if (given.length === 0 || (runtime === "k8s" && plan.existingSecret !== undefined)) return [];
  const read = readSecrets(join(project.root, SECRETS_DIR, SECRETS_FILE));
  if (!read.ok) return [];
  const missing = given.filter((s) => !read.values.has(s.env)).map((s) => s.env);
  if (missing.length)
    return [
      problem(
        "external-server",
        `${missing.length} value(s) given by you (a brick served elsewhere, or the backup bucket's keys) not given yet: ${missing.join(", ")}`,
        `write one PB_NAME=value line each in ${SECRETS_DIR}/${SECRETS_FILE}: plugbricks secrets list names them`,
      ),
    ];
  const problems: string[] = [];
  const warnings: string[] = [];
  const reached: string[] = [];
  let gateway: string | undefined;
  for (const s of given) {
    const value = read.values.get(s.env)!;
    if (!value.includes("://")) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      warnings.push(`${s.env} is not an address doctor can read`);
      continue;
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port ? Number(url.port) : SCHEME_PORTS[url.protocol.slice(0, -1)];
    if (!host || port === undefined) continue;
    const where = `${host}:${port} (${s.env})`;
    if (LOOPBACK_HOST.test(host)) {
      problems.push(
        `${where} names the ${runtime === "k8s" ? "pod" : "container"} itself${runtime === "compose" ? ": a server on this machine is host.docker.internal" : ""}`,
      );
      continue;
    }
    if (runtime === "k8s") {
      if (host === "host.docker.internal")
        warnings.push(`${where}: a pod knows host.docker.internal only on some clusters (Docker Desktop's)`);
      else reached.push(where);
      continue;
    }
    const asked = host === "host.docker.internal" ? (gateway ??= hostAddress(exec, root)) : host;
    const r = reach(asked, port);
    if (r.ok) reached.push(where);
    else if (r.code === "ENOTFOUND" || r.code === "EAI_AGAIN") warnings.push(`${where}: this machine does not know the name ${host}`);
    else problems.push(`${where} does not answer from this machine (${r.code})`);
  }
  if (problems.length)
    return [
      problem(
        "external-server",
        problems.join("; "),
        `start the server, or correct the address in ${SECRETS_DIR}/${SECRETS_FILE} (plugbricks secrets list names it)`,
      ),
    ];
  if (warnings.length)
    return [
      warning(
        "external-server",
        warnings.join("; "),
        "check that the platform's containers reach it: plugbricks up waits for nothing of it",
      ),
    ];
  if (reached.length === 0) return [];
  return [
    ok(
      "external-server",
      runtime === "k8s"
        ? `${reached.length} address(es) of a brick served elsewhere, read but not tried from here (the cluster's names are not this machine's): ${reached.join(", ")}`
        : `${reached.length} address(es) of a brick served elsewhere answer: ${reached.join(", ")}`,
    ),
  ];
}

/** `>=22.12.0` against `22.23.5`; true when the range has another form, which this check does not read. */
export function satisfiesMinimum(version: string, range: string): boolean {
  const min = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
  const v = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!min || !v) return true;
  for (let i = 1; i <= 3; i++) {
    if (Number(v[i]) !== Number(min[i])) return Number(v[i]) > Number(min[i]);
  }
  return true;
}

function nodeCheck(version: string): Check {
  const engines = JSON.parse(packageText("package.json")).engines?.node as string | undefined;
  if (!engines) return ok("node", `Node ${version}`);
  return satisfiesMinimum(version, engines)
    ? ok("node", `Node ${version} (plugbricks needs ${engines})`)
    : problem("node", `Node ${version}, and plugbricks needs ${engines}`, `install Node ${engines.replace(/^>=\s*/, "")} or later`);
}

/** The images of the enabled bricks, through the mirror of platform.json (D51), with the brick that names them. */
function imagesOf(project: Project): { brick: string; image: string }[] {
  const out: { brick: string; image: string }[] = [];
  for (const brick of Object.keys(project.lock.bricks).sort()) {
    // A brick served by a system of the company's (D55) runs nothing here: none of its images is pulled.
    if (!isBrickEnabled(project.platform, brick) || isBrickExternal(project.platform, brick)) continue;
    const file = join(project.root, BRICKS_DIR, brick, "plugin.json");
    if (!existsSync(file)) continue;
    const m = JSON.parse(readFileSync(file, "utf8")) as { services: { image: string }[] };
    for (const s of m.services) out.push({ brick, image: mirrored(s.image, project.platform.images?.mirror) });
  }
  return out;
}

/** The registries with credentials that the platform pulls from: the bricks' images and the router's (D51). */
function registriesOf(project: Project): string[] {
  const images = [...imagesOf(project).map(({ image }) => image), ...(project.lock.federation ? [routerImage(project.platform)] : [])];
  return [...new Set(images.map(registryOf))].filter((h) => project.platform.registries?.[h]?.secret !== undefined).sort();
}

/** The command `create` printed for a brick whose code is in services/<brick> (D28), or undefined. */
function buildCommand(project: Project, brick: string, image: string): string | undefined {
  if (!existsSync(join(project.root, "services", brick, "Dockerfile"))) return undefined;
  const dockerfile = `services/${brick}/Dockerfile`;
  try {
    // Behind a company network, with its proxy and its authorities (D63, stage 2).
    return dockerBuildText(dockerBuildArgs(project.root, project.platform, image, dockerfile));
  } catch (e) {
    // A bundle that cannot be used is the check "network"'s to report; the plain command still says what to build.
    if (e instanceof PlugbricksError) return `docker build -t ${image} -f ${dockerfile} .`;
    throw e;
  }
}

/**
 * The identity provider of the company's (D55): its keys must be readable and its discovery document must say the issuer that platform.json
 * gives, or every token is refused. Asked from this machine on Docker Compose (host.docker.internal being the gateway of Docker's bridge); on
 * Kubernetes the cluster's names are not this machine's, and nothing is tried. An issuer that this machine cannot reach is a warning only: the
 * issuer is a name in the tokens, and it is the keys that a container fetches.
 */
function identityChecks(project: Project, runtime: Runtime, exec: Exec, root: string, probe: Probe): Check[] {
  const out: Check[] = [];
  for (const [brick, entry] of Object.entries(project.platform.bricks)) {
    const given = externalOidcOf(entry.external);
    if (given === undefined || !isBrickEnabled(project.platform, brick)) continue;
    if (runtime === "k8s") {
      out.push(ok("identity", `${brick}: the keys are read at ${given.jwksUrl} from the cluster: not tried from here`));
      continue;
    }
    const host = (url: string) => {
      const u = new URL(url);
      if (u.hostname === "host.docker.internal") u.hostname = hostAddress(exec, root);
      return u.toString();
    };
    const keys = probe(host(given.jwksUrl));
    if (!keys.ok || keys.status !== 200) {
      out.push(
        problem(
          "identity",
          `${brick}: the keys at ${given.jwksUrl} are not readable (${keys.ok ? `HTTP ${keys.status}` : keys.error}): the router cannot check a token`,
          "check the address, and that the platform's containers reach it (a proxy: network.noProxy)",
        ),
      );
      continue;
    }
    let count = 0;
    try {
      const parsed = JSON.parse(keys.body) as { keys?: unknown };
      count = Array.isArray(parsed.keys) ? parsed.keys.length : 0;
    } catch {
      // Said below.
    }
    if (count === 0) {
      out.push(
        problem(
          "identity",
          `${brick}: ${given.jwksUrl} answers, and holds no key (a JWKS has a "keys" list)`,
          "give the address of the provider's JWKS",
        ),
      );
      continue;
    }
    const discovery = probe(host(`${given.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`));
    if (!discovery.ok || discovery.status !== 200) {
      out.push(
        warning(
          "identity",
          `${brick}: ${count} key(s) are readable, and the discovery document of ${given.issuer} is not (${discovery.ok ? `HTTP ${discovery.status}` : discovery.error}): the issuer was not compared`,
          "the issuer is the iss of the tokens: check it against a token of the provider",
        ),
      );
      continue;
    }
    let said: string | undefined;
    try {
      said = (JSON.parse(discovery.body) as { issuer?: unknown }).issuer as string | undefined;
    } catch {
      said = undefined;
    }
    if (said !== given.issuer) {
      out.push(
        problem(
          "identity",
          `${brick}: the provider says its issuer is ${typeof said === "string" ? said : "(nothing)"}, and platform.json says ${given.issuer}: every token would be refused`,
          `write the issuer as the provider does in bricks.${brick}.external.oidc.issuer`,
        ),
      );
      continue;
    }
    out.push(
      ok(
        "identity",
        `${brick}: the provider answers, says the issuer platform.json gives, and ${count} key(s) are readable at ${given.jwksUrl}`,
      ),
    );
  }
  return out;
}

function composeChecks(
  project: Project | undefined,
  exec: Exec,
  root: string,
  portFree: (port: number) => boolean,
  loggedIn: (host: string) => boolean,
): Check[] {
  const checks: Check[] = [];
  const run = (args: string[]) => exec("docker", args, { cwd: root, timeoutMs: 15_000 });

  const server = run(["version", "--format", "{{.Server.Version}} {{.Server.Os}}"]);
  if (server.error) {
    return [problem("docker", "the docker command was not found", "install Docker (Docker Engine or Docker Desktop)")];
  }
  if (server.status !== 0) {
    const why = (server.stderr || server.stdout).trim().split("\n")[0] ?? "";
    return [
      problem(
        "docker",
        `Docker does not answer${why ? `: ${why}` : ""}`,
        "start Docker; on Linux, a user outside the docker group needs to be added to it (then log in again)",
      ),
    ];
  }
  const [version, os] = server.stdout.trim().split(" ");
  if (os !== "linux") {
    checks.push(problem("docker", `Docker ${version} runs ${os} containers`, "switch Docker to Linux containers"));
    return checks;
  }
  checks.push(ok("docker", `Docker ${version}, Linux containers`));

  const compose = run(["compose", "version", "--short"]);
  if (compose.error || compose.status !== 0) {
    checks.push(problem("compose", "the Docker Compose v2 plugin is missing (docker compose)", "install the Compose plugin of Docker"));
    return checks;
  }
  checks.push(ok("compose", `Docker Compose ${compose.stdout.trim()}`));
  if (!project) return checks;

  // Another platform with the same name shares the Compose project: its containers and its volumes (D31).
  const here = resolve(project.root, ".generated/compose");
  const dirs = run([
    "ps",
    "--all",
    "--filter",
    `label=com.docker.compose.project=${project.platform.name}`,
    "--format",
    '{{.Label "com.docker.compose.project.working_dir"}}',
  ]);
  const others = [...new Set(dirs.stdout.split("\n").map((d) => d.trim()))].filter((d) => d && resolve(d) !== here);
  checks.push(
    others.length
      ? problem(
          "project-name",
          `another platform named "${project.platform.name}" has containers on this machine, from ${others
            .map((d) => d.replace(/[\\/]\.generated[\\/]compose$/, ""))
            .join(", ")}`,
          `rename one of them (the "name" of platform.json), or stop the other one first with "plugbricks down" in its folder`,
        )
      : ok("project-name", `no other platform named "${project.platform.name}" on this machine`),
  );

  // The ports this platform publishes: free, or held by this platform when it is already up.
  const ours = run(["ps", "--filter", `label=com.docker.compose.project=${project.platform.name}`, "--format", "{{.Ports}}"]).stdout;
  const ports: { port: number; field: string }[] = [];
  // With a router of one's own (D67) there is none to publish: the subgraphs are, each at its subgraphPort.
  if (project.lock.federation && project.platform.router?.kind !== "none") {
    ports.push({ port: project.platform.router?.port ?? PLATFORM_DEFAULTS.routerPort, field: "router.port" });
  }
  for (const [brick, b] of Object.entries(project.platform.bricks)) {
    if (!isBrickEnabled(project.platform, brick)) continue;
    if (b.webPort !== undefined) ports.push({ port: b.webPort, field: `bricks.${brick}.webPort` });
    if (b.subgraphPort !== undefined && project.platform.router?.kind === "none") {
      ports.push({ port: b.subgraphPort, field: `bricks.${brick}.subgraphPort` });
    }
  }
  const busy = ports.filter(({ port }) => !portFree(port) && !(others.length === 0 && ours.includes(`127.0.0.1:${port}->`)));
  checks.push(
    busy.length
      ? problem(
          "ports",
          busy.map(({ port, field }) => `port ${port} (${field}) is used by another program`).join("; "),
          "change the port in platform.json, or stop what listens on it",
        )
      : ok(
          "ports",
          ports.length ? `ports ${ports.map((p) => p.port).join(", ")} free, or used by this platform` : "this platform publishes no port",
        ),
  );

  // Registries with credentials (D51): Compose pulls with the machine's own docker login.
  const hosts = registriesOf(project);
  if (hosts.length) {
    const out = hosts.filter((h) => !loggedIn(h));
    checks.push(
      out.length
        ? problem(
            "registries",
            `Docker is not logged in to ${out.join(", ")}, which the images are pulled from`,
            out.map((h) => `docker login ${h}`).join("; then "),
          )
        : ok("registries", `Docker is logged in to ${hosts.join(", ")}`),
    );
  }

  // Images: on the machine, or pulled by up. One that create wrote the code of and that is not built yet is a warning.
  const images = imagesOf(project);
  const missing = images.filter(({ image }) => run(["image", "inspect", "--format", "{{.Id}}", image]).status !== 0);
  const unbuilt = missing.flatMap(({ brick, image }) => {
    const command = buildCommand(project, brick, image);
    return command ? [{ image, command }] : [];
  });
  if (unbuilt.length) {
    checks.push(
      warning(
        "images",
        `${unbuilt.map((u) => u.image).join(", ")} ${unbuilt.length === 1 ? "is" : "are"} not built on this machine, and up would try to pull ${unbuilt.length === 1 ? "it" : "them"}`,
        unbuilt.map((u) => u.command).join("; then "),
      ),
    );
  } else {
    const pulled = missing.length;
    const here = images.length - pulled;
    checks.push(ok("images", `${here} image${here === 1 ? "" : "s"} on this machine${pulled ? `, ${pulled} to be pulled by up` : ""}`));
  }
  return checks;
}

function k8sChecks(project: Project | undefined, exec: Exec, root: string, target: K8sTarget | undefined): Check[] {
  const client = exec("kubectl", ["version", "--client"], { cwd: root, timeoutMs: 15_000 });
  if (client.error || client.status !== 0) return [problem("kubectl", "the kubectl command was not found", "install kubectl")];
  const checks: Check[] = [ok("kubectl", "kubectl is installed")];

  let flags: string[];
  try {
    flags = k8sTargetFlags(target);
  } catch (e) {
    if (!(e instanceof PlugbricksError)) throw e;
    const i = e.issues[0];
    checks.push(problem("context", formatMessage(i.code, i.params), "name the cluster with --context <name> (and --kubeconfig <file>)"));
    return checks;
  }
  const config = target?.kubeconfig !== undefined ? ["--kubeconfig", target.kubeconfig] : [];
  const contexts = exec("kubectl", [...config, "config", "get-contexts", "--output", "name"], { cwd: root, timeoutMs: 15_000 });
  if (
    !contexts.stdout
      .split("\n")
      .map((c) => c.trim())
      .includes(target!.context!)
  ) {
    checks.push(
      problem("context", `the kubeconfig has no context "${target!.context}"`, "list the contexts with: kubectl config get-contexts"),
    );
    return checks;
  }
  checks.push(ok("context", `context "${target!.context}"`));

  const ready = exec("kubectl", [...flags, "get", "--raw", "/readyz", "--request-timeout=10s"], { cwd: root, timeoutMs: 20_000 });
  if (ready.status !== 0) {
    const why = (ready.stderr || ready.stdout).trim().split("\n")[0] ?? "";
    checks.push(problem("cluster", `the cluster does not answer${why ? `: ${why}` : ""}`, "start the cluster, or check the context"));
    return checks;
  }
  checks.push(ok("cluster", "the cluster answers"));

  if (project) checks.push(rightsCheck(project, exec, root, flags, target));
  if (project) checks.push(...secretCheck(project, exec, root, flags, target));

  if (project) {
    // A cluster pulls with the pull Secrets plugbricks renders (D51): their credentials must be in .secrets/registries/.
    const hosts = registriesOf(project);
    const missing = hosts.flatMap((h) => {
      const r = readRegistryCredentials(project.root, h, project.platform.registries![h].secret!);
      return r.ok ? [] : [{ h, file: registryCredentialsFile(project.platform.registries![h].secret!) }];
    });
    if (hosts.length)
      checks.push(
        missing.length
          ? problem(
              "registries",
              `no credentials for ${missing.map((m) => m.h).join(", ")}`,
              missing.map((m) => `write a username= line and a password= line in ${m.file}`).join("; "),
            )
          : ok("registries", `credentials for ${hosts.sort().join(", ")} in ${REGISTRY_CREDENTIALS_DIR}/`),
      );
    // A cluster pulls its images itself: one built on this machine must be imported or pushed (D28).
    const local = imagesOf(project).flatMap(({ brick, image }) => (buildCommand(project, brick, image) ? [image] : []));
    if (local.length) {
      checks.push(
        warning(
          "images",
          `${local.join(", ")} ${local.length === 1 ? "is" : "are"} built from services/: the cluster must be able to pull ${local.length === 1 ? "it" : "them"}`,
          "import into a local cluster (k3d image import <image> --cluster <name>, kind load docker-image <image>), or push to a registry the cluster reads",
        ),
      );
    }
  }
  return checks;
}

/**
 * What up and down do in the namespace, as `kubectl auth can-i` reads it: apply (get, create, patch) and delete the
 * kinds plugbricks renders, read pods for a rollout, and, without a namespace that is given, create the namespace.
 */
export const K8S_RIGHTS: [verb: string, resource: string][] = [
  ...[
    "deployments.apps",
    "services",
    "configmaps",
    "secrets",
    "persistentvolumeclaims",
    "poddisruptionbudgets.policy",
    "networkpolicies.networking.k8s.io",
    "ingresses.networking.k8s.io",
    "cronjobs.batch",
  ].flatMap((r) => ["get", "create", "patch", "delete"].map((v): [string, string] => [v, r])),
  ["list", "pods"],
];

/** What up does with an ExternalSecret (D54, stage 2): apply it, and wait for it (get and watch). */
export const EXTERNAL_SECRET_RIGHTS: [verb: string, resource: string][] = ["get", "create", "patch", "watch"].map((v): [string, string] => [
  v,
  "externalsecrets.external-secrets.io",
]);

/** What up and down do with the HTTPRoute of router.gateway (D56). */
export const ROUTE_RIGHTS: [verb: string, resource: string][] = ["get", "create", "patch", "delete"].map((v): [string, string] => [
  v,
  "httproutes.gateway.networking.k8s.io",
]);

/**
 * The Secret the company creates (D54), as up will find it: there, with every key the pods read. Only the names of its keys
 * are read. Nothing when the platform names no Secret.
 */
function secretCheck(project: Project, exec: Exec, root: string, flags: string[], target: K8sTarget | undefined): Check[] {
  let plan: Plan;
  try {
    plan = planProject(project, k8sPlacement(project, target));
  } catch (e) {
    // A plan that cannot be built is reported by generate and up, with its reasons; there is no Secret to check against.
    if (e instanceof PlugbricksError) return [];
    throw e;
  }
  const external = externalSecretDoc(plan) !== undefined;
  const gateway = gatewayCheck(plan, exec, root, flags) ?? ingressCheck(plan, exec, root, flags);
  const egress = egressCheck(plan);
  const checks = [
    ...(egress ? [egress] : []),
    ...(gateway ? [gateway] : []),
    ...(external ? [externalSecretCheck(plan, exec, root, flags)] : []),
  ];
  const r = existingSecretState((cmd, args, o) => exec(cmd, args, { ...o, timeoutMs: 15_000 }), root, flags, plan);
  // With an ExternalSecret, up creates the Secret and fills it again: a Secret not there yet, or short of keys, is up's to fix.
  if (external && (r.state === "not-found" || r.state === "keys-missing")) return checks;
  return [...checks, ...existingSecretChecks(plan, r)];
}

/** What doctor says of the company's Secret (D54), from what existingSecretState read. */
function existingSecretChecks(plan: Plan, r: ReturnType<typeof existingSecretState>): Check[] {
  switch (r.state) {
    case "none":
      return [];
    case "complete":
      return [ok("existing-secret", `the Secret "${r.secret}" in ${plan.namespace} holds the ${r.keys} key(s) the pods read`)];
    case "not-found":
      return [
        problem(
          "existing-secret",
          r.issue.message,
          "create it with your own tools (External Secrets, Sealed Secrets, kubectl): plugbricks secrets list --runtime k8s names its keys",
        ),
      ];
    case "keys-missing":
      return [
        problem("existing-secret", r.issue.message, "add the keys to the Secret: plugbricks secrets list --runtime k8s names them all"),
      ];
    case "unreadable":
      return [
        warning(
          "existing-secret",
          `the Secret "${plan.existingSecret}" could not be read: ${(r.result.stderr || r.result.stdout).trim().split("\n")[0] ?? ""}`,
          `check that this account may get secrets in ${plan.namespace}`,
        ),
      ];
  }
}

/**
 * The ExternalSecret (D54, stage 2): the cluster must serve its API (the External Secrets Operator, 0.17 or later), and once
 * up has applied it, the operator must have filled the Secret. Its Ready condition and the operator's message are read.
 */
function externalSecretCheck(plan: Plan, exec: Exec, root: string, flags: string[]): Check {
  const run = (args: string[]) => exec("kubectl", [...flags, ...args], { cwd: root, timeoutMs: 15_000 });
  const apis = run(["api-versions"]);
  if (apis.status !== 0)
    return warning(
      "external-secret",
      `the APIs of the cluster could not be listed: ${(apis.stderr || apis.stdout).trim().split("\n")[0] ?? ""}`,
      "check the cluster, then run doctor again",
    );
  if (!apis.stdout.split("\n").some((l) => l.trim() === EXTERNAL_SECRETS_API))
    return problem(
      "external-secret",
      `the cluster does not serve ${EXTERNAL_SECRETS_API}: the External Secrets Operator is not installed, or is older than 0.17`,
      "install the External Secrets Operator 0.17 or later, or create the Secret with your own tools and remove kubernetes.externalSecret",
    );
  const es = plan.externalSecret!;
  const name = plan.existingSecret!;
  const where = `the ${es.storeKind} "${es.store}", key "${es.key}"`;
  const r = run([
    "--namespace",
    plan.namespace,
    "get",
    "externalsecret",
    name,
    "--output",
    'jsonpath={.status.conditions[?(@.type=="Ready")].status}{"\\n"}{.status.conditions[?(@.type=="Ready")].message}',
  ]);
  if (r.status !== 0) {
    if (/NotFound|not found/i.test(r.stderr))
      return ok("external-secret", `the External Secrets Operator answers: up creates the ExternalSecret "${name}", from ${where}`);
    return warning(
      "external-secret",
      `the ExternalSecret "${name}" could not be read: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`,
      `check that this account may get externalsecrets in ${plan.namespace}`,
    );
  }
  const [status = "", ...message] = r.stdout.split("\n");
  if (status.trim() === "True") return ok("external-secret", `the ExternalSecret "${name}" is ready: it fills the Secret from ${where}`);
  return problem(
    "external-secret",
    `the ExternalSecret "${name}" is not ready${message.join(" ").trim() ? `: ${message.join(" ").trim()}` : ""}`,
    `check ${where}: the store must reach the vault and the key must hold every property that plugbricks secrets list --runtime k8s names`,
  );
}

/** The rights up and down need (D52), each asked of `kubectl auth can-i`; the missing ones by name. */
function rightsCheck(project: Project, exec: Exec, root: string, flags: string[], target: K8sTarget | undefined): Check {
  let placement: { namespace: string; prefix: string; secret?: string };
  try {
    placement = k8sPlacement(project, target);
  } catch (e) {
    if (!(e instanceof PlugbricksError)) throw e;
    return problem("rights", e.issues[0].message, "name a valid namespace in kubernetes.namespace of platform.json, or with --namespace");
  }
  const given = placement.prefix !== "";
  // An ExternalSecret (D54, stage 2) is applied and waited for, as the other kinds are.
  const external = project.platform.kubernetes?.externalSecret !== undefined && placement.secret !== undefined;
  const asked: [verb: string, resource: string, namespaced: boolean][] = [
    ...(given ? [] : [["create", "namespaces", false] as [string, string, boolean]]),
    ...K8S_RIGHTS.map(([v, r]): [string, string, boolean] => [v, r, true]),
    ...(external ? EXTERNAL_SECRET_RIGHTS.map(([v, r]): [string, string, boolean] => [v, r, true]) : []),
    // The HTTPRoute of router.gateway (D56): applied by up, deleted by up and down.
    ...(project.platform.router?.gateway ? ROUTE_RIGHTS.map(([v, r]): [string, string, boolean] => [v, r, true]) : []),
  ];
  const missing: string[] = [];
  const unknown: string[] = [];
  for (const [verb, resource, namespaced] of asked) {
    const r = exec("kubectl", [...flags, "auth", "can-i", verb, resource, ...(namespaced ? ["--namespace", placement.namespace] : [])], {
      cwd: root,
      timeoutMs: 15_000,
    });
    // kubectl prints yes or no; it exits 0 for yes and 1 for no.
    const answer = r.stdout.trim().split("\n")[0];
    if (answer === "yes") continue;
    if (answer === "no") missing.push(`${verb} ${resource}`);
    else unknown.push(`${verb} ${resource}`);
  }
  const where = `namespace "${placement.namespace}"${given ? " (given, used as it is)" : ""}`;
  if (missing.length) {
    const namespaceOnly = missing.length === 1 && missing[0] === "create namespaces";
    return problem(
      "rights",
      `in ${where}, this account may not: ${missing.join(", ")}`,
      namespaceOnly
        ? "ask for a namespace and name it in kubernetes.namespace of platform.json (or with --namespace): plugbricks then needs only the rights of that namespace"
        : `ask the cluster's administrator for these rights in ${placement.namespace} (a Role bound to this account)`,
    );
  }
  if (unknown.length) {
    return warning(
      "rights",
      `kubectl auth can-i did not answer for: ${unknown.join(", ")}`,
      "check the rights by hand: kubectl auth can-i --list",
    );
  }
  return ok("rights", `${where}: every right up and down need`);
}

const DAY_MS = 86_400_000;
/** A certification authority that expires within this many days is reported before it does. */
const CA_EXPIRY_WARNING_DAYS = 30;

/**
 * The network settings (D63): the file of authorities must be readable and hold valid certificates, and none may have
 * expired (every TLS call of the platform to an internal service would fail) nor expire within a month.
 */
function networkCheck(project: Project, now: Date): Check | undefined {
  const n = project.platform.network;
  if (!n) return undefined;
  const proxy = n.proxy
    ? `proxy ${[n.proxy.http, n.proxy.https].filter((p, i, all) => p !== undefined && all.indexOf(p) === i).join(" and ")}`
    : "";
  if (n.caCertificates === undefined)
    return ok("network", `${proxy}: every container is given it, and keeps the platform's own services out of it`);
  const bundle = readCaBundle(project.root, n.caCertificates);
  if (!bundle.ok) return problem("network", bundle.issue.message, `fix or replace ${n.caCertificates}: it is mounted in every container`);
  const certs = caCertificates(project.root, n.caCertificates);
  const expired = certs.filter((c) => c.validTo.getTime() < now.getTime());
  if (expired.length)
    return problem(
      "network",
      `${n.caCertificates}: ${expired.map((c) => `${c.subject} expired on ${c.validTo.toISOString().slice(0, 10)}`).join("; ")}`,
      `replace ${n.caCertificates} with the current authorities of your company: a service that trusts an expired one refuses every certificate it signed`,
    );
  const first = certs.reduce((a, b) => (a.validTo.getTime() <= b.validTo.getTime() ? a : b));
  const days = Math.floor((first.validTo.getTime() - now.getTime()) / DAY_MS);
  const what = `${n.caCertificates}: ${certs.length} certificate(s), the first to expire (${first.subject}) on ${first.validTo.toISOString().slice(0, 10)}`;
  if (days < CA_EXPIRY_WARNING_DAYS)
    return warning(
      "network",
      `${what}, in ${days} day(s)`,
      `get the renewed authority from your company before then, and replace ${n.caCertificates}`,
    );
  return ok("network", `${proxy ? `${proxy}; ` : ""}${what}`);
}

/**
 * The images against images.trust (D61): each one a rule names is verified with cosign, which asks the registry. A failure is a warning,
 * and a problem with `required` (`up` would refuse). Nothing is asked without images.trust.
 */
function trustCheck(project: Project, runtime: Runtime, exec: Exec, root: string, target?: K8sTarget): Check | undefined {
  const trust = project.platform.images?.trust;
  if (!trust) return undefined;
  let plan: Plan;
  try {
    plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, target) : {});
  } catch {
    // What is wrong with the plan is said by the checks above, not here.
    return undefined;
  }
  const results = verifyImages(root, trust, planImages(plan), exec);
  const bad = results.filter((r) => r.status !== "verified" && r.status !== "unlisted");
  const unlisted = results.filter((r) => r.status === "unlisted");
  const verified = results.filter((r) => r.status === "verified").length;
  const summary = `${verified} image(s) verified, ${unlisted.length} not named by a rule`;
  if (trust.required && (bad.length || unlisted.length)) {
    const named = [...bad, ...unlisted].map((r) => `${r.image} (${r.status === "unlisted" ? "no rule names it" : r.detail})`);
    return problem(
      "trust",
      `images.trust.required is on and ${named.join("; ")}`,
      "sign them and list their identity in images.trust, or leave required off: up refuses them",
    );
  }
  if (bad.length) {
    return warning(
      "trust",
      `${bad.map((r) => `${r.image}: ${r.detail}`).join("; ")}`,
      "up warns and starts; require it with images.trust.required once they verify",
    );
  }
  return ok("trust", summary);
}

/**
 * Where the telemetry goes (D58), as far as the project says: the collector's address and which signals leave. The check
 * does not call the collector: it is the company's, often reached only from inside the platform's network.
 */
function observabilityCheck(project: Project): Check | undefined {
  const o = project.platform.observability;
  const endpoint = o?.otlp?.endpoint;
  if (!o || endpoint === undefined) return undefined;
  const signals = [
    o.traces !== false ? "traces (the router and every service)" : "",
    o.metrics !== false ? "metrics (the router)" : "",
  ].filter(Boolean);
  const logs =
    o.logs === true || typeof o.logs === "object"
      ? `; on Docker Compose the logs of the router and the services go to ${typeof o.logs === "object" ? (o.logs.address ?? "") : "the brick that receives them"} by Docker's fluentd driver (on Kubernetes the cluster's own agent takes them)`
      : "";
  return ok(
    "observability",
    `${signals.join(" and ")} go to ${withoutTrailingSlashes(endpoint)} over OTLP/HTTP${logs}; nothing else leaves, and what the collector forwards is yours`,
  );
}

/**
 * SOPS (D54): that `sops` is installed and recent enough, and that the encrypted file decrypts with the key this machine gives it. Nothing
 * is printed of what it holds but how many secrets there are. A file that does not exist yet is not a problem: `generate` and `up` make it.
 */
function sopsCheck(project: Project, exec: Exec, root: string): Check | undefined {
  const file = sopsFileOf(project);
  if (file === undefined) return undefined;
  const fail = (e: unknown): Check => {
    if (!(e instanceof PlugbricksError)) throw e;
    const i = e.issues[0];
    return problem("sops", formatMessage(i.code, i.params), "fix it, then run doctor again");
  };
  let version: string;
  try {
    version = sopsVersion(exec, root);
  } catch (e) {
    return fail(e);
  }
  if (!existsSync(join(root, file)))
    return ok(
      "sops",
      `sops ${version}: ${file} does not exist yet: generate and up make it, with the rules of your .sops.yaml (from .secrets/secrets.env when that exists)`,
    );
  try {
    const n = decryptSecrets(exec, root, file).size;
    return ok("sops", `sops ${version}: ${file} decrypts with the key of this machine (${n} secret${n === 1 ? "" : "s"})`);
  } catch (e) {
    return fail(e);
  }
}

/**
 * How clients reach the router (D56), as far as the project says, before anything runs: on Compose the certificate and key
 * of router.tls (readable, matching, not expired, the key private to its owner); on either runtime, a field the other
 * runtime only knows. Nothing when platform.json gives no router access.
 */
function routerAccessCheck(project: Project, runtime: Runtime, now: Date): Check | undefined {
  const r = project.platform.router;
  if (
    !r ||
    (r.address === undefined && r.tls === undefined && r.gateway === undefined && r.ingress === undefined && r.allowedOrigins === undefined)
  )
    return undefined;
  const wrongRuntime =
    runtime === "k8s"
      ? [...(r.tls ? ["router.tls"] : []), ...(r.address !== undefined && r.address !== DEFAULT_ROUTER_ADDRESS ? ["router.address"] : [])]
      : [...(r.gateway ? ["router.gateway"] : []), ...(r.ingress ? ["router.ingress"] : [])];
  if (wrongRuntime.length)
    return problem(
      "router-access",
      runtime === "k8s"
        ? formatMessage("ROUTER_COMPOSE_ONLY", { fields: wrongRuntime.join(" and ") })
        : formatMessage("ROUTER_GATEWAY_KUBERNETES_ONLY", { field: wrongRuntime.join(" and ") }),
      "give each runtime its own environment (environments/<name>.json, D53) and run doctor with --env",
    );
  // Kubernetes: the Gateway or the Ingress is checked against the cluster, with the other checks that need it.
  if (runtime === "k8s") return undefined;
  if (!r.tls)
    return ok(
      "router-access",
      `the router is published on ${r.address ?? DEFAULT_ROUTER_ADDRESS}, port ${r.port ?? PLATFORM_DEFAULTS.routerPort}`,
    );
  let tls;
  try {
    tls = readRouterTls(project.root, r.tls);
  } catch (e) {
    if (!(e instanceof PlugbricksError)) throw e;
    return problem("router-access", e.issues[0].message, `fix router.tls: up refuses to start the router until then`);
  }
  const until = new Date(tls.notAfter);
  const days = Math.floor((until.getTime() - now.getTime()) / DAY_MS);
  const where = `https on ${r.address ?? DEFAULT_ROUTER_ADDRESS}, port ${r.port ?? PLATFORM_DEFAULTS.routerPort}`;
  if (days < 0)
    return problem(
      "router-access",
      `${tls.certificate} expired on ${tls.notAfter.slice(0, 10)}: clients refuse the router`,
      `put the renewed certificate and its key in ${tls.certificate} and ${tls.key}, then run up`,
    );
  if (days < CA_EXPIRY_WARNING_DAYS)
    return warning(
      "router-access",
      `${where}; ${tls.certificate} expires on ${tls.notAfter.slice(0, 10)}, in ${days} day(s)`,
      `renew it before then: put the new certificate and key in place and run up, which restarts the router`,
    );
  let open = false;
  try {
    open = process.platform !== "win32" && (statSync(join(project.root, tls.key)).mode & 0o077) !== 0;
  } catch {
    // read just above
  }
  if (open)
    return warning(
      "router-access",
      `${where}; ${tls.key} can be read by other users of this machine`,
      `restrict it to its owner: chmod 600 ${tls.key}`,
    );
  return ok("router-access", `${where}, with ${tls.certificate}, valid until ${tls.notAfter.slice(0, 10)}`);
}

/**
 * The Gateway of router.gateway (D56), as up will find it: the cluster serves the Gateway API, and once up has applied
 * the HTTPRoute, the Gateway has accepted it. A Gateway that does not let routes in from the platform's namespace, or a
 * listener that does not exist, shows here.
 */
function gatewayCheck(plan: Plan, exec: Exec, root: string, flags: string[]): Check | undefined {
  const g = plan.router?.gateway;
  if (!g) return undefined;
  const run = (args: string[]) => exec("kubectl", [...flags, ...args], { cwd: root, timeoutMs: 15_000 });
  const apis = run(["api-versions"]);
  if (apis.status !== 0)
    return warning(
      "router-access",
      `the APIs of the cluster could not be listed: ${(apis.stderr || apis.stdout).trim().split("\n")[0] ?? ""}`,
      "check the cluster, then run doctor again",
    );
  if (!apis.stdout.split("\n").some((l) => l.trim() === GATEWAY_API))
    return problem(
      "router-access",
      `the cluster does not serve ${GATEWAY_API}: router.gateway needs the Gateway API`,
      "install a Gateway API implementation in the cluster (its CRDs and a controller), or remove router.gateway",
    );
  const gateway = `${g.namespace ?? plan.namespace}/${g.name}`;
  const r = run([
    "--namespace",
    plan.namespace,
    "get",
    "httproutes.gateway.networking.k8s.io",
    plan.router!.name,
    "--output",
    'jsonpath={range .status.parents[*]}{.conditions[?(@.type=="Accepted")].status}{"\\t"}{.conditions[?(@.type=="Accepted")].message}{"\\n"}{end}',
  ]);
  if (r.status !== 0) {
    if (/NotFound|not found/i.test(r.stderr))
      return ok("router-access", `the cluster serves the Gateway API: up attaches the router to ${gateway}, for ${g.hostname}`);
    return warning(
      "router-access",
      `the HTTPRoute "${plan.router!.name}" could not be read: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`,
      `check that this account may get httproutes in ${plan.namespace}`,
    );
  }
  const parents = r.stdout.split("\n").filter((l) => l.trim() !== "");
  const refused = parents.map((l) => l.split("\t")).find(([status]) => status !== "True");
  if (parents.length === 0)
    return warning(
      "router-access",
      `the HTTPRoute "${plan.router!.name}" has no answer from ${gateway} yet`,
      `check that ${gateway} exists and that a Gateway controller runs in the cluster`,
    );
  if (refused)
    return problem(
      "router-access",
      `${gateway} does not accept the HTTPRoute "${plan.router!.name}"${refused[1]?.trim() ? `: ${refused[1].trim()}` : ""}`,
      `the Gateway must allow routes from the namespace ${plan.namespace} (its listeners' allowedRoutes)${g.sectionName ? `, and have a listener "${g.sectionName}"` : ""}`,
    );
  return ok("router-access", `${gateway} accepts the router: clients call https://${g.hostname}/graphql`);
}

/**
 * The ways out of kubernetes.egress (D57, stage 4), as far as the plan knows them: what talks to the outside (the consumers of
 * a brick served elsewhere, an external subgraph, the proxy) is reached by an address a NetworkPolicy cannot read from a
 * host name, so with no range at all it would be cut off. A warning, not a problem: the ranges may be the cluster's own.
 */
function egressCheck(plan: Plan): Check | undefined {
  const e = plan.egress;
  if (!e) return undefined;
  const ranges = e.to.length + Object.values(e.bricks).reduce((n, r) => n + r.length, 0);
  const outside = [
    ...plan.services.filter((s) => s.hostGateway).map((s) => `${s.name} (a brick served elsewhere, D55)`),
    ...(plan.router?.external ?? []).map((x) => `the router (the external subgraph ${x.brick}, D33)`),
    ...(plan.network?.proxy ? ["every pod (the proxy, D63)"] : []),
  ];
  if (outside.length && ranges === 0)
    return warning(
      "egress",
      `what goes out of the pods is restricted, and nothing outside the cluster is let out, while ${outside.join(", ")} must reach it`,
      "list their address ranges in kubernetes.egress.to (or bricks.<name>.kubernetes.egress): a NetworkPolicy knows addresses, not host names",
    );
  return ok(
    "egress",
    `the pods reach DNS, what the plan connects them to${ranges ? `, and ${ranges} address range(s) of platform.json` : ", and nothing else"}`,
  );
}

/**
 * The Ingress of router.ingress (D56, stage 2): a controller must serve its class, the one it names or the cluster's
 * default. IngressClasses belong to the cluster: an account that may not list them gets a warning, not a problem.
 */
function ingressCheck(plan: Plan, exec: Exec, root: string, flags: string[]): Check | undefined {
  const n = plan.router?.ingress;
  if (!n) return undefined;
  const r = exec(
    "kubectl",
    [
      ...flags,
      "get",
      "ingressclasses.networking.k8s.io",
      "--output",
      'jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.metadata.annotations.ingressclass\\.kubernetes\\.io/is-default-class}{"\\n"}{end}',
    ],
    { cwd: root, timeoutMs: 15_000 },
  );
  if (r.status !== 0)
    return warning(
      "router-access",
      `the IngressClasses of the cluster could not be listed: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`,
      `check with the cluster's administrators that an Ingress controller serves ${n.className ?? "the default class"}`,
    );
  const classes = r.stdout
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => l.split("\t"));
  const url = `https://${n.hostname}/graphql`;
  if (n.className !== undefined)
    return classes.some(([name]) => name === n.className)
      ? ok("router-access", `the cluster has the IngressClass "${n.className}": clients call ${url}`)
      : problem(
          "router-access",
          `the cluster has no IngressClass "${n.className}"${classes.length ? ` (it has ${classes.map(([name]) => name).join(", ")})` : ""}`,
          "install the Ingress controller, or name one of the cluster's classes in router.ingress.className",
        );
  const fallback = classes.find(([, d]) => d?.trim() === "true");
  return fallback
    ? ok("router-access", `the cluster's default IngressClass "${fallback[0]}" serves the router: clients call ${url}`)
    : problem(
        "router-access",
        `router.ingress names no class, and the cluster has no default IngressClass${classes.length ? ` (it has ${classes.map(([name]) => name).join(", ")})` : ""}`,
        "name the class of the cluster's Ingress controller in router.ingress.className",
      );
}

/** Every check, in order; a check that depends on a failed one is left out rather than reported twice. */
/**
 * What `doctor` knows from the project alone (D60): the company network, the telemetry and how clients reach the router. Nothing
 * here asks Docker, a cluster or the network, so a CI can run it; `plugbricks check` does.
 */
export function staticChecks(project: Project, now: Date = new Date()): Check[] {
  return [networkCheck(project, now), observabilityCheck(project), routerAccessCheck(project, "compose", now)].filter(
    (c): c is Check => c !== undefined,
  );
}

export function doctor(root: string, runtime: Runtime, deps: DoctorDeps = {}): Check[] {
  const exec = deps.exec ?? defaultExec;
  const checks: Check[] = [nodeCheck(deps.nodeVersion ?? process.versions.node)];

  let project: Project | undefined;
  try {
    project = readProject(root);
    const enabled = Object.keys(project.lock.bricks).filter((b) => isBrickEnabled(project!.platform, b)).length;
    const total = Object.keys(project.lock.bricks).length;
    checks.push(
      ok(
        "platform",
        `platform "${project.platform.name}"${project.environment !== undefined ? ` (environment ${project.environment})` : ""}: ${total} brick(s), ${enabled} enabled`,
      ),
    );
  } catch (e) {
    if (!(e instanceof PlugbricksError)) throw e;
    const i = e.issues[0];
    const notHere = i.code === "PLATFORM_NOT_INITIALIZED";
    checks.push(
      problem(
        "platform",
        formatMessage(i.code, i.params),
        notHere ? "run doctor in the folder of a platform (or with --dir), or create one: plugbricks init" : "fix the files named above",
      ),
    );
  }

  if (project) {
    const secrets = join(project.root, ".secrets");
    if (!existsSync(secrets)) checks.push(ok("secrets", ".secrets/ does not exist yet: generate and up create it, restricted to you"));
    else {
      const r = isRestrictedToCurrentUser(secrets, deps.restrict);
      checks.push(
        r.ok
          ? ok("secrets", ".secrets/ is readable by you only")
          : problem(
              "secrets",
              `.secrets/ is not restricted to you: ${r.detail}`,
              "restrict it (chmod 700 .secrets on Linux and macOS); up refuses to write a secret until then",
            ),
      );
    }
  }

  // router.image (D51): accepted with a digest only, and the version plugbricks checked is the pinned one.
  const own = project?.platform.router?.image;
  if (own !== undefined) {
    const pinned = imageTag(ROUTER_IMAGE);
    checks.push(
      imageTag(own) === pinned
        ? ok("router-image", `router.image is the router ${pinned}, the version plugbricks checked`)
        : warning(
            "router-image",
            `router.image names the router ${imageTag(own) ?? "(no version)"}, and plugbricks checked ${pinned}: its configuration and environment may not work with it`,
            `use the router ${pinned} (${ROUTER_IMAGE.split("@")[0]}), mirrored or rebuilt`,
          ),
    );
  }

  const network = project && networkCheck(project, (deps.now ?? (() => new Date()))());
  if (network) checks.push(network);
  const telemetry = project && observabilityCheck(project);
  if (telemetry) checks.push(telemetry);
  const decrypting = project && sopsCheck(project, exec, root);
  if (decrypting) checks.push(decrypting);
  const trusted = project && trustCheck(project, runtime, exec, root, deps.k8s);
  if (trusted) checks.push(trusted);
  if (project) checks.push(...externalServerCheck(project, runtime, exec, root, deps.reach ?? defaultReach, deps.k8s));
  if (project) checks.push(...identityChecks(project, runtime, exec, root, deps.probe ?? defaultProbe));
  const access = project && routerAccessCheck(project, runtime, (deps.now ?? (() => new Date()))());
  if (access) checks.push(access);

  const portFree = deps.portFree ?? defaultPortFree;
  const loggedIn = deps.loggedIn ?? ((h: string) => dockerLoggedIn(h));
  checks.push(...(runtime === "k8s" ? k8sChecks(project, exec, root, deps.k8s) : composeChecks(project, exec, root, portFree, loggedIn)));
  return checks;
}
