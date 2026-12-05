// The company's Secret filled from its vault by the External Secrets Operator (D54, stage 2, platform.json
// kubernetes.externalSecret): generate renders an ExternalSecret (external-secrets.io/v1) with one key per variable, up applies
// it before anything else of the platform and waits until the operator has filled the Secret, doctor checks that the cluster
// serves the API and reads the ExternalSecret's state, secrets list names the properties of the key in the vault, and an export
// holds the ExternalSecret but no value. With a fake kubectl: no cluster on this machine, the real one runs in CI.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import type { Exec, ExecResult } from "../src/runtime.js";
import { toYaml } from "../src/yaml.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/external-secret");
const root = join(work, "demo");
const k8s = ["--runtime", "k8s", "--context", "corp"];
const KEYS = ["PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD", "PB_POSTGRES__SUPERUSER_PASSWORD"];
const FILE = ".generated/k8s/external-secret.yaml";

function cli(args: string[], exec?: Exec) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { ...(exec ? { exec } : {}), random: () => "s3cr3t" },
  });
  return { code, out, err };
}
const setKubernetes = (kubernetes: Record<string, unknown> | undefined) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  if (kubernetes === undefined) delete p.kubernetes;
  else p.kubernetes = kubernetes;
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const fromVault = (more: Record<string, unknown> = {}, kubernetes: Record<string, unknown> = {}) =>
  setKubernetes({ secret: "shop-secrets", externalSecret: { store: "vault", key: "shop/prod", ...more }, ...kubernetes });
const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" }) as ExecResult;
const fail = (stderr: string): ExecResult => ({ status: 1, stdout: "", stderr }) as ExecResult;

interface Cluster {
  /** The cluster has no External Secrets Operator: the kind is unknown. */
  noOperator?: boolean;
  /** The operator does not report the ExternalSecret Ready; this is its message. */
  notReady?: string;
  /** What each `get secret` answers in turn (the last one repeats): the names of its keys. */
  keys?: string[][];
  /** doctor: the ExternalSecret has not been applied yet. */
  absent?: boolean;
}

