import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { get, through, until } from "./helpers/graphql.js";
import { exampleImage } from "./helpers/images.js";
import { amzDate, signature } from "../src/s3.js";
import { decryptFile, encryptFile, generateIdentity, identitiesOf } from "../src/age.js";
import { ensureSecretsDir } from "../src/secrets.js";
import {
  buildExampleApis,
  cli,
  containersOf,
  folderHash,
  pkg,
  project,
  ready,
  removeProjectsAfterAll,
  routerContainer,
  routerPort,
  routerReady,
  why,
} from "./helpers/compose-e2e.js";

// Runs the Compose driver against the real Docker, first part (the examples, the router, the web brick): provisioning,
// secret injection, WAIT_TIMEOUT, down, the router in front of orders and shipping. The Docker end-to-end tests are in
// three files so that CI can run them side by side (.github/workflows/ci.yml); each file has its own projects and ports.
// Skipped, with the reason in the title, where no Linux Docker engine answers (macOS and Windows CI runners).

removeProjectsAfterAll();

describe("Docker Compose driver against a real Docker engine", () => {
  it.skipIf(!ready)(
    `provisions a database for the consumer and injects DATABASE_URL with its generated password${why}`,
    () => {
      const name = "pbtest-provision";
      const work = project(name, ["shop"]);
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "shop"],
      ])
        expect(cli(work, args).code).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, up.err).toBe(0);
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
          'psql "$DATABASE_URL" -Atc "select current_user, current_database()"; printf %s "$PRICE"',
        ],
        { encoding: "utf8" },
      );
      expect(q.status, q.stderr).toBe(0);
      expect(q.stdout).toBe("shop|shop\ncosts $5");

      // A second up changes no file, and the password in the env file is the one the role got.
      const before = readFileSync(join(work, ".secrets/secrets.env"), "utf8");
      expect(cli(work, ["up"]).code).toBe(0);
      expect(readFileSync(join(work, ".secrets/secrets.env"), "utf8")).toBe(before);

      const down = cli(work, ["down"]);
      expect(down.code, down.err).toBe(0);
      const vols = spawnSync("docker", ["volume", "ls", "--quiet", "--filter", `name=${name}_`], { encoding: "utf8" });
      expect(vols.stdout.trim().split("\n")).toEqual([`${name}_postgres-db-data`]);
    },
    240_000,
  );

  it.skipIf(!ready)(
    `rotates a consumer's password and the superuser's: the old ones stop working, the platform runs with the new ones (D54)${why}`,
    () => {
      const name = "pbtest-rotate";
      const work = project(name, ["shop"]);
      for (const args of [["init", "--name", name], ["add", "postgres"], ["add", "shop"], ["up"]]) {
        const r = cli(work, args);
        expect(r.code, r.err).toBe(0);
      }
      const values = () =>
        new Map(
          readFileSync(join(work, ".secrets/secrets.env"), "utf8")
            .split("\n")
            .filter((l) => l.startsWith("PB_"))
            .map((l) => l.split("=") as [string, string]),
        );
      // psql from the consumer's container, with a password given in the environment, never on the command line.
      const connects = (user: string, password: string) =>
        spawnSync(
          "docker",
          [
            "compose",
            "--project-name",
            name,
            "exec",
            "-T",
            "-e",
            `PGPASSWORD=${password}`,
            "shop-api",
            "psql",
            "-h",
            "postgres-db",
            "-U",
            user,
            "-d",
            user === "postgres" ? "postgres" : "shop",
            "-Atc",
            "select 1",
          ],
          { encoding: "utf8" },
        ).status === 0;
      const viaUrl = () =>
        spawnSync(
          "docker",
          ["compose", "--project-name", name, "exec", "-T", "shop-api", "sh", "-c", 'psql "$DATABASE_URL" -Atc "select current_user"'],
          {
            encoding: "utf8",
          },
        );

      // 1. The consumer's password: set again by the provision task, which up runs once the value changed.
      const consumer = "PB_POSTGRES__SHOP__CONSUMER_PASSWORD";
      const old = values().get(consumer)!;
      const rotated = cli(work, ["secrets", "rotate", "postgres/shop/consumer_password"]);
      expect(rotated.code, rotated.err).toBe(0);
      const next = values().get(consumer)!;
      expect(next).not.toBe(old);
      expect(connects("shop", next)).toBe(true);
      expect(connects("shop", old)).toBe(false);
      const q = viaUrl();
      expect(q.stdout.trim(), q.stderr).toBe("shop");

      // 2. The superuser's password, which only the first start applied: changed in the running database by the brick's command.
      const superuser = "PB_POSTGRES__SUPERUSER_PASSWORD";
      const oldSuper = values().get(superuser)!;
      const again = cli(work, ["secrets", "rotate", superuser]);
      expect(again.code, again.err).toBe(0);
      const nextSuper = values().get(superuser)!;
      expect(nextSuper).not.toBe(oldSuper);
      expect(connects("postgres", nextSuper)).toBe(true);
      expect(connects("postgres", oldSuper)).toBe(false);
      expect(existsSync(join(work, ".secrets/rotation.env"))).toBe(false);
      // The provision task logs in with the new one: a later up provisions again, and the consumer still connects.
      const up = cli(work, ["up"]);
      expect(up.code, up.err).toBe(0);
      expect(viaUrl().stdout.trim()).toBe("shop");
      expect(cli(work, ["down"]).code).toBe(0);
    },
    300_000,
  );

  it.skipIf(!ready)(
    `runs the orders API on its own database: data kept across down/up, no access to another consumer's database${why}`,
    () => {
      const repo = fileURLToPath(new URL("../../../", import.meta.url));
      const build = spawnSync("docker", ["build", "--quiet", "--tag", exampleImage("orders-api"), join(repo, "apis/orders-api")], {
        encoding: "utf8",
      });
      expect(build.status, build.stderr).toBe(0);

      const name = "pbtest-orders";
      const work = project(name, ["shop"]);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "shop"],
      ])
        expect(cli(work, args).code).toBe(0);
      routerPort(work, 14101);
      const up = cli(work, ["up"]);
      expect(up.code, up.err).toBe(0);

      // Only the router is published on the host (4b-4 tests it): query the API by its network name from a throwaway container.
      const gql = (query: string) => {
        const r = spawnSync(
          "docker",
          [
            "run",
            "--rm",
            "--network",
            `${name}_default`,
            "node:22.23.5-alpine",
            "wget",
            "-qO-",
            "--header",
            "content-type: application/json",
            "--post-data",
            JSON.stringify({ query }),
            "http://orders-api-app:4000/graphql",
          ],
          { encoding: "utf8" },
        );
        expect(r.status, r.stderr).toBe(0);
        return JSON.parse(r.stdout);
      };
      const created = gql("mutation { createOrder(total: 42.5) { id total status } }");
      expect(created.data.createOrder).toMatchObject({ total: 42.5, status: "pending" });
      const id = created.data.createOrder.id;

      expect(cli(work, ["down"]).code).toBe(0);
      expect(cli(work, ["up"]).code).toBe(0);
      expect(gql(`{ order(id: "${id}") { id total } }`)).toEqual({ data: { order: { id, total: 42.5 } } });

      // orders-api's role cannot even connect to shop's database (the provision task revokes PUBLIC).
      const secrets = readFileSync(join(work, ".secrets/secrets.env"), "utf8");
      const pw = /^PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD=(\w+)$/m.exec(secrets)![1];
      const probe = spawnSync(
        "docker",
        [
          "compose",
          "--project-name",
          name,
          "exec",
          "-T",
          "shop-api",
          "psql",
          `postgres://orders-api:${pw}@postgres-db:5432/shop`,
          "-Atc",
          "select 1",
        ],
        { encoding: "utf8" },
      );
      expect(probe.status).not.toBe(0);
      expect(probe.stderr).toMatch(/permission denied for database "shop"/);
    },
    600_000,
  );

  it.skipIf(!ready)(
    `reports WAIT_TIMEOUT when a capability never becomes ready${why}`,
    () => {
      const name = "pbtest-timeout";
      const work = project(name, ["never", "patient"]);
      for (const args of [
        ["init", "--name", name],
        ["add", "never"],
        ["add", "patient"],
      ])
        expect(cli(work, args).code).toBe(0);
      const up = cli(work, ["up"]);
      expect(up.code).toBe(1);
      expect(up.err).toContain('error WAIT_TIMEOUT: "patient" gave up waiting for capability "slow" from "never" after 3s');
    },
    240_000,
  );
});

