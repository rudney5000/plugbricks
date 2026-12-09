// An identity provider that the platform does not run (D55, oidc): a Keycloak and its PostgreSQL started by hand, outside the platform, with the
// clients that the brick's own provision script makes (what a company's administrator does in its own console), and a platform whose
// `keycloak` brick is `external` and says where its tokens come from. What the unit tests cannot say: that the REAL router checks the tokens of
// that issuer at that address, that the real orders API reads the role under the client the company made (a client id that is not the brick's
// name), that nothing of the brick runs, and that doctor finds the provider answering and naming the issuer platform.json gives.
//
// The provider is published on the address of Docker's bridge (as e2e-compose-created's PostgreSQL is), the one address that this machine and a
// container both reach on a Linux engine.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exampleImage } from "./helpers/images.js";
import { cli as run, containersOf, pkg, project as makeProject, ready, removeProjectsAfterAll, why } from "./helpers/compose-e2e.js";

const bridge = spawnSync("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], {
  encoding: "utf8",
});
const gateway = bridge.status === 0 ? bridge.stdout.trim() : "";
const can = ready && /^\d+(\.\d+){3}$/.test(gateway);
const missing = can ? "" : " (skipped: needs a Linux Docker engine with a bridge network)";

const name = "pbtest-idp-ext";
const idp = `pbtest-idp-${process.pid}`;
const net = `${idp}-net`;
const ADMIN_PASSWORD = "idp-admin-password-of-the-company";
const REALM = "plugbricks";
const CLIENT = "corp-orders-api";
let idpPort = 0;
let routerPort = 0;
let webPort = 0;
let work = "";
const issuer = () => `http://${gateway}:${idpPort}/realms/${REALM}`;

