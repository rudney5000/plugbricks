// `plugbricks secrets rotate <secret>` (D54, stage 3): a new value for one secret that plugbricks generated, applied where it
// must be, then the platform restarted with it. How a secret is applied is the brick's to say (`rotation` in plugin.json):
// "restart" when every start applies the current value (a provision task sets the password again, a service reads it when it
// starts), or a command run in the brick's running service, for a value that only the first start applies (a superuser's
// password kept in a volume). A secret that the company holds (its Secret, D54; a value it gives, D55) is changed by the
// company: `--restart-only` then restarts what reads it.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { composeContainer } from "./attach.js";
import { issue } from "./issues.js";
import { planProject, type Plan, type PlanSecret } from "./plan.js";
import { PlugbricksError, readProject } from "./platform.js";
import {
  defaultExec,
  failed,
  k8sPlacement,
  k8sTargetFlags,
  kubectl,
  kubectlBase,
  requireKubectl,
  up,
  waitForRollout,
  type Runtime,
  type RuntimeDeps,
} from "./runtime.js";
import { ensureSecretsDir, randomSecret, readSecrets, SECRETS_DIR, SECRETS_FILE, writePrivateFile } from "./secrets.js";
import { pullSecrets, pushSecrets } from "./sops.js";

/** Written before a rotation command runs, removed once the new value is in secrets.env: both values, if it stops between. */
export const ROTATION_FILE = `${SECRETS_DIR}/rotation.env`;
/** How long a rotation command may run in the service. */
const ROTATION_EXEC_TIMEOUT_MS = 120_000;

export interface RotateResult {
  secret: { env: string; key: string };
  /** `restart`, `exec` (a command of the brick changed it first), or `restart-only` (the company changed it). */
  how: "restart" | "exec" | "restart-only";
  /** Kubernetes: the Deployments restarted because they read it. Docker Compose recreates what changed itself. */
  restarted: string[];
}

/** The secret that `name` designates: its variable (PB_...) or what it is (postgres/superuser_password), as secrets list prints them. */
function findSecret(plan: Plan, name: string): PlanSecret {
  const s = plan.secrets.find((x) => x.env === name || x.key === name);
  if (s) return s;
  throw new PlugbricksError([
    issue("SECRET_UNKNOWN", "", {
      name,
      names: plan.secrets.length ? plan.secrets.map((x) => x.key).join(", ") : "none",
    }),
  ]);
}

/**
 * The runtime names of what reads a secret: the services whose environment holds it, and the services of a brick whose
 * provision task for a capability reads it (on Kubernetes that task is an init container of the brick's pods).
 */
export function readersOf(plan: Plan, env: string): string[] {
  const holds = (values: Record<string, (string | { secret: string })[]>) =>
    Object.values(values).some((v) => v.some((p) => typeof p !== "string" && p.secret === env));
  const consumers = new Set(plan.requirements.filter((r) => holds(r.provision.env)).map((r) => `${r.consumer}\0${r.capability}`));
  return plan.services
    .filter((s) => holds(s.env) || s.requires.some((cap) => consumers.has(`${s.brick}\0${cap}`)))
    .map((s) => s.name)
    .sort();
}

