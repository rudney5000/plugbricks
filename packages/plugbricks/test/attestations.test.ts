// The attestations of an image (D61, stage 3): the SBOM and the provenance that BuildKit puts in an image's index, read from the registry at
// the digest the signature was verified for, and judged against `attestations` of a rule of images.trust. Here against the fake registry of
// test/helpers/fake-registry.ts, in a process of its own, holding an index made as BuildKit makes it (the real one is e2e-attestations.test.ts);
// cosign is a fake that says what it is told.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkAttestations, judgeAttestations, sameSource } from "../src/attestations.js";
import type { OciAttestations } from "../src/oci.js";
import { defaultExec, type Exec } from "../src/runtime.js";
import { verifyImages } from "../src/trust-check.js";
import { checkTrustSettings, type TrustRule, type TrustSettings } from "../src/trust.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/attestations");
const SOURCE = "https://github.com/acme/app";
const IDENTITY = `${SOURCE}/.github/workflows/images.yml@refs/heads/main`;
const ISSUER = "https://token.actions.githubusercontent.com";
const SPDX = "https://spdx.dev/Document";
const SLSA = "https://slsa.dev/provenance/v1";

const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

// ---------- the judgement, with no registry ----------

const IMG = `sha256:${"1".repeat(64)}`;
const facts = (change: (f: OciAttestations) => void = () => undefined): OciAttestations => {
  const f: OciAttestations = {
    digest: `sha256:${"9".repeat(64)}`,
    index: true,
    images: [
      {
        digest: IMG,
        platform: "linux/amd64",
        attestation: {
          digest: `sha256:${"2".repeat(64)}`,
          predicateTypes: [SPDX, SLSA],
          provenance: { predicateType: SLSA, subjects: [IMG], source: `${SOURCE}.git`, revision: "c0ffee" },
        },
      },
    ],
  };
  change(f);
  return f;
};
const detail = (v: ReturnType<typeof judgeAttestations>) => v.detail;

