// Bricks in an OCI registry (D62): the reference, the archive of a brick, `brick push`, `add oci://…`, the catalogues of
// platform.json, and the credentials. Against two registries of test/helpers/fake-registry.ts, each in a process of its
// own: one open, one that asks for a Bearer token as Harbor, GitLab and Docker Hub do. CI also pushes to and pulls from
// the CNCF registry itself (e2e-compose-core).
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { packBrick, parseBrickReference, registryCredentials, unpackBrick } from "../src/brick-oci.js";
import { main } from "../src/cli.js";
import { defaultExec, type Exec } from "../src/runtime.js";
import { BRICK_ARTIFACT_TYPE, OCI_MANIFEST } from "../src/oci.js";
import { brickIntegrity, contractRefresh, PlugbricksError } from "../src/platform.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/brick-oci");
const root = join(work, "demo");
const POSTGRES = join(pkg, "examples/postgres");
const USER = "robot$platform";
const PASSWORD = "s3cr3t-token";

function cli(args: string[], cwd = root) {
  let out = "";
  let err = "";
  const code = main(args, { cwd, stdout: (s) => (out += s + "\n"), stderr: (s) => (err += s + "\n") });
  return { code, out, err };
}
const codes = (err: string) => [...err.matchAll(/^error (\w+)/gm)].map((m) => m[1]);
type Json = ReturnType<typeof JSON.parse>;
const json = (file: string): Json => JSON.parse(readFileSync(join(root, file), "utf8"));
const editPlatform = (change: (p: Json) => void) => {
  const p = json("platform.json");
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return (e as PlugbricksError).issues.map((i) => i.code);
  }
  throw new Error("expected a refusal");
};

/** A brick folder: the example postgres, with another version and a changed line when asked. */
function brick(version = "1.0.0", name = "postgres"): string {
  const dir = join(work, "src", `${name}-${version}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(POSTGRES, dir, { recursive: true });
  const m = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
  m.version = version;
  m.name = name;
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(m, null, 2) + "\n");
  return dir;
}

interface Registry {
  host: string;
  process: ChildProcess;
}
function startRegistry(env: Record<string, string> = {}): Promise<Registry> {
  const child = spawn(process.execPath, ["--no-warnings", join(pkg, "test/helpers/fake-registry.ts")], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    child.stdout!.once("data", (d: Buffer) => resolve({ host: `127.0.0.1:${d.toString().trim()}`, process: child }));
    child.once("error", reject);
  });
}

let open: Registry;
let locked: Registry;
let dockerConfig: string;
const savedDockerConfig = process.env.DOCKER_CONFIG;
beforeAll(async () => {
  open = await startRegistry();
  locked = await startRegistry({ FAKE_REGISTRY_USER: USER, FAKE_REGISTRY_PASSWORD: PASSWORD });
});
afterAll(() => {
  open.process.kill();
  locked.process.kill();
  if (savedDockerConfig === undefined) delete process.env.DOCKER_CONFIG;
  else process.env.DOCKER_CONFIG = savedDockerConfig;
});
beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  // No docker login of the machine's: each test says what it gives.
  dockerConfig = join(work, "docker");
  mkdirSync(dockerConfig, { recursive: true });
  process.env.DOCKER_CONFIG = dockerConfig;
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
});
const login = (host: string) =>
  writeFileSync(
    join(dockerConfig, "config.json"),
    JSON.stringify({ auths: { [host]: { auth: Buffer.from(`${USER}:${PASSWORD}`).toString("base64") } } }),
  );

describe("a brick reference", () => {
  it("names a registry, a repository, a version or a digest", () => {
    const d = `sha256:${"a".repeat(64)}`;
    expect(parseBrickReference("oci://harbor.example.com/bricks/postgres:1.2.0")).toEqual({
      registry: "harbor.example.com",
      repository: "bricks/postgres",
      tag: "1.2.0",
    });
    expect(parseBrickReference(`oci://localhost:5000/postgres@${d}`)).toEqual({
      registry: "localhost:5000",
      repository: "postgres",
      digest: d,
    });
    expect(parseBrickReference(`oci://r.example.com/a/b/postgres:1.0.0@${d}`)).toMatchObject({ tag: "1.0.0", digest: d });
    for (const bad of [
      "harbor.example.com/bricks/postgres",
      "oci://postgres",
      "oci://harbor.example.com/Bricks/postgres",
      "oci://harbor.example.com/bricks/postgres:-1",
      "oci://harbor.example.com/bricks/postgres@sha256:short",
      "oci://user:pass@harbor.example.com/bricks/postgres",
    ])
      expect(
        refusal(() => parseBrickReference(bad)),
        bad,
      ).toEqual(["OCI_REFERENCE_INVALID"]);
    // A catalogue is a place, not a brick.
    expect(refusal(() => parseBrickReference("oci://harbor.example.com/bricks:1.0.0", true))).toEqual(["OCI_REFERENCE_INVALID"]);
  });
});