export function rotateSecret(
  root: string,
  runtime: Runtime,
  name: string,
  opts: { restartOnly?: boolean } = {},
  deps: RuntimeDeps = {},
): RotateResult {
  const target = runtime === "k8s" ? k8sTargetFlags(deps.k8s) : [];
  const project = readProject(root);
  const plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, deps.k8s) : {});
  const secret = findSecret(plan, name);
  const companys = runtime === "k8s" && plan.existingSecret !== undefined;

  if (opts.restartOnly) {
    // Docker Compose recreates every container whose values changed: up is all it takes.
    if (runtime !== "k8s") throw new PlugbricksError([issue("ROTATION_RESTART_ONLY_COMPOSE", "", { env: secret.env })]);
    return {
      secret: { env: secret.env, key: secret.key },
      how: "restart-only",
      restarted: applyAndRestart(root, plan, secret, target, deps),
    };
  }
  if (companys) throw new PlugbricksError([issue("ROTATION_IN_COMPANY_SECRET", "", { env: secret.env, secret: plan.existingSecret! })]);
  if (secret.given) throw new PlugbricksError([issue("ROTATION_GIVEN", "", { env: secret.env, file: `${SECRETS_DIR}/${SECRETS_FILE}` })]);
  const rotation = secret.rotation;
  if (!rotation)
    throw new PlugbricksError([issue("ROTATION_NOT_DECLARED", "", { env: secret.env, key: secret.key, brick: secret.key.split("/")[0] })]);
  if (existsSync(join(project.root, ROTATION_FILE))) throw new PlugbricksError([issue("ROTATION_UNFINISHED", "", { file: ROTATION_FILE })]);

  // SOPS (D54): the value to change is the encrypted file's, and it is the file that must hold the new one, or the next `up` decrypts the old.
  pullSecrets(project, deps.exec ?? defaultExec, deps.restrict);
  const dir = ensureSecretsDir(project.root, deps.restrict);
  if (!dir.ok) throw new PlugbricksError([dir.issue]);
  const file = join(dir.dir, SECRETS_FILE);
  const read = readSecrets(file);
  if (!read.ok) throw new PlugbricksError([read.issue]);
  const values = read.values;
  const current = values.get(secret.env);
  const next = (deps.random ?? randomSecret)();

  if (rotation.kind === "exec") {
    // The value that only the first start applied: changed in the running service first. Nothing was ever started without it.
    if (current === undefined) throw new PlugbricksError([issue("ROTATION_NOT_STARTED", "", { env: secret.env })]);
    writePrivateFile(
      join(project.root, ROTATION_FILE),
      [
        `# plugbricks secrets rotate ${secret.env} did not finish: ${rotation.service} may hold either value.`,
        "# Put the one that works in secrets.env (the line of this variable), then delete this file.",
        `# current: ${current}`,
        `# new: ${next}`,
        "",
      ].join("\n"),
    );
    const r = runRotation(root, runtime, plan, rotation, `${current}\n${next}\n`, target, deps);
    if (r.status !== 0) {
      // The command says whether the new value works only by its exit code: a failure leaves the old one in place.
      rmSync(join(project.root, ROTATION_FILE), { force: true });
      const why = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
      throw new PlugbricksError([
        issue("ROTATION_EXEC_FAILED", "", { env: secret.env, service: rotation.service, detail: why ? `: ${why}` : "" }),
      ]);
    }
  }

  values.set(secret.env, next);
  const body = [...values.keys()].sort().map((k) => `${k}=${values.get(k)}`);
  writePrivateFile(file, ["# Generated by plugbricks. Never commit or share this file.", ...body, ""].join("\n"));
  // Encrypted before the rotation file goes: if sops fails here the service may hold the new value, and the file that says so stays.
  pushSecrets(project, deps.exec ?? defaultExec);
  rmSync(join(project.root, ROTATION_FILE), { force: true });

  if (runtime === "compose") {
    // Every container whose values changed is recreated, its provision tasks run again, the others are left alone.
    up(root, runtime, {}, deps);
    return { secret: { env: secret.env, key: secret.key }, how: rotation.kind, restarted: [] };
  }
  return { secret: { env: secret.env, key: secret.key }, how: rotation.kind, restarted: applyAndRestart(root, plan, secret, target, deps) };
}

/** The rotation command of the brick, in its running service, with both values on its standard input. */
function runRotation(
  root: string,
  runtime: Runtime,
  plan: Plan,
  rotation: { service: string; container: string; exec: string[] },
  input: string,
  target: string[],
  deps: RuntimeDeps,
) {
  const exec = deps.exec ?? defaultExec;
  if (runtime === "compose") {
    const id = composeContainer(exec, root, plan.platform, rotation.service, true);
    deps.log?.(`$ docker exec -i ${id} ${rotation.exec.join(" ")}`);
    return exec("docker", ["exec", "-i", id, ...rotation.exec], { cwd: root, timeoutMs: ROTATION_EXEC_TIMEOUT_MS, input });
  }
  requireKubectl(deps, root, target);
  const args = [
    ...target,
    ...kubectlBase(plan),
    "exec",
    "-i",
    `deployment/${rotation.service}`,
    "--container",
    rotation.container,
    "--",
    ...rotation.exec,
  ];
  deps.log?.(`$ kubectl ${args.join(" ")}`);
  return exec("kubectl", args, { cwd: root, timeoutMs: ROTATION_EXEC_TIMEOUT_MS, input });
}

/**
 * Kubernetes: up applies the Secret with the new value (or checks the company's), but no Deployment changes, since the pods
 * read the value from the Secret: what reads it is restarted, and waited for. A provision task runs again with the pod.
 */
function applyAndRestart(root: string, plan: Plan, secret: PlanSecret, target: string[], deps: RuntimeDeps): string[] {
  up(root, "k8s", {}, deps);
  const readers = readersOf(plan, secret.env);
  if (readers.length === 0) return [];
  const args = [...kubectlBase(plan), "rollout", "restart", ...readers.map((r) => `deployment/${r}`)];
  const r = kubectl(deps, root, target, args);
  if (r.status !== 0) throw new PlugbricksError([failed("kubectl", [...target, ...args], r)]);
  for (const name of readers) waitForRollout(deps, root, target, plan, name);
  return readers;
}
