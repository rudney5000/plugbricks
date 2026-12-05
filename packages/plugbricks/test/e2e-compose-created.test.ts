import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { get, through, until } from "./helpers/graphql.js";
import { shape } from "./helpers/created-service.js";
import { AUDIENCE, cases, claims, getQuery, ISSUER, makeKeys, post, startLab, startService, untilHealthy } from "./helpers/token-lab.js";
import {
  cli,
  containersOf,
  project,
  ready,
  removeProjectsAfterAll,
  routerPort,
  routerReady,
  why,
  workRoot,
} from "./helpers/compose-e2e.js";

// Runs the Compose driver against the real Docker, third part (what `create` writes: bricks, tokens, roles, rules per
// field; a subgraph that runs elsewhere). See e2e-compose-core.test.ts for why the Docker tests are in three files.

removeProjectsAfterAll();

describe("bricks written by create", () => {
  const name = "pbtest-create";
  const routerAt = 14107;
  const pageAt = 14108;

  it.skipIf(!ready)(
    `builds the images of the created bricks, serves them through the router, and takes a new field with dev${why}`,
    async () => {
      const work = project(name, []);
      expect(cli(work, ["init", "--name", name]).code).toBe(0);
      const builds: string[] = [];
      for (const args of [
        ["inventory", "--kind", "api"],
        ["stock", "--kind", "api", "--lang", "python"],
        // A name whose Go method and type names differ (XIDItems, XIdItem): the template must follow gqlgen.
        ["x-id", "--kind", "api", "--lang", "go"],
        ["shop", "--kind", "web"],
      ]) {
        const r = cli(work, ["create", ...args]);
        expect(r.code, r.err).toBe(0);
        builds.push(/^ {2}(docker build .*)$/m.exec(r.out)![1]);
      }
      // The command create prints, run as it is from the project folder.
      for (const line of builds) {
        const [cmd, ...args] = line.split(" ");
        const b = spawnSync(cmd, args, { cwd: work, encoding: "utf8" });
        expect(b.status, `${line}\n${b.stderr}`).toBe(0);
      }
      routerPort(work, routerAt);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.bricks["shop-web"].webPort = pageAt;
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      await routerReady(routerAt);

      const items = await through(routerAt, "inventoryItems", "{ inventoryItems { id name } }");
      expect(items.body).toEqual({
        data: {
          inventoryItems: [
            { id: "1", name: "first" },
            { id: "2", name: "second" },
          ],
        },
      });
      const stock = await through(routerAt, "stockItems", "{ stockItems { name } }");
      expect(stock.body).toEqual({ data: { stockItems: [{ name: "first" }, { name: "second" }] } });

      const go = await through(routerAt, "xIdItems", "{ xIdItems { name } }");
      expect(go.body).toEqual({ data: { xIdItems: [{ name: "first" }, { name: "second" }] } });

      // A new field in the schema and its resolver: dev rebuilds that service alone and restarts the router with it.
      const schema = join(work, "bricks/stock-api/schema.graphql");
      writeFileSync(schema, `${readFileSync(schema, "utf8")}\nextend type Query {\n  added: String\n}\n`);
      const main = join(work, "services/stock-api/main.py");
      const code = readFileSync(main, "utf8");
      expect(code).toContain("@item.reference_resolver");
      writeFileSync(
        main,
        code.replace(
          "@item.reference_resolver",
          '@query.field("added")\ndef resolve_added(*_):\n    return "by dev"\n\n\n@item.reference_resolver',
        ),
      );
      const turn = cli(work, ["dev", "stock-api", "--no-follow"]);
      expect(turn.code, `${turn.out}\n${turn.err}`).toBe(0);
      expect(turn.out).toContain("Took schema.graphql from the brick");
      await routerReady(routerAt);
      expect((await through(routerAt, "added", "{ added }")).body).toEqual({ data: { added: "by dev" } });
      // The page's server asks the router itself, through GRAPHQL_URL.
      await until("the page", async () => (await get(pageAt, "/health")) === 200);
      const html = await (await fetch(`http://127.0.0.1:${pageAt}/`)).text();
      expect(html).toContain("<title>shop-web</title>");
      expect(html).toContain("the router answered 200");
      console.log(
        `created bricks: Node, Python and Go APIs through the router, a field added with dev, the page of shop-web read the router`,
      );

      expect(cli(work, ["down"]).code).toBe(0);
    },
    600_000,
  );
});

