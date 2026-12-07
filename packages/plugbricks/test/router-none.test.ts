// Keeping one's own router (D67): `router.kind: "none"`. plugbricks renders no router; the subgraphs are published for the router of
// the team, each only when its brick checks the token itself; their ports are written by `add`; the NetworkPolicies let the team's pods
// in; and `export rover` writes the supergraph.yaml that Rover and GraphOS read. No Docker and no cluster: what is rendered and refused.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/router-none");
const root = join(work, "demo");

function cli(args: string[], cwd = root) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { random: () => "s3cr3t" },
  });
  return { code, out, err };
}
type PlatformJson = {
  router?: Record<string, unknown>;
  kubernetes?: Record<string, unknown>;
  bricks: Record<string, Record<string, unknown>>;
};
const edit = (change: (p: PlatformJson) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8")) as PlatformJson;
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const platform = () => JSON.parse(readFileSync(join(root, "platform.json"), "utf8")) as PlatformJson;
const file = (path: string) => readFileSync(join(root, path), "utf8");
const none = () => edit((p) => (p.router = { ...p.router, kind: "none" }));

/** A project with postgres, keycloak (it checks tokens: the provider of oidc) and orders-api, with the router of one's own. */
function setUp(bricks: string[] = ["postgres", "keycloak", "orders-api"], kindNone = true) {
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "keycloak", "orders-api", "catalog-grpc", "stock-rest"]) {
    cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  }
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  if (kindNone) none();
  for (const b of bricks) {
    const r = cli(["add", b]);
    expect(r.code, `${b}: ${r.err}`).toBe(0);
  }
}

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("a router of one's own", () => {
  it("renders no router, publishes the subgraph on the loopback at the port add wrote, and says so in status", () => {
    setUp();
    // Written by add, like a webPort: the first free port from 4001, and nothing for a brick that serves no subgraph.
    expect(platform().bricks["orders-api"].subgraphPort).toBe(4001);
    expect(platform().bricks.postgres.subgraphPort).toBeUndefined();
    expect(cli(["status"]).out).toContain("subgraph published on 127.0.0.1:4001, for your own router");
    const r = cli(["generate"]);
    expect(r.code, r.err).toBe(0);
    const text = file(".generated/compose/compose.yaml");
    expect(text).not.toMatch(/^ {2}router:/m);
    expect(existsSync(join(root, ".generated/compose/router-config.json"))).toBe(false);
    expect(text).toMatch(/target: 4000\n\s+published: "4001"\n\s+host_ip: "127.0.0.1"/);
    // The token check is the service's own (D20): it was given its provider's address.
    expect(text).toContain("OIDC_");
  });

  it("changes nothing without it: plugbricks' router, and no port for a subgraph", () => {
    setUp(["postgres", "keycloak", "orders-api"], false);
    expect(platform().bricks["orders-api"].subgraphPort).toBeUndefined();
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).toMatch(/^ {2}router:/m);
    expect(cli(["status"]).out).not.toContain("published on 127.0.0.1");
  });

  it("refuses a subgraph whose brick would answer anyone, a gRPC one, and a port that is missing or taken", () => {
    setUp(["postgres", "orders-api"]);
    const open = cli(["generate"]);
    expect(open.code).toBe(1);
    expect(open.err).toContain("ROUTER_NONE_OPEN_SUBGRAPH");
    expect(open.err).toContain('"orders-api"');
    expect(open.err).toContain("require oidc");

    expect(cli(["add", "keycloak"]).code).toBe(0);
    expect(cli(["generate"]).code).toBe(0);
    edit((p) => delete p.bricks["orders-api"].subgraphPort);
    const missing = cli(["generate"]);
    expect(missing.err).toContain("SUBGRAPH_PORT_MISSING");
    expect(missing.err).toContain("4001 is free");
    edit((p) => (p.bricks["orders-api"].subgraphPort = platform().bricks.keycloak.webPort));
    expect(cli(["status"]).err).toContain("WEB_PORT_CONFLICT");

    edit((p) => (p.bricks["orders-api"].subgraphPort = 4001));
    expect(cli(["add", "catalog-grpc"]).code).toBe(0);
    const grpc = cli(["generate"]);
    expect(grpc.err).toContain("ROUTER_NONE_GRPC");
  });

  it("does not take the port of the router, which there is none of, and keeps writing the next free one", () => {
    setUp(["postgres", "keycloak", "orders-api"]);
    edit((p) => (p.router = { kind: "none", port: 4001 }));
    expect(cli(["status"]).code).toBe(0);
    expect(cli(["add", "stock-rest"]).code).toBe(0);
    // A subgraph served by a service of its own gets the next port; one that runs elsewhere gets none.
    expect(platform().bricks["stock-rest"]?.subgraphPort).toBeUndefined();
  });

  it("leaves a subgraph that runs elsewhere (D33) as it is, and takes its brick's port on upgrade", () => {
    setUp();
    mkdirSync(join(root, "bricks/remote"), { recursive: true });
    writeFileSync(join(root, "bricks/remote/schema.graphql"), "type Query { remote: String }\n");
    writeFileSync(
      join(root, "bricks/remote/plugin.json"),
      JSON.stringify({
        name: "remote",
        version: "1.0.0",
        services: [],
        subgraph: { url: "https://remote.example.com/graphql", schema: "schema.graphql" },
      }),
    );
    expect(cli(["add", "remote"]).code).toBe(0);
    expect(platform().bricks.remote.subgraphPort).toBeUndefined();
    expect(cli(["generate"]).code).toBe(0);
    // A brick installed before the router became the team's has no port: upgrade writes it.
    edit((p) => delete p.bricks["orders-api"].subgraphPort);
    const m = JSON.parse(file("bricks/orders-api/plugin.json"));
    m.version = "9.9.9";
    writeFileSync(join(root, "bricks/orders-api/plugin.json"), JSON.stringify(m, null, 2) + "\n");
    expect(cli(["upgrade", "orders-api"]).code).toBe(0);
    expect(platform().bricks["orders-api"].subgraphPort).toBe(4001);
  });
});