describe("judging what was read", () => {
  it("accepts an image with an SBOM and a provenance of the repository, whatever the spelling of its address", () => {
    const v = judgeAttestations(facts(), { sbom: true, provenance: { source: SOURCE } });
    expect(v).toEqual({ ok: true, detail: `an SBOM and a provenance, built from ${SOURCE}.git` });
    expect(judgeAttestations(facts(), { sbom: true, provenance: { source: `${SOURCE.toUpperCase()}/` } }).ok).toBe(true);
    expect(sameSource("https://github.com/Acme/App.git", "https://github.com/acme/app")).toBe(true);
    expect(sameSource("https://github.com/acme/app2", "https://github.com/acme/app")).toBe(false);
    expect(sameSource("https://github.com/acme/app.git.evil", "https://github.com/acme/app")).toBe(false);
  });

  it("asks only for what the rule asks for", () => {
    const noSbom = facts((f) => (f.images[0].attestation!.predicateTypes = [SLSA]));
    expect(judgeAttestations(noSbom, { provenance: true }).ok).toBe(true);
    expect(judgeAttestations(noSbom, { sbom: true })).toMatchObject({ ok: false });
    const noProvenance = facts((f) => {
      f.images[0].attestation!.predicateTypes = [SPDX];
      delete f.images[0].attestation!.provenance;
    });
    expect(judgeAttestations(noProvenance, { sbom: true }).ok).toBe(true);
    expect(detail(judgeAttestations(noProvenance, { provenance: true }))).toContain("no provenance");
  });

  it("takes SPDX documents of any version and CycloneDX, and nothing else for an SBOM", () => {
    const types = (...t: string[]) => facts((f) => (f.images[0].attestation!.predicateTypes = t));
    expect(judgeAttestations(types("https://spdx.dev/Document/v2.3"), { sbom: true }).ok).toBe(true);
    expect(judgeAttestations(types("https://cyclonedx.org/bom"), { sbom: true }).ok).toBe(true);
    expect(judgeAttestations(types("https://spdx.dev/Documents-of-others"), { sbom: true }).ok).toBe(false);
    expect(judgeAttestations(types(SLSA), { sbom: true }).ok).toBe(false);
  });

  it("refuses a single image, an empty index, and an image with no attestation manifest", () => {
    expect(detail(judgeAttestations({ digest: IMG, index: false, images: [] }, { sbom: true }))).toContain("single image");
    expect(
      detail(
        judgeAttestations(
          facts((f) => (f.images = [])),
          { sbom: true },
        ),
      ),
    ).toContain("no image");
    const two = facts((f) => f.images.push({ digest: `sha256:${"3".repeat(64)}`, platform: "linux/arm64" }));
    expect(detail(judgeAttestations(two, { sbom: true }))).toBe("linux/arm64: no attestations (the build had no --sbom and --provenance)");
  });

  it("refuses a provenance that is about another image, or from another repository, or that says nothing of its source", () => {
    const other = facts((f) => (f.images[0].attestation!.provenance!.subjects = [`sha256:${"4".repeat(64)}`]));
    expect(detail(judgeAttestations(other, { provenance: true }))).toContain("is not about");
    expect(detail(judgeAttestations(facts(), { provenance: { source: "https://github.com/other/app" } }))).toBe(
      `linux/amd64: built from ${SOURCE}.git, not from https://github.com/other/app`,
    );
    const mute = facts((f) => delete f.images[0].attestation!.provenance!.source);
    expect(detail(judgeAttestations(mute, { provenance: { source: SOURCE } }))).toContain("does not say what the build came from");
    expect(judgeAttestations(mute, { provenance: true }).ok).toBe(true);
  });

  it("wants every image of the index to pass, not one", () => {
    const two = facts((f) =>
      f.images.push({
        digest: `sha256:${"3".repeat(64)}`,
        platform: "linux/arm64",
        attestation: {
          digest: `sha256:${"5".repeat(64)}`,
          predicateTypes: [SLSA],
          provenance: { predicateType: SLSA, subjects: [`sha256:${"3".repeat(64)}`] },
        },
      }),
    );
    expect(detail(judgeAttestations(two, { sbom: true, provenance: true }))).toContain("linux/arm64: no SBOM");
  });
});

describe("the attestations of a rule", () => {
  const codes = (attestations: unknown) =>
    checkTrustSettings({
      images: { trust: { rules: [{ images: "ghcr.io/acme/*", identity: IDENTITY, issuer: ISSUER, attestations } as TrustRule] } },
    }).map((i) => i.code);
  const reason = (attestations: unknown) =>
    checkTrustSettings({
      images: { trust: { rules: [{ images: "ghcr.io/acme/*", identity: IDENTITY, issuer: ISSUER, attestations } as TrustRule] } },
    })[0]?.params.reason;

  it("accepts an SBOM, a provenance, a provenance of a repository, and both", () => {
    expect(codes({ sbom: true })).toEqual([]);
    expect(codes({ provenance: true })).toEqual([]);
    expect(codes({ provenance: { source: SOURCE } })).toEqual([]);
    expect(codes({ sbom: true, provenance: { source: SOURCE } })).toEqual([]);
    expect(codes(undefined)).toEqual([]);
  });

  it("refuses what asks for nothing, what it does not know, and an address that is not one", () => {
    expect(reason({})).toContain("requires nothing");
    expect(reason({ sbom: false })).toContain("requires nothing");
    expect(reason({ sbom: true, slsa: true })).toContain('no "slsa"');
    expect(reason({ sbom: "yes" })).toContain("true or false");
    expect(reason({ provenance: "yes" })).toContain("true, or an object");
    expect(reason({ provenance: { source: "acme/app" } })).toContain("address of the repository");
    expect(reason({ provenance: { repo: SOURCE } })).toContain('no "repo"');
    expect(reason([])).toContain("is an object");
    expect(codes({ sbom: "yes" })).toEqual(["TRUST_RULE_INVALID"]);
  });
});

// ---------- an index in a registry ----------