// The services create writes check the token themselves (D46) and the roles of a class of operation (D22, stage 2), in
// Node, Python and Go: the same answers to the same tokens, made here and published as a JWKS by a busybox of the container
// network, with no router and no Keycloak.
describe("the services written by create check the token (D46) and the roles (D22)", () => {
  const name = "pbtest-token";

  it.skipIf(!ready)(
    `answer alike in Node, Python and Go: 401 without a valid token, 200 with one, /health open${why}`,
    async () => {
      const work = project(name, []);
      expect(cli(work, ["init", "--name", name]).code).toBe(0);
      const images: Record<string, string> = {};
      const names: Record<string, { type: string; field: string }> = {};
      for (const [brick, lang] of [
        ["tnode", "node"],
        ["tpython", "python"],
        ["tgo", "go"],
      ]) {
        const r = cli(work, ["create", brick, "--kind", "api", "--lang", lang]);
        expect(r.code, r.err).toBe(0);
        names[lang] = shape(work, `${brick}-api`, lang);
        const line = /^ {2}(docker build .*)$/m.exec(r.out)![1];
        const [cmd, ...args] = line.split(" ");
        const b = spawnSync(cmd, args, { cwd: work, encoding: "utf8" });
        expect(b.status, `${line}\n${b.stderr}`).toBe(0);
        images[lang] = `${name}/${brick}-api:0.1.0`;
      }
      // A created brick asks for oidc when there is a provider, and works as before when there is none (D19).
      const manifest = JSON.parse(readFileSync(join(work, "bricks/tnode-api/plugin.json"), "utf8"));
      expect(manifest.requires).toEqual({ oidc: { optional: true, timeoutSeconds: 300 } });
      // No role by default: a created brick answers to any valid token until its author writes an "authorization" block.
      expect(manifest.authorization).toBeUndefined();

      const keys = makeKeys("k1");
      const lab = startLab(name, join(workRoot, `${name}-jwks`), keys.jwks);
      const running: { stop(): void }[] = [];
      try {
        const env = { OIDC_ISSUER: ISSUER, OIDC_JWKS_URL: lab.jwksUrl, OIDC_AUDIENCE: AUDIENCE };
        for (const [lang, image] of Object.entries(images)) {
          // Without a provider (none of OIDC_* set): no check, as before.
          const open = startService(lab, `${name}-${lang}-open`, image, {});
          running.push(open);
          await untilHealthy(open);
          expect((await post(open.base)).status, `${lang} without a provider`).toBe(200);
          // No token check, so no caller: a field that asks for a rule is refused, as the router does without a provider (D45).
          const noCaller = await post(open.base, undefined, { query: `{ ${names[lang].field} { id } }` });
          const noCallerBody = JSON.parse(noCaller.body);
          expect(noCaller.status, `${lang}: a protected field without a token check`).toBe(200);
          expect(
            noCallerBody.errors.map((e: { message: string }) => e.message),
            `${lang}: a protected field without a token check`,
          ).toEqual(["not authenticated"]);
          expect(noCallerBody.data, `${lang}: a protected field without a token check`).toBeNull();
          open.stop();

          // Some of OIDC_* and not all: it refuses to start, and names what is missing, never a value.
          const partial = startService(lab, `${name}-${lang}-partial`, image, { OIDC_ISSUER: ISSUER });
          running.push(partial);
          let logs = "";
          for (let i = 0; i < 60 && !/missing/.test(logs); i++) {
            await new Promise((r) => setTimeout(r, 500));
            logs = partial.logs();
          }
          expect(logs, `${lang} with a partial configuration`).toContain("missing OIDC_JWKS_URL, OIDC_AUDIENCE");
          expect(logs).not.toContain(ISSUER.replace("http://", "")); // the issuer was set: it is not what the message says
          partial.stop();

          const svc = startService(lab, `${name}-${lang}`, image, env);
          running.push(svc);
          await untilHealthy(svc);
          expect((await fetch(`${svc.base}/health`)).status, `${lang} /health`).toBe(200);
          for (const [what, authorization, status] of cases(keys)) {
            const r = await post(svc.base, authorization);
            expect(r.status, `${lang}: ${what}`).toBe(status);
            if (status === 401) {
              expect(r.body, `${lang}: ${what}`).toBe('{"errors":[{"message":"unauthorized"}]}');
              expect(r.challenge).toBe('Bearer realm="plugbricks"');
            } else expect(JSON.parse(r.body), `${lang}: ${what}`).toEqual({ data: { __typename: "Query" } });
          }
          svc.stop();

          // Roles (D22): the platform gives AUTHORIZATION_*_ROLE and OIDC_CLIENT_ID; the service reads them.
          const bad = (extra: Record<string, string>) => startService(lab, `${name}-${lang}-bad`, image, { ...env, ...extra });
          for (const [what, extra, said] of [
            [
              "roles without the token check",
              { OIDC_ISSUER: "", OIDC_JWKS_URL: "", OIDC_AUDIENCE: "", AUTHORIZATION_QUERIES_ROLE: "read" },
              "there is no token check",
            ],
            ["roles without their client", { AUTHORIZATION_QUERIES_ROLE: "read" }, "OIDC_CLIENT_ID"],
          ] as const) {
            const refused = bad(extra);
            running.push(refused);
            let said_ = "";
            for (let i = 0; i < 60 && !said_.includes(said); i++) {
              await new Promise((r) => setTimeout(r, 500));
              said_ = refused.logs();
            }
            expect(said_, `${lang}: ${what}`).toContain(said);
            expect(said_).toContain("incomplete authorization configuration");
            refused.stop();
          }

          const client = "svc";
          const guarded = startService(lab, `${name}-${lang}-roles`, image, {
            ...env,
            OIDC_CLIENT_ID: client,
            AUTHORIZATION_QUERIES_ROLE: "read",
            AUTHORIZATION_MUTATIONS_ROLE: "write",
          });
          running.push(guarded);
          await untilHealthy(guarded);
          const token = (extra: Record<string, unknown>) => `Bearer ${keys.sign(claims(extra))}`;
          const holding = (...roles: string[]) => token({ resource_access: { [client]: { roles } } });
          const query = "{ __typename }";
          const mutation = "mutation { touch }";
          const both = "query Q { __typename } mutation M { touch }";
          const forbidden = (class_: string) => `forbidden: this token does not carry the role "${class_}" of client "${client}"`;
          const refusedWith = async (what: string, authorization: string, o: { query: string; operationName?: string }, role: string) => {
            const r = await post(guarded.base, authorization, o);
            expect(r.status, `${lang}: ${what}`).toBe(403);
            const body = JSON.parse(r.body);
            expect(body.errors, `${lang}: ${what}`).toHaveLength(1);
            expect(body.errors[0].message, `${lang}: ${what}`).toBe(forbidden(role));
            expect(body.errors[0].extensions.code, `${lang}: ${what}`).toBe("FORBIDDEN");
            expect(body.data ?? null, `${lang}: ${what}`).toBeNull();
          };
          const allowed = async (what: string, authorization: string, o: { query: string; operationName?: string }, data: object) => {
            const r = await post(guarded.base, authorization, o);
            expect(r.status, `${lang}: ${what}`).toBe(200);
            expect(JSON.parse(r.body), `${lang}: ${what}`).toEqual({ data });
          };

          // Not a valid token is still 401, with or without roles.
          expect((await post(guarded.base)).status, `${lang}: no token, with roles`).toBe(401);
          // The role of the class, and only that one.
          await refusedWith("no role: a query", holding(), { query }, "read");
          await refusedWith("no role: a mutation", holding(), { query: mutation }, "write");
          await refusedWith("no resource_access at all", token({}), { query }, "read");
          await allowed("read: a query", holding("read"), { query }, { __typename: "Query" });
          await refusedWith("read: a mutation", holding("read"), { query: mutation }, "write");
          await refusedWith("write: a query", holding("write"), { query }, "read");
          await allowed("write: a mutation", holding("write"), { query: mutation }, { touch: true });
          await allowed("both: a query", holding("read", "write"), { query }, { __typename: "Query" });
          await allowed("both: a mutation", holding("read", "write"), { query: mutation }, { touch: true });
          // What does not count: the role of another client, a realm role, a claim that is not a list of strings.
          await refusedWith(
            "the role of another client",
            token({ resource_access: { other: { roles: ["read", "write"] } } }),
            { query },
            "read",
          );
          await refusedWith("a realm role", token({ realm_access: { roles: ["read", "write"] } }), { query }, "read");
          await refusedWith("roles that are a string", token({ resource_access: { [client]: { roles: "read" } } }), { query }, "read");
          await refusedWith("roles that are numbers", token({ resource_access: { [client]: { roles: [1, 2] } } }), { query }, "read");
          // The operation that runs decides, not the document: two operations, one chosen.
          await allowed("two operations, the query chosen", holding("read"), { query: both, operationName: "Q" }, { __typename: "Query" });
          await refusedWith("two operations, the mutation chosen", holding("read"), { query: both, operationName: "M" }, "write");
          // A query read from the URL goes through the same rule.
          const viaUrl = await getQuery(guarded.base, holding(), query);
          expect(viaUrl.body, `${lang}: a query in the URL without the role`).not.toContain("Query");
          expect(viaUrl.status, `${lang}: a query in the URL without the role`).not.toBe(200);

          // Rules per field (D45): what the schema asks for, the scopes of the token answer. The class role `read` is held.
          const { type, field } = names[lang];
          const scoped = (scope: string) => token({ scope, resource_access: { [client]: { roles: ["read"] } } });
          const all = `{ ${field} { id name secret pair known tag } }`;
          const lacks = (where: string) => `forbidden: this token lacks what ${where} asks for`;
          const ask = async (what: string, authorization: string, query: string) => {
            const r = await post(guarded.base, authorization, { query });
            expect(r.status, `${lang}: ${what}`).toBe(200);
            return JSON.parse(r.body) as {
              data: Record<string, unknown> | null;
              errors?: { message: string; path: string[]; extensions: { code: string } }[];
            };
          };
          // The items with the fields the token may see, and the errors, one for each refused field of each item.
          const items = (seen: string[]) =>
            ["1", "2"].map((n) => ({
              id: n,
              name: n === "1" ? "first" : "second",
              secret: seen.includes("secret") ? `s${n}` : null,
              pair: seen.includes("pair") ? `p${n}` : null,
              known: `k${n}`,
              tag: seen.includes("tag") ? `t${n}` : null,
            }));
          const tried = async (what: string, scope: string, seen: string[]) => {
            const body = await ask(what, scoped(scope), all);
            expect(body.data, `${lang}: ${what}`).toEqual({ [field]: items(seen) });
            const refused = ["secret", "pair", "tag"].filter((f) => !seen.includes(f));
            const expected = ["0", "1"].flatMap((i) => refused.map((f) => `${field}.${i}.${f}`)).sort();
            expect((body.errors ?? []).map((e) => e.path.join(".")).sort(), `${lang}: ${what}`).toEqual(expected);
            for (const e of body.errors ?? []) {
              expect(e.extensions.code, `${lang}: ${what}`).toBe("FORBIDDEN");
              expect(e.message, `${lang}: ${what}`).toBe(lacks(`${type}.${e.path[2]}`));
            }
          };
          await tried("the scope of the type only", "profile items:read", []);
          await tried("a scope of the first set", "profile items:read items:secret", ["secret"]);
          await tried("a scope of the second set (OR)", "items:read admin", ["secret"]);
          await tried("one scope of an AND", "items:read a", []);
          await tried("both scopes of an AND", "items:read a b", ["pair"]);
          // A rule written on the interface's field holds for the field of the type that implements it, which has none of its own.
          await tried("the scope an interface asks for", "items:read items:tag", ["tag"]);
          await tried("every scope", "items:read items:secret items:tag a b", ["secret", "pair", "tag"]);
          // The rule of the type, on the field that returns it (a meta field does not carry it), and on the type's own fields.
          for (const [what, query] of [
            ["the fields of the type", `{ ${field} { id } }`],
            ["only the type's name", `{ ${field} { __typename } }`],
          ]) {
            const body = await ask(`no scope of the type: ${what}`, scoped("profile"), query);
            expect(body.data, `${lang}: ${what}`).toBeNull();
            expect(
              body.errors?.map((e) => [e.path.join("."), e.message, e.extensions.code]),
              `${lang}: ${what}`,
            ).toEqual([[field, lacks(`Query.${field}`), "FORBIDDEN"]]);
          }
          // A type reached through its key has no field above it: its own rule is the one that holds.
          const viaKey = `{ _entities(representations: [{ __typename: "${type}", id: "1" }]) { ... on ${type} { name } } }`;
          const refusedKey = await ask("a type reached through its key, without its scope", scoped("profile"), viaKey);
          expect(refusedKey.data, `${lang}: through _entities`).toEqual({ _entities: [null] });
          expect(
            refusedKey.errors?.map((e) => [e.path.join("."), e.message, e.extensions.code]),
            `${lang}: through _entities`,
          ).toEqual([["_entities.0.name", lacks(`${type}.name`), "FORBIDDEN"]]);
          const allowedKey = await ask("a type reached through its key, with its scope", scoped("items:read"), viaKey);
          expect(allowedKey, `${lang}: through _entities`).toEqual({ data: { _entities: [{ name: "first" }] } });
          guarded.stop();
        }
        console.log("created services: Node, Python and Go give the same answers to 15 kinds of token and to the roles of each class");
      } finally {
        for (const s of running) s.stop();
        lab.stop();
      }
    },
    900_000,
  );
});

