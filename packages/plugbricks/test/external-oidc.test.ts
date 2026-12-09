// An identity provider of the company's (D55, the oidc capability): bricks.<name>.external.oidc. No Docker and no provider: what is refused,
// what the router and the services are given, what generate says the provider must hold, and what doctor asks. The real thing, a Keycloak that
// the platform does not run and a token through the real router, is e2e-oidc-external.test.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { doctor, type Probe } from "../src/doctor.js";
import { checkExternalOidc, externalOidcOf, identityLines, isExternalSetting, type ExternalOidc } from "../src/external-oidc.js";
import { main } from "../src/cli.js";
import { planProject, platformOidcIssuer } from "../src/plan.js";
import { readProject } from "../src/platform.js";
import type { Exec } from "../src/runtime.js";
import { restrictToCurrentUser } from "../src/secrets.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/external-oidc");
const root = join(work, "demo");
const OIDC: ExternalOidc = {
  issuer: "https://idp.corp.example/realms/corp",
  jwksUrl: "https://idp.corp.example/realms/corp/protocol/openid-connect/certs",
  audience: "plugbricks-router",
  tokenUrl: "https://idp.corp.example/realms/corp/protocol/openid-connect/token",
};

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
type PlatformJson = { bricks: Record<string, Record<string, unknown>> };
const setPlatform = (change: (p: PlatformJson) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8")) as PlatformJson;
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const external = (value: unknown = { oidc: OIDC }) =>
  setPlatform((p) => {
    if (value === undefined) delete p.bricks.keycloak.external;
    else p.bricks.keycloak.external = value;
  });
const file = (path: string) => readFileSync(join(root, path), "utf8");
/** The company's values, as a person writes them in .secrets/secrets.env. */
const give = (lines: Record<string, string>) => {
  mkdirSync(join(root, ".secrets"), { recursive: true, mode: 0o700 });
  // As plugbricks restricts it (a DACL on Windows, where a mode means nothing): the folder is refused otherwise.
  expect(restrictToCurrentUser(join(root, ".secrets")).ok).toBe(true);
  const was = existsSync(join(root, ".secrets/secrets.env")) ? file(".secrets/secrets.env") : "";
  writeFileSync(
    join(root, ".secrets/secrets.env"),
    was +
      Object.entries(lines)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    { mode: 0o600 },
  );
};
const CLIENT = {
  PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_ID: "orders-api-client",
  PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_SECRET: "s3cr3t-of-orders-api",
};

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "keycloak", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  for (const b of ["postgres", "keycloak", "orders-api"]) expect(cli(["add", b]).code, b).toBe(0);
});