describe("the archive of a brick", () => {
  it("is the same bytes for the same files, whatever their line endings and times, and gives back what add hashes", () => {
    const a = brick();
    const b = join(work, "src", "copy");
    cpSync(a, b, { recursive: true });
    // A checkout on Windows: CRLF line endings, as add normalises them.
    const m = join(b, "plugin.json");
    writeFileSync(m, readFileSync(m, "utf8").replace(/\n/g, "\r\n"));
    const packed = packBrick(a, "postgres");
    expect(packBrick(b, "postgres").equals(packed)).toBe(true);
    const out = mkdtempSync(join(tmpdir(), "plugbricks-test-"));
    try {
      unpackBrick(packed, out, "test");
      expect(brickIntegrity(out, "postgres")).toBe(brickIntegrity(a, "postgres"));
      // The provisioning script keeps its executable bit.
      expect(readFileSync(join(out, "provision/create-database.sh"), "utf8")).toContain("#!");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("holds plain files with paths inside the brick, or is refused", () => {
    const entry = (name: string, data: string, type = "0") => {
      const h = Buffer.alloc(512);
      h.write(name, 0, 100);
      h.write("0000644\0", 100);
      h.write("0000000\0", 108);
      h.write("0000000\0", 116);
      h.write(Buffer.byteLength(data).toString(8).padStart(11, "0") + "\0", 124);
      h.write("00000000000\0", 136);
      h.write("        ", 148);
      h.write(type, 156);
      h.write("ustar\0", 257);
      h.write("00", 263);
      let sum = 0;
      for (const b of h) sum += b;
      h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
      const body = Buffer.from(data);
      return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
    };
    const tar = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
    const manifest = entry("plugin.json", "{}");
    const cases: [string, Buffer][] = [
      ["a link", tar(manifest, entry("link", "", "2"))],
      ["outside the brick", tar(manifest, entry("../escape.sh", "x"))],
      ["an absolute path", tar(manifest, entry("/etc/cron.d/x", "x"))],
      ["twice the same file", tar(manifest, entry("plugin.json", "{}"))],
      ["no plugin.json", tar(entry("README.md", "x"))],
      ["not gzip", Buffer.from("plain")],
    ];
    for (const [what, gz] of cases) {
      const out = mkdtempSync(join(tmpdir(), "plugbricks-test-"));
      try {
        expect(
          refusal(() => unpackBrick(gz, out, "test")),
          what,
        ).toEqual(["OCI_BRICK_INVALID"]);
        expect(existsSync(join(out, "..", "escape.sh")), what).toBe(false);
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
    // A damaged header is said too.
    const damaged = gunzipSync(tar(manifest));
    damaged[0] = "q".charCodeAt(0);
    const out = mkdtempSync(join(tmpdir(), "plugbricks-test-"));
    try {
      expect(refusal(() => unpackBrick(gzipSync(damaged), out, "test"))).toEqual(["OCI_BRICK_INVALID"]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("brick push and add oci://", () => {
  it("pushes an artifact of the brick's own type, tagged with its version, and add records the digest it pulled", async () => {
    const pushed = cli(["brick", "push", brick(), `oci://${open.host}/bricks/postgres`, "--json"]);
    expect(pushed.code, pushed.err).toBe(0);
    const r = JSON.parse(pushed.out);
    expect(r).toMatchObject({ name: "postgres", version: "1.0.0" });
    expect(r.reference).toBe(`oci://${open.host}/bricks/postgres:1.0.0@${r.digest}`);
    // Pushed again, the same digest: the archive is the same bytes.
    expect(JSON.parse(cli(["brick", "push", brick(), `oci://${open.host}/bricks/postgres:1.0.0`, "--json"]).out).digest).toBe(r.digest);

    const manifest = await (
      await fetch(`http://${open.host}/v2/bricks/postgres/manifests/1.0.0`, { headers: { accept: OCI_MANIFEST } })
    ).json();
    expect(manifest).toMatchObject({
      mediaType: OCI_MANIFEST,
      artifactType: BRICK_ARTIFACT_TYPE,
      config: { mediaType: "application/vnd.oci.empty.v1+json", size: 2 },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip" }],
    });

    const added = cli(["add", `oci://${open.host}/bricks/postgres:1.0.0`]);
    expect(added.code, added.err).toBe(0);
    expect(added.out).toContain(`Added postgres 1.0.0 from ${r.reference}`);
    expect(json("platform.lock").bricks.postgres).toMatchObject({ source: r.reference, integrity: brickIntegrity(POSTGRES, "postgres") });
    expect(json("platform.json").bricks.postgres.source).toBe(r.reference);
    // Added again: nothing changes; by its digest alone: the same brick.
    expect(cli(["add", `oci://${open.host}/bricks/postgres:1.0.0`]).out).toContain("already installed");
    expect(cli(["add", `oci://${open.host}/bricks/postgres@${r.digest}`]).out).toContain("already installed");
    // The platform reads it as any brick; dev refreshes a folder's brick only.
    expect(cli(["generate"]).code).toBe(0);
    expect(refusal(() => contractRefresh(root, "postgres"))).toEqual(["DEV_BRICK_FROM_REGISTRY"]);
  });

  it("refuses a tag that is not the version, a path that does not end with the name, and a reference without a version", () => {
    const r = cli(["brick", "push", brick(), `oci://${open.host}/bricks/pg:2.0.0`]);
    expect(codes(r.err)).toEqual(["BRICK_REPOSITORY_NOT_NAME", "BRICK_TAG_NOT_VERSION"]);
    expect(codes(cli(["add", `oci://${open.host}/bricks/postgres`]).err)).toEqual(["OCI_REFERENCE_INVALID"]);
    expect(codes(cli(["brick", "push", join(work, "nothing"), `oci://${open.host}/bricks/postgres`]).err)).toEqual(["BRICK_NOT_FOUND"]);
  });

  it("refuses what is not a brick, and a manifest that is not the one its digest names", async () => {
    // An image of a registry, not a brick: its artifactType is not plugbricks'.
    const config = Buffer.from("{}");
    const image = JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest: `sha256:${createHash("sha256").update(config).digest("hex")}`,
        size: 2,
      },
      layers: [],
    });
    expect(
      (
        await fetch(`http://${open.host}/v2/apps/web/manifests/1.0.0`, {
          method: "PUT",
          headers: { "content-type": OCI_MANIFEST },
          body: image,
        })
      ).status,
    ).toBe(201);
    const notBrick = cli(["add", `oci://${open.host}/apps/web:1.0.0`]);
    expect(codes(notBrick.err)).toEqual(["OCI_FAILED"]);
    expect(notBrick.err).toContain("is not a brick");

    const digest = JSON.parse(cli(["brick", "push", brick(), `oci://${open.host}/bricks/postgres`, "--json"]).out).digest as string;
    await fetch(`http://${open.host}/_tamper/${digest}`);
    const tampered = cli(["add", `oci://${open.host}/bricks/postgres@${digest}`]);
    expect(codes(tampered.err)).toEqual(["OCI_FAILED"]);
    expect(tampered.err).toContain(`the registry sent a manifest whose digest is`);
    expect(json("platform.lock").bricks.postgres).toBeUndefined();
  });

  it("upgrades to a brick of a registry by its reference", () => {
    for (const v of ["1.0.0", "1.1.0"]) expect(cli(["brick", "push", brick(v), `oci://${open.host}/bricks/postgres`]).code).toBe(0);
    expect(cli(["add", `oci://${open.host}/bricks/postgres:1.0.0`]).code).toBe(0);
    const up = cli(["upgrade", "postgres", `oci://${open.host}/bricks/postgres:1.1.0`]);
    expect(up.code, up.err).toBe(0);
    expect(up.out).toContain("Upgraded postgres from 1.0.0 to 1.1.0");
    expect(json("platform.lock").bricks.postgres.source).toMatch(
      new RegExp(`^oci://${open.host}/bricks/postgres:1\\.1\\.0@sha256:[a-f0-9]{64}$`),
    );
  });
});

describe("upgrade of a brick of a registry (stage 3)", () => {
  it("takes the highest version of its repository, or the one given, and says when it has the latest", () => {
    for (const v of ["1.0.0", "1.1.0", "1.2.0-rc.1"])
      expect(cli(["brick", "push", brick(v), `oci://${open.host}/bricks/postgres`]).code).toBe(0);
    expect(cli(["add", `oci://${open.host}/bricks/postgres:1.0.0`]).code).toBe(0);
    const dry = cli(["upgrade", "postgres", "--dry-run"]);
    expect(dry.out).toContain("Would upgrade postgres from 1.0.0 to 1.1.0");
    expect(json("platform.lock").bricks.postgres.version).toBe("1.0.0");
    const up = cli(["upgrade", "postgres"]);
    expect(up.code, up.err).toBe(0);
    expect(up.out).toContain("Upgraded postgres from 1.0.0 to 1.1.0");
    expect(json("platform.lock").bricks.postgres.source).toMatch(new RegExp(`^oci://${open.host}/bricks/postgres:1\\.1\\.0@sha256:`));
    // A pre-release only when it is asked for.
    expect(cli(["upgrade", "postgres"]).out).toContain(
      `postgres 1.1.0 is the latest version of oci://${open.host}/bricks/postgres; nothing changed`,
    );
    expect(cli(["upgrade", "postgres", "1.2.0-rc.1"]).out).toContain("Upgraded postgres from 1.1.0 to 1.2.0-rc.1");
    expect(codes(cli(["upgrade", "postgres", "9.9.9"]).err)).toEqual(["CATALOGUE_BRICK_NOT_FOUND"]);
  });
});

describe("signed bricks (stage 4)", () => {
  /** cosign as the platform's machine runs it, faked: it answers `verify` as `ok` says; the registry's child runs for real. */
  const cosign =
    (ok: (args: string[]) => boolean, calls: string[][] = []): Exec =>
    (cmd, args, o) => {
      if (cmd !== "cosign") return defaultExec(cmd, args, o);
      calls.push(args);
      const digest = args[args.length - 1].split("@")[1];
      return ok(args)
        ? { status: 0, stdout: JSON.stringify([{ critical: { image: { "docker-manifest-digest": digest } } }]), stderr: "" }
        : { status: 1, stdout: "", stderr: "Error: no signatures found" };
    };
  const run = (args: string[], exec: Exec) => {
    let out = "";
    let err = "";
    const code = main(args, { cwd: root, stdout: (l) => (out += l + "\n"), stderr: (l) => (err += l + "\n"), runtime: { exec } });
    return { code, out, err };
  };
  const trust = (extra: Record<string, unknown> = {}) =>
    editPlatform((p) => (p.images = { trust: { rules: [{ images: `${open.host}/bricks/*`, key: "keys/bricks.pub" }], ...extra } }));

  it("checks the artifact pulled, by its digest, with the rule that names its repository", () => {
    const pushed = JSON.parse(cli(["brick", "push", brick(), `oci://${open.host}/bricks/postgres`, "--json"]).out);
    trust();
    const calls: string[][] = [];
    const added = run(
      ["add", `oci://${open.host}/bricks/postgres:1.0.0`],
      cosign(() => true, calls),
    );
    expect(added.code, added.err).toBe(0);
    expect(added.out).toContain("signature verified: signed by the key keys/bricks.pub");
    expect(calls).toEqual([["verify", "--key", join(root, "keys/bricks.pub"), `${open.host}/bricks/postgres@${pushed.digest}`]]);
    // verify names it among the images, by the digest recorded.
    const v = run(
      ["verify"],
      cosign(() => true),
    );
    expect(v.out).toMatch(new RegExp(`verified\\s+brick postgres ${open.host}/bricks/postgres@${pushed.digest}: signed by the key`));
  });

  it("says a signature that does not verify, and with required refuses the brick before it is installed", () => {
    for (const v of ["1.0.0", "1.1.0"]) expect(cli(["brick", "push", brick(v), `oci://${open.host}/bricks/postgres`]).code).toBe(0);
    trust();
    const warned = run(
      ["add", `oci://${open.host}/bricks/postgres:1.0.0`],
      cosign(() => false),
    );
    expect(warned.code, warned.err).toBe(0);
    expect(warned.out).toContain("warning: the signature of");
    expect(warned.out).toContain("not verified (failed): no signatures found");
    expect(
      run(
        ["verify"],
        cosign(() => false),
      ).code,
    ).toBe(1);

    trust({ required: true });
    const refused = run(
      ["upgrade", "postgres"],
      cosign(() => false),
    );
    expect(codes(refused.err)).toEqual(["TRUST_BRICK_REFUSED"]);
    expect(json("platform.lock").bricks.postgres.version).toBe("1.0.0");
    expect(cli(["remove", "postgres"]).code).toBe(0);
    // A brick no rule names is refused too, when every one must be verified.
    editPlatform((p) => (p.images = { trust: { required: true, rules: [{ images: "ghcr.io/acme/*", key: "keys/acme.pub" }] } }));
    expect(
      codes(
        run(
          ["add", `oci://${open.host}/bricks/postgres:1.0.0`],
          cosign(() => true),
        ).err,
      ),
    ).toEqual(["TRUST_BRICK_REFUSED"]);
    expect(json("platform.lock").bricks.postgres).toBeUndefined();
    // A brick of a folder has no artifact to check.
    cpSync(POSTGRES, join(root, "bricks/postgres"), { recursive: true });
    expect(
      run(
        ["add", "postgres"],
        cosign(() => false),
      ).code,
    ).toBe(0);
  });
});

describe("credentials", () => {
  it("takes the machine's docker login, or the platform's registries, and says a refusal", () => {
    const target = `oci://${locked.host}/bricks/postgres`;
    const refused = cli(["brick", "push", brick(), target]);
    expect(codes(refused.err)).toEqual(["OCI_FAILED"]);
    expect(refused.err).toContain("HTTP 401");

    login(locked.host);
    const pushed = cli(["brick", "push", brick(), target]);
    expect(pushed.code, pushed.err).toBe(0);

    // The platform's own credentials (D51) come first, from .secrets/registries/.
    writeFileSync(join(dockerConfig, "config.json"), "{}");
    editPlatform((p) => (p.registries = { [locked.host]: { secret: "bricks" } }));
    expect(codes(cli(["add", `${target}:1.0.0`]).err)).toEqual(["REGISTRY_CREDENTIALS_MISSING"]);
    mkdirSync(join(root, ".secrets/registries"), { recursive: true });
    writeFileSync(join(root, ".secrets/registries/bricks.env"), `username=${USER}\npassword=${PASSWORD}\n`);
    const added = cli(["add", `${target}:1.0.0`]);
    expect(added.code, added.err).toBe(0);
  });

  it("reads a docker credential helper, and leaves an identity token alone", () => {
    const host = "registry.example.com";
    writeFileSync(join(dockerConfig, "config.json"), JSON.stringify({ credHelpers: { [host]: "pass" } }));
    const asked: string[] = [];
    const answer = (stdout: string) => (cmd: string, _args: string[], o: { input?: string }) => {
      asked.push(`${cmd} ${o.input}`);
      return { status: 0, stdout, stderr: "" };
    };
    expect(registryCredentials(undefined, host, { exec: answer(JSON.stringify({ Username: "ci", Secret: "t0ken" })) })).toEqual({
      username: "ci",
      password: "t0ken",
    });
    expect(asked).toEqual([`docker-credential-pass ${host}`]);
    expect(
      registryCredentials(undefined, host, { exec: answer(JSON.stringify({ Username: "<token>", Secret: "refresh" })) }),
    ).toBeUndefined();
  });
});

describe("catalogues", () => {
  beforeEach(() => {
    for (const v of ["1.0.0", "1.1.0", "1.2.0-rc.1", "0.9.0"])
      expect(cli(["brick", "push", brick(v), `oci://${open.host}/bricks/postgres`]).code).toBe(0);
  });

  it("finds a name that bricks/ does not hold: its highest version, or the one asked for", () => {
    editPlatform((p) => (p.catalogues = [`oci://${open.host}/bricks`]));
    const added = cli(["add", "postgres"]);
    expect(added.code, added.err).toBe(0);
    // Four tags, two per page: the last page was read too, and a pre-release is never taken unasked.
    expect(added.out).toContain(`Added postgres 1.1.0 from oci://${open.host}/bricks/postgres:1.1.0@sha256:`);
    expect(cli(["remove", "postgres"]).code).toBe(0);
    expect(cli(["add", "postgres@1.2.0-rc.1"]).out).toContain("Added postgres 1.2.0-rc.1");
    const missing = cli(["add", "redis"]);
    expect(codes(missing.err)).toEqual(["CATALOGUE_BRICK_NOT_FOUND"]);
    expect(missing.err).toContain("no such repository");
  });

  it("takes the project's bricks/ first, offline, and never picks one of two catalogues", () => {
    cpSync(POSTGRES, join(root, "bricks/postgres"), { recursive: true });
    editPlatform((p) => (p.catalogues = [`oci://${open.host}/bricks`, `oci://${open.host}/bricks`.replace("/bricks", "/mirror")]));
    expect(cli(["brick", "push", brick("1.1.0"), `oci://${open.host}/mirror/postgres`]).code).toBe(0);
    expect(cli(["add", "postgres"]).out).toContain("Added postgres 1.0.0");
    expect(json("platform.lock").bricks.postgres.source).toBe("bricks/postgres");
    expect(cli(["remove", "postgres"]).code).toBe(0);
    rmSync(join(root, "bricks"), { recursive: true });
    const both = cli(["add", "postgres"]);
    expect(codes(both.err)).toEqual(["CATALOGUE_AMBIGUOUS"]);
    expect(both.err).toContain(`plugbricks add oci://${open.host}/bricks/postgres:1.1.0`);
  });

  it("is an OCI repository without a tag", () => {
    editPlatform((p) => (p.catalogues = ["https://harbor.example.com/bricks"]));
    expect(codes(cli(["add", "postgres"]).err)).toEqual(["PLATFORM_FILE_INVALID", "INVALID_FORMAT"]);
  });
});
