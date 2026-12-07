// `plugbricks upgrade` (D60): an installed brick replaced by a newer version in one step. The version must grow; no capability that
// another brick requires may go, nor a volume (its data would be left behind); the subgraphs must compose; what the change does to the
// clients of the router is compared, and a break is refused unless it is allowed. Volumes, secrets and the port of its pages stay.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { compareVersions } from "../src/platform.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/upgrade");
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
const file = (path: string) => readFileSync(join(root, path), "utf8");
const manifest = (brick: string) => JSON.parse(file(`bricks/${brick}/plugin.json`));
type Json = Record<string, unknown> & {
  services: Record<string, unknown>[];
  provides?: unknown;
  requires?: Record<string, unknown>;
  version?: string;
};
const write = (brick: string, change: (m: Json) => void) => {
  const m = manifest(brick);
  change(m);
  writeFileSync(join(root, `bricks/${brick}/plugin.json`), JSON.stringify(m, null, 2) + "\n");
};
const schema = (change: (s: string) => string) => {
  const path = join(root, "bricks/orders-api/schema.graphql");
  writeFileSync(path, change(readFileSync(path, "utf8")));
};
const lock = () => JSON.parse(file("platform.lock"));

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api", "keycloak"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("compareVersions", () => {
  it("follows semver precedence: the numbers, then a release over its pre-releases, then the identifiers", () => {
    const order = [
      "0.9.0",
      "0.10.0",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "2.0.0",
    ];
    for (let i = 0; i < order.length; i++) {
      for (let j = 0; j < order.length; j++) {
        expect(Math.sign(compareVersions(order[i], order[j])), `${order[i]} against ${order[j]}`).toBe(Math.sign(i - j));
      }
    }
    expect(compareVersions("1.2.3+build.1", "1.2.3+build.9")).toBe(0);
  });
});

