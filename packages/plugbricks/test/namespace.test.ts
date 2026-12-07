// Kubernetes in a namespace that is given (D52): plugbricks uses it as it is (no Namespace object, never created nor
// deleted), every runtime name carries the platform's prefix so that the namespace may be shared, the addresses
// inside the platform follow the names, and down and the cleanups of up touch only this platform's objects. With a
// fake kubectl: no cluster on this machine, the real one runs in CI.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import type { Exec, ExecResult } from "../src/runtime.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/namespace");
const root = join(work, "demo");

/** A kubectl that answers every call, and records them. */
function fakeKubectl(calls: string[]): Exec {
  return (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return { status: 0, stdout: "", stderr: "" } as ExecResult;
  };
}

function cli(args: string[], exec?: Exec, attach?: (cmd: string, args: string[]) => number) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { ...(exec ? { exec } : {}), ...(attach ? { attach } : {}), random: () => "s3cr3t" },
  });
  return { code, out, err };
}
const setNamespace = (namespace: string | undefined) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  if (namespace === undefined) delete p.kubernetes;
  else p.kubernetes = { namespace };
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const resources = () => readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8");

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("generate in a namespace that is given", () => {
  it("renders no Namespace, puts everything in the given one, and prefixes every name with the platform's", () => {
    setNamespace("team-a");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(existsSync(join(root, ".generated/k8s/namespace.yaml"))).toBe(false);
    const r = resources();
    expect(r).not.toContain("kind: Namespace");
    expect(r).not.toMatch(/namespace: (?!team-a\b)/);
    const names = [...r.matchAll(/^ {2}name: (\S+)$/gm)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(5);
    expect(names.every((n) => n.startsWith("demo-"))).toBe(true);
    expect(names).toEqual(
      expect.arrayContaining(["demo-postgres-db", "demo-orders-api-app", "demo-router", "demo-router-config", "demo-postgres-db-data"]),
    );
    // The addresses inside the platform follow the names: the database, the subgraph the router calls, the Secret.
    expect(r).toContain("@demo-postgres-db:5432/orders-api");
    expect(r).toContain("name: demo-plugbricks-secrets");
    expect(readFileSync(join(root, ".generated/k8s/router-config.json"), "utf8")).toContain("http://demo-orders-api-app:");
    const secret = readFileSync(join(root, ".secrets/k8s-secret.yaml"), "utf8");
    expect(secret).toContain("name: demo-plugbricks-secrets");
    expect(secret).toContain("namespace: team-a");
  });

  it("keeps today's names without one, and Docker Compose never sees the namespace", () => {
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(existsSync(join(root, ".generated/k8s/namespace.yaml"))).toBe(true);
    expect(resources()).toContain("name: postgres-db\n");
    expect(resources()).not.toContain("demo-postgres-db");
    setNamespace("team-a");
    expect(cli(["generate"]).code).toBe(0);
    const compose = readFileSync(join(root, ".generated/compose/compose.yaml"), "utf8");
    expect(compose).toContain("  postgres-db:");
    expect(compose).not.toContain("demo-postgres-db");
  });

  it("takes --namespace for one run, over platform.json, and refuses a name Kubernetes would refuse", () => {
    setNamespace("team-a");
    expect(cli(["generate", "--runtime", "k8s", "--namespace", "ci-123"]).code).toBe(0);
    expect(resources()).toContain("namespace: ci-123");
    expect(resources()).not.toContain("team-a");
    const bad = cli(["generate", "--runtime", "k8s", "--namespace", "Team_A"]);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("K8S_NAMESPACE_INVALID");
    expect(cli(["generate", "--namespace", "x"]).err).toContain("--namespace only applies with --runtime k8s");
    setNamespace("Team_A");
    expect(cli(["status"]).err).toContain("PLATFORM_FILE_INVALID");
  });
});

describe("up, down, logs and export in a namespace that is given", () => {
  const k8s = ["--runtime", "k8s", "--context", "corp"];

  it("up applies no Namespace, waits for the prefixed Deployments, and cleans up only this platform", () => {
    setNamespace("team-a");
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls));
    expect(r.code, r.err).toBe(0);
    const applied = calls.filter((c) => c.includes(" apply "));
    expect(applied.some((c) => c.includes("namespace.yaml"))).toBe(false);
    expect(applied.every((c) => c.includes("--context corp"))).toBe(true);
    expect(calls).toContain("kubectl --context corp --namespace team-a rollout status deployment/demo-orders-api-app --timeout=15s");
    const deletes = calls.filter((c) => c.includes(" delete "));
    expect(deletes.length).toBeGreaterThan(0);
    expect(deletes.every((c) => c.includes("--namespace team-a") && c.includes("app.kubernetes.io/part-of=demo"))).toBe(true);
  });

  it("down deletes this platform's objects in the given namespace, never the namespace", () => {
    setNamespace("team-a");
    const calls: string[] = [];
    expect(cli(["down", ...k8s], fakeKubectl(calls)).code).toBe(0);
    expect(calls).toEqual([
      "kubectl --context corp version --client",
      "kubectl --context corp --namespace team-a delete deployment,service,configmap,poddisruptionbudget,networkpolicy,ingress,cronjob --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo --ignore-not-found",
      "kubectl --context corp --namespace team-a delete httproutes.gateway.networking.k8s.io --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo,plugbricks/component=router --ignore-not-found",
    ]);
  });

  it("logs and exec reach the prefixed Deployment, and the router's prefixed container", () => {
    setNamespace("team-a");
    const attached: string[] = [];
    const attach = (cmd: string, args: string[]) => (attached.push([cmd, ...args].join(" ")), 0);
    expect(cli(["logs", "router", ...k8s], fakeKubectl([]), attach).code).toBe(0);
    expect(cli(["exec", "postgres", ...k8s, "--", "psql"], fakeKubectl([]), attach).code).toBe(0);
    expect(attached).toEqual([
      "kubectl --context corp --namespace team-a logs deployment/demo-router --container demo-router",
      "kubectl --context corp --namespace team-a exec -i deployment/demo-postgres-db --container db -- psql",
    ]);
  });

  it("export writes no namespace.yaml, and its README says the namespace must exist", () => {
    setNamespace("team-a");
    expect(cli(["export", join(work, "out"), "--runtime", "k8s"]).code).toBe(0);
    expect(existsSync(join(work, "out/namespace.yaml"))).toBe(false);
    const readme = readFileSync(join(work, "out/README.md"), "utf8");
    expect(readme).toContain("`team-a`, which must exist already");
    expect(readme).not.toContain("kubectl apply -f namespace.yaml");
    expect(readme).toContain("`demo-plugbricks-secrets`");
  });
});
