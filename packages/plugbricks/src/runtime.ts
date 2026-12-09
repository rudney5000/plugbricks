import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROUTER_NAME, WAIT_TIMEOUT_EXIT } from "./drivers/common.js";
import { COMPOSE_FILE, composeVolumeName, renderCompose } from "./drivers/compose.js";
import {
  BRICK_LABEL,
  BACKUP_COMPONENT,
  COMPONENT_LABEL,
  DISPOSABLE_KINDS,
  EXTERNAL_SECRETS_API,
  externalSecretDoc,
  K8S_EXTERNAL_SECRET_FILE,
  K8S_ROUTE_FILE,
  routeDoc,
  K8S_NAMESPACE_FILE,
  namespaceGiven,
  K8S_RESOURCES_FILE,
  K8S_SECRET_FILE,
  MANAGED_BY,
  renderK8s,
  renderK8sSecret,
  SERVICE_LABEL,
} from "./drivers/k8s.js";
import { writeFileAtomic } from "./fsutil.js";
import { issue, type Issue } from "./issues.js";
import {
  buildLiveStatus,
  composeLiveInput,
  DOCKER_INSPECT_TEMPLATE,
  k8sLiveInput,
  parseComposePs,
  type ComposeRow,
  type LiveStatus,
} from "./live.js";
import { initContainerName, loadInstalledBricks, planProject, serviceName, volumeName, type Plan } from "./plan.js";
import {
  confirmPruned,
  isBrickEnabled,
  isBrickExternal,
  PlugbricksError,
  readProject,
  volumesToPrune,
  type Project,
  type VolumeRef,
} from "./platform.js";
import { registryConfigs } from "./registries.js";
import { checkRouterRuntime, GATEWAY_API } from "./router-access.js";
import { imagesOf } from "./plan-images.js";
import { verifyImages } from "./trust-check.js";
import { judge, trustRefusal } from "./trust.js";
import { ensureSecrets, SECRETS_DIR, SECRETS_FILE, writePrivateFile, type RestrictOptions } from "./secrets.js";
import { pullSecrets, pushSecrets } from "./sops.js";

export const RUNTIMES = ["compose", "k8s"] as const;
export type Runtime = (typeof RUNTIMES)[number];

export const GENERATED_DIR = ".generated";
/** Docker Compose reads the secrets from this file (--env-file). */
export const COMPOSE_ENV_FILE = `${SECRETS_DIR}/${SECRETS_FILE}`;

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Set when the program could not be started at all (ENOENT: not installed). */
  error?: string;
}
/**
 * Runs a program without a shell. Injectable so tests can check the exact commands. With timeoutMs the
 * program is killed when it runs longer, and `error` is "ETIMEDOUT".
 */
export type Exec = (
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    timeoutMs?: number;
    input?: string;
    /** The program's standard output goes to this file, created with mode 600, and `stdout` is empty (a backup, D59). */
    stdoutFile?: string;
    /** The program reads this file on its standard input (a restore, D59). */
    stdinFile?: string;
  },
) => ExecResult;

export const defaultExec: Exec = (cmd, args, opts) => {
  // A backup's bytes go straight between the file and the program, never through memory (D59).
  const out = opts.stdoutFile !== undefined ? openSync(opts.stdoutFile, "w", 0o600) : undefined;
  const inp = opts.stdinFile !== undefined ? openSync(opts.stdinFile, "r") : undefined;
  let r: SpawnSyncReturns<string>;
  try {
    // stdio inherited for stderr would hide it from error reports; output is captured and shown on failure.
    r = spawnSync(cmd, args, {
      cwd: opts.cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      ...(out !== undefined || inp !== undefined ? { stdio: [inp ?? "pipe", out ?? "pipe", "pipe"] as const } : {}),
      // What the program reads on its standard input (a secret goes there, never on a command line, D6).
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs, killSignal: "SIGKILL" as const } : {}),
    });
  } finally {
    if (out !== undefined) closeSync(out);
    if (inp !== undefined) closeSync(inp);
  }
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    ...(r.error ? { error: (r.error as NodeJS.ErrnoException).code ?? r.error.message } : {}),
  };
};

export interface RuntimeDeps {
  exec?: Exec;
  /** logs and exec (D32): a command attached to the terminal; tests pass a fake. */
  attach?: import("./attach.js").Attach;
  restrict?: RestrictOptions;
  /** Secret generator; tests pass a deterministic one. */
  random?: () => string;
  /** Progress lines (the commands run). */
  log?: (line: string) => void;
  /** The cluster the Kubernetes runtime acts on. Required for up and down with `k8s`. */
  k8s?: K8sTarget;
}

/** The cluster kubectl is pointed at. There is no default: the current kubectl context is never used. */
export interface K8sTarget {
  /** kubectl context name (--context). */
  context?: string;
  /** Absolute path of the kubeconfig file (--kubeconfig); omitted: kubectl's own default lookup. */
  kubeconfig?: string;
  /** Names a protected context on purpose; must equal `context` to have any effect. */
  allowContext?: string;
  /** An existing namespace for this run (--namespace), instead of kubernetes.namespace of platform.json (D52). */
  namespace?: string;
}

/** DNS-1123 label: what Kubernetes accepts as a namespace name. */
const NAMESPACE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Where a platform goes on Kubernetes (D52): --namespace, else kubernetes.namespace of platform.json, else a namespace
 * named after the platform, which up creates. A namespace that is given exists already and may be shared: every
 * runtime name then starts with "<platform>-", and plugbricks never creates, labels or deletes the namespace.
 */
export function k8sPlacement(project: Project, target?: K8sTarget): { namespace: string; prefix: string; secret?: string } {
  // A Secret the company creates (D54): named in platform.json, used as it is, never prefixed.
  const secret = project.platform.kubernetes?.secret;
  const given = target?.namespace ?? project.platform.kubernetes?.namespace;
  if (given === undefined) return { namespace: project.platform.name, prefix: "", ...(secret !== undefined ? { secret } : {}) };
  if (!NAMESPACE.test(given)) throw new PlugbricksError([issue("K8S_NAMESPACE_INVALID", "", { namespace: given })]);
  return { namespace: given, prefix: `${project.platform.name}-`, ...(secret !== undefined ? { secret } : {}) };
}

/**
 * Contexts plugbricks refuses unless told twice: the cluster named "platform" and the context
 * k3d gives it ("k3d-" + cluster name).
 */
export const PROTECTED_CONTEXTS = ["platform", "k3d-platform"] as const;

// ---------- generate ----------

export interface GenerateResult {
  runtime: Runtime;
  plan: Plan;
  /** Files written or confirmed, relative to the platform root, with "/". */
  files: string[];
  /** Secret variables created by this run (values are never returned). */
  secretsCreated: string[];
  /** SOPS (D54): the encrypted file the secrets were read from, and whether this run wrote it (a secret generated, or one it did not hold). */
  sops?: { file: string; updated: boolean };
}