/** A kubectl that plays a cluster with (or without) the External Secrets Operator, and records every call. */
function fakeKubectl(calls: string[], c: Cluster = {}): Exec {
  const keys = [...(c.keys ?? [KEYS])];
  return (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const has = (...words: string[]) => words.every((w) => args.includes(w));
    if (has("get-contexts")) return ok("corp\n");
    if (has("can-i")) return ok("yes\n");
    if (has("api-versions")) return ok(`apps/v1\nv1\n${c.noOperator ? "" : "external-secrets.io/v1\nexternal-secrets.io/v1beta1\n"}`);
    if (has("apply", "--filename", FILE) && c.noOperator)
      return fail(
        'error: resource mapping not found for name: "shop-secrets" namespace: "demo" from "' +
          FILE +
          '": no matches for kind "ExternalSecret" in version "external-secrets.io/v1"\nensure CRDs are installed first',
      );
    if (has("wait"))
      return c.notReady === undefined ? ok() : fail("error: timed out waiting for the condition on externalsecrets/shop-secrets");
    if (has("get", "externalsecret")) {
      if (c.absent) return fail('Error from server (NotFound): externalsecrets.external-secrets.io "shop-secrets" not found');
      // doctor asks for the status and the message, up for the message alone.
      const both = args.some((a) => a.includes("].status}"));
      if (c.notReady === undefined) return ok(both ? "True\n" : "");
      return ok(both ? `False\n${c.notReady}` : c.notReady);
    }
    if (has("get", "secret")) {
      if (c.absent) return fail('Error from server (NotFound): secrets "shop-secrets" not found');
      const now = keys.length > 1 ? keys.shift()! : keys[0];
      return ok(now.join("\n") + "\n");
    }
    return ok();
  };
}

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("generate with an ExternalSecret", () => {
  it("renders one that creates the company's Secret, a key per variable read from the property of the same name", () => {
    fromVault();
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    const text = readFileSync(join(root, FILE), "utf8");
    expect(text.startsWith("#")).toBe(true);
    expect(text).toContain(
      toYaml({
        apiVersion: "external-secrets.io/v1",
        kind: "ExternalSecret",
        metadata: {
          name: "shop-secrets",
          namespace: "demo",
          labels: { "app.kubernetes.io/managed-by": "plugbricks", "app.kubernetes.io/part-of": "demo" },
        },
        spec: {
          refreshInterval: "1h",
          secretStoreRef: { name: "vault", kind: "SecretStore" },
          target: { name: "shop-secrets", creationPolicy: "Owner" },
          data: KEYS.map((k) => ({ secretKey: k, remoteRef: { key: "shop/prod", property: k } })),
        },
      }),
    );
    // No value anywhere: the pods read the company's Secret, as with a Secret created by hand.
    expect(existsSync(join(root, ".secrets/secrets.env"))).toBe(false);
    expect(existsSync(join(root, ".secrets/k8s-secret.yaml"))).toBe(false);
    expect(readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8")).toContain("name: shop-secrets");
  });

  it("takes a ClusterSecretStore, a refresh interval, and a namespace that is given (the names stay the company's)", () => {
    fromVault({ storeKind: "ClusterSecretStore", refreshInterval: "15m" }, { namespace: "team-a" });
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const text = readFileSync(join(root, FILE), "utf8");
    expect(text).toContain("  name: shop-secrets\n  namespace: team-a\n");
    expect(text).toContain('refreshInterval: "15m"');
    expect(text).toContain("  secretStoreRef:\n    name: vault\n    kind: ClusterSecretStore\n");
  });

  it("renders none without the field, on Compose, or when the platform reads no secret, and removes a stale one", () => {
    fromVault();
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(existsSync(join(root, FILE))).toBe(true);
    setKubernetes({ secret: "shop-secrets" });
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(existsSync(join(root, FILE))).toBe(false);
    fromVault();
    expect(cli(["generate"]).code).toBe(0);
    expect(existsSync(join(root, ".generated/compose/external-secret.yaml"))).toBe(false);
    expect(cli(["remove", "orders-api"]).code).toBe(0);
    expect(cli(["remove", "postgres"]).code).toBe(0);
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(existsSync(join(root, FILE))).toBe(false);
  });

  it("refuses it without kubernetes.secret, an unknown kind of store, and a refresh interval that is not a duration", () => {
    setKubernetes({ externalSecret: { store: "vault", key: "shop/prod" } });
    expect(cli(["generate", "--runtime", "k8s"]).err).toContain("PLATFORM_FILE_INVALID");
    fromVault({ storeKind: "Vault" });
    expect(cli(["generate", "--runtime", "k8s"]).err).toContain("PLATFORM_FILE_INVALID");
    fromVault({ refreshInterval: "hourly" });
    expect(cli(["generate", "--runtime", "k8s"]).err).toContain("PLATFORM_FILE_INVALID");
    fromVault({ key: "shop prod" });
    expect(cli(["generate", "--runtime", "k8s"]).err).toContain("PLATFORM_FILE_INVALID");
  });
});

describe("up with an ExternalSecret", () => {
  it("applies it, waits until it is Ready and the Secret holds every key, then the resources", () => {
    fromVault();
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls));
    expect(r.code, r.err).toBe(0);
    const at = (pattern: string) => calls.findIndex((c) => c.includes(pattern));
    expect(at(`apply --filename ${FILE}`)).toBeGreaterThan(-1);
    expect(at("wait externalsecret/shop-secrets --for=condition=Ready")).toBeGreaterThan(at(`apply --filename ${FILE}`));
    expect(at("apply --filename .generated/k8s/resources.yaml")).toBeGreaterThan(at("wait externalsecret/shop-secrets"));
    expect(calls.some((c) => c.includes("k8s-secret.yaml"))).toBe(false);
  });

  it("looks at the Secret again while the operator has not copied a new property yet", () => {
    fromVault();
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls, { keys: [[KEYS[1]], KEYS] }));
    expect(r.code, r.err).toBe(0);
    expect(calls.filter((c) => c.includes("wait externalsecret/")).length).toBe(2);
  });

  it("refuses, with nothing of the platform applied, on a cluster without the operator", () => {
    fromVault();
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls, { noOperator: true }));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("K8S_EXTERNAL_SECRETS_NOT_INSTALLED");
    expect(r.err).toContain("External Secrets Operator, 0.17 or later");
    expect(calls.some((c) => c.includes("resources.yaml"))).toBe(false);
  });

  it("refuses with the operator's own words when it cannot fill the Secret", () => {
    fromVault();
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls, { notReady: "could not get secret data from provider" }));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("K8S_EXTERNAL_SECRET_NOT_READY");
    expect(r.err).toContain("(could not get secret data from provider)");
    expect(r.err).toContain('SecretStore "vault"');
    expect(r.err).toContain('"shop/prod"');
    expect(calls.some((c) => c.includes("resources.yaml"))).toBe(false);
  });

  it("is not touched by down, which keeps the Secret it owns", () => {
    fromVault();
    const calls: string[] = [];
    expect(cli(["down", ...k8s], fakeKubectl(calls)).code).toBe(0);
    expect(calls.some((c) => /externalsecret|secret/i.test(c.replace("plugbricks", "")))).toBe(false);
  });
});

