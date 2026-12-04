// A Secret that the company creates (D54, platform.json kubernetes.secret): plugbricks generates no value, writes and applies
// no Secret for the platform's secrets, the pods read the company's, `up` refuses to start while that Secret or one of its keys
// is missing, `secrets list` names the keys, and an export holds none of the platform's values. With a fake kubectl: no cluster
// on this machine, the real one runs in CI (e2e-k8s-secrets.test.ts).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import type { Exec, ExecResult } from "../src/runtime.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/existing-secret");
const root = join(work, "demo");
const k8s = ["--runtime", "k8s", "--context", "corp"];
const KEYS = ["PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD", "PB_POSTGRES__SUPERUSER_PASSWORD"];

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
const setPlatform = (change: (p: Record<string, unknown>) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const useSecret = (secret: string | undefined, namespace?: string) =>
  setPlatform((p) => {
    if (secret === undefined && namespace === undefined) delete p.kubernetes;
    else p.kubernetes = { ...(namespace !== undefined ? { namespace } : {}), ...(secret !== undefined ? { secret } : {}) };
  });
const resources = () => readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8");
const exists = (path: string) => existsSync(join(root, path));

/** A kubectl whose `get secret` answers with `keys` (or fails), and that records every call. */
function fakeKubectl(calls: string[], secret: { keys?: string[]; notFound?: boolean; forbidden?: boolean } = { keys: KEYS }): Exec {
  return (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args.includes("get") && args.includes("secret")) {
      if (secret.notFound)
        return { status: 1, stdout: "", stderr: 'Error from server (NotFound): secrets "shop-secrets" not found' } as ExecResult;
      if (secret.forbidden) return { status: 1, stdout: "", stderr: "Error from server (Forbidden): secrets is forbidden" } as ExecResult;
      return { status: 0, stdout: (secret.keys ?? []).join("\n") + "\n", stderr: "" } as ExecResult;
    }
    return { status: 0, stdout: "", stderr: "" } as ExecResult;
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

describe("generate with a Secret of the company's", () => {
  it("makes the pods read it, as named, and writes no Secret and no value", () => {
    useSecret("shop-secrets");
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    const text = resources();
    expect(text).toContain("name: shop-secrets");
    expect(text).not.toContain("plugbricks-secrets");
    expect(text).not.toContain("kind: Secret");
    // Every secret the pods read is a key of that Secret.
    for (const key of KEYS) expect(text).toContain(`key: ${key}`);
    expect(exists(".secrets/k8s-secret.yaml")).toBe(false);
    expect(exists(".secrets/secrets.env")).toBe(false);
    expect(r.out).not.toContain("Created");
  });

  it("uses the name as it is in a namespace that is given, where plugbricks' own names carry the platform's prefix", () => {
    useSecret("shop-secrets", "team-a");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const text = resources();
    expect(text).toContain("name: shop-secrets");
    expect(text).not.toContain("demo-shop-secrets");
    expect(text).toContain("name: demo-postgres-db");
  });

  it("changes nothing for Docker Compose, which still generates its own", () => {
    useSecret("shop-secrets");
    const r = cli(["generate"]);
    expect(r.code, r.err).toBe(0);
    expect(exists(".secrets/secrets.env")).toBe(true);
    expect(r.out).toContain("Created");
  });

  it("removes the file of a platform that generated its own, and goes back to it without the field", () => {
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(exists(".secrets/k8s-secret.yaml")).toBe(true);
    useSecret("shop-secrets");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(exists(".secrets/k8s-secret.yaml")).toBe(false);
    useSecret(undefined);
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(resources()).toContain("name: plugbricks-secrets");
    expect(exists(".secrets/k8s-secret.yaml")).toBe(true);
  });

  it("refuses a name that is not a Secret's", () => {
    useSecret("Shop_Secrets");
    expect(cli(["status"]).err).toContain("PLATFORM_FILE_INVALID");
  });

  it("follows an environment: one Secret in staging, plugbricks' own elsewhere (D53)", () => {
    mkdirSync(join(root, "environments"), { recursive: true });
    writeFileSync(join(root, "environments/staging.json"), JSON.stringify({ kubernetes: { secret: "shop-staging-secrets" } }));
    expect(cli(["generate", "--runtime", "k8s", "--env", "staging"]).code).toBe(0);
    expect(resources()).toContain("name: shop-staging-secrets");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(resources()).toContain("name: plugbricks-secrets");
  });
});

describe("up with a Secret of the company's", () => {
  it("applies the resources once the Secret holds every key, and applies no Secret of its own", () => {
    useSecret("shop-secrets");
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls));
    expect(r.code, r.err).toBe(0);
    const applied = calls.filter((c) => c.includes(" apply "));
    expect(applied.some((c) => c.includes("resources.yaml"))).toBe(true);
    expect(applied.some((c) => c.includes("k8s-secret.yaml"))).toBe(false);
    // The Secret was looked at before the resources were applied, and only for the names of its keys.
    const look = calls.findIndex((c) => c.includes("get secret shop-secrets"));
    expect(look).toBeGreaterThan(-1);
    expect(look).toBeLessThan(calls.findIndex((c) => c.includes("resources.yaml")));
    expect(calls[look]).toContain("--namespace demo");
    expect(calls[look]).toContain("go-template=");
    expect(calls[look]).not.toContain("jsonpath");
  });

  it("refuses, and applies nothing, while the Secret does not exist", () => {
    useSecret("shop-secrets");
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls, { notFound: true }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("K8S_SECRET_NOT_FOUND");
    expect(r.err).toContain('"shop-secrets"');
    expect(r.err).toContain("plugbricks secrets list --runtime k8s");
    expect(calls.some((c) => c.includes("resources.yaml"))).toBe(false);
  });

  it("refuses, and names the keys, while the Secret lacks some", () => {
    useSecret("shop-secrets");
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls, { keys: ["PB_POSTGRES__SUPERUSER_PASSWORD"] }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("K8S_SECRET_KEYS_MISSING");
    expect(r.err).toContain("lacks 1 key(s): PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD");
    expect(r.err).not.toContain("PB_POSTGRES__SUPERUSER_PASSWORD");
    expect(calls.some((c) => c.includes("resources.yaml"))).toBe(false);
  });

  it("does not take a refusal of the cluster for a missing Secret", () => {
    useSecret("shop-secrets");
    const r = cli(["up", ...k8s], fakeKubectl([], { forbidden: true }));
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("K8S_SECRET_NOT_FOUND");
    expect(r.err).toContain("Forbidden");
  });

  it("asks nothing of the cluster about secrets without the field", () => {
    const calls: string[] = [];
    expect(cli(["up", ...k8s], fakeKubectl(calls)).code).toBe(0);
    expect(calls.some((c) => c.includes("get secret"))).toBe(false);
    expect(calls.some((c) => c.includes("k8s-secret.yaml"))).toBe(true);
  });
});