describe("bricks.<name>.external.oidc", () => {
  const reasons = (oidc: unknown) =>
    checkExternalOidc({ bricks: { keycloak: { external: { oidc } as never } } }).map((i) =>
      `${i.path.split("/oidc")[1] ?? ""} ${i.params.reason}`.trim(),
    );

  it("takes an issuer, keys, an audience and a token address", () => {
    expect(reasons(OIDC)).toEqual([]);
    expect(checkExternalOidc({ bricks: { keycloak: { external: true }, postgres: {} } })).toEqual([]);
    // The issuer is the name in the tokens: a loopback one is fine, a provider on this machine's. What a container fetches is not.
    expect(reasons({ ...OIDC, issuer: "http://127.0.0.1:8080/realms/corp" })).toEqual([]);
    expect(
      reasons({ ...OIDC, jwksUrl: "http://host.docker.internal:8080/certs", tokenUrl: "http://host.docker.internal:8080/token" }),
    ).toEqual([]);
    expect(isExternalSetting(true)).toBe(true);
    expect(isExternalSetting({ oidc: OIDC })).toBe(true);
    expect(isExternalSetting(false)).toBe(false);
    expect(isExternalSetting(undefined)).toBe(false);
    expect(externalOidcOf(true)).toBeUndefined();
    expect(externalOidcOf({ oidc: OIDC })).toEqual(OIDC);
  });

  it("refuses what is missing, what is not an address, a password in an address, and a loopback address a container would reach", () => {
    expect(reasons({})).toHaveLength(4);
    expect(reasons({ ...OIDC, audience: "" })).toEqual([expect.stringContaining("/audience name the audience")]);
    expect(reasons({ ...OIDC, audience: " x" })).toEqual([expect.stringContaining("no space around it")]);
    expect(reasons({ ...OIDC, jwksUrl: "idp.corp.example/certs" })).toEqual([
      expect.stringContaining("/jwksUrl write it as https://host/path"),
    ]);
    expect(reasons({ ...OIDC, tokenUrl: "ftp://idp/token" })).toEqual([expect.stringContaining("/tokenUrl write it as")]);
    expect(reasons({ ...OIDC, issuer: "https://u:p@idp/realms/corp" })).toEqual([expect.stringContaining("no user and no password")]);
    expect(reasons({ ...OIDC, jwksUrl: "https://idp/certs?token=x" })).toEqual([expect.stringContaining("no query")]);
    expect(reasons({ ...OIDC, jwksUrl: "http://localhost:8080/certs" })).toEqual([expect.stringContaining("is the container itself")]);
    expect(reasons({ ...OIDC, tokenUrl: "http://127.0.0.1/token" })).toEqual([expect.stringContaining("is the container itself")]);
    // The value of an address with a password is never in what is said.
    expect(
      JSON.stringify(checkExternalOidc({ bricks: { keycloak: { external: { oidc: { ...OIDC, issuer: "https://u:hunter2@idp/x" } } } } })),
    ).not.toContain("hunter2");
  });

  it("is refused at once by every command that reads the project", () => {
    external({ oidc: { ...OIDC, jwksUrl: "http://localhost/certs" } });
    const r = cli(["status"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("EXTERNAL_OIDC_INVALID");
    expect(r.err).toContain("bricks.keycloak.external.oidc");
  });
});

describe("a platform whose identity provider is the company's", () => {
  it("asks for the settings of a provider that has none, and for the clients that the company gives", () => {
    external(true);
    const none = cli(["generate"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("EXTERNAL_OIDC_MISSING");
    external();
    const noClient = cli(["generate"]);
    expect(noClient.code).toBe(1);
    expect(noClient.err).toContain("EXTERNAL_SECRETS_MISSING");
    expect(noClient.err).toContain("PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_ID");
    expect(noClient.err).toContain("PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_SECRET");
    // The address of the provider is not asked for as a secret: it is in platform.json.
    expect(noClient.err).not.toContain("OIDC_ISSUER");
    expect(noClient.err).not.toContain("OIDC_JWKS_URL");
  });

  it("refuses settings on a brick that provides no oidc", () => {
    setPlatform((p) => (p.bricks.postgres.external = { oidc: OIDC }));
    const r = cli(["generate"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("EXTERNAL_OIDC_INVALID");
    expect(r.err).toContain('does not provide "oidc"');
  });

  it("runs nothing of the provider, checks tokens of its issuer at its keys, and gives every service the same four addresses", () => {
    external();
    expect(cli(["generate"]).code).toBe(1);
    give(CLIENT);
    const g = cli(["generate"]);
    expect(g.code, g.err).toBe(0);
    const compose = file(".generated/compose/compose.yaml");
    // Nothing of the brick: no service, no provision task, no wait; a consumer needs none.
    expect(compose).not.toContain("keycloak-app");
    expect(compose).not.toContain("provision-oidc");
    // The router checks the company's issuer, at its keys, for its audience.
    const auth = file(".generated/compose/router.yaml");
    expect(auth).toContain(`url: ${OIDC.jwksUrl}\n`);
    expect(auth).toContain(`- ${OIDC.issuer}\n`);
    expect(auth).toContain(`- ${OIDC.audience}\n`);
    expect(auth).toContain("require_authentication: true");
    // The service gets the four addresses as they are, and its client from the company's secrets.
    expect(compose).toContain(`OIDC_ISSUER: ${OIDC.issuer}`);
    expect(compose).toContain(`OIDC_JWKS_URL: ${OIDC.jwksUrl}`);
    expect(compose).toContain(`OIDC_AUDIENCE: ${OIDC.audience}`);
    expect(compose).toContain(`OIDC_TOKEN_URL: ${OIDC.tokenUrl}`);
    expect(compose).toMatch(/OIDC_CLIENT_ID: "?\$\{PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_ID/);
    expect(compose).not.toContain("s3cr3t-of-orders-api");
    // The router does not wait for a service that is not ours, and restarts if the keys cannot be read when it starts.
    expect(compose).not.toMatch(/depends_on:[\s\S]{0,200}keycloak/);
    expect(compose).toContain("restart: unless-stopped");
  });

  it("gives the router the name host.docker.internal for a provider on this machine, and only for that", () => {
    // The consumers of a brick served elsewhere always have it (D55); the router has it for its keys, and only then.
    const gateways = () => file(".generated/compose/compose.yaml").match(/host\.docker\.internal:host-gateway/g)?.length ?? 0;
    external({
      oidc: { ...OIDC, jwksUrl: "http://host.docker.internal:18080/certs", tokenUrl: "http://host.docker.internal:18080/token" },
    });
    give(CLIENT);
    expect(cli(["generate"]).code).toBe(0);
    expect(gateways()).toBe(2);
    external();
    expect(cli(["generate"]).code).toBe(0);
    expect(gateways()).toBe(1);
  });

  it("is the same on Kubernetes: no pod to wait for, no init container, the issuer and keys written in the router's file", () => {
    external();
    give(CLIENT);
    const g = cli(["generate", "--runtime", "k8s"]);
    expect(g.code, g.err).toBe(0);
    const resources = file(".generated/k8s/resources.yaml");
    expect(resources).not.toContain("keycloak-app");
    expect(resources).not.toContain("wait-oidc");
    expect(resources).toContain(OIDC.jwksUrl);
    expect(resources).toContain(OIDC.issuer);
  });

  it("says what the provider must hold, for each service that is its client, and never a secret", () => {
    external();
    give(CLIENT);
    const g = cli(["generate"]);
    expect(g.out).toContain("Your identity provider (bricks.keycloak.external.oidc) must hold");
    expect(g.out).toContain(`issuer ${OIDC.issuer}`);
    expect(g.out).toContain(`the audience "${OIDC.audience}"`);
    expect(g.out).toMatch(/orders-api: a client for orders-api .*the roles orders:read, orders:write/);
    expect(g.out).not.toContain("s3cr3t-of-orders-api");
    const plan = planProject(readProject(root));
    expect(plan.identity).toEqual([{ brick: "orders-api", roles: ["orders:read", "orders:write"], grants: [], scopes: [] }]);
    expect(identityLines("keycloak", OIDC, plan.identity!)[0]).toContain("bricks.keycloak.external.oidc");
  });

  it("lets the admin sign in at the company's issuer, and leaves a platform with the brick as it was", () => {
    expect(platformOidcIssuer(readProject(root))).toEqual({ brick: "keycloak", issuer: "http://127.0.0.1:8080/realms/plugbricks" });
    external();
    expect(platformOidcIssuer(readProject(root))).toEqual({ brick: "keycloak", issuer: OIDC.issuer });
  });

  it("lists the secrets the company gives, apart from those plugbricks generates", () => {
    external();
    const list = cli(["secrets", "list"]);
    expect(list.out).toContain("PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_ID");
    expect(list.out).toContain("PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_SECRET");
    expect(list.out).not.toContain("PB_KEYCLOAK__ADMIN_PASSWORD");
    expect(existsSync(join(root, ".generated/compose/compose.yaml"))).toBe(false);
  });
});

describe("doctor and the company's identity provider", () => {
  const JWKS = JSON.stringify({ keys: [{ kid: "a" }, { kid: "b" }] });
  const discovery = (issuer: string) => JSON.stringify({ issuer });
  const answers =
    (table: Record<string, ReturnType<Probe>>, asked: string[] = []): Probe =>
    (url) => {
      asked.push(url);
      return table[url] ?? { ok: false, error: "ECONNREFUSED" };
    };
  const exec: Exec = (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    return {
      status: 0,
      stderr: "",
      stdout: line.startsWith("docker version") ? "29.8.0 linux\n" : line.startsWith("docker compose version") ? "5.8.0\n" : "[]",
    };
  };
  const identity = (probe: Probe, runtime: "compose" | "k8s" = "compose") =>
    doctor(root, runtime, { exec, probe, portFree: () => true, nodeVersion: "22.12.0", loggedIn: () => true }).filter(
      (c) => c.id === "identity",
    );
  const DISCOVERY = `${OIDC.issuer}/.well-known/openid-configuration`;

  beforeEach(() => {
    external();
    give(CLIENT);
  });

  it("is satisfied by keys it can read and a discovery document that says the issuer platform.json gives", () => {
    const asked: string[] = [];
    const [check] = identity(
      answers(
        { [OIDC.jwksUrl]: { ok: true, status: 200, body: JWKS }, [DISCOVERY]: { ok: true, status: 200, body: discovery(OIDC.issuer) } },
        asked,
      ),
    );
    expect(check).toMatchObject({ state: "ok" });
    expect(check.detail).toContain("2 key(s)");
    expect(asked).toEqual([OIDC.jwksUrl, DISCOVERY]);
  });

  it("is a problem when the keys cannot be read, answer something else or hold no key", () => {
    expect(identity(answers({}))[0]).toMatchObject({ state: "problem", detail: expect.stringContaining("ECONNREFUSED") });
    expect(identity(answers({ [OIDC.jwksUrl]: { ok: true, status: 404, body: "" } }))[0].detail).toContain("HTTP 404");
    expect(identity(answers({ [OIDC.jwksUrl]: { ok: true, status: 200, body: "<html>" } }))[0].detail).toContain("holds no key");
    expect(identity(answers({ [OIDC.jwksUrl]: { ok: true, status: 200, body: "{}" } }))[0].state).toBe("problem");
  });

  it("is a problem when the provider names another issuer than platform.json: every token would be refused", () => {
    const [check] = identity(
      answers({
        [OIDC.jwksUrl]: { ok: true, status: 200, body: JWKS },
        [DISCOVERY]: { ok: true, status: 200, body: discovery("https://idp.corp.example/realms/other") },
      }),
    );
    expect(check.state).toBe("problem");
    expect(check.detail).toContain("realms/other");
    expect(check.detail).toContain("every token would be refused");
  });

  it("is only a warning when the discovery document is out of this machine's reach: the keys are what a container fetches", () => {
    const [check] = identity(answers({ [OIDC.jwksUrl]: { ok: true, status: 200, body: JWKS } }));
    expect(check.state).toBe("warning");
    expect(check.detail).toContain("the issuer was not compared");
  });

  it("tries nothing on Kubernetes, whose names are not this machine's", () => {
    const asked: string[] = [];
    const [check] = identity(answers({}, asked), "k8s");
    expect(check).toMatchObject({ state: "ok", detail: expect.stringContaining("not tried from here") });
    expect(asked).toEqual([]);
  });
});