// An external subgraph (D33): a GraphQL service that runs outside the platform, here a container of its own published on
// the address of Docker's bridge, which the router reaches as host.docker.internal. Built from the template of create.
describe("a subgraph that runs elsewhere (D33)", () => {
  const name = "pbtest-external";
  const routerAt = 14109;
  const servicePort = 14111;
  const service = "pbtest-external-service";
  const image = "pbtest-external/inventory-api:0.1.0";

  afterAll(() => {
    spawnSync("docker", ["rm", "--force", service], { encoding: "utf8" });
  });

  it.skipIf(!ready)(
    `routes to it through the router, starts nothing for it, and keeps answering when it is down${why}`,
    async () => {
      // The service, outside any platform: written by create in a scratch project, built, and run by hand.
      const source = project(`${name}-source`, []);
      expect(cli(source, ["init", "--name", "pbtest-external"]).code).toBe(0);
      expect(cli(source, ["create", "inventory", "--kind", "api"]).code).toBe(0);
      const build = spawnSync("docker", ["build", "--quiet", "-t", image, "-f", "services/inventory-api/Dockerfile", "."], {
        cwd: source,
        encoding: "utf8",
      });
      expect(build.status, build.stderr).toBe(0);
      // host.docker.internal is the gateway of Docker's bridge: a port published on 127.0.0.1 only would not be reached.
      const gateway = spawnSync("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], {
        encoding: "utf8",
      }).stdout.trim();
      spawnSync("docker", ["rm", "--force", service], { encoding: "utf8" });
      const started = spawnSync("docker", ["run", "--detach", "--name", service, "--publish", `${gateway}:${servicePort}:4000`, image], {
        encoding: "utf8",
      });
      expect(started.status, started.stderr).toBe(0);

      // The platform: one external brick, no services of its own.
      const work = project(name, []);
      mkdirSync(join(work, "bricks/inventory"), { recursive: true });
      cpSync(join(source, "bricks/inventory-api/schema.graphql"), join(work, "bricks/inventory/schema.graphql"));
      writeFileSync(
        join(work, "bricks/inventory/plugin.json"),
        JSON.stringify({
          name: "inventory",
          version: "0.1.0",
          services: [],
          subgraph: { url: `http://host.docker.internal:${servicePort}/graphql`, schema: "schema.graphql" },
        }),
      );
      expect(cli(work, ["init", "--name", name]).code).toBe(0);
      expect(cli(work, ["add", "inventory"]).code).toBe(0);
      routerPort(work, routerAt);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      expect(up.out).toContain("0 service(s) and the router");
      await routerReady(routerAt);
      expect(containersOf(name, "--format", "{{.Names}}").trim().split("\n")).toEqual([`${name}-router-1`]);

      const answer = await through(routerAt, "inventoryItems", "{ inventoryItems { id name } }");
      expect(answer.body).toEqual({
        data: {
          inventoryItems: [
            { id: "1", name: "first" },
            { id: "2", name: "second" },
          ],
        },
      });

      // Its schema file says what the service serves (D33, step 2), asked from this machine.
      const checked = cli(work, ["schema", "check", "inventory"]);
      expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
      expect(checked.out).toContain("says what .platform/bricks/inventory/schema.graphql says");

      // Not supervised: stopped by hand, the router still answers, with its error for that subgraph.
      expect(spawnSync("docker", ["stop", service], { encoding: "utf8" }).status).toBe(0);
      const down = await through(routerAt, "inventoryItems while down", "{ inventoryItems { id } }");
      expect(down.status).toBe(200);
      expect(JSON.stringify(down.body)).toContain("Failed to fetch from Subgraph 'inventory'");
      console.log(`external subgraph at host.docker.internal:${servicePort}: answered through the router, then down without stopping it`);

      expect(cli(work, ["down"]).code).toBe(0);
    },
    600_000,
  );
});