/** Files under dir, as posix paths relative to it. */
function listFiles(dir: string, rel = ""): string[] {
  if (!existsSync(join(dir, rel))) return [];
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? listFiles(dir, r) : [r];
  });
}

/** A CronJob only Kubernetes runs (D59, stage 5): on Compose, the machine's own scheduler runs plugbricks backup. */
export function checkBackupRuntime(plan: Plan, runtime: Runtime): void {
  if (runtime === "compose" && plan.backupSchedule)
    throw new PlugbricksError([issue("BACKUP_SCHEDULE_KUBERNETES_ONLY", "platform.json#/backup/schedule")]);
}

/**
 * Builds the plan, makes sure every secret it uses exists in .secrets/, and writes the runtime
 * files into .generated/<runtime>/ (stale files there are removed). Deterministic: the same lock
 * gives byte-identical files.
 */
export function generate(root: string, runtime: Runtime, deps: RuntimeDeps = {}): GenerateResult {
  const project = readProject(root);
  // The namespace and the prefix of the names are Kubernetes' only (D52): Compose has its project name.
  const plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, deps.k8s) : {});
  // What one runtime cannot do with the router's access (D56): each environment says what its runtime needs.
  checkRouterRuntime(plan, runtime);
  checkBackupRuntime(plan, runtime);
  const files = runtime === "compose" ? renderCompose(plan) : renderK8s(plan);

  // A Secret that the company creates (D54): no value is generated, and none is written for Kubernetes.
  const external = runtime === "k8s" && plan.existingSecret !== undefined;
  // SOPS (D54): the encrypted file is decrypted into .secrets/secrets.env first, so that nothing that exists is generated again.
  const pulled = external ? undefined : pullSecrets(project, deps.exec ?? defaultExec, deps.restrict);
  const secrets = external
    ? undefined
    : ensureSecrets(
        project.root,
        // What the company gives (D55) is never generated.
        plan.secrets.filter((s) => !s.given).map((s) => s.env),
        { ...deps.restrict, random: deps.random },
      );
  if (secrets && !secrets.ok) throw new PlugbricksError([secrets.issue]);
  if (secrets?.ok) {
    const missing = plan.secrets.filter((s) => s.given && !secrets.result.values.has(s.env)).map((s) => s.env);
    if (missing.length) {
      throw new PlugbricksError([
        issue("EXTERNAL_SECRETS_MISSING", "", {
          count: String(missing.length),
          where: `${SECRETS_DIR}/${SECRETS_FILE}`,
          names: missing.join(", "),
        }),
      ]);
    }
  }
  // What was generated goes into the encrypted file too: it is the one that is committed.
  const pushed = pulled && secrets?.ok && secrets.result.created.length > 0 ? pushSecrets(project, deps.exec ?? defaultExec) : undefined;
  const out: string[] = secrets ? [COMPOSE_ENV_FILE] : [];
  if (runtime === "k8s") {
    // The credentials of the registries are read only here, where Kubernetes needs them (D51).
    const registries = registryConfigs(project.root, plan);
    if (!external || plan.registries?.length) {
      writePrivateFile(
        join(project.root, K8S_SECRET_FILE),
        renderK8sSecret(plan, secrets?.ok ? secrets.result.values : new Map(), undefined, registries),
      );
      out.push(K8S_SECRET_FILE);
    } else {
      // A file left by a platform that generated its own: it must not be applied, nor linger with values in it.
      rmSync(join(project.root, K8S_SECRET_FILE), { force: true });
    }
  }

  writeFileAtomic(join(project.root, GENERATED_DIR, ".gitignore"), "# Written by plugbricks: rebuilt on demand, never committed.\n*\n");
  const dir = `${GENERATED_DIR}/${runtime}`;
  // Mode 0644: none of these files holds a secret, and the router container reads its configuration as another user.
  for (const [path, content] of Object.entries(files)) writeFileAtomic(join(project.root, path), content, 0o644);
  for (const stale of listFiles(join(project.root, dir))) {
    if (!files[`${dir}/${stale}`]) rmSync(join(project.root, dir, stale), { force: true });
  }
  return {
    runtime,
    plan,
    files: [...Object.keys(files), ...out].sort(),
    secretsCreated: secrets?.ok ? secrets.result.created : [],
    ...(pulled ? { sops: { file: pulled.file, updated: pulled.gained > 0 || pushed !== undefined } } : {}),
  };
}

// ---------- running tools ----------

const shown = (cmd: string, args: string[]) => [cmd, ...args].join(" ");

function lastLines(text: string, n = 5): string {
  const ls = text.trim().split(/\r?\n/).filter(Boolean);
  return ls.slice(-n).join("\n");
}

