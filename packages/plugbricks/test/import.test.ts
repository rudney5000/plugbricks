// `plugbricks import <supergraph.yaml>` (D66): the subgraphs of an Apollo federation, one brick each in bricks/, without moving
// the services. What is read from the file Rover reads, what is changed and said (a name, a loopback address), what is refused and
// named while the others go on, and that nothing the file holds that is secret is written.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/import");
const root = join(work, "demo");

const PRODUCTS = `extend schema @link(url: "https://specs.apollo.dev/federation/v2.5", import: ["@key"])
type Product @key(fields: "id") { id: ID! name: String! }
type Query { products: [Product!]! }
`;
// Federation 1 style: it extends the entity that the products subgraph defines, so it composes once that one is in.
const REVIEWS = `type Review { id: ID! body: String! }
extend type Product @key(fields: "id") { id: ID! @external reviews: [Review!]! }
`;
const CONFLICT = `extend schema @link(url: "https://specs.apollo.dev/federation/v2.5", import: ["@key"])
type Product { id: ID! name: Int! }
`;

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
const file = (path: string) => readFileSync(join(root, path), "utf8");
const brick = (name: string) => JSON.parse(file(`bricks/${name}/plugin.json`));
const supergraph = (yaml: string) => writeFileSync(join(work, "supergraph.yaml"), yaml);
const schema = (name: string, text: string) => writeFileSync(join(work, name), text);

let server: ChildProcess | undefined;
afterEach(() => {
  server?.kill();
  server = undefined;
});

/** A subgraph that serves its SDL on `_service { sdl }`, in a process of its own (the CLI waits for it, so it cannot share ours). */
async function subgraph(sdl: string, token?: string): Promise<string> {
  const script = `
    const http = require("node:http");
    const [sdl, token] = process.argv.slice(1);
    http.createServer((req, res) => {
      if (token && req.headers.authorization !== "Bearer " + token) { res.writeHead(401); res.end("no"); return; }
      req.resume();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { _service: { sdl } } }));
    }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
  server = spawn(process.execPath, ["-e", script, sdl, token ?? ""], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<string>((resolve) => server!.stdout!.once("data", (d) => resolve(String(d).trim())));
  return `http://127.0.0.1:${port}/graphql`;
}

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  schema("products.graphql", PRODUCTS);
  schema("reviews.graphql", REVIEWS);
});