describe("secrets list", () => {
  it("names the keys the company's Secret must hold, and what each is", () => {
    useSecret("shop-secrets", "team-a");
    const r = cli(["secrets", "list", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('The Secret "shop-secrets" in the namespace team-a must hold 2 key(s)');
    expect(r.out).toMatch(/PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD\s+postgres\/orders-api\/consumer_password/);
    expect(r.out).toMatch(/PB_POSTGRES__SUPERUSER_PASSWORD\s+postgres\/superuser_password/);
    const json = JSON.parse(cli(["secrets", "list", "--runtime", "k8s", "--json"]).out);
    expect(json.source).toBe("existing-secret");
    expect(json.secret).toEqual({ name: "shop-secrets", namespace: "team-a" });
    expect(json.secrets.map((s: { name: string }) => s.name)).toEqual(KEYS);
  });

  it("says that plugbricks generates them otherwise, on Compose and on Kubernetes alike, and writes nothing", () => {
    useSecret("shop-secrets");
    const compose = cli(["secrets", "list"]);
    expect(compose.out).toContain("generated by plugbricks into .secrets/secrets.env");
    useSecret(undefined);
    expect(cli(["secrets", "list", "--runtime", "k8s"]).out).toContain("generated by plugbricks into .secrets/secrets.env");
    expect(exists(".secrets")).toBe(false);
  });

  it("is a command with one subcommand", () => {
    expect(cli(["secrets"]).code).toBe(2);
    expect(cli(["secrets", "rotate"]).code).toBe(2);
    expect(cli(["secrets", "list", "extra"]).code).toBe(2);
    expect(cli(["generate", "--json"]).err).toContain("--json only applies to");
  });
});

describe("export with a Secret of the company's", () => {
  it("holds no Secret of the platform, even with --with-secrets, and says which Secret to create", () => {
    useSecret("shop-secrets");
    for (const [i, extra] of [[], ["--with-secrets"]].entries()) {
      const out = join(work, `export-${i}`);
      const r = cli(["export", out, "--runtime", "k8s", ...extra]);
      expect(r.code, r.err).toBe(0);
      expect(existsSync(join(out, "secret.yaml"))).toBe(false);
      expect(existsSync(join(out, "secret.example.yaml"))).toBe(false);
      expect(r.out).not.toContain("secret value");
      const readme = readFileSync(join(out, "README.md"), "utf8");
      expect(readme).toContain("`shop-secrets`");
      expect(readme).toContain("which you create before applying");
      for (const key of KEYS) expect(readme).toContain(`\`${key}\``);
      expect(readFileSync(join(out, "resources.yaml"), "utf8")).toContain("name: shop-secrets");
    }
    expect(exists(".secrets/secrets.env")).toBe(false);
  });
});

describe("doctor with a Secret of the company's", () => {
  /** The fake kubectl above, plus what doctor asks first: the context, the cluster and the rights. */
  const cluster = (secret?: Parameters<typeof fakeKubectl>[1]): Exec => {
    const base = fakeKubectl([], secret);
    return (cmd, args, o) => {
      if (args.includes("get-contexts")) return { status: 0, stdout: "corp\n", stderr: "" } as ExecResult;
      if (args.includes("can-i")) return { status: 0, stdout: "yes\n", stderr: "" } as ExecResult;
      return base(cmd, args, o);
    };
  };
  const check = (secret?: Parameters<typeof fakeKubectl>[1]) =>
    doctor(root, "k8s", { exec: cluster(secret), nodeVersion: "22.23.5", k8s: { context: "corp" } }).find(
      (c) => c.id === "existing-secret",
    );

  it("finds the Secret with every key the pods read, as up will", () => {
    useSecret("shop-secrets");
    expect(check()).toMatchObject({ state: "ok", detail: expect.stringContaining('"shop-secrets" in demo holds the 2 key(s)') });
  });

  it("says that it is missing, or which keys it lacks, before up refuses", () => {
    useSecret("shop-secrets");
    expect(check({ notFound: true })).toMatchObject({ state: "problem", fix: expect.stringContaining("secrets list") });
    const short = check({ keys: [KEYS[1]] });
    expect(short).toMatchObject({ state: "problem" });
    expect(short?.detail).toContain(KEYS[0]);
    expect(short?.detail).not.toContain(KEYS[1]);
  });

  it("warns when the Secret cannot be read, and says nothing without one", () => {
    useSecret("shop-secrets");
    expect(check({ forbidden: true })).toMatchObject({ state: "warning", detail: expect.stringContaining("Forbidden") });
    useSecret(undefined);
    expect(check()).toBeUndefined();
  });
});