const docker = (args: string[], timeout = 300_000) => {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

removeProjectsAfterAll();

/** The brick's own provision script, run as the company's administrator would run theirs: it makes the client, its roles and its grants. */
function provision(clientId: string, secret: string, extra: Record<string, string> = {}) {
  const env = {
    KEYCLOAK_URL: `http://${idp}-kc:8080`,
    REALM,
    ADMIN_PASSWORD,
    CLIENT_ID: clientId,
    CLIENT_SECRET: secret,
    AUDIENCE: "plugbricks-router",
    ...extra,
  };
  const r = docker([
    "run",
    "--rm",
    "--network",
    net,
    "--entrypoint",
    "/bin/bash",
    "-v",
    `${join(pkg, "examples/keycloak/provision")}:/provision:ro`,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    exampleImage("keycloak"),
    "/provision/create-client.sh",
  ]);
  expect(r.status, `${clientId}: ${r.err}\n${r.out}`).toBe(0);
}

const secretsOf = () => readFileSync(join(work, ".secrets/secrets.env"), "utf8");

beforeAll(async () => {
  if (!can) return;
  for (const api of ["keycloak", "orders-api"]) {
    const build = docker(["build", "--quiet", "--tag", exampleImage(api), join(pkg, "../../apis", api)]);
    expect(build.status, build.err).toBe(0);
  }
  idpPort = await freePort();
  routerPort = await freePort();
  webPort = await freePort();
  docker(["rm", "-f", `${idp}-kc`, `${idp}-db`], 60_000);
  docker(["network", "rm", net], 60_000);
  expect(docker(["network", "create", net]).status).toBe(0);
  const db = docker([
    "run",
    "-d",
    "--name",
    `${idp}-db`,
    "--network",
    net,
    "-e",
    "POSTGRES_USER=keycloak",
    "-e",
    "POSTGRES_PASSWORD=dbpw",
    "-e",
    "POSTGRES_DB=keycloak",
    "postgres:16.4-alpine",
  ]);
  expect(db.status, db.err).toBe(0);
  for (let i = 0; i < 60 && docker(["exec", `${idp}-db`, "pg_isready", "-U", "keycloak"]).status !== 0; i++)
    await new Promise((r) => setTimeout(r, 1000));
  const kc = docker([
    "run",
    "-d",
    "--name",
    `${idp}-kc`,
    "--network",
    net,
    "-p",
    `${gateway}:${idpPort}:8080`,
    "-e",
    `KC_HOSTNAME=http://${gateway}:${idpPort}`,
    "-e",
    "KC_HTTP_ENABLED=true",
    "-e",
    "KC_BOOTSTRAP_ADMIN_USERNAME=admin",
    "-e",
    `KC_BOOTSTRAP_ADMIN_PASSWORD=${ADMIN_PASSWORD}`,
    "-e",
    `DATABASE_URL=postgres://keycloak:dbpw@${idp}-db:5432/keycloak`,
    exampleImage("keycloak"),
  ]);
  expect(kc.status, kc.err).toBe(0);
  let up = false;
  for (let i = 0; i < 180 && !up; i++) {
    up = await fetch(`${issuer()}/.well-known/openid-configuration`).then(
      (r) => r.status === 200,
      () => false,
    );
    if (!up) await new Promise((r) => setTimeout(r, 1000));
  }
  expect(up, docker(["logs", "--tail", "30", `${idp}-kc`]).out).toBe(true);

  // The company's clients: the API's own (a name that is not the brick's), a reader of it and a writer of it.
  provision(CLIENT, "secret-of-the-api", { ROLES: "orders:read orders:write" });
  provision("corp-reader", "secret-of-the-reader", { GRANTS: `${CLIENT}/orders:read` });
  provision("corp-writer", "secret-of-the-writer", { GRANTS: `${CLIENT}/orders:read ${CLIENT}/orders:write` });

  // The platform: the keycloak brick installed, and external.
  work = makeProject(name, []);
  for (const b of ["keycloak", "orders-api"]) cpSync(join(pkg, "examples", b), join(work, b), { recursive: true });
  for (const args of [
    ["init", "--name", name],
    ["add", "postgres"],
    ["add", "keycloak"],
    ["add", "orders-api"],
  ]) {
    const r = run(work, args);
    expect(r.code, `${args.join(" ")}\n${r.out}\n${r.err}`).toBe(0);
  }
  const file = join(work, "platform.json");
  const platform = JSON.parse(readFileSync(file, "utf8"));
  platform.router = { port: routerPort };
  platform.bricks.keycloak.webPort = webPort;
  platform.bricks.keycloak.external = {
    oidc: {
      issuer: issuer(),
      jwksUrl: `http://${gateway}:${idpPort}/realms/${REALM}/protocol/openid-connect/certs`,
      audience: "plugbricks-router",
      tokenUrl: `http://${gateway}:${idpPort}/realms/${REALM}/protocol/openid-connect/token`,
    },
  };
  writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
  // The company gives the API its client, as it does any other secret.
  mkdirSync(join(work, ".secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(work, ".secrets"), 0o700);
  writeFileSync(
    join(work, ".secrets/secrets.env"),
    `PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_ID=${CLIENT}\nPB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_SECRET=secret-of-the-api\n`,
    { mode: 0o600 },
  );
  const up2 = run(work, ["up"]);
  expect(up2.code, `${up2.out}\n${up2.err}`).toBe(0);
}, 1_200_000);

afterAll(() => {
  if (!can) return;
  docker(["rm", "-f", `${idp}-kc`, `${idp}-db`], 60_000);
  docker(["network", "rm", net], 60_000);
}, 180_000);

const tokenFor = async (client: string, secret: string) => {
  const r = await fetch(`${issuer()}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: client, client_secret: secret }),
  });
  expect(r.status, `token of ${client}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
};
const graphql = async (query: string, token?: string) => {
  const r = await fetch(`http://127.0.0.1:${routerPort}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ query }),
  });
  return { status: r.status, text: await r.text() };
};

describe("an identity provider that the platform does not run (D55)", () => {
  it.skipIf(!can)(
    `starts nothing of the brick, and the services get the company's addresses and their own client${missing}${why}`,
    () => {
      const running = containersOf(name, "--format", "{{.Names}}");
      expect(running).toContain("orders-api-app");
      expect(running).toContain("router");
      expect(running).not.toContain("keycloak");
      expect(running).not.toMatch(/provision-oidc/);
      const env = docker(["compose", "--project-name", name, "exec", "-T", "orders-api-app", "env"]).out;
      expect(env).toContain(`OIDC_ISSUER=${issuer()}`);
      expect(env).toContain(`OIDC_JWKS_URL=http://${gateway}:${idpPort}/realms/${REALM}/protocol/openid-connect/certs`);
      expect(env).toContain("OIDC_AUDIENCE=plugbricks-router");
      expect(env).toContain(`OIDC_CLIENT_ID=${CLIENT}`);
    },
    60_000,
  );

  it.skipIf(!can)(
    `puts the router behind the company's tokens: none and another realm's are 401, a reader reads, a writer writes${missing}${why}`,
    async () => {
      expect((await graphql("{ orders(limit: 1) { id } }")).status).toBe(401);
      expect((await graphql("mutation { createOrder(total: 1) { id } }")).status).toBe(401);
      // A real token of the same provider, from another realm: another issuer, and no audience for the router.
      const master = await fetch(`http://${gateway}:${idpPort}/realms/master/protocol/openid-connect/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: "admin", password: ADMIN_PASSWORD }),
      });
      expect(master.status).toBe(200);
      expect((await graphql("{ orders(limit: 1) { id } }", ((await master.json()) as { access_token: string }).access_token)).status).toBe(
        401,
      );

      // The roles are on the client the company made, under its own name: the API reads them there (OIDC_CLIENT_ID), not under "orders-api".
      const reader = await tokenFor("corp-reader", "secret-of-the-reader");
      expect(JSON.parse(Buffer.from(reader.split(".")[1], "base64url").toString()).resource_access[CLIENT].roles).toEqual(["orders:read"]);
      expect((await graphql("{ orders(limit: 1) { id } }", reader)).status).toBe(200);
      const refused = await graphql("mutation { createOrder(total: 1) { id } }", reader);
      expect(refused.text).toMatch(/FORBIDDEN|forbidden/);
      expect(refused.text).not.toContain('"id"');

      const writer = await tokenFor("corp-writer", "secret-of-the-writer");
      const created = await graphql("mutation { createOrder(total: 42.5) { id createdBy } }", writer);
      expect(created.status).toBe(200);
      expect(JSON.parse(created.text).data.createOrder).toMatchObject({ createdBy: "service-account-corp-writer" });
    },
    120_000,
  );

  it.skipIf(!can)(
    `is read by doctor: the provider answers, and says the issuer platform.json gives${missing}${why}`,
    () => {
      const r = run(work, ["doctor"]);
      expect(r.out).toMatch(
        new RegExp(`ok\\s+keycloak: the provider answers, says the issuer platform.json gives, and \\d+ key\\(s\\) are readable`),
      );
      // With another issuer in platform.json: the one thing that refuses every token, said before anything runs.
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      const was = platform.bricks.keycloak.external.oidc.issuer;
      platform.bricks.keycloak.external.oidc.issuer = `${was}/`;
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      try {
        const wrong = run(work, ["doctor"]);
        expect(wrong.out).toMatch(
          /problem\s+keycloak: the provider says its issuer is .*realms\/plugbricks, and platform.json says .*realms\/plugbricks\/: every token would be refused/,
        );
      } finally {
        platform.bricks.keycloak.external.oidc.issuer = was;
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      }
      expect(secretsOf()).toContain("PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_SECRET");
      expect(r.out).not.toContain("secret-of-the-api");
    },
    120_000,
  );

  it.skipIf(!can)(
    `says what the provider must hold, from the plan: the API's client and its roles${missing}${why}`,
    () => {
      const g = run(work, ["generate"]);
      expect(g.code, g.err).toBe(0);
      expect(g.out).toContain(`issuer ${issuer()}`);
      expect(g.out).toMatch(/orders-api: a client for orders-api .*the roles orders:read, orders:write/);
      expect(g.out).not.toContain("secret-of-the-api");
      rmSync(join(work, ".generated/compose/unused"), { force: true });
    },
    60_000,
  );
});