describe("import", () => {
  it("writes one brick per subgraph, with its address and its schema, and adds them: nothing of the services moves", () => {
    supergraph(`federation_version: =2.9.0
subgraphs:
  products:
    routing_url: https://products.example.com/graphql
    schema: { file: ./products.graphql }
  reviews:
    routing_url: https://reviews.example.com/graphql
    schema: { file: ./reviews.graphql }
`);
    const r = cli(["import", "../supergraph.yaml"]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain("note: federation_version =2.9.0 is not used");
    expect(r.out).toContain("Imported 2 subgraph(s)");
    expect(r.out).toContain("Nothing of your services moved");
    expect(brick("products")).toMatchObject({
      name: "products",
      version: "0.1.0",
      services: [],
      subgraph: { url: "https://products.example.com/graphql", schema: "schema.graphql" },
    });
    expect(file("bricks/products/schema.graphql")).toBe(PRODUCTS);
    expect(Object.keys(JSON.parse(file("platform.lock")).bricks).sort()).toEqual(["products", "reviews"]);
    expect(JSON.parse(file("platform.lock")).federation.subgraphs).toEqual(["products", "reviews"]);
    // No service starts for them, and the platform generates a router in front.
    expect(cli(["status"]).out).toContain("external subgraph at https://products.example.com/graphql, not supervised");
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".generated/compose/router-config.json")).toContain("https://reviews.example.com/graphql");
    expect(existsSync(join(root, ".generated/compose/compose.yaml"))).toBe(true);
  });

  it("adds a subgraph that needs another one after it, whatever the order of the file", () => {
    supergraph(`subgraphs:
  a-reviews: { routing_url: "https://r.example.com/graphql", schema: { file: ./reviews.graphql } }
  b-products: { routing_url: "https://p.example.com/graphql", schema: { file: ./products.graphql } }
`);
    const r = cli(["import", "../supergraph.yaml"]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain("Imported 2 subgraph(s)");
    expect(Object.keys(JSON.parse(file("platform.lock")).bricks).sort()).toEqual(["a-reviews", "b-products"]);
  });

  it("rewrites an address on this machine and says so, and leaves the others as they were written", () => {
    supergraph(`subgraphs:
  products: { routing_url: "http://localhost:4001/graphql", schema: { file: ./products.graphql } }
  reviews: { routing_url: "http://127.0.0.1:4002", schema: { file: ./reviews.graphql } }
`);
    const r = cli(["import", "../supergraph.yaml"]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(brick("products").subgraph.url).toBe("http://host.docker.internal:4001/graphql");
    // No slash added to what had none.
    expect(brick("reviews").subgraph.url).toBe("http://host.docker.internal:4002");
    expect(r.out).toContain("localhost became host.docker.internal");
    expect(r.out).toContain("127.0.0.1 became host.docker.internal");
  });

  it("names a brick as a brick is named, says so, and refuses two that become one or a name that cannot be", () => {
    supergraph(`subgraphs:
  Product_Catalog: { routing_url: "https://p.example.com/graphql", schema: { file: ./products.graphql } }
  product-catalog: { routing_url: "https://q.example.com/graphql", schema: { file: ./reviews.graphql } }
  "9lives": { routing_url: "https://n.example.com/graphql", schema: { file: ./reviews.graphql } }
`);
    const r = cli(["import", "../supergraph.yaml"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Product_Catalog -> brick product-catalog");
    expect(r.out).toContain("named product-catalog: a brick name is lowercase letters, digits and dashes");
    expect(r.out).toMatch(/Not imported:[\s\S]*9lives: "9lives" cannot become a brick name/);
    expect(r.out).toMatch(/product-catalog: a brick named product-catalog exists already/);
    expect(Object.keys(JSON.parse(file("platform.lock")).bricks)).toEqual(["product-catalog"]);
  });

  it("reads the schema from the service once, with the header that an introspection asks for, and writes that header nowhere", async () => {
    const url = await subgraph(PRODUCTS, "t0ken-s3cret");
    supergraph(`subgraphs:
  products:
    routing_url: ${url}
    schema:
      subgraph_url: ${url}
      introspection_headers:
        Authorization: Bearer \${env.PRODUCTS_TOKEN}
`);
    const missing = cli(["import", "../supergraph.yaml"]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("the variable PRODUCTS_TOKEN is not set");
    process.env.PRODUCTS_TOKEN = "t0ken-s3cret";
    try {
      const r = cli(["import", "../supergraph.yaml"]);
      expect(r.code, r.out + r.err).toBe(0);
      expect(r.out).toContain("schema from the service");
      expect(file("bricks/products/schema.graphql")).toBe(PRODUCTS);
      // The address of a service of this machine is the router's to call as host.docker.internal.
      expect(brick("products").subgraph.url).toBe(url.replace("127.0.0.1", "host.docker.internal"));
      // Nothing of the header, nor of the variable's value, is in the project.
      const all = [
        file("bricks/products/plugin.json"),
        file("bricks/products/schema.graphql"),
        file("platform.json"),
        file("platform.lock"),
      ];
      for (const text of all) expect(text).not.toContain("t0ken-s3cret");
      expect(r.out + r.err).not.toContain("t0ken-s3cret");
    } finally {
      delete process.env.PRODUCTS_TOKEN;
    }
  });

  it("expands ${env.NAME} and ${env.NAME:-default}, and refuses what else is written between ${ and }", () => {
    supergraph(`subgraphs:
  products: { routing_url: "https://\${env.PB_TEST_HOST:-products.example.com}/graphql", schema: { file: ./products.graphql } }
  reviews: { routing_url: "https://r.example.com/graphql", schema: { file: "\${file.reviews.graphql}" } }
`);
    const r = cli(["import", "../supergraph.yaml"]);
    expect(r.code).toBe(1);
    expect(brick("products").subgraph.url).toBe("https://products.example.com/graphql");
    expect(r.out).toContain("reviews: ${file.reviews.graphql} is not understood");
  });

  it("names a subgraph it cannot import, with its reason, and imports the others (exit 1)", () => {
    schema("conflict.graphql", CONFLICT);
    supergraph(`subgraphs:
  products: { routing_url: "https://p.example.com/graphql", schema: { file: ./products.graphql } }
  graphos: { schema: { graphref: "mygraph@current", subgraph: graphos } }
  nofile: { routing_url: "https://n.example.com/graphql", schema: { file: ./absent.graphql } }
  both: { routing_url: "https://b.example.com/graphql", schema: { file: ./products.graphql, subgraph_url: "http://x" } }
  creds: { routing_url: "https://user:pw@c.example.com/graphql", schema: { file: ./products.graphql } }
  conflict: { routing_url: "https://c.example.com/graphql", schema: { file: ./conflict.graphql } }
  notaurl: { routing_url: "ftp://x", schema: { file: ./products.graphql } }
`);
    const r = cli(["import", "../supergraph.yaml"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Imported 1 subgraph(s)");
    expect(r.out).toMatch(/graphos: its schema is a GraphOS graph ref, which needs an Apollo API key/);
    expect(r.out).toMatch(/nofile: its schema file \.\/absent\.graphql does not exist/);
    expect(r.out).toMatch(/both: its schema must be a file or a subgraph_url, one of the two/);
    expect(r.out).toMatch(/creds: its routing_url carries a user name or a password/);
    expect(r.out).toMatch(/notaurl: its routing_url is not an http or https address/);
    expect(r.out).toMatch(
      /conflict: the subgraphs of the installed bricks do not compose: Each instance of a shared field must resolve identically/,
    );
    expect(r.out).not.toContain("pw@");
    // What was refused leaves nothing behind in bricks/.
    expect(readdirSync(join(root, "bricks"))).toEqual(["products"]);
    expect(Object.keys(JSON.parse(file("platform.lock")).bricks)).toEqual(["products"]);
  });

  it("does not overwrite a folder of bricks/, nor take the name of an installed brick", () => {
    mkdirSync(join(root, "bricks/products"), { recursive: true });
    writeFileSync(join(root, "bricks/products/keep.txt"), "mine");
    supergraph(`subgraphs:
  products: { routing_url: "https://p.example.com/graphql", schema: { file: ./products.graphql } }
`);
    const r = cli(["import", "../supergraph.yaml"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("bricks/products exists already: it is not overwritten");
    expect(file("bricks/products/keep.txt")).toBe("mine");
    rmSync(join(root, "bricks/products"), { recursive: true });
    expect(cli(["import", "../supergraph.yaml"]).code).toBe(0);
    const again = cli(["import", "../supergraph.yaml"]);
    expect(again.code).toBe(1);
    expect(again.out).toContain("a brick named products exists already");
  });

  it("refuses a file that is not one, with what is wrong, and does not touch the project", () => {
    expect(cli(["import", "../absent.yaml"]).err).toContain("IMPORT_FILE_UNREADABLE");
    supergraph("subgraphs: [unclosed");
    expect(cli(["import", "../supergraph.yaml"]).err).toContain("not valid YAML");
    supergraph("federation_version: 2\n");
    expect(cli(["import", "../supergraph.yaml"]).err).toContain('no "subgraphs" to import');
    expect(cli(["import"]).code).toBe(2);
    expect(cli(["import", "a", "b"]).code).toBe(2);
    expect(readdirSync(root).sort()).toEqual([".platform", "platform.json", "platform.lock"]);
  });
});