function run(deps: RuntimeDeps, root: string, cmd: string, args: string[], timeoutMs?: number): ExecResult {
  deps.log?.(`$ ${shown(cmd, args)}`);
  return (deps.exec ?? defaultExec)(cmd, args, { cwd: root, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
}

export function failed(cmd: string, args: string[], r: ExecResult): Issue {
  const why = lastLines(r.stderr || r.stdout);
  return issue("RUNTIME_COMMAND_FAILED", "", { command: shown(cmd, args), status: String(r.status), detail: why ? `:\n${why}` : "" });
}

function requireTool(deps: RuntimeDeps, root: string, cmd: string, args: string[], tool: string, hint: string): void {
  const r = run(deps, root, cmd, args);
  if (r.error || r.status !== 0) throw new PlugbricksError([issue("RUNTIME_TOOL_MISSING", "", { tool, hint })]);
}

export function requireKubectl(deps: RuntimeDeps, root: string, target: string[]): void {
  const r = kubectl(deps, root, target, ["version", "--client"]);
  if (r.error || r.status !== 0)
    throw new PlugbricksError([issue("RUNTIME_TOOL_MISSING", "", { tool: "kubectl", hint: "install kubectl" })]);
}

// ---------- Docker Compose ----------

export const composeBase = (plan: Plan) => [
  "compose",
  "--project-name",
  plan.platform,
  "--file",
  COMPOSE_FILE,
  "--env-file",
  COMPOSE_ENV_FILE,
];

/**
 * Wait tasks that made this `up` fail by giving up: named in Compose's error output AND exited
 * with the timeout code in `docker compose ps --all`. Both are required, so a wait task left
 * at 124 by an earlier run never hides the real cause of this failure.
 */
/**
 * A port the platform publishes that something else on the machine already uses. `add` picks a webPort that this
 * platform does not use, not one that is free on the machine (D17, D18): another platform, or any program, may hold it.
 * Docker then says "Bind for 127.0.0.1:<port> failed: port is already allocated"; this names the platform.json field.
 */
export function composeBusyPorts(plan: Plan, failure: string): Issue[] {
  // Two wordings: another container holds the port ("port is already allocated"), or a program of the host does
  // ("listen tcp4 127.0.0.1:<port>: bind: address already in use").
  const host = String.raw`(?:127\.0\.0\.1|0\.0\.0\.0|\[::1?\])`;
  // The third is Docker 28 and later, which no longer goes through "listen tcp".
  const patterns = [
    new RegExp(String.raw`Bind for ${host}:(\d+) failed: port is already allocated`, "g"),
    new RegExp(String.raw`listen tcp[46]? ${host}:(\d+): bind: address already in use`, "g"),
    new RegExp(String.raw`failed to bind host port ${host}:(\d+)/tcp: address already in use`, "g"),
  ];
  const ports = new Set(patterns.flatMap((re) => [...failure.matchAll(re)].map((m) => Number(m[1]))));
  return [...ports]
    .sort((a, b) => a - b)
    .map((port) => {
      const web = plan.services.find((s) => s.web?.port === port);
      // The intake of the logs (D58, stage 3) is at the same port on the machine as in its container: another receiver is the way out.
      const intake = plan.observability?.logs?.intake?.port === port;
      const field = web
        ? `bricks.${web.brick}.webPort`
        : plan.router?.port === port
          ? "router.port"
          : intake
            ? "observability.logs"
            : undefined;
      return issue("HOST_PORT_BUSY", field ? `platform.json#/${field.replaceAll(".", "/")}` : "", {
        port: String(port),
        what: web
          ? `the pages of "${web.brick}"`
          : plan.router?.port === port
            ? "the router"
            : intake
              ? "the logs of the containers (the address Docker's daemon sends them to)"
              : "a service of this platform",
        field: intake
          ? 'observability.logs (an address of your own: "logs": { "address": "host:port" })'
          : (field ?? "the port in platform.json"),
      });
    });
}

/** The services of the plan that publish one of these ports on the host: the router, and the service of a web brick. */
function servicesPublishing(plan: Plan, ports: number[]): string[] {
  return [
    ...(plan.router && ports.includes(plan.router.port) ? [plan.router.name] : []),
    ...plan.services.filter((s) => s.web && ports.includes(s.web.port)).map((s) => s.name),
    ...(plan.observability?.logs?.intake && ports.includes(plan.observability.logs.intake.port)
      ? [plan.observability.logs.intake.service]
      : []),
  ];
}

/**
 * The services that run without the host port the plan gives them (the router, a web brick's service). Docker can start a
 * container whose first start failed to bind its port, after which it runs with no published port and `up` would say
 * the platform is up (seen on Docker 28: the router "Up", `bound = {}`). `rows` are the running containers of the project.
 */
export function composeUnpublished(plan: Plan, rows: ComposeRow[]): { service: string; issue: Issue }[] {
  const expected = [
    ...(plan.router ? [{ service: plan.router.name, port: plan.router.port, what: "the router", field: "router.port" }] : []),
    ...plan.services.flatMap((s) =>
      s.web ? [{ service: s.name, port: s.web.port, what: `the pages of "${s.brick}"`, field: `bricks.${s.brick}.webPort` }] : [],
    ),
    ...(plan.observability?.logs?.intake
      ? [
          {
            service: plan.observability.logs.intake.service,
            port: plan.observability.logs.intake.port,
            what: "the logs of the containers (the address Docker's daemon sends them to)",
            field: "observability.logs",
          },
        ]
      : []),
  ];
  return expected.flatMap((e) => {
    const row = rows.find((r) => r.Service === e.service);
    if (!row || row.State !== "running") return [];
    if ((row.Publishers ?? []).some((p) => p.PublishedPort === e.port)) return [];
    return [
      {
        service: e.service,
        issue: issue("HOST_PORT_NOT_PUBLISHED", `platform.json#/${e.field.replaceAll(".", "/")}`, {
          port: String(e.port),
          what: e.what,
          field: e.field,
        }),
      },
    ];
  });
}

/** Removes (stopped first) these containers of the project, so that the next `up` creates them again with their port. */
function composeRemove(deps: RuntimeDeps, root: string, plan: Plan, services: string[]): void {
  if (services.length) run(deps, root, "docker", [...composeBase(plan), "rm", "--stop", "--force", ...services]);
}

function composeWaitTimeouts(deps: RuntimeDeps, root: string, plan: Plan, failure: string): Issue[] {
  const named = plan.requirements.filter((req) => req.wait && failure.includes(`"${req.wait.name}"`));
  if (!named.length) return [];
  const r = run(deps, root, "docker", [...composeBase(plan), "ps", "--all", "--format", "json"]);
  if (r.status !== 0) return [];
  const text = r.stdout.trim();
  let rows: { Service?: string; ExitCode?: number }[] = [];
  try {
    // Compose prints either one JSON array or one JSON object per line, depending on its version.
    rows = text.startsWith("[")
      ? JSON.parse(text)
      : text
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
  return named.flatMap((req) =>
    rows.some((row) => row.Service === req.wait!.name && row.ExitCode === WAIT_TIMEOUT_EXIT)
      ? [
          issue("WAIT_TIMEOUT", "", {
            consumer: req.consumer,
            capability: req.capability,
            provider: req.provider,
            timeoutSeconds: String(req.wait!.timeoutSeconds),
          }),
        ]
      : [],
  );
}

// ---------- Kubernetes ----------

/**
 * Checks the cluster the user named and returns the kubectl flags that pin it. Called first by
 * up and down, before any file is written or any command run.
 */
export function k8sTargetFlags(target: K8sTarget | undefined): string[] {
  const { context, kubeconfig, allowContext } = target ?? {};
  if (!context) throw new PlugbricksError([issue("K8S_CONTEXT_REQUIRED", "")]);
  if ((PROTECTED_CONTEXTS as readonly string[]).includes(context) && allowContext !== context) {
    throw new PlugbricksError([issue("K8S_CONTEXT_REFUSED", "", { context })]);
  }
  if (kubeconfig !== undefined && !(existsSync(kubeconfig) && statSync(kubeconfig).isFile())) {
    throw new PlugbricksError([issue("K8S_KUBECONFIG_NOT_FOUND", "", { path: kubeconfig })]);
  }
  return [...(kubeconfig !== undefined ? ["--kubeconfig", kubeconfig] : []), "--context", context];
}

/**
 * The only way the drivers call kubectl: the cluster flags always come first, so no command can
 * run against whatever context happens to be current.
 */
export function kubectl(deps: RuntimeDeps, root: string, target: string[], args: string[], timeoutMs?: number): ExecResult {
  return run(deps, root, "kubectl", [...target, ...args], timeoutMs);
}

export const kubectlBase = (plan: Plan) => ["--namespace", plan.namespace];

/**
 * Everything plugbricks created for this platform: its label, and the platform's own (part-of), since a namespace that
 * is given may hold other platforms and other objects (D52).
 */
export const platformSelector = (platform: string) => `${MANAGED_BY}=plugbricks,app.kubernetes.io/part-of=${platform}`;

/** The wait init containers of one Deployment: a service's waits on capabilities, or the router's wait for its oidc provider (D19). */
function k8sWaits(
  plan: Plan,
  name: string,
): { init: string; consumer: string; capability: string; provider: string; timeoutSeconds: number }[] {
  if (plan.router?.name === name) {
    const auth = plan.router.auth;
    return auth?.wait
      ? [
          {
            init: initContainerName("wait", "oidc"),
            consumer: "router",
            capability: "oidc",
            provider: auth.provider,
            timeoutSeconds: auth.wait.timeoutSeconds,
          },
        ]
      : [];
  }
  const s = plan.services.find((x) => x.name === name);
  if (!s) return [];
  return plan.requirements
    .filter((req) => req.consumer === s.brick && req.wait)
    .map((req) => ({
      init: initContainerName("wait", req.capability),
      consumer: req.consumer,
      capability: req.capability,
      provider: req.provider,
      timeoutSeconds: req.wait!.timeoutSeconds,
    }));
}

/** Wait init containers that exited with the timeout code, from the pods of one Deployment. */
function k8sWaitTimeouts(deps: RuntimeDeps, root: string, target: string[], plan: Plan, service: string): Issue[] {
  const waits = k8sWaits(plan, service);
  if (!waits.length) return [];
  const r = kubectl(deps, root, target, [
    ...kubectlBase(plan),
    "get",
    "pods",
    "--selector",
    `${SERVICE_LABEL}=${service}`,
    "--output",
    "json",
  ]);
  if (r.status !== 0) return [];
  type ContainerState = { terminated?: { exitCode?: number }; waiting?: object };
  let pods: { status?: { initContainerStatuses?: { name: string; state?: ContainerState; lastState?: ContainerState }[] } }[];
  try {
    pods = JSON.parse(r.stdout).items ?? [];
  } catch {
    return [];
  }
  return waits.flatMap((w) => {
    const timedOut = pods.some((p) =>
      (p.status?.initContainerStatuses ?? []).some(
        // The current state, or the last one while the container waits to be restarted
        // (CrashLoopBackOff). A 124 followed by a success is history, not the cause.
        (c) =>
          c.name === w.init &&
          (c.state?.terminated?.exitCode === WAIT_TIMEOUT_EXIT ||
            (c.state?.waiting !== undefined && c.lastState?.terminated?.exitCode === WAIT_TIMEOUT_EXIT)),
      ),
    );
    return timedOut
      ? [
          issue("WAIT_TIMEOUT", "", {
            consumer: w.consumer,
            capability: w.capability,
            provider: w.provider,
            timeoutSeconds: String(w.timeoutSeconds),
          }),
        ]
      : [];
  });
}

/** How long one `kubectl rollout status` waits, for a service that waits on a capability, before its wait init containers are looked at again. */
export const ROLLOUT_SLICE_SECONDS = 15;

/**
 * Waits for one Deployment's rollout. A service that waits on a capability is waited for in slices, and its wait init
 * containers are looked at after each one: a wait that exited with the timeout code (124) is reported as WAIT_TIMEOUT
 * at once, as Docker Compose does, instead of after the whole rollout deadline (the timeouts of its waits plus 300 s).
 * Kubernetes restarts a failed init container, so the rollout itself would only fail at that deadline. Any other
 * failure of `rollout status` is reported as it is, at once.
 */
/**
 * The Secret the company creates (D54) must exist in the namespace with every key the pods read, before anything is applied.
 * Only the names of its keys are read, never a value.
 */
function checkExistingSecret(deps: RuntimeDeps, root: string, target: string[], plan: Plan): void {
  const r = existingSecretState((cmd, args) => run(deps, root, cmd, args), root, target, plan);
  if (r.state === "unreadable") throw new PlugbricksError([failed("kubectl", r.command, r.result)]);
  if (r.issue) throw new PlugbricksError([r.issue]);
}

/**
 * What the company's Secret (D54) holds, for up and doctor: absent, short of keys the pods read, or complete. Reads the
 * names of its keys only, never a value. "none" when the platform names no Secret, or reads no secret from it.
 */
export function existingSecretState(
  exec: Exec,
  root: string,
  target: string[],
  plan: Plan,
):
  | { state: "none"; issue?: undefined }
  | { state: "complete"; secret: string; keys: number; issue?: undefined }
  | { state: "not-found" | "keys-missing"; issue: Issue }
  | { state: "unreadable"; command: string[]; result: ExecResult; issue?: undefined } {
  const name = plan.existingSecret;
  if (name === undefined || plan.secrets.length === 0) return { state: "none" };
  const args = [...kubectlBase(plan), "get", "secret", name, "--output", 'go-template={{range $k, $v := .data}}{{$k}}{{"\\n"}}{{end}}'];
  const r = exec("kubectl", [...target, ...args], { cwd: root });
  if (r.status !== 0) {
    if (/NotFound|not found/i.test(r.stderr)) {
      return { state: "not-found", issue: issue("K8S_SECRET_NOT_FOUND", "", { secret: name, namespace: plan.namespace }) };
    }
    return { state: "unreadable", command: [...target, ...args], result: r };
  }
  const present = new Set(r.stdout.split("\n").filter(Boolean));
  const missing = plan.secrets.map((s) => s.env).filter((env) => !present.has(env));
  if (missing.length) {
    return {
      state: "keys-missing",
      issue: issue("K8S_SECRET_KEYS_MISSING", "", {
        secret: name,
        namespace: plan.namespace,
        count: String(missing.length),
        names: missing.sort().join(", "),
      }),
    };
  }
  return { state: "complete", secret: name, keys: plan.secrets.length };
}

/** How long up waits for the External Secrets Operator to fill the Secret from the vault (D54, stage 2). */
export const EXTERNAL_SECRET_WAIT_SECONDS = 60;
/** Between two looks at a Secret that the operator has not updated yet. */
const EXTERNAL_SECRET_POLL_MS = 2000;

/**
 * Applies the ExternalSecret (D54, stage 2) and waits until the operator reports it Ready and the Secret holds every key the
 * pods read: an ExternalSecret that was Ready before this apply may not have read the new properties yet, so the keys are
 * looked at again until the deadline. A cluster without the operator, and an ExternalSecret that the operator cannot fill
 * (the store, the key, a property missing in the vault), are refused with nothing of the platform started.
 */
function applyExternalSecret(deps: RuntimeDeps, root: string, target: string[], plan: Plan): void {
  const args = ["apply", "--filename", K8S_EXTERNAL_SECRET_FILE];
  const r = kubectl(deps, root, target, args);
  if (r.status !== 0) {
    if (/no matches for kind "?ExternalSecret|resource mapping not found|ensure CRDs are installed/i.test(r.stderr + r.stdout))
      throw new PlugbricksError([
        issue("K8S_EXTERNAL_SECRETS_NOT_INSTALLED", "", { api: EXTERNAL_SECRETS_API, secret: plan.existingSecret! }),
      ]);
    throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
  }
  const es = plan.externalSecret!;
  const name = plan.existingSecret!;
  const deadline = Date.now() + EXTERNAL_SECRET_WAIT_SECONDS * 1000;
  for (;;) {
    const left = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    const wait = [...kubectlBase(plan), "wait", `externalsecret/${name}`, "--for=condition=Ready", `--timeout=${left}s`];
    const w = kubectl(deps, root, target, wait);
    const state = w.status === 0 ? existingSecretState((cmd, a) => run(deps, root, cmd, a), root, target, plan) : undefined;
    if (state?.state === "unreadable") throw new PlugbricksError([failed("kubectl", state.command, state.result)]);
    if (state && !state.issue) return;
    if (state && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, EXTERNAL_SECRET_POLL_MS);
      continue;
    }
    // The operator's own words: why the store or the vault refused.
    const why = kubectl(deps, root, target, [
      ...kubectlBase(plan),
      "get",
      "externalsecret",
      name,
      "--output",
      'jsonpath={.status.conditions[?(@.type=="Ready")].message}',
    ]);
    const detail = (why.status === 0 ? why.stdout.trim() : "") || (state?.issue?.message ?? lastLines(w.stderr || w.stdout, 1));
    throw new PlugbricksError([
      issue("K8S_EXTERNAL_SECRET_NOT_READY", "", {
        secret: name,
        namespace: plan.namespace,
        seconds: String(EXTERNAL_SECRET_WAIT_SECONDS),
        detail: detail ? ` (${detail})` : "",
        storeKind: es.storeKind,
        store: es.store,
        key: es.key,
      }),
    ]);
  }
}

/** The HTTPRoutes of the platform's router, by their full resource name: a cluster without the Gateway API knows no "httproute". */
const ROUTE_RESOURCE = "httproutes.gateway.networking.k8s.io";
const NO_ROUTE_API = /doesn't have a resource type|no matches for kind "?HTTPRoute|resource mapping not found|ensure CRDs are installed/i;

/** Applies the HTTPRoute of router.gateway (D56); a cluster without the Gateway API is told so. */
function applyRoute(deps: RuntimeDeps, root: string, target: string[]): void {
  const args = ["apply", "--filename", K8S_ROUTE_FILE];
  const r = kubectl(deps, root, target, args);
  if (r.status === 0) return;
  if (NO_ROUTE_API.test(r.stderr + r.stdout)) throw new PlugbricksError([issue("K8S_GATEWAY_API_NOT_INSTALLED", "", { api: GATEWAY_API })]);
  throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
}

/**
 * An account without rights on HTTPRoutes, such as one bound to the "edit" role where the Gateway API is installed (k3s
 * installs it with Traefik): it could not have created the router's HTTPRoute either, so it has none to delete.
 */
const ROUTE_FORBIDDEN = /forbidden/i;

/**
 * Deletes the router's HTTPRoute, for a platform that no longer asks for one (or for `down`). A cluster without the Gateway
 * API has none to delete, nor has an account that may not touch HTTPRoutes.
 */
function deleteRoute(deps: RuntimeDeps, root: string, target: string[], namespace: string, platform: string): void {
  const args = [
    "--namespace",
    namespace,
    "delete",
    ROUTE_RESOURCE,
    "--selector",
    `${platformSelector(platform)},${COMPONENT_LABEL}=${ROUTER_NAME}`,
    "--ignore-not-found",
  ];
  const r = kubectl(deps, root, target, args);
  const said = r.stderr + r.stdout;
  if (r.status !== 0 && !NO_ROUTE_API.test(said) && !ROUTE_FORBIDDEN.test(said))
    throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
}

export function waitForRollout(deps: RuntimeDeps, root: string, target: string[], plan: Plan, name: string): void {
  const total = rolloutTimeout(plan, name);
  // A service's waits, or the router's wait for its oidc provider: both are init containers that exit 124.
  const waits = k8sWaits(plan, name).length > 0;
  const slice = waits ? ROLLOUT_SLICE_SECONDS : total;
  for (let waited = 0; ; waited += slice) {
    const seconds = Math.min(slice, total - waited);
    const args = [...kubectlBase(plan), "rollout", "status", `deployment/${name}`, `--timeout=${seconds}s`];
    const r = kubectl(deps, root, target, args);
    if (r.status === 0) return;
    const timeouts = waits ? k8sWaitTimeouts(deps, root, target, plan, name) : [];
    if (timeouts.length) throw new PlugbricksError(timeouts);
    const sliceEnded = /timed out waiting/i.test(r.stderr + r.stdout);
    if (!sliceEnded || waited + seconds >= total) throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
  }
}

/** Label selector of everything plugbricks created for bricks that are no longer installed. */
export function removedBricksSelector(plan: Plan): string {
  const installed = [...new Set(plan.services.map((s) => s.brick))].sort();
  return installed.length
    ? `${platformSelector(plan.platform)},${BRICK_LABEL},${BRICK_LABEL} notin (${installed.join(",")})`
    : `${platformSelector(plan.platform)},${BRICK_LABEL}`;
}

/** How long `docker compose up --wait` may take: the longest chain of waits, plus time to pull images and start. */
function composeWaitTimeout(plan: Plan): number {
  const services = plan.services.map((s) => rolloutTimeout(plan, s.name));
  // The router starts only once its oidc provider is healthy (D19): its chain is the provider's, then its own start.
  const auth = plan.router?.auth;
  const provider =
    auth?.service !== undefined && plan.services.some((s) => s.name === auth.service) ? rolloutTimeout(plan, auth.service) : 0;
  const router = plan.router ? provider + 300 : 0;
  return Math.max(0, router, ...services);
}

/** How long `up` waits for one Deployment: its own wait timeouts, plus time to pull images and start. */
function rolloutTimeout(plan: Plan, service: string): number {
  // The router: time to pull its image and start, plus its wait for the oidc provider when it checks tokens (D19).
  if (plan.router?.name === service) return 300 + (plan.router.auth?.wait?.timeoutSeconds ?? 0);
  const s = plan.services.find((x) => x.name === service)!;
  const waits = plan.requirements.filter((r) => r.consumer === s.brick && r.wait).reduce((n, r) => n + r.wait!.timeoutSeconds, 0);
  return waits + 300;
}

// ---------- up / down ----------

export interface UpResult {
  generated: GenerateResult;
  /** Volumes deleted by --prune-volumes (removed from pendingDeletion). */
  pruned: VolumeRef[];
  /** Volumes still pending deletion (not pruned: no flag, or deletion failed). */
  pending: VolumeRef[];
  /** Deletion failures; up still succeeded. */
  problems: Issue[];
}

/**
 * Generates, then applies the platform. With pruneVolumes, deletes exactly the volumes of
 * platform.lock pendingDeletion, once the runtime no longer uses them, and removes each one
 * deleted from the lock. Nothing else is ever deleted.
 */
/**
 * The images of the plan against images.trust (D61), before anything starts: an image that no rule verifies is a warning, and a
 * refusal with `required`. Nothing is asked of cosign without images.trust.
 */
function checkImageTrust(root: string, plan: Plan, deps: RuntimeDeps): void {
  const trust = readProject(root).platform.images?.trust;
  if (!trust) return;
  const { refused, warned } = judge(trust, verifyImages(root, trust, imagesOf(plan), deps.exec ?? defaultExec));
  for (const w of warned) deps.log?.(`warning: the image ${w.image} is not verified (${w.status}): ${w.detail}`);
  if (refused.length) throw new PlugbricksError(trustRefusal(refused));
}

export function up(root: string, runtime: Runtime, opts: { pruneVolumes?: boolean } = {}, deps: RuntimeDeps = {}): UpResult {
  // First, so a refused cluster changes nothing: not even .generated/ or .secrets/.
  const target = runtime === "k8s" ? k8sTargetFlags(deps.k8s) : [];
  const generated = generate(root, runtime, deps);
  const { plan } = generated;
  checkImageTrust(root, plan, deps);
  const dir = resolve(root);

  if (runtime === "compose") {
    requireTool(deps, dir, "docker", ["compose", "version"], "docker compose", "install Docker with the Compose v2 plugin");
    // --remove-orphans removes the containers of removed bricks; their volumes stay. Compose
    // refuses "up" on a project without services: with no brick left, "down" does the same job.
    // --wait: return only once every service runs (and is healthy when it has a healthcheck) and
    // every wait and provision task has exited 0, as `kubectl rollout status` does on Kubernetes.
    // A router alone runs too: a platform whose only subgraphs run elsewhere (D33).
    const args =
      plan.services.length || plan.router
        ? [...composeBase(plan), "up", "--detach", "--remove-orphans", "--wait", "--wait-timeout", String(composeWaitTimeout(plan))]
        : ["compose", "--project-name", plan.platform, "down", "--remove-orphans"];
    const r = run(deps, dir, "docker", args);
    if (r.status !== 0) {
      const timeouts = composeWaitTimeouts(deps, dir, plan, r.stderr + r.stdout);
      const busy = composeBusyPorts(plan, r.stderr + r.stdout);
      // A container that failed to bind its port stays created: left there, the next `up` would start it with no port.
      if (!timeouts.length && busy.length)
        composeRemove(
          deps,
          dir,
          plan,
          servicesPublishing(
            plan,
            busy.map((i) => Number(i.params!.port)),
          ),
        );
      throw new PlugbricksError(timeouts.length ? timeouts : busy.length ? busy : [failed("docker", args, r)]);
    }
    if (plan.router || plan.services.some((s) => s.web)) {
      const listed = run(deps, dir, "docker", [...composeBase(plan), "ps", "--format", "json"]);
      if (listed.status === 0) {
        let rows: ComposeRow[] = [];
        try {
          rows = parseComposePs(listed.stdout);
        } catch {
          // a listing that cannot be read says nothing: the check is only made on one that can
        }
        const missing = composeUnpublished(plan, rows);
        if (missing.length) {
          composeRemove(
            deps,
            dir,
            plan,
            missing.map((m) => m.service),
          );
          throw new PlugbricksError(missing.map((m) => m.issue));
        }
      }
    }
  } else {
    requireKubectl(deps, dir, target);
    for (const f of [K8S_NAMESPACE_FILE, K8S_SECRET_FILE, K8S_EXTERNAL_SECRET_FILE, K8S_RESOURCES_FILE]) {
      // A namespace that is given is not created (D52): generate wrote no namespace.yaml.
      if (f === K8S_NAMESPACE_FILE && namespaceGiven(plan)) continue;
      // The ExternalSecret (D54, stage 2) is applied, then waited for until the operator has filled the Secret.
      if (f === K8S_EXTERNAL_SECRET_FILE) {
        if (externalSecretDoc(plan)) applyExternalSecret(deps, dir, target, plan);
        continue;
      }
      // The company's own Secret (D54): nothing of ours to apply unless there are pull Secrets.
      if (f === K8S_SECRET_FILE && plan.existingSecret !== undefined && !plan.registries?.length) continue;
      // Before any pod is created: a Secret that is not there, or lacks a key, would leave them in CreateContainerConfigError.
      if (f === K8S_RESOURCES_FILE) checkExistingSecret(deps, dir, target, plan);
      // kubectl refuses a file with no object in it.
      if (f === K8S_RESOURCES_FILE && plan.services.length === 0 && !plan.router) continue;
      const args = ["apply", "--filename", f];
      const r = kubectl(deps, dir, target, args);
      if (r.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
    }
    const cleanup = [...kubectlBase(plan), "delete", DISPOSABLE_KINDS, "--selector", removedBricksSelector(plan), "--ignore-not-found"];
    const c = kubectl(deps, dir, target, cleanup);
    if (c.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...cleanup], c)]);
    if (!plan.router) {
      // The router belongs to no brick: with the last subgraph gone, it goes too.
      const router = [
        ...kubectlBase(plan),
        "delete",
        DISPOSABLE_KINDS,
        "--selector",
        `${platformSelector(plan.platform)},${COMPONENT_LABEL}=${ROUTER_NAME}`,
        "--ignore-not-found",
      ];
      const gone = kubectl(deps, dir, target, router);
      if (gone.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...router], gone)]);
    }
    // What a service no longer has (D57): a PodDisruptionBudget back to one replica (it would block every drain of its
    // node), a NetworkPolicy once kubernetes.networkPolicies is off.
    const budgets = [
      ...plan.services.filter((s) => (s.replicas ?? 1) > 1).map((s) => s.name),
      ...(plan.router && (plan.router.replicas ?? 1) > 1 ? [plan.router.name] : []),
    ];
    const policies = plan.networkPolicies ? [...plan.services.map((s) => s.name), ...(plan.router ? [plan.router.name] : [])] : [];
    for (const [kind, keep] of [
      ["poddisruptionbudget", budgets],
      ["networkpolicy", policies],
    ] as const) {
      const names = [...keep].sort();
      const stale = [
        ...kubectlBase(plan),
        "delete",
        kind,
        "--selector",
        `${platformSelector(plan.platform)},${SERVICE_LABEL}${names.length ? `,${SERVICE_LABEL} notin (${names.join(",")})` : ""}`,
        "--ignore-not-found",
      ];
      const s = kubectl(deps, dir, target, stale);
      if (s.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...stale], s)]);
    }
    // The CronJob of backup.schedule (D59, stage 5) and its programs: taken away when no longer asked for.
    if (!plan.backupSchedule) {
      const scheduled = [
        ...kubectlBase(plan),
        "delete",
        "cronjob,configmap",
        "--selector",
        `${platformSelector(plan.platform)},${COMPONENT_LABEL}=${BACKUP_COMPONENT}`,
        "--ignore-not-found",
      ];
      const r = kubectl(deps, dir, target, scheduled);
      if (r.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...scheduled], r)]);
    }
    // The Ingress of router.ingress (D56, stage 2) is in resources.yaml: taken away here when no longer asked for.
    if (plan.router && !plan.router.ingress) {
      const ingress = [
        ...kubectlBase(plan),
        "delete",
        "ingress",
        "--selector",
        `${platformSelector(plan.platform)},${COMPONENT_LABEL}=${ROUTER_NAME}`,
        "--ignore-not-found",
      ];
      const i = kubectl(deps, dir, target, ingress);
      if (i.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...ingress], i)]);
    }
    // The entry point for clients (D56): attached to the company's Gateway, or taken away when no longer asked for.
    if (routeDoc(plan)) applyRoute(deps, dir, target);
    else deleteRoute(deps, dir, target, plan.namespace, plan.platform);
    for (const name of [...plan.services.map((s) => s.name), ...(plan.router ? [plan.router.name] : [])]) {
      waitForRollout(deps, dir, target, plan, name);
    }
  }

  const candidates = volumesToPrune(readProject(root).lock);
  const pruned: VolumeRef[] = [];
  const problems: Issue[] = [];
  if (opts.pruneVolumes) {
    for (const v of candidates) {
      // The PersistentVolumeClaim carries the prefix of a given namespace (D52); Compose's volumes never do.
      const name = plan.namePrefix + volumeName(v);
      const args =
        runtime === "compose"
          ? ["volume", "rm", composeVolumeName(plan.platform, name)]
          : [...kubectlBase(plan), "delete", "persistentvolumeclaim", name, "--ignore-not-found"];
      const r = runtime === "compose" ? run(deps, dir, "docker", args) : kubectl(deps, dir, target, args);
      // A volume that is already gone counts as deleted.
      if (r.status === 0 || (runtime === "compose" && /no such volume/i.test(r.stderr))) pruned.push(v);
      else
        problems.push(
          issue("VOLUME_PRUNE_FAILED", "", { volume: `${v.brick}/${v.service}/${v.name}`, detail: lastLines(r.stderr || r.stdout, 1) }),
        );
    }
    confirmPruned(root, pruned);
  }
  const prunedKeys = new Set(pruned.map(volumeName));
  return { generated, pruned, pending: candidates.filter((v) => !prunedKeys.has(volumeName(v))), problems };
}