interface Registry {
  host: string;
  process: ChildProcess;
}
let registry: Registry;
beforeAll(async () => {
  const child = spawn(process.execPath, ["--no-warnings", join(pkg, "test/helpers/fake-registry.ts")], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  registry = await new Promise<Registry>((resolve, reject) => {
    child.stdout!.once("data", (d: Buffer) => resolve({ host: `127.0.0.1:${d.toString().trim()}`, process: child }));
    child.once("error", reject);
  });
});
afterAll(() => registry.process.kill());
beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
});

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";

async function putBlob(repo: string, data: Buffer): Promise<string> {
  const digest = sha(data);
  const start = await fetch(`http://${registry.host}/v2/${repo}/blobs/uploads/`, { method: "POST" });
  const to = new URL(start.headers.get("location")!, `http://${registry.host}`);
  to.searchParams.set("digest", digest);
  const put = await fetch(to, { method: "PUT", body: new Uint8Array(data) });
  expect(put.status).toBe(201);
  return digest;
}
async function putManifest(repo: string, tag: string, body: unknown, type: string): Promise<string> {
  const data = Buffer.from(JSON.stringify(body));
  const put = await fetch(`http://${registry.host}/v2/${repo}/manifests/${tag}`, {
    method: "PUT",
    headers: { "content-type": type },
    body: new Uint8Array(data),
  });
  expect(put.status).toBe(201);
  return sha(data);
}

interface Built {
  /** The digest of the index. */
  index: string;
  /** The digests of the images, in order. */
  images: string[];
}

/** What BuildKit pushes: an index of images, and for each an attestation manifest of in-toto statements; the SBOM's blob is not even there. */
async function pushIndex(
  repo: string,
  options: {
    platforms?: string[];
    source?: string;
    /** The subject of the provenance, when it is not the image. */
    subject?: string;
    withoutAttestation?: string[];
    provenanceType?: string;
    /** The size the attestation manifest declares for the provenance, when it is not the statement's. */
    provenanceSize?: number;
  } = {},
): Promise<Built> {
  const platforms = options.platforms ?? ["amd64"];
  const entries: unknown[] = [];
  const images: string[] = [];
  for (const arch of platforms) {
    const image = await putManifest(
      repo,
      `image-${arch}`,
      { schemaVersion: 2, mediaType: OCI_MANIFEST, config: { mediaType: "x", digest: sha("{}"), size: 2 }, layers: [], arch },
      OCI_MANIFEST,
    );
    images.push(image);
    entries.push({ mediaType: OCI_MANIFEST, digest: image, size: 100, platform: { architecture: arch, os: "linux" } });
    if (options.withoutAttestation?.includes(arch)) continue;
    const statement = {
      _type: "https://in-toto.io/Statement/v1",
      predicateType: options.provenanceType ?? SLSA,
      subject: [{ name: "pkg:docker/x", digest: { sha256: (options.subject ?? image).slice("sha256:".length) } }],
      predicate: {
        buildDefinition: {
          externalParameters: {
            request: {
              args: { "label:org.opencontainers.image.source": SOURCE },
              root: { request: { args: { "vcs:source": `${options.source ?? SOURCE}.git`, "vcs:revision": "c0ffee" } } },
            },
          },
        },
      },
    };
    const blob = await putBlob(repo, Buffer.from(JSON.stringify(statement)));
    const attestation = await putManifest(
      repo,
      `attestation-${arch}`,
      {
        schemaVersion: 2,
        mediaType: OCI_MANIFEST,
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: sha("{}"), size: 2 },
        layers: [
          {
            mediaType: "application/vnd.in-toto+json",
            digest: sha(`sbom-${arch}`),
            size: 700_000,
            annotations: { "in-toto.io/predicate-type": SPDX },
          },
          {
            mediaType: "application/vnd.in-toto+json",
            digest: blob,
            size: options.provenanceSize ?? Buffer.byteLength(JSON.stringify(statement)),
            annotations: { "in-toto.io/predicate-type": options.provenanceType ?? SLSA },
          },
        ],
      },
      OCI_MANIFEST,
    );
    entries.push({
      mediaType: OCI_MANIFEST,
      digest: attestation,
      size: 100,
      annotations: { "vnd.docker.reference.digest": image, "vnd.docker.reference.type": "attestation-manifest" },
      platform: { architecture: "unknown", os: "unknown" },
    });
  }
  const index = await putManifest(repo, "1.0", { schemaVersion: 2, mediaType: OCI_INDEX, manifests: entries }, OCI_INDEX);
  return { index, images };
}

