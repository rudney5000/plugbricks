// Environments (D53): environments/<name>.json is an overlay on platform.json, read with --env or PLUGBRICKS_ENV. What the
// overlay may change, what it may not, that the project's files are never written from it, and that what is rendered
// follows it. No Docker and no cluster: what is read and what is rendered.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor, type DoctorDeps } from "../src/doctor.js";
import { activeEnvironment, checkEnvironment, environmentNames, withEnvironment } from "../src/environment.js";
import { confirmPruned, PlugbricksError, readProject, removeBrick, setBrickEnabled } from "../src/platform.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/environments");
const root = join(work, "demo");

function cli(args: string[]) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { random: () => "s3cr3t" },
  });
  return { code, out, err };
}
const environment = (name: string, overlay: unknown) => {
  mkdirSync(join(root, "environments"), { recursive: true });
  writeFileSync(join(root, "environments", `${name}.json`), JSON.stringify(overlay, null, 2) + "\n");
};
const file = (path: string) => readFileSync(join(root, path), "utf8");
const platformJson = () => file("platform.json");
const lockJson = () => file("platform.lock");
const issues = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof PlugbricksError) return e.issues.map((i) => i.code);
    throw e;
  }
  return [];
};

const saved = process.env.PLUGBRICKS_ENV;
beforeEach(() => {
  delete process.env.PLUGBRICKS_ENV;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});
afterEach(() => {
  if (saved === undefined) delete process.env.PLUGBRICKS_ENV;
  else process.env.PLUGBRICKS_ENV = saved;
});