describe("Kubernetes", () => {
  it("publishes nothing but the Service, and with NetworkPolicies lets the pods of the team's router in, and no other", () => {
    setUp();
    edit((p) => (p.kubernetes = { networkPolicies: true }));
    const refused = cli(["generate", "--runtime", "k8s"]);
    expect(refused.err).toContain("ROUTER_NONE_NO_CALLER");
    edit((p) => (p.router = { ...p.router, allowFrom: [{ namespace: "apollo", podLabels: { app: "router" } }, { namespace: "gateway" }] }));
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    const text = file(".generated/k8s/resources.yaml");
    expect(text).not.toContain("name: router\n");
    const policy = text.split("---\n").find((d) => d.includes("kind: NetworkPolicy") && d.includes("name: orders-api-app"))!;
    expect(policy).toContain("kubernetes.io/metadata.name: apollo");
    expect(policy).toContain("app: router");
    expect(policy).toContain("kubernetes.io/metadata.name: gateway");
    // The other pods take in nothing from outside.
    const postgres = text.split("---\n").find((d) => d.includes("kind: NetworkPolicy") && d.includes("name: postgres-db"))!;
    expect(postgres).not.toContain("apollo");
    // Without NetworkPolicies there is nothing to allow: the Service is reached in the cluster.
    edit((p) => (p.kubernetes = {}));
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(file(".generated/k8s/resources.yaml")).not.toContain("kind: NetworkPolicy");
  });
});