const check = (repo: string, digest: string, rules: Parameters<typeof checkAttestations>[3]) =>
  checkAttestations(work, `${registry.host}/${repo}:1.0`, digest, rules, defaultExec);

describe("the attestations in a registry", () => {
  it("reads the SBOM and the provenance of an index built as BuildKit builds one, without downloading the SBOM", async () => {
    const built = await pushIndex("acme/app");
    const v = check("acme/app", built.index, { sbom: true, provenance: { source: SOURCE } });
    expect(v).toEqual({ ok: true, detail: `an SBOM and a provenance, built from ${SOURCE}.git` });
  });

  it("wants an attestation for each platform of the index", async () => {
    const both = await pushIndex("acme/two", { platforms: ["amd64", "arm64"] });
    // The verdict is the message of the assertion: a failure says why (the detail), and not only "expected false to be true".
    const verdict = check("acme/two", both.index, { sbom: true, provenance: true });
    expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
    const lacking = await pushIndex("acme/lacking", { platforms: ["amd64", "arm64"], withoutAttestation: ["arm64"] });
    expect(check("acme/lacking", lacking.index, { sbom: true })).toEqual({
      ok: false,
      error: false,
      detail: "linux/arm64: no attestations (the build had no --sbom and --provenance)",
    });
  });

  it("refuses a provenance of another repository, and one that is about another image", async () => {
    const elsewhere = await pushIndex("acme/elsewhere", { source: "https://github.com/evil/app" });
    expect(check("acme/elsewhere", elsewhere.index, { provenance: { source: SOURCE } })).toMatchObject({
      ok: false,
      error: false,
      detail: expect.stringContaining("not from"),
    });
    const copied = await pushIndex("acme/copied", { subject: sha("another image") });
    expect(check("acme/copied", copied.index, { provenance: true })).toMatchObject({
      ok: false,
      detail: expect.stringContaining("is not about"),
    });
  });

  it("does not download a provenance that declares more than a build's steps can weigh", async () => {
    const huge = await pushIndex("acme/huge", { provenanceSize: 64 * 1024 * 1024 });
    expect(check("acme/huge", huge.index, { provenance: true })).toMatchObject({
      ok: false,
      error: true,
      detail: expect.stringContaining("larger than"),
    });
  });

  it("does not read a provenance of a form it does not know", async () => {
    const old = await pushIndex("acme/old", { provenanceType: "https://slsa.dev/provenance/v0.2" });
    expect(check("acme/old", old.index, { provenance: true })).toMatchObject({
      ok: false,
      error: false,
      detail: expect.stringContaining("SLSA v1"),
    });
    const oldVerdict = check("acme/old", old.index, { sbom: true });
    expect(oldVerdict.ok, JSON.stringify(oldVerdict)).toBe(true);
  });

  it("says that a single image has no attestations", async () => {
    const single = await putManifest(
      "acme/single",
      "1.0",
      { schemaVersion: 2, mediaType: OCI_MANIFEST, config: { mediaType: "x", digest: sha("{}"), size: 2 }, layers: [] },
      OCI_MANIFEST,
    );
    expect(check("acme/single", single, { sbom: true })).toMatchObject({
      ok: false,
      error: false,
      detail: expect.stringContaining("single image"),
    });
  });

  it("is an error, not a refusal, when the registry cannot answer or sends other bytes than its digest", async () => {
    const built = await pushIndex("acme/tampered");
    expect(check("acme/absent", built.index, { sbom: true })).toMatchObject({
      ok: false,
      error: true,
      detail: expect.stringContaining("404"),
    });
    await fetch(`http://${registry.host}/_tamper/${built.index}`);
    expect(check("acme/tampered", built.index, { sbom: true })).toMatchObject({
      ok: false,
      error: true,
      detail: expect.stringContaining("digest is another"),
    });
    expect(check("acme/tampered", "latest", { sbom: true })).toMatchObject({
      ok: false,
      error: true,
      detail: expect.stringContaining("not a sha256 digest"),
    });
  });
});