describe("reading an environment", () => {
  it("puts the overlay on platform.json: objects merged field by field, anything else replaced", () => {
    environment("staging", {
      router: { port: 4500 },
      kubernetes: { namespace: "demo-staging" },
      network: { proxy: { http: "http://proxy.corp.example:3128", noProxy: [".corp.example"] } },
    });
    const base = readProject(root);
    expect(base.environment).toBeUndefined();
    expect(base.platform.router?.port).toBe(4000);
    const staging = readProject(root, "staging");
    expect(staging.environment).toBe("staging");
    expect(staging.platform.router?.port).toBe(4500);
    expect(staging.platform.kubernetes?.namespace).toBe("demo-staging");
    expect(staging.platform.network?.proxy?.noProxy).toEqual([".corp.example"]);
    // What the overlay does not name stays: the bricks, the name.
    expect(Object.keys(staging.platform.bricks)).toEqual(Object.keys(base.platform.bricks));
    expect(staging.platform.name).toBe("demo");
    expect(staging.lock).toEqual(base.lock);
  });

  it("lets an overlay switch an installed brick off and move a port, never add or change a brick", () => {
    environment("dev", { bricks: { "orders-api": { enabled: false } } });
    expect(readProject(root, "dev").platform.bricks["orders-api"].enabled).toBe(false);
    expect(readProject(root).platform.bricks["orders-api"].enabled).toBeUndefined();

    environment("bad-field", { name: "other" });
    expect(issues(() => readProject(root, "bad-field"))).toEqual(["ENVIRONMENT_FIELD_NOT_ALLOWED"]);
    environment("bad-source", { bricks: { "orders-api": { source: "bricks/elsewhere" } } });
    expect(issues(() => readProject(root, "bad-source"))).toEqual(["ENVIRONMENT_FIELD_NOT_ALLOWED"]);
    environment("new-brick", { bricks: { stranger: { enabled: false } } });
    expect(issues(() => readProject(root, "new-brick"))).toEqual(["ENVIRONMENT_UNKNOWN_BRICK"]);
  });

  it("validates what comes out as a whole, with the name of the overlay", () => {
    environment("wrong", { router: { port: 80 } });
    let message = "";
    try {
      readProject(root, "wrong");
    } catch (e) {
      message = (e as PlugbricksError).issues.map((i) => i.message + " " + i.path).join("\n");
    }
    expect(message).toContain("environments/wrong.json");
    expect(message).toContain("/router/port");
    // The company network is checked on what comes out too: a proxy with a password is refused.
    environment("secret", { network: { proxy: { http: "http://user:pw@proxy.corp.example:3128" } } });
    const refused = issues(() => readProject(root, "secret"));
    expect(refused).toEqual(["NETWORK_PROXY_CREDENTIALS"]);
  });

  it("names the environments there are when one is not found, and refuses a name that is not one", () => {
    environment("staging", {});
    environment("production", {});
    const missing = cli(["status", "--env", "qa"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('no environment "qa"');
    expect(missing.err).toContain("production, staging");
    expect(cli(["status", "--env", "Not A Name"]).err).toContain("is not a name");
    expect(environmentNames(root)).toEqual(["production", "staging"]);
    expect(checkEnvironment("x", {}, readProject(root).platform)).toEqual([]);
  });

  it("refuses a file that is not a JSON object, or not valid JSON", () => {
    mkdirSync(join(root, "environments"), { recursive: true });
    writeFileSync(join(root, "environments/list.json"), "[1]\n");
    writeFileSync(join(root, "environments/broken.json"), "{ nope\n");
    expect(issues(() => readProject(root, "list"))).toEqual(["ENVIRONMENT_FILE_INVALID"]);
    expect(issues(() => readProject(root, "broken"))).toEqual(["ENVIRONMENT_FILE_INVALID"]);
  });

  it("refuses to write the project from what was read with an environment, and writes only the lock to confirm a prune", () => {
    environment("staging", { router: { port: 4500 } });
    const before = [platformJson(), lockJson()];
    expect(issues(() => withEnvironment("staging", () => setBrickEnabled(root, "orders-api", false)))).toEqual(["ENVIRONMENT_READ_ONLY"]);
    expect(issues(() => withEnvironment("staging", () => removeBrick(root, "orders-api")))).toEqual(["ENVIRONMENT_READ_ONLY"]);
    expect([platformJson(), lockJson()]).toEqual(before);
    // up --prune-volumes confirms what it deleted: the lock changes, platform.json does not.
    const volume = { brick: "gone", service: "db", name: "data" };
    const lock = JSON.parse(lockJson());
    lock.pendingDeletion = [volume];
    writeFileSync(join(root, "platform.lock"), JSON.stringify(lock, null, 2) + "\n");
    const beforePrune = platformJson();
    withEnvironment("staging", () => confirmPruned(root, [volume]));
    expect(platformJson()).toBe(beforePrune);
    expect(JSON.parse(lockJson()).pendingDeletion).toEqual([]);
  });

  it("makes an environment active for the duration of a call only", () => {
    expect(activeEnvironment()).toBeUndefined();
    environment("staging", { router: { port: 4500 } });
    const port = withEnvironment("staging", () => readProject(root).platform.router?.port);
    expect(port).toBe(4500);
    expect(activeEnvironment()).toBeUndefined();
    expect(() =>
      withEnvironment("staging", () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(activeEnvironment()).toBeUndefined();
  });
});

describe("the commands", () => {
  it("renders the platform of the environment, and the same without one", () => {
    environment("staging", { router: { port: 4500 } });
    expect(cli(["generate"]).code).toBe(0);
    const plain = file(".generated/compose/compose.yaml");
    expect(plain).toContain('published: "4000"');
    expect(cli(["generate", "--env", "staging"]).code).toBe(0);
    const staging = file(".generated/compose/compose.yaml");
    expect(staging).toContain('published: "4500"');
    expect(staging).not.toContain('published: "4000"');
    // Without --env again, what platform.json says.
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).toBe(plain);
  });

  it("reads PLUGBRICKS_ENV like --env, and --env wins", () => {
    environment("staging", { router: { port: 4500 } });
    environment("production", { router: { port: 4700 } });
    process.env.PLUGBRICKS_ENV = "staging";
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).toContain('published: "4500"');
    expect(cli(["generate", "--env", "production"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).toContain('published: "4700"');
  });

  it("says which environment status and doctor read", () => {
    environment("staging", { router: { port: 4500 } });
    expect(cli(["status"]).out).toMatch(/^Platform demo: 2 brick\(s\)/);
    const s = cli(["status", "--env", "staging"]);
    expect(s.out).toMatch(/^Platform demo \(environment staging\): 2 brick\(s\)/);
    const json = JSON.parse(cli(["status", "--env", "staging", "--json"]).out);
    expect(json.environment).toBe("staging");
    expect("environment" in JSON.parse(cli(["status", "--json"]).out)).toBe(false);
    const deps: DoctorDeps = { exec: () => ({ status: 0, stdout: "", stderr: "" }) };
    const check = withEnvironment("staging", () => doctor(root, "compose", deps)).find((c) => c.id === "platform");
    expect(check?.detail).toContain("(environment staging)");
  });

  it("refuses --env where a command changes platform.json, and ignores PLUGBRICKS_ENV there", () => {
    environment("staging", {});
    for (const args of [
      ["add", "postgres"],
      ["remove", "postgres"],
      ["enable", "postgres"],
      ["disable", "postgres"],
      ["admin"],
      ["init"],
    ]) {
      const r = cli([...args, "--env", "staging"]);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err, args.join(" ")).toContain("--env only applies to");
    }
    // A variable set for a whole shell must not break the commands that change the platform.
    process.env.PLUGBRICKS_ENV = "staging";
    const before = [platformJson(), lockJson()];
    expect(cli(["disable", "orders-api"]).code).toBe(0);
    expect(cli(["enable", "orders-api"]).code).toBe(0);
    expect([platformJson(), lockJson()]).toEqual(before);
  });

  it("never writes the overlay into platform.json or the lock, whatever it holds", () => {
    environment("staging", { router: { port: 4500 }, kubernetes: { namespace: "demo-staging" } });
    const before = [platformJson(), lockJson()];
    for (const cmd of [["generate"], ["status"], ["export", "--runtime", "k8s"]]) {
      cli([...cmd, "--env", "staging"]);
      expect([platformJson(), lockJson()], cmd.join(" ")).toEqual(before);
    }
    expect(existsSync(join(root, "environments/staging.json"))).toBe(true);
  });

  it("renders Kubernetes in the namespace the environment names", () => {
    environment("staging", { kubernetes: { namespace: "demo-staging" } });
    expect(cli(["generate", "--runtime", "k8s", "--env", "staging"]).code).toBe(0);
    const resources = file(".generated/k8s/resources.yaml");
    expect(resources).toContain("demo-staging");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(file(".generated/k8s/resources.yaml")).not.toContain("demo-staging");
  });

  it("refuses an environment that switches off a brick another one needs, as disable does", () => {
    environment("no-db", { bricks: { postgres: { enabled: false } } });
    const r = cli(["generate", "--env", "no-db"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('provided by "postgres", which is disabled');
    // orders-api alone can go: nothing needs it.
    environment("no-api", { bricks: { "orders-api": { enabled: false } } });
    expect(cli(["generate", "--env", "no-api"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).not.toContain("orders-api-app");
    expect(file(".generated/compose/compose.yaml")).toContain("postgres-db");
  });

  it("applies the company network of one environment only", () => {
    environment("office", { network: { proxy: { https: "http://proxy.corp.example:3128" } } });
    expect(cli(["generate", "--env", "office"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).toContain("HTTPS_PROXY");
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).not.toContain("HTTPS_PROXY");
  });
});