describe("upgrade", () => {
  it("replaces the brick by its newer version: the lock, the installed copy, and what status says", () => {
    const before = lock().bricks["orders-api"];
    write("orders-api", (m) => (m.version = "0.2.0"));
    schema((s) => s.replace("  createdBy: String\n", "  createdBy: String\n  currency: String\n"));
    const r = cli(["upgrade", "orders-api"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`Upgraded orders-api from ${before.version} to 0.2.0`);
    expect(r.out).toMatch(/SAFE\s+Object field 'Order.currency' was added/);
    expect(r.out).toContain("0 breaking, 0 dangerous, 1 safe");
    expect(r.out).toContain("its volumes and secrets are kept");
    expect(lock().bricks["orders-api"].version).toBe("0.2.0");
    expect(lock().bricks["orders-api"].integrity).not.toBe(before.integrity);
    expect(JSON.parse(file(".platform/bricks/orders-api/plugin.json")).version).toBe("0.2.0");
    expect(file(".platform/bricks/orders-api/schema.graphql")).toContain("currency: String");
    const status = cli(["status"]);
    expect(status.code, status.err).toBe(0);
    expect(status.out).toContain("0.2.0");
    // The platform still generates, and a second upgrade has nothing to do.
    expect(cli(["generate"]).code).toBe(0);
    expect(cli(["upgrade", "orders-api"]).out).toContain("orders-api 0.2.0 is already installed; nothing changed");
  });

  it("keeps the secrets and the volumes: they are named after the brick, and no volume is touched", () => {
    expect(cli(["generate"]).code).toBe(0);
    const secrets = file(".secrets/secrets.env");
    const volumes = lock().retainedVolumes;
    write("postgres", (m) => (m.version = "1.0.1"));
    const r = cli(["upgrade", "postgres"]);
    expect(r.code, r.err).toBe(0);
    expect(file(".secrets/secrets.env")).toBe(secrets);
    expect(lock().retainedVolumes).toEqual(volumes);
    expect(lock().pendingDeletion).toEqual([]);
    expect(lock().bricks.postgres.volumes).toEqual([{ service: "db", name: "data", retention: "retain" }]);
    expect(lock().capabilities.database).toBe("postgres");
    expect(cli(["generate"]).code).toBe(0);
    expect(file(".secrets/secrets.env")).toBe(secrets);
  });

  it("keeps the port of the pages of a web brick", () => {
    expect(cli(["add", "keycloak"]).code).toBe(0);
    const port = JSON.parse(file("platform.json")).bricks.keycloak.webPort;
    expect(port).toBeGreaterThan(0);
    write("keycloak", (m) => (m.version = "9.9.9"));
    expect(cli(["upgrade", "keycloak"]).code).toBe(0);
    expect(JSON.parse(file("platform.json")).bricks.keycloak.webPort).toBe(port);
  });

  it("takes the new version from a name of bricks/ or from a path, as add does", () => {
    mkdirSync(join(work, "elsewhere"), { recursive: true });
    cpSync(join(root, "bricks/orders-api"), join(work, "elsewhere/orders-api"), { recursive: true });
    const m = JSON.parse(readFileSync(join(work, "elsewhere/orders-api/plugin.json"), "utf8"));
    m.version = "0.3.0";
    writeFileSync(join(work, "elsewhere/orders-api/plugin.json"), JSON.stringify(m));
    const r = cli(["upgrade", "orders-api", "../elsewhere/orders-api"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("to 0.3.0");
    expect(JSON.parse(file("platform.json")).bricks["orders-api"].source).toContain("elsewhere/orders-api");
  });

  it("checks everything and writes nothing with --dry-run", () => {
    write("orders-api", (m) => (m.version = "0.2.0"));
    schema((s) => s.replace("  createdBy: String\n", "  createdBy: String\n  currency: String\n"));
    const files = [file("platform.json"), file("platform.lock"), file(".platform/bricks/orders-api/plugin.json")];
    const r = cli(["upgrade", "orders-api", "--dry-run"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Would upgrade orders-api");
    expect(r.out).toContain("nothing was written");
    expect([file("platform.json"), file("platform.lock"), file(".platform/bricks/orders-api/plugin.json")]).toEqual(files);
    // A dry run refuses what the real one refuses.
    schema((s) => s.replace("  total: Float!\n", ""));
    expect(cli(["upgrade", "orders-api", "--dry-run"]).code).toBe(1);
  });
});

describe("what upgrade refuses", () => {
  it("a version that does not grow, whatever else changed", () => {
    schema((s) => s + "\n# edited\n");
    const same = cli(["upgrade", "orders-api"]);
    expect(same.code).toBe(1);
    expect(same.err).toContain("UPGRADE_VERSION_NOT_NEWER");
    expect(same.err).toContain("is not newer than the installed");
    write("orders-api", (m) => (m.version = "0.0.1"));
    expect(cli(["upgrade", "orders-api"]).err).toContain("UPGRADE_VERSION_NOT_NEWER");
  });

  it("a break for the clients of the router, unless it is allowed, and says which", () => {
    write("orders-api", (m) => (m.version = "0.2.0"));
    schema((s) => s.replace("  status: String!\n", ""));
    const refused = cli(["upgrade", "orders-api"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("UPGRADE_BREAKING");
    expect(refused.err).toContain("Object field 'Order.status' was removed");
    expect(lock().bricks["orders-api"].version).not.toBe("0.2.0");
    const allowed = cli(["upgrade", "orders-api", "--allow-breaking"]);
    expect(allowed.code, allowed.err).toBe(0);
    expect(allowed.out).toMatch(/BREAKING\s+Object field 'Order.status' was removed/);
    expect(lock().bricks["orders-api"].version).toBe("0.2.0");
  });

  it("a capability that another brick requires, a volume, a requirement nobody provides", () => {
    // The capability is renamed: what required "database" finds no provider.
    write("postgres", (m) => {
      m.version = "1.1.0";
      m.provides = { db: (m.provides as Record<string, unknown>).database };
    });
    const dropped = cli(["upgrade", "postgres"]);
    expect(dropped.code).toBe(1);
    expect(dropped.err).toContain("UPGRADE_CAPABILITY_DROPPED");
    expect(dropped.err).toContain("orders-api");

    write("postgres", (m) => {
      m.provides = JSON.parse(readFileSync(join(pkg, "examples/postgres/plugin.json"), "utf8")).provides;
      delete m.services[0].volumes;
    });
    const volume = cli(["upgrade", "postgres"]);
    expect(volume.code).toBe(1);
    expect(volume.err).toContain("UPGRADE_VOLUME_DROPPED");
    expect(volume.err).toContain("db/data");

    write("orders-api", (m) => {
      m.version = "0.2.0";
      m.requires = { ...m.requires, cache: {} };
    });
    expect(cli(["upgrade", "orders-api"]).err).toContain("REQUIRED_CAPABILITY_MISSING");
  });

  it("a brick that is not installed, a folder that holds another brick, and a path that is not one", () => {
    cpSync(join(pkg, "examples/redis"), join(root, "bricks/redis"), { recursive: true });
    expect(cli(["upgrade", "redis"]).err).toContain("BRICK_NOT_INSTALLED");
    expect(cli(["upgrade", "stranger"]).err).toContain("BRICK_NOT_IN_FOLDER");
    expect(cli(["upgrade", "orders-api", "postgres"]).err).toContain("BRICK_NAME_MISMATCH");
    expect(cli(["upgrade", "orders-api", "../nowhere"]).code).toBe(1);
    expect(cli(["upgrade"]).code).toBe(2);
    expect(cli(["upgrade", "a", "b", "c"]).code).toBe(2);
    expect(cli(["generate", "--dry-run"]).err).toContain("--dry-run only applies to");
  });

  it("takes the lock like the other commands that change the platform", () => {
    mkdirSync(join(root, ".platform"), { recursive: true });
    write("orders-api", (m) => (m.version = "0.2.0"));
    expect(existsSync(join(root, ".platform/lock"))).toBe(false);
    expect(cli(["upgrade", "orders-api"]).code).toBe(0);
    // Released when it is done.
    expect(existsSync(join(root, ".platform/lock"))).toBe(false);
  });
});