/** Stops the platform. Never deletes a volume, a PersistentVolumeClaim or the secrets. */
export function down(root: string, runtime: Runtime, deps: RuntimeDeps = {}): void {
  const target = runtime === "k8s" ? k8sTargetFlags(deps.k8s) : [];
  const project = readProject(root);
  const platform = project.platform.name;
  if (runtime === "compose") {
    requireTool(deps, project.root, "docker", ["compose", "version"], "docker compose", "install Docker with the Compose v2 plugin");
    // By project name only: works even when .generated/ was deleted. No --volumes, ever.
    const args = ["compose", "--project-name", platform, "down", "--remove-orphans"];
    const r = run(deps, project.root, "docker", args);
    if (r.status !== 0) throw new PlugbricksError([failed("docker", args, r)]);
  } else {
    requireKubectl(deps, project.root, target);
    // This platform's objects only: a namespace that is given may hold others (D52).
    const { namespace } = k8sPlacement(project, deps.k8s);
    const args = ["--namespace", namespace, "delete", DISPOSABLE_KINDS, "--selector", platformSelector(platform), "--ignore-not-found"];
    const r = kubectl(deps, project.root, target, args);
    if (r.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
    // The entry point goes with the router it sends to (D56).
    deleteRoute(deps, project.root, target, namespace, platform);
  }
}

// ---------- status --runtime ----------

/** The runtime could not be read: not installed, not answering, or too slow. `status --runtime` exits with STATUS_UNAVAILABLE_EXIT. */
export class RuntimeUnavailableError extends PlugbricksError {}

/** Exit code of `status --runtime` when an enabled service is starting, unhealthy, stopped or not deployed. */
export const STATUS_DEGRADED_EXIT = 3;
/** Exit code of `status --runtime` when the runtime cannot be read (RUNTIME_UNAVAILABLE). */
export const STATUS_UNAVAILABLE_EXIT = 4;
/** Every call `status --runtime` makes is killed after this long. */
export const STATUS_CALL_TIMEOUT_MS = 15_000;
/** kubectl's own limit for one request to the API server, below STATUS_CALL_TIMEOUT_MS. */
export const KUBECTL_REQUEST_TIMEOUT = "10s";

function unavailable(runtime: Runtime, detail: string): RuntimeUnavailableError {
  return new RuntimeUnavailableError([
    issue("RUNTIME_UNAVAILABLE", "", { runtime: runtime === "k8s" ? "Kubernetes" : "Docker Compose", detail }),
  ]);
}

/** Why one read call failed, in one line: not installed, timed out, or the tool's last line of error output. */
function callFailure(cmd: string, args: string[], r: ExecResult): string {
  if (r.error === "ENOENT") return `${cmd} was not found`;
  if (r.error === "ETIMEDOUT") return `"${shown(cmd, args)}" did not answer within ${STATUS_CALL_TIMEOUT_MS / 1000} s`;
  if (r.error) return `"${shown(cmd, args)}" could not run (${r.error})`;
  return `"${shown(cmd, args)}" exited with ${r.status}${lastLines(r.stderr || r.stdout, 1) ? `: ${lastLines(r.stderr || r.stdout, 1)}` : ""}`;
}

/**
 * Reads what the runtime runs for this platform and compares it with the plan. Read-only (D10): one
 * listing call, plus `docker inspect` for the restart counts on Compose; never exec, logs, Secrets,
 * environment variables or a request to a service. Every call has a timeout. For Kubernetes the
 * cluster must be named, with the same guards as up and down. `problems` are the declared state's.
 */
export function statusRuntime(root: string, runtime: Runtime, problems: Issue[], deps: RuntimeDeps = {}): LiveStatus {
  const steps = statusSteps(root, runtime, problems, deps);
  const quiet: RuntimeDeps = { ...deps, log: undefined };
  let next = steps.next();
  while (!next.done) {
    const c = next.value;
    next = steps.next(run(quiet, c.cwd, c.cmd, c.args, STATUS_CALL_TIMEOUT_MS));
  }
  return next.value;
}

/** Runs a program without a shell, without blocking the event loop. Same result shape as Exec. */
export type AsyncExec = (cmd: string, args: string[], opts: { cwd: string; timeoutMs?: number }) => Promise<ExecResult>;

const ASYNC_MAX_OUTPUT = 64 * 1024 * 1024;

export const defaultAsyncExec: AsyncExec = (cmd, args, opts) =>
  new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let error: string | undefined;
    let settled = false;
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    const finish = (r: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    const stop = (why: string) => {
      error ??= why;
      child.kill("SIGKILL");
    };
    const timer = opts.timeoutMs !== undefined ? setTimeout(() => stop("ETIMEDOUT"), opts.timeoutMs) : undefined;
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
      if (stdout.length > ASYNC_MAX_OUTPUT) stop("ENOBUFS");
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
      if (stderr.length > ASYNC_MAX_OUTPUT) stop("ENOBUFS");
    });
    child.on("error", (e: NodeJS.ErrnoException) => finish({ status: null, stdout, stderr, error: e.code ?? e.message }));
    child.on("close", (code) => finish({ status: error ? null : code, stdout, stderr, ...(error ? { error } : {}) }));
  });