// ---------- the router in front of orders and shipping ----------
// Real requests through the router, on the loopback address it is published on, to the real orders and
// shipping APIs and real PostgreSQL databases: never to an API directly. The three scenarios of
// "the router in front of orders and shipping" SHARE ONE RUNNING PROJECT and run in order (an order is
// created in the first and read in the second): it saves two builds and two `up` of the same stack, about
// a minute. They are independent of every other project of this file, which has its own name and port.

describe("the router in front of orders and shipping", () => {
  const name = "pbtest-router";
  const port = 14103;
  let work = "";
  let orderId = "";
  let tracking = "";
  let firstRouter: { id: string; hash: string };
  const ask = (label: string, query: string, variables?: Record<string, unknown>) => through(port, label, query, variables);
  const ORDER = "query($id: ID!) { order(id: $id) { id total status shipment { carrier trackingNumber status } } }";

  it.skipIf(!ready)(
    `serves one graph from two services: the order from orders-api and its shipment from shipping-api, in a single request${why}`,
    async () => {
      buildExampleApis();
      work = project(name, []);
      for (const brick of ["orders-api", "shipping-api"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "shipping-api"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      routerPort(work, port);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      await routerReady(port);
      console.log(
        `docker ps (project ${name}):\n${containersOf(name, "--format", "table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}")}`,
      );
      firstRouter = routerContainer(name)!;
      expect(firstRouter.hash).toMatch(/^[a-f0-9]{64}$/);

      // The playground is off, the readiness endpoint answers.
      expect(await get(port, "/")).toBe(404);
      expect(await get(port, "/health/ready")).toBe(200);
      // The router is the only thing published on the host, on the loopback address only.
      expect(containersOf(name, "--format", "{{.Ports}}")).not.toMatch(/0\.0\.0\.0:|\[::\]:/);
      expect(containersOf(name, "--format", "{{.Ports}}").match(/127\.0\.0\.1:\d+->/g)).toEqual([`127.0.0.1:${port}->`]);

      // Each API has its own database and role, and cannot even connect to the other's (checked here, on the
      // stack the requests below use; these assertions were a separate test that started the same stack again).
      const psql = (sql: string) =>
        spawnSync("docker", ["compose", "--project-name", name, "exec", "-T", "postgres-db", "psql", "-U", "postgres", "-Atc", sql], {
          encoding: "utf8",
        });
      const databases = psql("SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1");
      expect(databases.stdout.trim().split("\n"), databases.stderr).toEqual(["orders-api", "postgres", "shipping-api"]);
      const roles = psql("SELECT rolname FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1");
      expect(roles.stdout.trim().split("\n"), roles.stderr).toEqual(["orders-api", "postgres", "shipping-api"]);
      const secrets = readFileSync(join(work, ".secrets/secrets.env"), "utf8");
      const password = (consumer: string) =>
        new RegExp(`^PB_POSTGRES__${consumer.toUpperCase().replace(/-/g, "_")}__CONSUMER_PASSWORD=(\\w+)$`, "m").exec(secrets)![1];
      const connect = (role: string, database: string) =>
        spawnSync(
          "docker",
          [
            "run",
            "--rm",
            "--network",
            `${name}_default`,
            "postgres:16.4-alpine",
            "psql",
            `postgres://${role}:${password(role)}@postgres-db:5432/${database}`,
            "-Atc",
            "select current_user, current_database()",
          ],
          { encoding: "utf8" },
        );
      expect(connect("shipping-api", "shipping-api").stdout.trim()).toBe("shipping-api|shipping-api");
      const denied = connect("shipping-api", "orders-api");
      expect(denied.status).not.toBe(0);
      expect(denied.stderr).toMatch(/permission denied for database "orders-api"/);
      console.log(`shipping role on the orders database: ${denied.stderr.trim().split("\n")[0]}`);
      expect(connect("orders-api", "shipping-api").stderr).toMatch(/permission denied for database "shipping-api"/);

      // 1. An order, created through the router (the orders subgraph), asked for with its shipment before it is shipped.
      const created = await ask("createOrder", "mutation { createOrder(total: 42.5) { id total status } }");
      expect(created.body.errors).toBeUndefined();
      orderId = created.body.data.createOrder.id;
      expect(created.body.data.createOrder).toEqual({ id: orderId, total: 42.5, status: "pending" });
      const before = await ask("order before shipping", ORDER, { id: orderId });
      expect(before.body).toEqual({ data: { order: { id: orderId, total: 42.5, status: "pending", shipment: null } } });

      // 2. Shipped through the router (the shipping subgraph), then the same query: one request, two services.
      const shipped = await ask(
        "shipOrder",
        'mutation($id: ID!) { shipOrder(orderId: $id, carrier: "ups") { carrier trackingNumber status } }',
        { id: orderId },
      );
      expect(shipped.body.errors).toBeUndefined();
      tracking = shipped.body.data.shipOrder.trackingNumber;
      expect(shipped.body.data.shipOrder).toEqual({
        carrier: "ups",
        trackingNumber: expect.stringMatching(/^TRK-[0-9A-F]{10}$/),
        status: "SHIPPED",
      });
      const after = await ask("order after shipping", ORDER, { id: orderId });
      // total and status exist only in orders; carrier, trackingNumber and the shipment status only in shipping.
      expect(after.body).toEqual({
        data: {
          order: { id: orderId, total: 42.5, status: "pending", shipment: { carrier: "ups", trackingNumber: tracking, status: "SHIPPED" } },
        },
      });

      // 3. A field that does not exist is a GraphQL validation error, and the router stays up.
      const unknown = await ask("unknown field", 'query { order(id: "1") { nope } }');
      expect(unknown.status).toBe(200); // the router reports GraphQL errors in the body, as the GraphQL over HTTP convention allows
      expect(unknown.body.data).toBeUndefined();
      expect(unknown.body.errors[0].message).toContain('Cannot query field "nope" on type "Order"');
      expect(await get(port, "/health/ready")).toBe(200);

      // Known limits (docs/decisions.md, D8), asserted so that the day one is fixed, this test says so: shipping
      // cannot know which orders exist (it has its own database), so it ships an order id that orders never created,
      // and that shipment is visible through the graph only by asking shipping directly, never through an Order.
      const ghost = await ask(
        "shipOrder for an order that does not exist",
        'mutation { shipOrder(orderId: "999999", carrier: "ups") { carrier status } }',
      );
      expect(ghost.body.data.shipOrder).toEqual({ carrier: "ups", status: "SHIPPED" });
      expect(
        (await ask("shipment of the unknown order, asked directly", 'query { shipment(orderId: "999999") { carrier status } }')).body.data
          .shipment,
      ).toEqual({
        carrier: "ups",
        status: "SHIPPED",
      });
      expect((await ask("the unknown order itself", 'query { order(id: "999999") { id shipment { carrier } } }')).body).toEqual({
        data: { order: null },
      });
    },
    900_000,
  );

  it.skipIf(!ready)(
    `accepts browser calls only from its allowed origins: a cross-site mutation is refused and runs nothing (D17)${why}`,
    async () => {
      const count = async () => (await ask("how many orders", "query { orders(limit: 500) { id } }")).body.data.orders.length;
      const before = await count();
      const mutation = JSON.stringify({ query: "mutation { createOrder(total: 1) { id } }" });
      const cross = async (origin: string, contentType: string) =>
        (
          await fetch(`http://127.0.0.1:${port}/graphql`, {
            method: "POST",
            headers: { origin, "content-type": contentType },
            body: mutation,
          })
        ).status;
      const preflight = async (origin: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/graphql`, {
          method: "OPTIONS",
          headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
        });
        return { status: res.status, allow: res.headers.get("access-control-allow-origin") };
      };
      // A request a browser sends without asking first (text/plain), and one it would preflight (JSON): both refused.
      expect(await cross("http://evil.example", "text/plain")).toBe(403);
      expect(await cross("http://evil.example", "application/json")).toBe(403);
      expect((await preflight("http://evil.example")).status).toBe(403);
      // Nothing was created by the refused requests.
      expect(await count()).toBe(before);
      // The router's own origin is the only one allowed while the platform has no web brick: a request from it
      // runs. (A preflight from it gets 400: the router sees a same-origin request, which needs no preflight.)
      const own = await fetch(`http://127.0.0.1:${port}/graphql`, {
        method: "POST",
        headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
        body: JSON.stringify({ query: "{ __typename }" }),
      });
      expect(own.status).toBe(200);
      console.log(`cross-site mutation from http://evil.example: 403, orders before and after: ${before}`);
    },
    120_000,
  );

  it.skipIf(!ready)(
    `follows the composition: remove shipping drops the field and recreates the router, add brings it back, remove orders is refused${why}`,
    async () => {
      // remove shipping, then up: the router is recreated with a configuration that has no shipment.
      expect(cli(work, ["remove", "shipping-api"]).code).toBe(0);
      const removed = cli(work, ["up"]);
      expect(removed.code, `${removed.out}\n${removed.err}`).toBe(0);
      const withoutShipping = routerContainer(name)!;
      expect(withoutShipping.id).not.toBe(firstRouter.id);
      expect(withoutShipping.hash).not.toBe(firstRouter.hash);
      expect(containersOf(name, "--format", "{{.Names}}")).not.toContain("shipping-api-app");
      await routerReady(port);
      const gone = await ask("shipment after remove shipping", ORDER, { id: orderId });
      expect(gone.body.data).toBeUndefined();
      expect(gone.body.errors[0].message).toContain('Cannot query field "shipment" on type "Order"');
      // orders alone still works, with the order it kept.
      const alone = await ask("orders alone", "query($id: ID!) { order(id: $id) { id total status } }", { id: orderId });
      expect(alone.body).toEqual({ data: { order: { id: orderId, total: 42.5, status: "pending" } } });

      // add shipping again, then up: recreated again, not left stale; the same bricks give the same hash as at the start.
      expect(cli(work, ["add", "shipping-api"]).code).toBe(0);
      const added = cli(work, ["up"]);
      expect(added.code, `${added.out}\n${added.err}`).toBe(0);
      const again = routerContainer(name)!;
      expect(again.id).not.toBe(withoutShipping.id);
      expect(again.hash).not.toBe(withoutShipping.hash);
      expect(again.hash).toBe(firstRouter.hash);
      await routerReady(port);
      // The shipment is back, and so is its data: the shipping database kept it.
      const back = await ask("shipment after add shipping", ORDER, { id: orderId });
      expect(back.body).toEqual({
        data: {
          order: { id: orderId, total: 42.5, status: "pending", shipment: { carrier: "ups", trackingNumber: tracking, status: "SHIPPED" } },
        },
      });

      // orders cannot be removed while shipping extends its Order entity, and nothing changes: no file, no container.
      const snapshot = folderHash(work);
      const refused = cli(work, ["remove", "orders-api"]);
      expect(refused.code).toBe(1);
      expect(refused.err).toMatch(/^error EXTENDS_IN_USE: cannot remove "orders-api": its entities are still extended by "shipping-api"/m);
      console.log(`remove orders: ${refused.err}`);
      expect(folderHash(work)).toEqual(snapshot);
      expect(routerContainer(name)!.id).toBe(again.id);
      expect(await get(port, "/health/ready")).toBe(200);
    },
    900_000,
  );

  it.skipIf(!ready)(
    `after down there is no router container, nothing is published and the volumes are kept; up brings the graph and its data back${why}`,
    async () => {
      const down = cli(work, ["down"]);
      expect(down.code, down.err).toBe(0);
      expect(containersOf(name, "--format", "{{.Names}}").trim()).toBe("");
      expect(routerContainer(name)).toBeUndefined();
      // Nothing listens on the published port any more.
      await expect(get(port, "/health/ready")).rejects.toThrow();
      // down never deletes what generate wrote, so the configuration is still there; and no volume is deleted (D3).
      expect(readFileSync(join(work, ".generated/compose/router-config.json"), "utf8")).toContain('"subgraphs"');
      const volumes = spawnSync("docker", ["volume", "ls", "--quiet", "--filter", `name=${name}_`], { encoding: "utf8" })
        .stdout.trim()
        .split("\n");
      expect(volumes).toEqual([`${name}_postgres-db-data`]);
      console.log(
        `after down: containers=[${containersOf(name, "--format", "{{.Names}}").trim()}] volumes=[${volumes.join(", ")}] router-config.json kept`,
      );

      // up again brings the whole graph back, with the data of both databases.
      const again = cli(work, ["up"]);
      expect(again.code, `${again.out}\n${again.err}`).toBe(0);
      await routerReady(port);
      const back = await through(port, "order after down and up", ORDER, { id: orderId });
      expect(back.body).toEqual({
        data: {
          order: { id: orderId, total: 42.5, status: "pending", shipment: { carrier: "ups", trackingNumber: tracking, status: "SHIPPED" } },
        },
      });
    },
    300_000,
  );
});

describe("a web brick in front of the router (D17)", () => {
  const name = "pbtest-web";
  const routerAt = 14105;
  const pageAt = 14106;
  const page = (path = "/orders") => fetch(`http://127.0.0.1:${pageAt}${path}`);

  it.skipIf(!ready)(
    `serves its page on its own loopback port, reads the orders through the router, and keeps them when shipping is down${why}`,
    async () => {
      buildExampleApis();
      const work = project(name, []);
      for (const brick of ["orders-api", "shipping-api", "orders-web"])
        cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "shipping-api"],
        ["add", "orders-web"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      routerPort(work, routerAt);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      expect(platform.bricks["orders-web"].webPort, "add gives the first free port from 8080").toBe(8080);
      platform.bricks["orders-web"].webPort = pageAt;
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      await routerReady(routerAt);
      console.log(`docker ps (project ${name}):\n${containersOf(name, "--format", "table {{.Names}}\t{{.Status}}\t{{.Ports}}")}`);

      // Two things are published, both on the loopback address only: the router and the page.
      const ports = containersOf(name, "--format", "{{.Ports}}");
      expect(ports).not.toMatch(/0\.0\.0\.0:|\[::\]:/);
      expect((ports.match(/127\.0\.0\.1:\d+->/g) ?? []).sort()).toEqual([`127.0.0.1:${pageAt}->`, `127.0.0.1:${routerAt}->`].sort());

      // An order created and shipped through the router shows on the page, rendered by its server through GRAPHQL_URL.
      const created = await through(routerAt, "createOrder", "mutation { createOrder(total: 42.5) { id } }");
      const id = created.body.data.createOrder.id as string;
      // Checked here, so that a failed mutation is reported as such and not, later, as a page without the shipment.
      const shipped = await through(routerAt, "shipOrder", `mutation { shipOrder(orderId: "${id}", carrier: "dhl") { status } }`);
      expect(shipped.body, "shipOrder through the router").toEqual({ data: { shipOrder: { status: "SHIPPED" } } });
      await until("the page", async () => (await page("/health")).status === 200);
      // The page's server calls the router, which calls shipping, at every request: one failed call right after `up`
      // shows that one page with the shipment "Unavailable" (the k3d test met it, run #86). Read it until it shows the
      // shipped order, and print the order's last row if it never does.
      const rowOf = (text: string) => text.match(new RegExp(`<tr><td>#${id}</td>.*?</tr>`))?.[0] ?? "(order not listed)";
      let html = "";
      try {
        await until("the page to show the shipped order", async () => {
          html = await (await page()).text();
          return html.includes(`#${id}`) && html.includes("dhl · SHIPPED");
        });
      } catch (e) {
        console.log(`last row of order #${id} on the page: ${rowOf(html)}`);
        throw e;
      }
      // The browser is told where the router is (PUBLIC_GRAPHQL_URL).
      expect(html).toContain(`data-graphql="http://127.0.0.1:${routerAt}/graphql"`);

      // What the browser does from the page: the router accepts the page's origins, and only them.
      const pageOrigins = [`http://127.0.0.1:${pageAt}`, `http://localhost:${pageAt}`];
      for (const origin of pageOrigins) {
        const pre = await fetch(`http://127.0.0.1:${routerAt}/graphql`, {
          method: "OPTIONS",
          headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
        });
        expect([pre.status, pre.headers.get("access-control-allow-origin")], origin).toEqual([204, origin]);
      }
      const fromPage = await fetch(`http://127.0.0.1:${routerAt}/graphql`, {
        method: "POST",
        headers: { origin: pageOrigins[0], "content-type": "application/json" },
        body: JSON.stringify({ query: "{ orders(limit: 5) { id } }" }),
      });
      expect(fromPage.status).toBe(200);
      const elsewhere = await fetch(`http://127.0.0.1:${routerAt}/graphql`, {
        method: "POST",
        headers: { origin: "http://evil.example", "content-type": "text/plain" },
        body: JSON.stringify({ query: "mutation { createOrder(total: 1) { id } }" }),
      });
      expect(elsewhere.status).toBe(403);

      // Shipping stops: the page still lists the orders and says the shipment is unavailable, as in the mockup.
      const shipping = containersOf(name, "--filter", "name=shipping-api-app", "--format", "{{.Names}}").trim();
      expect(spawnSync("docker", ["stop", shipping], { encoding: "utf8" }).status).toBe(0);
      let degraded = "";
      await until("the degraded page", async () => {
        degraded = await (await page()).text();
        return degraded.includes("Unavailable");
      });
      expect(degraded).toContain(`#${id}`);
      expect(degraded).toContain("Shipping information is temporarily unavailable");
      console.log(`page with shipping stopped: order #${id} listed, shipment "Unavailable"`);

      const down = cli(work, ["down"]);
      expect(down.code, `${down.out}\n${down.err}`).toBe(0);
      expect(containersOf(name, "--format", "{{.Ports}}")).not.toContain("127.0.0.1");
    },
    900_000,
  );
});

describe("a platform with no subgraph", () => {
  it.skipIf(!ready)(
    `gets no router container and publishes nothing${why}`,
    () => {
      const name = "pbtest-nosubgraph";
      const work = project(name, []);
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
      ])
        expect(cli(work, args).code).toBe(0);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const table = containersOf(name, "--format", "table {{.Names}}\t{{.Image}}\t{{.Ports}}");
      console.log(`docker ps (project ${name}):\n${table}`);
      expect(containersOf(name, "--format", "{{.Names}}")).not.toContain("router");
      expect(routerContainer(name)).toBeUndefined();
      // The database port exists inside the container only: no host mapping at all.
      expect(table).not.toContain("->");
      expect(existsSync(join(work, ".generated/compose/router-config.json"))).toBe(false);
    },
    300_000,
  );
});

