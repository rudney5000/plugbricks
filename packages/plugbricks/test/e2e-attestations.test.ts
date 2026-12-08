// The attestations of an image (D61, stage 3), with what BuildKit really writes: an image built with `--sbom` and `--provenance=mode=max`
// (the flags of .github/workflows/images.yml, its scanner pinned the same way) and pushed to the CNCF registry in a container, then read
// by plugbricks through its own client. What the fake registry of attestations.test.ts cannot say: that the index, the attestation
// manifests and the provenance of a real build are read as they are, with the repository BuildKit finds in the git remote of the build.
// cosign is the one thing that is not real: a keyless signature cannot be made here (it needs GitHub's token), and that is the signature's
// own test, e2e-trust.test.ts; here it says that the index is signed, and plugbricks reads what is in it.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkAttestations } from "../src/attestations.js";
import { main } from "../src/cli.js";
import { defaultExec, type Exec } from "../src/runtime.js";
import { ready, why, workRoot } from "./helpers/compose-e2e.js";

const SCANNER = "docker/buildkit-syft-scanner@sha256:a190379321cf51fba8c284a1834555b55e7bf58d577d574db23370461defc430";
const SOURCE = "https://github.com/acme/app";
const IDENTITY = `${SOURCE}/.github/workflows/images.yml@refs/heads/main`;
const ISSUER = "https://token.actions.githubusercontent.com";
const buildx = spawnSync("docker", ["buildx", "version"], { encoding: "utf8" }).status === 0;
const can = ready && buildx;
const missing = can ? "" : " (skipped: needs a Linux Docker engine with buildx)";

const work = join(workRoot, "attestations");
const context = join(work, "context");
const project = join(work, "demo");
const name = `pbtest-att-${process.pid}`;
let port = 0;
let image = "";
let digest = "";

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

beforeAll(async () => {
  if (!can) return;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(context, { recursive: true });
  port = await freePort();
  image = `127.0.0.1:${port}/acme/app:1.0`;
  const run = docker(["run", "-d", "--rm", "--name", name, "-p", `127.0.0.1:${port}:5000`, "registry:2"]);
  expect(run.status, run.err).toBe(0);
  for (let i = 0; i < 50; i++) {
    if (
      await fetch(`http://127.0.0.1:${port}/v2/`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await new Promise((r) => setTimeout(r, 200));
  }
  // The build is of a folder of a git repository, as the workflow's: BuildKit records where it came from.
  writeFileSync(join(context, "Dockerfile"), "FROM scratch\nCOPY hello.txt /hello.txt\n");
  writeFileSync(join(context, "hello.txt"), "hello\n");
  const git = (...args: string[]) => spawnSync("git", args, { cwd: context, encoding: "utf8" });
  git("init", "-q");
  git("remote", "add", "origin", `${SOURCE}.git`);
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "x");
  // network=host: the builder's container reaches the registry at 127.0.0.1, which BuildKit allows without TLS.
  const created = docker(["buildx", "create", "--name", name, "--driver", "docker-container", "--driver-opt", "network=host"]);
  expect(created.status, created.err).toBe(0);
  const built = docker([
    "buildx",
    "build",
    "--builder",
    name,
    `--sbom=generator=${SCANNER}`,
    "--provenance=mode=max",
    "--push",
    "--tag",
    image,
    context,
  ]);
  expect(built.status, built.err).toBe(0);
  const inspected = docker(["buildx", "imagetools", "inspect", image, "--format", "{{.Manifest.Digest}}"]);
  expect(inspected.status, inspected.err).toBe(0);
  digest = inspected.out;
}, 600_000);

afterAll(() => {
  if (!can) return;
  // Only what this file made: its registry and its builder.
  docker(["rm", "-f", name], 60_000);
  docker(["buildx", "rm", "-f", name], 60_000);
});

/** cosign says the index is signed, at its digest; everything else is the real thing. */
const signed = (): Exec => (cmd, args, options) => {
  if (cmd !== "cosign") return defaultExec(cmd, args, options);
  return { status: 0, stderr: "", stdout: JSON.stringify([{ critical: { image: { "docker-manifest-digest": digest } } }]) };
};

function cli(args: string[], exec: Exec) {
  let out = "";
  let err = "";
  const code = main(args, { cwd: project, stdout: (s) => (out += s + "\n"), stderr: (s) => (err += s + "\n"), runtime: { exec } });
  return { code, out, err };
}

function setUp(attestations: unknown) {
  rmSync(project, { recursive: true, force: true });
  mkdirSync(join(project, "bricks/app"), { recursive: true });
  writeFileSync(
    join(project, "bricks/app/plugin.json"),
    JSON.stringify({ name: "app", version: "0.1.0", services: [{ name: "app", image, port: 8080 }] }),
  );
  expect(cli(["init", "--name", "att"], signed()).code).toBe(0);
  expect(cli(["add", "app"], signed()).code).toBe(0);
  const file = join(project, "platform.json");
  const p = JSON.parse(readFileSync(file, "utf8"));
  p.images = { trust: { rules: [{ images: `127.0.0.1:${port}/acme/app`, identity: IDENTITY, issuer: ISSUER, attestations }] } };
  writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
}

describe("the attestations of a real build (D61, stage 3)", () => {
  it.skipIf(!can)(
    `reads the SBOM and the provenance BuildKit wrote, and the repository it found in the git remote${missing}${why}`,
    () => {
      const v = checkAttestations(project, image, digest, { sbom: true, provenance: { source: SOURCE } }, defaultExec);
      expect(v, JSON.stringify(v)).toEqual({ ok: true, detail: `an SBOM and a provenance, built from ${SOURCE}.git` });
      // Another repository is refused, with where the image says it came from.
      const other = checkAttestations(project, image, digest, { provenance: { source: "https://github.com/evil/app" } }, defaultExec);
      expect(other).toEqual({
        ok: false,
        error: false,
        detail: `linux/amd64: built from ${SOURCE}.git, not from https://github.com/evil/app`,
      });
      // The image by its own digest is a single manifest of the index: it has no attestations of its own.
      const [{ digest: inner }] = JSON.parse(docker(["buildx", "imagetools", "inspect", image, "--raw"]).out).manifests as {
        digest: string;
      }[];
      expect(checkAttestations(project, image, inner, { sbom: true }, defaultExec)).toMatchObject({
        ok: false,
        detail: expect.stringContaining("single image"),
      });
    },
    120_000,
  );

  it.skipIf(!can)(
    `verify says what the signature and the attestations are, and fails the image when the repository is not the one named${missing}${why}`,
    () => {
      setUp({ sbom: true, provenance: { source: SOURCE } });
      const good = cli(["verify"], signed());
      expect(good.code, good.out + good.err).toBe(0);
      expect(good.out).toContain(`signed by ${IDENTITY}, with an SBOM and a provenance, built from ${SOURCE}.git`);

      setUp({ sbom: true, provenance: { source: "https://github.com/evil/app" } });
      const bad = cli(["verify"], signed());
      expect(bad.code).toBe(1);
      expect(bad.out).toMatch(/FAILED[\s\S]*built from https:\/\/github.com\/acme\/app.git, not from https:\/\/github.com\/evil\/app/);
    },
    120_000,
  );
});