describe("secrets list and export with an ExternalSecret", () => {
  it("names the properties the key of the vault must hold", () => {
    fromVault({ storeKind: "ClusterSecretStore" });
    const r = cli(["secrets", "list", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('The key "shop/prod" of the ClusterSecretStore "vault" must hold 2 properties');
    for (const k of KEYS) expect(r.out).toContain(k);
    const json = JSON.parse(cli(["secrets", "list", "--runtime", "k8s", "--json"]).out);
    expect(json.externalSecret).toEqual({ store: "vault", storeKind: "ClusterSecretStore", key: "shop/prod" });
  });

  it("exports the ExternalSecret, no value, and a README that applies and waits for it first", () => {
    fromVault();
    const out = join(work, "out");
    const r = cli(["export", out, "--runtime", "k8s", "--with-secrets"]);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(out, "external-secret.yaml"), "utf8")).toContain("kind: ExternalSecret");
    expect(existsSync(join(out, "secret.yaml"))).toBe(false);
    const readme = readFileSync(join(out, "README.md"), "utf8");
    expect(readme).toContain("kubectl apply -f external-secret.yaml");
    expect(readme.indexOf("external-secret.yaml")).toBeLessThan(readme.indexOf("kubectl apply -f resources.yaml"));
    expect(readme).toContain("kubectl wait --namespace demo externalsecret/shop-secrets --for=condition=Ready");
    expect(readme).toContain("the key `shop/prod` of the SecretStore `vault`");
  });
});

describe("doctor with an ExternalSecret", () => {
  const checks = (c: Cluster = {}) => doctor(root, "k8s", { exec: fakeKubectl([], c), nodeVersion: "22.23.5", k8s: { context: "corp" } });
  const check = (id: string, c: Cluster = {}) => checks(c).find((x) => x.id === id);

  it("finds the operator and an ExternalSecret that is Ready", () => {
    fromVault();
    expect(check("external-secret")).toMatchObject({ state: "ok", detail: expect.stringContaining('"shop-secrets" is ready') });
    expect(check("existing-secret")).toMatchObject({ state: "ok" });
  });

  it("says that up creates it, and not that the Secret is missing, before the first up", () => {
    fromVault();
    expect(check("external-secret", { absent: true })).toMatchObject({ state: "ok", detail: expect.stringContaining("up creates") });
    expect(check("existing-secret", { absent: true })).toBeUndefined();
  });

  it("is a problem without the operator, or when the operator cannot fill the Secret", () => {
    fromVault();
    expect(check("external-secret", { noOperator: true })).toMatchObject({
      state: "problem",
      detail: expect.stringContaining("does not serve external-secrets.io/v1"),
    });
    expect(check("external-secret", { notReady: "SecretStore vault is not ready" })).toMatchObject({
      state: "problem",
      detail: expect.stringContaining("SecretStore vault is not ready"),
    });
  });

  it("asks for the rights on externalsecrets, and nothing of the kind without the field", () => {
    fromVault();
    const calls: string[] = [];
    doctor(root, "k8s", { exec: fakeKubectl(calls), nodeVersion: "22.23.5", k8s: { context: "corp" } });
    expect(calls).toContain("kubectl --context corp auth can-i create externalsecrets.external-secrets.io --namespace demo");
    setKubernetes({ secret: "shop-secrets" });
    const without: string[] = [];
    const result = doctor(root, "k8s", { exec: fakeKubectl(without), nodeVersion: "22.23.5", k8s: { context: "corp" } });
    expect(without.some((c) => c.includes("externalsecret") || c.includes("api-versions"))).toBe(false);
    expect(result.find((x) => x.id === "external-secret")).toBeUndefined();
  });
});