// A database that the company runs (D55), here on this machine: a PostgreSQL container of its own published on the address of
// Docker's bridge, with the role and the database its DBA made. The consumer reaches it as host.docker.internal, which a Linux
// engine knows only because plugbricks gives it to the consumers of a brick served elsewhere; doctor tries it beforehand.
describe("a database that the company runs, on this machine (D55)", () => {
  const name = "pbtest-extdb";
  const server = "pbtest-extdb-server";
  const port = 14121;

  afterAll(() => {
    spawnSync("docker", ["rm", "--force", server], { encoding: "utf8" });
  });

  it.skipIf(!ready)(
    `reaches it at host.docker.internal, runs no postgres here, and doctor says whether it answers${why}`,
    async () => {
      const gateway = spawnSync("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], {
        encoding: "utf8",
      }).stdout.trim();
      spawnSync("docker", ["rm", "--force", server], { encoding: "utf8" });
      const started = spawnSync(
        "docker",
        [
          "run",
          "--detach",
          "--name",
          server,
          "--env",
          "POSTGRES_PASSWORD=admin-pw",
          "--publish",
          `${gateway}:${port}:5432`,
          "postgres:16.4-alpine",
        ],
        { encoding: "utf8" },
      );
      expect(started.status, started.stderr).toBe(0);
      const psql = (sql: string) =>
        // Over TCP: while the image initialises, a temporary server answers on its socket only, then stops.
        spawnSync("docker", ["exec", server, "psql", "-h", "127.0.0.1", "-U", "postgres", "-tAc", sql], { encoding: "utf8" });
      await until("the company's database to accept connections", async () => psql("select 1").status === 0, 120_000);
      for (const sql of ["CREATE ROLE shop LOGIN PASSWORD 'shop-pw'", "CREATE DATABASE shop OWNER shop"]) {
        const r = psql(sql);
        expect(r.status, r.stderr).toBe(0);
      }

      const work = project(name, ["shop"]);
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "shop"],
      ])
        expect(cli(work, args).code).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.bricks.postgres.external = true;
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      expect(cli(work, ["generate"]).code).toBe(1);
      const secrets = join(work, ".secrets/secrets.env");
      writeFileSync(
        secrets,
        readFileSync(secrets, "utf8") + `PB_POSTGRES__SHOP__DATABASE_URL=postgres://shop:shop-pw@host.docker.internal:${port}/shop\n`,
      );

      const doctorSays = () => {
        const r = cli(work, ["doctor"]);
        return r.out.split("\n").find((l) => l.includes("PB_POSTGRES__SHOP__DATABASE_URL")) ?? r.out;
      };
      expect(doctorSays()).toMatch(/^\s+ok\s+1 address\(es\) of a brick served elsewhere answer: host.docker.internal:14121/);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      expect(containersOf(name, "--format", "{{.Names}}").trim().split("\n")).toEqual([`${name}-shop-api-1`]);
      const q = spawnSync(
        "docker",
        [
          "compose",
          "--project-name",
          name,
          "exec",
          "-T",
          "shop-api",
          "sh",
          "-c",
          'psql "$DATABASE_URL" -Atc "select current_user, current_database()"',
        ],
        { encoding: "utf8" },
      );
      expect(q.stdout.trim(), q.stderr).toBe("shop|shop");

      // Stopped: doctor says so, without the password.
      expect(spawnSync("docker", ["stop", server], { encoding: "utf8" }).status).toBe(0);
      const said = doctorSays();
      expect(said).toContain("does not answer from this machine");
      expect(said).not.toContain("shop-pw");
      expect(cli(work, ["down"]).code).toBe(0);
      console.log(`company database at host.docker.internal:${port}: reached by the consumer; doctor saw it answer, then stop`);
    },
    600_000,
  );
});