describe("backup and restore (D59)", () => {
  it.skipIf(!ready)(
    `saves the API's database with the provider's command, and puts it back after the data changed, encrypted too${why}`,
    async () => {
      buildExampleApis();
      const name = "pbtest-backup";
      const port = 14112;
      const work = project(name, []);
      cpSync(join(pkg, "examples/orders-api"), join(work, "orders-api"), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "orders-api"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      routerPort(work, port);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      await routerReady(port);
      const ask = (label: string, query: string) => through(port, label, query);
      const totals = async () =>
        ((await ask("the orders", "{ orders(limit: 500) { total } }")).body.data.orders as { total: number }[])
          .map((o) => o.total)
          .sort((a, b) => a - b);

      await ask("an order to keep", "mutation { createOrder(total: 41) { id } }");
      const kept = await totals();
      expect(kept).toContain(41);
      const saved = cli(work, ["backup"]);
      expect(saved.code, `${saved.out}\n${saved.err}`).toBe(0);
      const folder = join(work, /Backup in (.+)$/m.exec(saved.out)![1]);
      const description = JSON.parse(readFileSync(join(folder, "backup.json"), "utf8"));
      expect(description.entries.map((e: { consumer: string; bytes: number }) => e.consumer)).toEqual(["orders-api"]);
      // pg_dump's custom format begins with its signature.
      expect(readFileSync(join(folder, "orders-api.database.backup")).subarray(0, 5).toString()).toBe("PGDMP");

      // The data changes after the backup: an order more.
      await ask("an order made after the backup", "mutation { createOrder(total: 99) { id } }");
      expect(await totals()).toContain(99);

      const restored = cli(work, ["restore", "orders-api", folder]);
      expect(restored.code, `${restored.out}\n${restored.err}`).toBe(0);
      expect(restored.out).toContain("Started again: orders-api-app");
      // The API is back, with the data of the backup: the later order is gone, the kept one is there.
      await until("the API to answer again", async () => (await totals().catch(() => undefined)) !== undefined, 120_000);
      expect(await totals()).toEqual(kept);
      console.log(`backup: ${description.entries[0].bytes} bytes saved, restored to ${kept.length} orders`);

      // Encrypted (stage 2): plugbricks writes and reads age's format itself, so nothing is installed for it. The age
      // program checks that format here when it is there: in CI it is (ci.yml).
      const key = join(work, "backup.key");
      let recipient: string;
      const hasAge = spawnSync("age", ["--version"], { encoding: "utf8" }).status === 0;
      if (hasAge) {
        const made = spawnSync("age-keygen", ["--output", key], { encoding: "utf8" });
        expect(made.status, made.stderr).toBe(0);
        recipient = /age1[0-9a-z]+/.exec(made.stderr + made.stdout)![0];
        // The age of Node (stage 5) and the real one read each other, with this key, across chunk boundaries.
        const plain = join(work, "age-plain.bin");
        writeFileSync(plain, randomBytes(200_000));
        encryptFile(plain, join(work, "by-node.age"), [recipient]);
        const read = spawnSync("age", ["--decrypt", "--identity", key, "--output", join(work, "by-node.out"), join(work, "by-node.age")], {
          encoding: "utf8",
        });
        expect(read.status, read.stderr).toBe(0);
        expect(readFileSync(join(work, "by-node.out")).equals(readFileSync(plain))).toBe(true);
        const sealedByAge = spawnSync("age", ["--encrypt", "--recipient", recipient, "--output", join(work, "by-age.age"), plain], {
          encoding: "utf8",
        });
        expect(sealedByAge.status, sealedByAge.stderr).toBe(0);
        decryptFile(join(work, "by-age.age"), join(work, "by-age.out"), identitiesOf(readFileSync(key, "utf8")));
        expect(readFileSync(join(work, "by-age.out")).equals(readFileSync(plain))).toBe(true);
        console.log("age: a file sealed by Node opened by age, and one sealed by age opened by Node");
      } else {
        expect(process.env.CI, "CI installs age to check plugbricks' format against it").toBeUndefined();
        const made = generateIdentity();
        writeFileSync(key, `${made.identity}\n`, { mode: 0o600 });
        recipient = made.recipient;
        console.log("age: not installed here, the check against the age program is skipped");
      }
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      platform.backup = { recipients: [recipient] };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
      const sealed = cli(work, ["backup"]);
      expect(sealed.code, `${sealed.out}\n${sealed.err}`).toBe(0);
      const sealedFolder = join(work, /Backup in (.+)$/m.exec(sealed.out)![1]);
      const encrypted = readFileSync(join(sealedFolder, "orders-api.database.backup.age"));
      expect(encrypted.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
      expect(encrypted.includes(Buffer.from("PGDMP"))).toBe(false);
      await ask("an order made after the encrypted backup", "mutation { createOrder(total: 77) { id } }");
      expect(cli(work, ["restore", "orders-api", sealedFolder]).err).toContain("RESTORE_IDENTITY_REQUIRED");
      const opened = cli(work, ["restore", "orders-api", sealedFolder, "--identity", key]);
      expect(opened.code, `${opened.out}\n${opened.err}`).toBe(0);
      await until("the API to answer again", async () => (await totals().catch(() => undefined)) !== undefined, 120_000);
      expect(await totals()).toEqual(kept);
      console.log("backup: an encrypted backup restored with its age key");

      // To an object storage (stage 4): a SeaweedFS of its own, the image of the example brick, as the company's S3.
      const image = JSON.parse(readFileSync(join(pkg, "examples/seaweedfs/plugin.json"), "utf8")).services[0].image as string;
      const s3Port = 14113;
      const container = `${name}-s3`;
      spawnSync("docker", ["rm", "--force", container], { encoding: "utf8" });
      const started = spawnSync(
        "docker",
        [
          "run",
          "--detach",
          "--name",
          container,
          "--publish",
          `127.0.0.1:${s3Port}:8333`,
          "--env",
          "AWS_ACCESS_KEY_ID=backups",
          "--env",
          "AWS_SECRET_ACCESS_KEY=backups-secret",
          image,
          "server",
          "-filer",
          "-s3",
          "-ip=127.0.0.1",
          "-ip.bind=127.0.0.1",
          "-s3.ip.bind=0.0.0.0",
          "-s3.iam.readOnly=false",
          "-s3.port.iceberg=0",
          "-s3.port.lance=0",
          "-master.telemetry=false",
        ],
        { encoding: "utf8" },
      );
      expect(started.status, started.stderr).toBe(0);
      try {
        await until("SeaweedFS to answer", async () => (await get(s3Port, "/healthz")) === 200, 120_000);
        // The bucket is the company's: made here with a signed request, as an administrator would.
        const keys = { accessKeyId: "backups", secretAccessKey: "backups-secret" };
        const headers: Record<string, string> = {
          host: `127.0.0.1:${s3Port}`,
          "x-amz-date": amzDate(new Date()),
          "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        };
        headers.authorization = signature({ method: "PUT", path: "/backups", query: {}, headers }, keys, "us-east-1");
        expect((await fetch(`http://127.0.0.1:${s3Port}/backups`, { method: "PUT", headers })).status).toBe(200);

        platform.backup = {
          recipients: [recipient],
          objectStorage: { endpoint: `http://127.0.0.1:${s3Port}`, bucket: "backups", prefix: "ci" },
        };
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
        const secrets = join(work, ".secrets/secrets.env");
        writeFileSync(
          secrets,
          readFileSync(secrets, "utf8") +
            `PB_BACKUP_S3_ACCESS_KEY_ID=${keys.accessKeyId}\nPB_BACKUP_S3_SECRET_ACCESS_KEY=${keys.secretAccessKey}\n`,
        );
        const sent = cli(work, ["backup", "--keep", "1"]);
        expect(sent.code, `${sent.out}\n${sent.err}`).toBe(0);
        const location = /Backup in (s3:\/\/backups\/ci\/(\S+))$/m.exec(sent.out);
        expect(location, sent.out).not.toBeNull();
        await ask("an order made after the backup sent to the bucket", "mutation { createOrder(total: 55) { id } }");
        const back = cli(work, ["restore", "orders-api", location![2], "--identity", key]);
        expect(back.code, `${back.out}\n${back.err}`).toBe(0);
        await until("the API to answer again", async () => (await totals().catch(() => undefined)) !== undefined, 120_000);
        expect(await totals()).toEqual(kept);
        console.log(`backup: sent to ${location![1]} and restored from it by its name`);
      } finally {
        spawnSync("docker", ["rm", "--force", container], { encoding: "utf8" });
      }
    },
    600_000,
  );

  it.skipIf(!ready)(
    `pushes a brick to the CNCF registry with a password, and adds it from there by name, with the digest recorded (D62)${why}`,
    () => {
      const tools = JSON.parse(readFileSync(join(pkg, "../../tools.json"), "utf8"));
      const image = tools.images.registry.reference as string;
      const name = "pbtest-brick-oci";
      const port = 14114;
      const host = `127.0.0.1:${port}`;
      const container = `${name}-registry`;
      // htpasswd with bcrypt, as the registry reads it: user "ci", password "ci-push-only".
      const htpasswd = "ci:$2a$05$jyxdnnmFbjBBIfy5Dm6EOuLHEjtUS8qeHo6EU48feqlaQ2icBOPJq";
      spawnSync("docker", ["rm", "--force", container], { encoding: "utf8" });
      const started = spawnSync(
        "docker",
        [
          "run",
          "--detach",
          "--name",
          container,
          "--publish",
          `${host}:5000`,
          "--env",
          `HTPASSWD=${htpasswd}`,
          "--env",
          "REGISTRY_AUTH=htpasswd",
          "--env",
          "REGISTRY_AUTH_HTPASSWD_REALM=ci",
          "--env",
          "REGISTRY_AUTH_HTPASSWD_PATH=/tmp/htpasswd",
          "--entrypoint",
          "sh",
          image,
          "-c",
          'printf "%s\\n" "$HTPASSWD" > /tmp/htpasswd && exec registry serve /etc/distribution/config.yml',
        ],
        { encoding: "utf8" },
      );
      expect(started.status, started.stderr).toBe(0);
      const saved = process.env.DOCKER_CONFIG;
      try {
        const work = project(name, []);
        // No postgres folder here: the brick comes from the catalogue (a folder of that name would be taken first).
        rmSync(join(work, "postgres"), { recursive: true, force: true });
        expect(cli(work, ["init", "--name", name]).code).toBe(0);
        let answered = false;
        for (let i = 0; i < 60 && !answered; i++) {
          answered = spawnSync("docker", ["exec", container, "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:5000/"]).status === 0;
          if (!answered) spawnSync("sleep", ["1"]);
        }
        expect(answered, "the registry did not answer").toBe(true);

        // The platform team pushes with its docker login.
        const docker = join(work, "docker");
        mkdirSync(docker, { recursive: true });
        writeFileSync(
          join(docker, "config.json"),
          JSON.stringify({ auths: { [host]: { auth: Buffer.from("ci:ci-push-only").toString("base64") } } }),
        );
        process.env.DOCKER_CONFIG = docker;
        const pushed = cli(work, ["brick", "push", join(pkg, "examples/postgres"), `oci://${host}/bricks/postgres`, "--json"]);
        expect(pushed.code, `${pushed.out}\n${pushed.err}`).toBe(0);
        const { reference } = JSON.parse(pushed.out) as { reference: string };

        // A team adds it by name from its catalogue, with the platform's credentials (D51) and no docker login.
        process.env.DOCKER_CONFIG = join(work, "no-docker");
        const file = join(work, "platform.json");
        const platform = JSON.parse(readFileSync(file, "utf8"));
        platform.catalogues = [`oci://${host}/bricks`];
        platform.registries = { [host]: { secret: "bricks" } };
        writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");
        expect(ensureSecretsDir(work).ok).toBe(true);
        mkdirSync(join(work, ".secrets/registries"), { recursive: true, mode: 0o700 });
        writeFileSync(join(work, ".secrets/registries/bricks.env"), "username=ci\npassword=ci-push-only\n");
        const added = cli(work, ["add", "postgres"]);
        expect(added.code, `${added.out}\n${added.err}`).toBe(0);
        expect(JSON.parse(readFileSync(join(work, "platform.lock"), "utf8")).bricks.postgres.source).toBe(reference);
        const generated = cli(work, ["generate"]);
        expect(generated.code, `${generated.out}\n${generated.err}`).toBe(0);
        console.log(`brick push and add: ${reference}`);
      } finally {
        if (saved === undefined) delete process.env.DOCKER_CONFIG;
        else process.env.DOCKER_CONFIG = saved;
        spawnSync("docker", ["rm", "--force", container], { encoding: "utf8" });
      }
    },
    300_000,
  );
});