describe("what platform.json may say", () => {
  it("refuses the way in to a router that is not there, a caller that names nobody, and allowFrom without kind none", () => {
    setUp(["postgres"]);
    edit((p) => (p.router = { kind: "none", tls: { certificate: "a", key: "b" } }));
    expect(cli(["status"]).err).toContain("ROUTER_NONE_SETTING");
    edit((p) => (p.router = { kind: "none", allowFrom: [{ podLabels: {} }] }));
    expect(cli(["status"]).code).toBe(1);
    edit((p) => (p.router = { kind: "none", allowFrom: [{}] }));
    expect(cli(["status"]).code).toBe(1);
    edit((p) => (p.router = { allowFrom: [{ namespace: "apollo" }] }));
    expect(cli(["status"]).err).toContain("ROUTER_NONE_ONLY");
    edit((p) => (p.router = { kind: "other" }));
    expect(cli(["status"]).err).toContain("PLATFORM_FILE_INVALID");
  });

  it("is chosen by environment: plugbricks' router in development, one's own in production (D53)", () => {
    setUp(["postgres", "keycloak", "orders-api"], false);
    mkdirSync(join(root, "environments"), { recursive: true });
    writeFileSync(
      join(root, "environments/production.json"),
      JSON.stringify({ router: { kind: "none" }, bricks: { "orders-api": { subgraphPort: 4010 } } }),
    );
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".generated/compose/compose.yaml")).toMatch(/^ {2}router:/m);
    const prod = cli(["generate", "--env", "production"]);
    expect(prod.code, prod.err).toBe(0);
    const text = file(".generated/compose/compose.yaml");
    expect(text).not.toMatch(/^ {2}router:/m);
    expect(text).toMatch(/published: "4010"/);
    expect(platform().router?.kind).toBeUndefined();
  });
});

describe("export rover", () => {
  it("writes the supergraph.yaml with the addresses of the runtime and a copy of each schema, and never overwrites", () => {
    setUp();
    mkdirSync(join(root, "bricks/remote"), { recursive: true });
    writeFileSync(join(root, "bricks/remote/schema.graphql"), "type Query { remote: String }\n");
    writeFileSync(
      join(root, "bricks/remote/plugin.json"),
      JSON.stringify({
        name: "remote",
        version: "1.0.0",
        services: [],
        subgraph: { url: "https://remote.example.com/graphql", schema: "schema.graphql" },
      }),
    );
    expect(cli(["add", "remote"]).code).toBe(0);
    const r = cli(["export", "rover", "out/supergraph.yaml"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("orders-api: http://127.0.0.1:4001/graphql");
    expect(r.out).toContain("remote: https://remote.example.com/graphql (runs elsewhere)");
    const yaml = file("out/supergraph.yaml");
    expect(yaml).toContain("federation_version: 2");
    expect(yaml).toMatch(/orders-api:\n\s+routing_url: http:\/\/127.0.0.1:4001\/graphql\n\s+schema:\n\s+file: "?\.\/orders-api\.graphql"?/);
    expect(yaml).toContain("routing_url: https://remote.example.com/graphql");
    expect(file("out/orders-api.graphql")).toBe(file(".platform/bricks/orders-api/schema.graphql"));
    // Not overwritten.
    const again = cli(["export", "rover", "out/supergraph.yaml"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("EXPORT_FILE_EXISTS");
    // On Kubernetes: the Service of the namespace.
    const k8s = cli(["export", "rover", "k8s/supergraph.yaml", "--runtime", "k8s", "--namespace", "shop"]);
    expect(k8s.code, k8s.err).toBe(0);
    expect(file("k8s/supergraph.yaml")).toContain("routing_url: http://demo-orders-api-app.shop.svc.cluster.local:4000/graphql");
  });

  it("is what import reads back: the same subgraphs, the same schemas", () => {
    setUp();
    expect(cli(["export", "rover", "out/supergraph.yaml"]).code).toBe(0);
    const fresh = join(work, "fresh");
    mkdirSync(fresh, { recursive: true });
    expect(cli(["init", "--name", "fresh"], fresh).code).toBe(0);
    const imported = cli(["import", join(root, "out/supergraph.yaml")], fresh);
    expect(imported.code, imported.out + imported.err).toBe(0);
    expect(imported.out).toContain("orders-api");
    expect(readFileSync(join(fresh, "bricks/orders-api/schema.graphql"), "utf8")).toBe(file("out/orders-api.graphql"));
  });

  it("refuses when plugbricks has its own router, or when nothing is published", () => {
    setUp(["postgres", "keycloak", "orders-api"], false);
    expect(cli(["export", "rover", "out/supergraph.yaml"]).err).toContain("EXPORT_ROVER_NEEDS_NONE");
    none();
    expect(cli(["remove", "orders-api"]).code).toBe(0);
    expect(cli(["export", "rover", "out/supergraph.yaml"]).err).toContain("EXPORT_ROVER_NOTHING");
    expect(existsSync(join(root, "out"))).toBe(false);
  });
});