/**
 * statusRuntime for a server: the same calls and the same report, but each call runs without
 * blocking the event loop. `execAsync` replaces the programs (tests); a synchronous `exec` is also
 * accepted and wrapped.
 */
export async function statusRuntimeAsync(
  root: string,
  runtime: Runtime,
  problems: Issue[],
  deps: RuntimeDeps & { execAsync?: AsyncExec } = {},
): Promise<LiveStatus> {
  const exec: AsyncExec = deps.execAsync ?? (deps.exec ? async (c, a, o) => deps.exec!(c, a, o) : defaultAsyncExec);
  const steps = statusSteps(root, runtime, problems, deps);
  let next = steps.next();
  while (!next.done) {
    const c = next.value;
    next = steps.next(await exec(c.cmd, c.args, { cwd: c.cwd, timeoutMs: STATUS_CALL_TIMEOUT_MS }));
  }
  return next.value;
}

/** One read call statusSteps needs; the driver runs it and passes the result back. */
interface StatusCall {
  cmd: string;
  args: string[];
  cwd: string;
}

/** The single definition of what status --runtime reads and how it builds the report. */
function* statusSteps(root: string, runtime: Runtime, problems: Issue[], deps: RuntimeDeps): Generator<StatusCall, LiveStatus, ExecResult> {
  // First, as for up and down: a refused cluster is refused before anything runs.
  const target = runtime === "k8s" ? k8sTargetFlags(deps.k8s) : [];
  const project = readProject(root);
  const plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, deps.k8s) : {});
  const dir = project.root;
  // Labels per installed brick, for the report; the lock is the source of truth. A disabled brick is
  // still reported, with its services from the installed copy.
  const tags = new Map(Object.entries(project.lock.bricks).map(([brick, locked]) => [brick, locked.tags ?? []]));
  const installed = loadInstalledBricks(project);
  const disabled = Object.entries(project.lock.bricks)
    .filter(([brick]) => !isBrickEnabled(project.platform, brick))
    .map(([brick, locked]) => ({
      name: brick,
      tags: locked.tags ?? [],
      services: (installed.get(brick)?.services ?? []).map((service) => ({
        name: plan.namePrefix + serviceName(brick, service.name),
        service: service.name,
      })),
    }));
  // Served by a system of the company's (D55): reported as such, with nothing to observe here.
  const servedElsewhere = Object.entries(project.lock.bricks)
    .filter(([brick]) => isBrickEnabled(project.platform, brick) && isBrickExternal(project.platform, brick))
    .map(([brick, locked]) => ({ name: brick, tags: locked.tags ?? [] }));
  // No progress lines (the drivers run quietly): stdout may be a JSON document.
  const call = (cmd: string, args: string[]): StatusCall => ({ cmd, args, cwd: dir });

  if (runtime === "compose") {
    const version = ["compose", "version"];
    const v = yield call("docker", version);
    if (v.error || v.status !== 0) throw unavailable(runtime, callFailure("docker", version, v));
    // By project name, like down: works even when .generated/ was deleted.
    const ps = ["compose", "--project-name", plan.platform, "ps", "--all", "--format", "json"];
    const listed = yield call("docker", ps);
    if (listed.error || listed.status !== 0) throw unavailable(runtime, callFailure("docker", ps, listed));
    let ids: string[];
    try {
      ids = parseComposePs(listed.stdout)
        .map((r) => r.ID ?? "")
        .filter(Boolean);
    } catch {
      throw unavailable(runtime, `unexpected output from "${shown("docker", ps)}"`);
    }
    // Restart counts only; a container removed between the two calls just has no count.
    const inspected = ids.length ? yield call("docker", ["inspect", "--format", DOCKER_INSPECT_TEMPLATE, ...ids]) : undefined;
    const inspectText = (inspected?.stdout ?? "")
      .split(/\r?\n/)
      .filter((l) => l.startsWith("{"))
      .join("\n");
    return buildLiveStatus({
      plan,
      runtime,
      context: null,
      problems,
      tags,
      disabled,
      servedElsewhere,
      ...composeLiveInput(plan, listed.stdout, inspectText),
    });
  }

  const client = yield call("kubectl", [...target, "version", "--client"]);
  if (client.error || client.status !== 0) throw unavailable(runtime, callFailure("kubectl", ["version", "--client"], client));
  // Deployments, Pods and Services only: never Secrets, never ConfigMaps.
  const get = [
    `--request-timeout=${KUBECTL_REQUEST_TIMEOUT}`,
    ...kubectlBase(plan),
    "get",
    "deployments,pods,services",
    "--selector",
    platformSelector(plan.platform),
    "--output",
    "json",
  ];
  const listed = yield call("kubectl", [...target, ...get]);
  if (listed.error || listed.status !== 0) throw unavailable(runtime, callFailure("kubectl", [...target, ...get], listed));
  try {
    return buildLiveStatus({
      plan,
      runtime,
      context: deps.k8s?.context ?? null,
      problems,
      tags,
      disabled,
      servedElsewhere,
      ...k8sLiveInput(plan, listed.stdout),
    });
  } catch (e) {
    if (e instanceof PlugbricksError) throw e;
    throw unavailable(runtime, `unexpected output from "${shown("kubectl", [...target, ...get])}"`);
  }
}
