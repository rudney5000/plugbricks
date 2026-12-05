// The helpers of the Kubernetes end-to-end tests (e2e-k8s-*.test.ts), which run against a real, throwaway k3d cluster: the
// target and its guard, kubectl with the cluster named explicitly, a project folder, the CLI, the images loaded into the
// cluster, and port-forwards to the router. Each test file has its own copy of this module, and its own namespaces.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import { main } from "../../src/cli.js";
import { ask, get, until, type Answer } from "./graphql.js";
import { k8sTestTarget } from "./k8s-guard.js";
import { portForward, stopAllForwards } from "./port-forward.js";
import { exampleImage } from "./images.js";

export const pkg = fileURLToPath(new URL("../../", import.meta.url));
export const repo = fileURLToPath(new URL("../../../../", import.meta.url));
export const workRoot = join(pkg, ".test-work/e2e-k8s");
export const target = k8sTestTarget(process.env);
export const k3d = process.env.PLUGBRICKS_K3D ?? "k3d";

function skipReason(): string | undefined {
  if (!target.ok) return target.reason;
  const docker = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (docker.status !== 0 || docker.stdout.trim() !== "linux") return "needs a Linux Docker engine";
  if (spawnSync("kubectl", ["version", "--client"], { encoding: "utf8" }).status !== 0) return "kubectl was not found";
  if (spawnSync(k3d, ["version"], { encoding: "utf8" }).status !== 0) return "k3d was not found (set PLUGBRICKS_K3D to its path)";
  return undefined;
}
const reason = skipReason();
export const ready = reason === undefined;
export const why = ready ? "" : ` (skipped: ${reason})`;

export const context = target.ok ? target.context : "";
export const kubeconfig = target.ok ? resolve(target.kubeconfig) : "";
export const namespaces: string[] = [];

/** The test's own kubectl calls: same explicit cluster as the driver's. */
export function kc(args: string[]) {
  return spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--context", context, ...args], { encoding: "utf8" });
}

export function project(name: string, bricks: string[]): string {
  const work = join(workRoot, name);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  cpSync(join(pkg, "examples/postgres"), join(work, "postgres"), { recursive: true });
  for (const b of bricks) cpSync(join(pkg, "test/fixtures/e2e", b), join(work, b), { recursive: true });
  // A namespace left over by an interrupted run would keep its volumes and its old passwords.
  kc(["delete", "namespace", name, "--ignore-not-found", "--wait=true"]);
  namespaces.push(name);
  return work;
}

/** Runs the CLI; up and down get the cluster flags the driver requires. */
export function cli(work: string, args: string[]): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const cluster = ["up", "down", "backup", "restore"].includes(args[0])
    ? ["--runtime", "k8s", "--context", context, "--kubeconfig", kubeconfig]
    : [];
  const code = main([...args, ...cluster], { cwd: work, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

export const names = (ns: string, kind: string) => {
  const r = kc(["--namespace", ns, "get", kind, "--output", "name"]);
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split("\n").filter(Boolean).sort();
};

/** Builds an example API and loads it into the cluster, once: the cluster has no registry to pull it from. */
export const loaded = new Set<string>();
export function loadImage(api: string): void {
  if (loaded.has(api)) return;
  const tag = exampleImage(api);
  const build = spawnSync("docker", ["build", "--quiet", "--tag", tag, join(repo, "apis", api)], { encoding: "utf8" });
  expect(build.status, build.stderr).toBe(0);
  const imported = spawnSync(k3d, ["image", "import", tag, "--cluster", target.ok ? target.cluster : ""], { encoding: "utf8" });
  expect(imported.status, imported.stderr).toBe(0);
  loaded.add(api);
}

// ---------- reaching the router: kubectl port-forward ----------
// The router is reached through `kubectl port-forward service/router`, bound to 127.0.0.1 on a free local port, and
// not from a client pod in the cluster: it needs no extra image (a client pod would need one pinned by digest), it
// uses the same HTTP client as the Docker Compose test, and the Service is still used (kubectl resolves it to a pod
// and maps the Service port to the container port). The path from the router to the subgraphs, Service names and
// ClusterIPs through kube-proxy, is exercised by the federated queries themselves. Every forward is stopped in a
// finally block, and again in afterAll if a test is interrupted.

export const forward = (ns: string, service: string, servicePort: number) =>
  portForward({
    kubectl: "kubectl",
    clusterArgs: ["--kubeconfig", kubeconfig, "--context", context, "--namespace", ns],
    service,
    servicePort,
  });

/**
 * Runs `use` with a forward to the router Service (its port is router.port, 4000 by default), and stops the forward.
 * `preflight` is a query every subgraph of the current composition can answer: it proves the router's path to them.
 */
export async function viaRouter<T>(ns: string, use: (port: number) => Promise<T>, preflight = "{ orders(limit: 1) { id } }"): Promise<T> {
  const f = await forward(ns, "router", 4000);
  try {
    await until("the router through the forward", async () => (await get(f.port, "/health/ready")) === 200);
    // /health/ready is the router's own state: it does not say the router can reach a subgraph. Right after `up`, or
    // after a router rollout, the first call through a fresh Service can still fail (the pod-to-Service call of the
    // first test retries exactly that). One federated read proves the paths before the scenario; the mutations of the
    // scenario itself are never retried, so no order is ever created twice.
    let last: Answer | undefined;
    try {
      await until(
        "the router to answer a federated query",
        async () => {
          last = await ask(f.port, preflight);
          return last.status === 200 && !last.body?.errors?.length;
        },
        120_000,
      );
    } catch (e) {
      console.log(`pre-flight query never succeeded; last answer: HTTP ${last?.status} ${JSON.stringify(last?.body)}`);
      throw e;
    }
    return await use(f.port);
  } finally {
    f.stop();
  }
}

export type Pod = {
  metadata: { name: string; deletionTimestamp?: string };
  status: { phase: string; containerStatuses?: { ready: boolean; restartCount: number }[] };
};
export const podsOf = (ns: string, ...selector: string[]): Pod[] => {
  const r = kc(["--namespace", ns, "get", "pods", ...selector, "--output", "json"]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout).items;
};

/** The router Deployment: the config hash its pod template carries, its generation, and its live pods. */
export function routerState(ns: string): { hash: string; generation: number; pods: string[] } {
  const r = kc(["--namespace", ns, "get", "deployment", "router", "--output", "json"]);
  expect(r.status, r.stderr).toBe(0);
  const deployment = JSON.parse(r.stdout);
  return {
    hash: deployment.spec.template.metadata.annotations["plugbricks/router-config-sha256"],
    generation: deployment.metadata.generation,
    // A pod that is being deleted after a rollout is not one of the router's pods any more.
    pods: podsOf(ns, "--selector", "plugbricks/service=router")
      .filter((p) => !p.metadata.deletionTimestamp)
      .map((p) => p.metadata.name)
      .sort(),
  };
}

/** Call once at the top of a test file: its namespaces go, and its port-forwards stop, when the file is done. */
export function cleanUpAfterAll(): void {
  afterAll(() => {
    if (!ready) return;
    stopAllForwards();
    // The namespaces of this test only; the cluster itself is deleted by whoever created it.
    for (const ns of namespaces) kc(["delete", "namespace", ns, "--ignore-not-found", "--wait=false"]);
  });
}