// ---------- through images.trust ----------

/** A cosign that verifies what it is told, and the registry's child process for real. */
function exec(verified: Record<string, string | null>, calls: { cosign: number; registry: number }): Exec {
  return (cmd, args, options) => {
    if (cmd === "cosign") {
      calls.cosign++;
      const digest = verified[args[args.length - 1]];
      if (digest === undefined) return { status: 1, stdout: "", stderr: "Error: no signatures found\n" };
      return {
        status: 0,
        stderr: "",
        stdout: digest === null ? "[]" : JSON.stringify([{ critical: { image: { "docker-manifest-digest": digest } } }]),
      };
    }
    calls.registry++;
    return defaultExec(cmd, args, options);
  };
}

describe("images.trust with attestations", () => {
  const rule = (attestations: TrustRule["attestations"], images = "127.0.0.1:*"): TrustSettings => ({
    rules: [{ images, identity: IDENTITY, issuer: ISSUER, attestations }],
  });

  it("verifies the signature and then the attestations, at the digest the signature is of", async () => {
    const built = await pushIndex("acme/trusted");
    const image = `${registry.host}/acme/trusted:1.0`;
    const calls = { cosign: 0, registry: 0 };
    const [r] = verifyImages(work, rule({ sbom: true, provenance: { source: SOURCE } }), [image], exec({ [image]: built.index }, calls));
    expect(r).toMatchObject({
      image,
      status: "verified",
      digest: built.index,
      detail: `signed by ${IDENTITY}, with an SBOM and a provenance, built from ${SOURCE}.git`,
    });
    expect(calls).toEqual({ cosign: 1, registry: 1 });
  });

  it("fails an image whose signature verifies and whose attestations do not, saying both", async () => {
    const built = await pushIndex("acme/elsewhere2", { source: "https://github.com/evil/app" });
    const image = `${registry.host}/acme/elsewhere2:1.0`;
    const [r] = verifyImages(
      work,
      rule({ provenance: { source: SOURCE } }),
      [image],
      exec({ [image]: built.index }, { cosign: 0, registry: 0 }),
    );
    expect(r.status).toBe("failed");
    expect(r.detail).toBe(`signed by ${IDENTITY}, but linux/amd64: built from https://github.com/evil/app.git, not from ${SOURCE}`);
  });

  it("does not read the registry for an image whose signature fails, nor for a rule that asks nothing of the attestations", async () => {
    const built = await pushIndex("acme/unsigned");
    const image = `${registry.host}/acme/unsigned:1.0`;
    const calls = { cosign: 0, registry: 0 };
    const [unsigned] = verifyImages(work, rule({ sbom: true }), [image], exec({}, calls));
    expect(unsigned.status).toBe("failed");
    const [plain] = verifyImages(work, rule(undefined), [image], exec({ [image]: built.index }, calls));
    expect(plain).toMatchObject({ status: "verified", detail: `signed by ${IDENTITY}` });
    expect(calls.registry).toBe(0);
  });

  it("is an error when cosign gave no digest to read at, or the registry does not answer", async () => {
    const built = await pushIndex("acme/nodigest");
    const image = `${registry.host}/acme/nodigest:1.0`;
    const [noDigest] = verifyImages(work, rule({ sbom: true }), [image], exec({ [image]: null }, { cosign: 0, registry: 0 }));
    expect(noDigest).toMatchObject({ status: "error", detail: expect.stringContaining("no digest") });
    const gone = `${registry.host}/acme/gone:1.0`;
    const [absent] = verifyImages(work, rule({ sbom: true }), [gone], exec({ [gone]: built.index }, { cosign: 0, registry: 0 }));
    expect(absent.status).toBe("error");
    expect(absent.detail).toContain("could not read the attestations of");
  });
});
