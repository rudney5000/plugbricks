// A capability served by a system of the company's (D55, platform.json bricks.<name>.external): the brick runs nothing here,
// nothing is created on that system, and each brick that requires its capability is given every variable it would receive as a
// secret that the company provides. No Docker and no cluster: what is rendered and what is refused; the real cluster is
// e2e-k8s-secrets.test.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import type { Exec, ExecResult } from "../src/runtime.js";
import { schemaIssues, statusRuntimeSchema } from "../src/schemas.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/external-provider");
const root = join(work, "demo");
const GIVEN = "PB_POSTGRES__ORDERS_API__DATABASE_URL";
const URL_VALUE = "postgres://orders:s3cret@db.corp.example:5432/orders?sslmode=require";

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
type PlatformJson = { bricks: Record<string, Record<string, unknown>>; kubernetes?: unknown };
const setPlatform = (change: (p: PlatformJson) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8")) as PlatformJson;
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const external = (brick: string, value: boolean | undefined = true) =>
  setPlatform((p) => {
    if (value === undefined) delete p.bricks[brick].external;
    else p.bricks[brick].external = value;
  });
const file = (path: string) => readFileSync(join(root, path), "utf8");
const exists = (path: string) => existsSync(join(root, path));
const compose = () => file(".generated/compose/compose.yaml");
const resources = () => file(".generated/k8s/resources.yaml");
/** Gives the company's value, the way a person does: a line in .secrets/secrets.env, which a first generate created. */
const give = (name = GIVEN, value = URL_VALUE) =>
  writeFileSync(join(root, ".secrets/secrets.env"), file(".secrets/secrets.env") + `${name}=${value}\n`);

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("generate with a provider served elsewhere", () => {
  it("asks for the value, by name, and writes nothing to run until it has it", () => {
    external("postgres");
    const r = cli(["generate"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("EXTERNAL_SECRETS_MISSING");
    expect(r.err).toContain(GIVEN);
    expect(r.err).toContain(".secrets/secrets.env");
    // Nothing is generated for it: the file holds no line of that name.
    expect(file(".secrets/secrets.env")).not.toContain(GIVEN);
    expect(exists(".generated/compose/compose.yaml")).toBe(false);
  });

  it("renders no service, volume or task for the brick, and gives the consumer what the company gave, whole", () => {
    external("postgres");
    expect(cli(["generate"]).code).toBe(1);
    give();
    const r = cli(["generate"]);
    expect(r.code, r.err).toBe(0);
    const text = compose();
    expect(text).not.toContain("postgres-db");
    expect(text).not.toContain("provision");
    expect(text).not.toContain("pg_isready");
    expect(text).toContain("orders-api-app:");
    // The consumer reads the variable it always read, from the company's value.
    expect(text).toMatch(new RegExp(`DATABASE_URL: "?\\$\\{${GIVEN}`));
    // The superuser's password, which only the brick's own server used, is not generated any more.
    expect(file(".secrets/secrets.env")).not.toContain("PB_POSTGRES__SUPERUSER_PASSWORD");
    expect(file(".secrets/secrets.env")).toContain(`${GIVEN}=${URL_VALUE}`);
  });

  it("keeps a value that holds a postgres:// address, and refuses one that an env file would read as something else", () => {
    external("postgres");
    cli(["generate"]);
    give(GIVEN, "postgres://orders:pa$$word@db.corp.example/orders");
    const r = cli(["generate"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("SECRETS_FILE_INVALID");
    expect(r.err).not.toContain("pa$$word");
  });

  it("renders Kubernetes with the value in the Secret, and with none of it when the company's Secret holds it (D54)", () => {
    external("postgres");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(1);
    give();
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const text = resources();
    expect(text).not.toContain("name: postgres-db");
    expect(text).not.toContain("kind: PersistentVolumeClaim");
    expect(text).not.toContain("provision");
    expect(text).toContain(`key: ${GIVEN}`);
    expect(file(".secrets/k8s-secret.yaml")).toContain(URL_VALUE);

    setPlatform((p) => (p.kubernetes = { secret: "shop-secrets" }));
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(exists(".secrets/k8s-secret.yaml")).toBe(false);
    expect(resources()).toContain("name: shop-secrets");
  });

  it("changes nothing for a platform that is not external, and the consumer waits for its provider as before", () => {
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).toContain("postgres-db:");
    expect(compose()).toContain("provision");
    external("postgres", false);
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).toContain("postgres-db:");
  });

  it("is chosen by environment: a container in development, the company's system in production (D53)", () => {
    mkdirSync(join(root, "environments"), { recursive: true });
    writeFileSync(join(root, "environments/production.json"), JSON.stringify({ bricks: { postgres: { external: true } } }));
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).toContain("postgres-db:");
    const production = cli(["generate", "--env", "production"]);
    expect(production.code).toBe(1);
    expect(production.err).toContain(GIVEN);
    give();
    expect(cli(["generate", "--env", "production"]).code).toBe(0);
    expect(compose()).not.toContain("postgres-db");
    // The overlay never reaches platform.json.
    expect(JSON.parse(file("platform.json")).bricks.postgres.external).toBeUndefined();
  });
});

describe("what is refused", () => {
  it("a brick that serves a subgraph or pages, or provides no capability", () => {
    external("orders-api");
    const r = cli(["generate"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("EXTERNAL_NOT_SUPPORTED");
    expect(r.err).toContain('"orders-api"');
  });

  it("is not an issue for a brick that is switched off", () => {
    external("orders-api");
    expect(cli(["disable", "orders-api"]).code).toBe(0);
    expect(cli(["generate"]).code).toBe(0);
  });

  it("a value that is not a boolean", () => {
    setPlatform((p) => (p.bricks.postgres.external = "yes"));
    expect(cli(["status"]).err).toContain("PLATFORM_FILE_INVALID");
  });
});

describe("what says it", () => {
  it("secrets list gives the values the company must give apart from those plugbricks generates", () => {
    external("postgres");
    const r = cli(["secrets", "list"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("no secret generated by plugbricks");
    expect(r.out).toContain("1 secret(s) given by you");
    expect(r.out).toContain(`${GIVEN}  postgres/orders-api/DATABASE_URL`);
    const json = JSON.parse(cli(["secrets", "list", "--json"]).out);
    expect(json.secrets).toEqual([{ name: GIVEN, what: "postgres/orders-api/DATABASE_URL", given: true }]);
    const k8s = cli(["secrets", "list", "--runtime", "k8s"]);
    expect(k8s.out).toContain("given by you");
  });

  it("status says that nothing of the brick runs here", () => {
    external("postgres");
    expect(cli(["status"]).out).toContain("served by a system of your own, nothing runs here");
    expect(JSON.parse(cli(["status", "--json"]).out).bricks.find((b: { name: string }) => b.name === "postgres").servedElsewhere).toBe(
      true,
    );
  });

  it("status --runtime reports the brick as served elsewhere, with no service, and never as degraded", () => {
    external("postgres");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(1);
    give();
    // A cluster that runs the API and the router, ready: nothing of postgres, and nothing missing for it.
    const ready = (name: string) => ({
      kind: "Deployment",
      metadata: { name, labels: { "plugbricks/service": name } },
      spec: { replicas: 1 },
      status: { replicas: 1, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1 },
    });
    const exec: Exec = (cmd, args) =>
      ({
        status: 0,
        stdout: args.includes("get") ? JSON.stringify({ items: [ready("orders-api-app"), ready("router")] }) : "",
        stderr: "",
      }) as ExecResult;
    const run = (args: string[]) => {
      let out = "";
      const code = main(args, { cwd: root, stdout: (s) => (out += s + "\n"), stderr: () => {}, runtime: { exec } });
      return { code, out };
    };
    const json = run(["status", "--runtime", "k8s", "--context", "corp", "--json"]);
    const live = JSON.parse(json.out);
    expect(live.bricks.find((b: { name: string }) => b.name === "postgres")).toEqual({
      name: "postgres",
      enabled: true,
      tags: expect.any(Array),
      services: [],
      servedElsewhere: true,
    });
    expect(schemaIssues(statusRuntimeSchema.validate, live, "#")).toEqual([]);
    expect(run(["status", "--runtime", "k8s", "--context", "corp"]).out).toMatch(/postgres +- +yes +no .*served by a system of your own/);
  });

  it("doctor neither counts its images nor asks a docker login for its registry", () => {
    setPlatform((p) => {
      (p as Record<string, unknown>).registries = { "docker.io": { secret: "hub" } };
    });
    external("postgres");
    const inspected: string[] = [];
    const exec: Exec = (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      if (line.includes("image inspect")) inspected.push(args[args.length - 1]);
      return {
        status: 0,
        stdout: line.includes("docker version") ? "29.8.0 linux\n" : line.includes("compose version") ? "5.8.0\n" : "",
        stderr: "",
      } as ExecResult;
    };
    const checks = doctor(root, "compose", { exec, nodeVersion: "22.23.5", portFree: () => true, loggedIn: () => false });
    expect(inspected.some((i) => i.includes("postgres"))).toBe(false);
    // postgres:16.4-alpine is the only Docker Hub image; served elsewhere, nothing is pulled from there.
    expect(checks.find((c) => c.id === "registries")).toBeUndefined();
  });
});

describe("the company's server, as the platform reaches it", () => {
  const exec: Exec = (cmd, args) =>
    ({
      status: 0,
      stdout: args.includes("inspect") && args.includes("bridge") ? "172.18.0.1\n" : "",
      stderr: "",
    }) as ExecResult;
  /** doctor's check of the addresses, with a fake TCP connection that records what it is asked. */
  const check = (answer: (host: string, port: number) => string, runtime: "compose" | "k8s" = "compose") => {
    const asked: string[] = [];
    const c = doctor(root, runtime, {
      exec,
      nodeVersion: "22.23.5",
      portFree: () => true,
      loggedIn: () => true,
      k8s: { context: "corp" },
      reach: (host, port) => {
        asked.push(`${host}:${port}`);
        const code = answer(host, port);
        return code === "ok" ? { ok: true } : { ok: false, code };
      },
    }).find((x) => x.id === "external-server");
    return { check: c, asked };
  };
  const setUp = (value: string) => {
    external("postgres");
    expect(cli(["generate"]).code).toBe(1);
    give(GIVEN, value);
  };

  it("gives a consumer of a system served elsewhere host.docker.internal on Compose, and nobody else", () => {
    setUp(URL_VALUE);
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).toMatch(/ {2}orders-api-app:\n(.*\n)*? {4}extra_hosts:\n {6}- host.docker.internal:host-gateway\n/);
    expect(compose().match(/host-gateway/g)).toHaveLength(1);
    external("postgres", false);
    expect(cli(["generate"]).code).toBe(0);
    expect(compose()).not.toContain("host-gateway");
  });

  it("finds the server answering, by its host and port only: never the user or the password", () => {
    setUp(URL_VALUE);
    const { check: c, asked } = check(() => "ok");
    expect(asked).toEqual(["db.corp.example:5432"]);
    expect(c).toMatchObject({ state: "ok", detail: expect.stringContaining(`db.corp.example:5432 (${GIVEN})`) });
    expect(JSON.stringify(c)).not.toContain("s3cret");
    expect(JSON.stringify(c)).not.toContain("orders:");
  });

  it("asks this machine's side of host.docker.internal, the gateway of Docker's bridge on Linux", () => {
    setUp("postgres://orders:pw@host.docker.internal/orders");
    const { asked } = check(() => "ok");
    expect(asked).toEqual([process.platform === "linux" ? "172.18.0.1:5432" : "127.0.0.1:5432"]);
  });

  it("is a problem when it does not answer or names the container itself, a warning for a name this machine does not know", () => {
    setUp(URL_VALUE);
    expect(check(() => "ECONNREFUSED").check).toMatchObject({
      state: "problem",
      detail: expect.stringContaining("does not answer from this machine (ECONNREFUSED)"),
      fix: expect.stringContaining(".secrets/secrets.env"),
    });
    expect(check(() => "ENOTFOUND").check).toMatchObject({ state: "warning" });
    rmSync(join(root, ".secrets/secrets.env"));
    setUp("postgres://orders:pw@localhost:5432/orders");
    const loop = check(() => "ok");
    expect(loop.asked).toEqual([]);
    expect(loop.check).toMatchObject({ state: "problem", detail: expect.stringContaining("host.docker.internal") });
  });

  it("names a value not given yet, and on Kubernetes tries nothing from here and reads nothing of the company's Secret", () => {
    external("postgres");
    expect(check(() => "ok").check).toMatchObject({ state: "problem", detail: expect.stringContaining(GIVEN) });
    expect(cli(["generate"]).code).toBe(1);
    give();
    const k8s = check(() => "ok", "k8s");
    expect(k8s.asked).toEqual([]);
    expect(k8s.check).toMatchObject({ state: "ok", detail: expect.stringContaining("not tried from here") });
    setPlatform((p) => (p.kubernetes = { secret: "company-secrets" }));
    expect(check(() => "ok", "k8s").check).toBeUndefined();
  });
});
