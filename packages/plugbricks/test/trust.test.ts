// Checking the images before they run (D61, stage 1): `images.trust` says who must have signed which image, `plugbricks verify` and `doctor`
// ask cosign, and `up` warns of an image that no rule verifies or, with `required`, refuses it before anything starts. Here with a cosign that
// answers what it is told: the exact commands, the reading of its answers, the policy. The real cosign is e2e-trust.test.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import type { Exec, ExecResult } from "../src/runtime.js";
import { verifyImages } from "../src/trust-check.js";
import { checkTrustSettings, imageName, judge, matchRule, type TrustSettings } from "../src/trust.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/trust");
const root = join(work, "demo");
const ACME = {
  images: "ghcr.io/acme/*",
  identity: "https://github.com/acme/app/.github/workflows/images.yml@refs/heads/main",
  issuer: "https://token.actions.githubusercontent.com",
};
const DIGEST = "sha256:" + "a".repeat(64);
const signedBy = (digest = DIGEST) => JSON.stringify([{ critical: { image: { "docker-manifest-digest": digest } } }]);

/** A cosign that answers by image, and records what it was asked. */
function fakeCosign(answers: Record<string, Partial<ExecResult>>, calls: string[][] = []): Exec {
  return (cmd, args) => {
    if (cmd !== "cosign") return { status: 0, stdout: "", stderr: "" };
    calls.push(args);
    const image = args[args.length - 1];
    const a = answers[image] ?? { status: 1, stderr: "Error: no signatures found\n" };
    return { status: 0, stdout: "", stderr: "", ...a };
  };
}

function cli(args: string[], exec?: Exec) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { ...(exec ? { exec } : {}), random: () => "s3cr3t" },
  });
  return { code, out, err };
}
const trust = (t: TrustSettings | undefined) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  if (t === undefined) delete p.images;
  else p.images = { trust: t };
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const POSTGRES = "postgres:16.4-alpine";
const ORDERS = "ghcr.io/rudney5000/plugbricks/orders-api:0.1.1";

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("checkTrustSettings", () => {
  const codes = (t: unknown) => checkTrustSettings({ images: { trust: t as TrustSettings } }).map((i) => i.code);

  it("accepts a keyless rule, a key, a trust root, and no settings", () => {
    expect(codes(undefined)).toEqual([]);
    expect(
      codes({
        rules: [ACME, { images: "registry.corp/app", key: "keys/cosign.pub" }],
        trustedRoot: "certs/trusted_root.json",
        required: true,
      }),
    ).toEqual([]);
  });

  it("refuses a rule that says nothing, both ways at once, half of an identity, or an issuer that is not an address", () => {
    expect(codes({ rules: [{ images: "ghcr.io/acme/*" }] })).toEqual(["TRUST_RULE_INVALID"]);
    expect(codes({ rules: [{ ...ACME, key: "k.pub" }] })).toEqual(["TRUST_RULE_INVALID"]);
    expect(codes({ rules: [{ images: "a/b", identity: "me" }] })).toEqual(["TRUST_RULE_INVALID"]);
    expect(codes({ rules: [{ images: "a/b", identity: "me", issuer: "github" }] })).toEqual(["TRUST_RULE_INVALID"]);
  });

  it("refuses an image name that is not one, a path that leaves the project, and required with nothing to require", () => {
    for (const images of ["", "*", "a*b", "a/*/b*", "ghcr.io/acme/app:1.0", "a b", "a@sha256:x"]) {
      expect(codes({ rules: [{ ...ACME, images }] }), images).toEqual(["TRUST_RULE_INVALID"]);
    }
    expect(codes({ rules: [ACME], trustedRoot: "../root.json" })).toEqual(["TRUST_PATH_INVALID"]);
    expect(codes({ rules: [{ images: "a/b", key: "/etc/key.pub" }] })).toEqual(["TRUST_PATH_INVALID"]);
    expect(codes({ required: true, rules: [] })).toEqual(["TRUST_REQUIRED_WITHOUT_RULES"]);
  });
});

describe("matching an image to a rule", () => {
  it("compares the name without its tag and its digest, exact or as a prefix, and the first rule wins", () => {
    expect(imageName("ghcr.io/acme/app:1.0@sha256:" + "b".repeat(64))).toBe("ghcr.io/acme/app");
    expect(imageName("localhost:5000/app:1.0")).toBe("localhost:5000/app");
    expect(imageName("postgres:16.4-alpine")).toBe("postgres");
    const rules = [{ images: "ghcr.io/acme/special", key: "k" }, ACME, { images: "postgres", key: "p" }];
    expect(matchRule("ghcr.io/acme/special:2", rules)).toBe(rules[0]);
    expect(matchRule("ghcr.io/acme/other:2", rules)).toBe(rules[1]);
    expect(matchRule(POSTGRES, rules)).toBe(rules[2]);
    expect(matchRule("ghcr.io/acmeless/app:1", rules)).toBeUndefined();
    expect(matchRule("docker.io/library/postgres:16", rules)).toBeUndefined();
  });
});

describe("verifyImages", () => {
  it("asks cosign for a keyless identity, a key and a trust root, by the exact commands, and never for an image no rule names", () => {
    const calls: string[][] = [];
    const exec = fakeCosign(
      { "ghcr.io/acme/app:1": { stdout: signedBy() }, "registry.corp/db:2": { stdout: signedBy("sha256:" + "c".repeat(64)) } },
      calls,
    );
    const results = verifyImages(
      root,
      { trustedRoot: "certs/root.json", rules: [ACME, { images: "registry.corp/db", key: "keys/cosign.pub" }] },
      ["ghcr.io/acme/app:1", "registry.corp/db:2", POSTGRES],
      exec,
    );
    expect(calls).toEqual([
      [
        "verify",
        "--certificate-identity",
        ACME.identity,
        "--certificate-oidc-issuer",
        ACME.issuer,
        "--trusted-root",
        resolve(root, "certs/root.json"),
        "ghcr.io/acme/app:1",
      ],
      ["verify", "--key", resolve(root, "keys/cosign.pub"), "--trusted-root", resolve(root, "certs/root.json"), "registry.corp/db:2"],
    ]);
    expect(results.map((r) => [r.image, r.status])).toEqual([
      ["ghcr.io/acme/app:1", "verified"],
      ["registry.corp/db:2", "verified"],
      [POSTGRES, "unlisted"],
    ]);
    expect(results[0].digest).toBe(DIGEST);
    expect(results[0].detail).toBe(`signed by ${ACME.identity}`);
    expect(results[1].detail).toBe("signed by the key keys/cosign.pub");
  });

  it("says why an image does not verify, and what is wrong when cosign is not there", () => {
    const [none] = verifyImages(root, { rules: [ACME] }, ["ghcr.io/acme/app:1"], fakeCosign({}));
    expect(none).toMatchObject({ status: "failed", detail: "no signatures found" });
    const [other] = verifyImages(
      root,
      { rules: [ACME] },
      ["ghcr.io/acme/app:1"],
      fakeCosign({
        "ghcr.io/acme/app:1": { status: 1, stderr: "some noise\nError: no matching attestations: certificate identity does not match\n" },
      }),
    );
    expect(other.detail).toBe("no matching attestations: certificate identity does not match");
    const [missing] = verifyImages(root, { rules: [ACME] }, ["ghcr.io/acme/app:1"], () => ({
      status: null,
      stdout: "",
      stderr: "",
      error: "spawn cosign ENOENT",
    }));
    expect(missing.status).toBe("error");
    expect(missing.detail).toContain("cosign was not found");
  });
});

describe("judge", () => {
  const results = (...s: ("verified" | "failed" | "unlisted" | "error")[]) =>
    s.map((status, i) => ({ image: `i${i}`, status, detail: "" }));
  it("warns of what a rule names and does not verify, leaves the unlisted alone, and refuses all of it with required", () => {
    const mixed = results("verified", "failed", "unlisted", "error");
    expect(judge({ rules: [ACME] }, mixed)).toEqual({ refused: [], warned: [mixed[1], mixed[3]] });
    expect(judge({ rules: [ACME], required: true }, mixed)).toEqual({ refused: [mixed[1], mixed[2], mixed[3]], warned: [] });
    expect(judge({ rules: [ACME], required: true }, results("verified", "verified"))).toEqual({ refused: [], warned: [] });
  });
});

describe("verify", () => {
  it("says what is verified, what is not, and what no rule names, with the digest, and exits 0 when no named image fails", () => {
    trust({ rules: [{ images: "ghcr.io/rudney5000/plugbricks/*", identity: ACME.identity, issuer: ACME.issuer }] });
    const r = cli(["verify"], fakeCosign({ [ORDERS]: { stdout: signedBy() } }));
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain("plugbricks verify (Docker Compose)");
    expect(r.out).toContain(`verified  ${ORDERS} (${DIGEST}): signed by ${ACME.identity}`);
    expect(r.out).toMatch(/unlisted\s+postgres:16\.4-alpine: no rule of images\.trust names it/);
    // The router of the platform is an image of it too, and no rule names it.
    expect(r.out).toMatch(/unlisted\s+ghcr\.io\/wundergraph\/cosmo\/router/);
    expect(r.out).toContain("1 verified, 0 failed, 2 unlisted");
  });

  it("exits 1 when an image a rule names does not verify, and when required leaves an image unlisted", () => {
    trust({ rules: [{ images: "ghcr.io/rudney5000/plugbricks/*", identity: ACME.identity, issuer: ACME.issuer }] });
    const bad = cli(["verify"], fakeCosign({}));
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/FAILED\s+ghcr.io\/rudney5000\/plugbricks\/orders-api:0.1.1: no signatures found/);
    trust({ required: true, rules: [{ images: "ghcr.io/rudney5000/plugbricks/*", identity: ACME.identity, issuer: ACME.issuer }] });
    const required = cli(["verify"], fakeCosign({ [ORDERS]: { stdout: signedBy() } }));
    expect(required.code).toBe(1);
    expect(required.out).toContain("(required: an unlisted image fails)");
  });

  it("has nothing to check without images.trust, asks nothing of cosign, and gives a JSON report", () => {
    const calls: string[][] = [];
    const none = cli(["verify"], fakeCosign({}, calls));
    expect(none.code).toBe(0);
    expect(none.out).toContain("platform.json has no images.trust");
    expect(calls).toEqual([]);
    trust({ rules: [{ images: "ghcr.io/rudney5000/plugbricks/*", identity: ACME.identity, issuer: ACME.issuer }] });
    const json = JSON.parse(cli(["verify", "--json"], fakeCosign({ [ORDERS]: { stdout: signedBy() } })).out);
    expect(json.ok).toBe(true);
    expect(json.results.map((r: { status: string }) => r.status).sort()).toEqual(["unlisted", "unlisted", "verified"]);
    expect(cli(["generate", "--json"]).err).toContain("--json only applies to");
  });

  it("follows an environment: the rules of production only (D53)", () => {
    mkdirSync(join(root, "environments"), { recursive: true });
    writeFileSync(
      join(root, "environments/production.json"),
      JSON.stringify({
        images: {
          trust: { required: true, rules: [{ images: "ghcr.io/rudney5000/plugbricks/*", identity: ACME.identity, issuer: ACME.issuer }] },
        },
      }),
    );
    expect(cli(["verify"]).out).toContain("no images.trust");
    expect(cli(["verify", "--env", "production"], fakeCosign({ [ORDERS]: { stdout: signedBy() } })).code).toBe(1);
  });
});

describe("up and doctor", () => {
  const rule = { images: "ghcr.io/rudney5000/plugbricks/*", identity: ACME.identity, issuer: ACME.issuer };

  it("warns of a named image that does not verify, and starts", () => {
    trust({ rules: [rule] });
    const calls: string[] = [];
    const exec: Exec = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "cosign") return { status: 1, stdout: "", stderr: "Error: no signatures found\n" };
      return { status: 0, stdout: "[]", stderr: "" };
    };
    const r = cli(["up"], exec);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`warning: the image ${ORDERS} is not verified (failed): no signatures found`);
    expect(calls.some((c) => c.includes("compose") && c.includes(" up "))).toBe(true);
  });

  it("refuses with required, before anything starts: no docker compose up, and what is wrong is named", () => {
    trust({ required: true, rules: [rule] });
    const calls: string[] = [];
    const exec: Exec = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return cmd === "cosign" ? { status: 1, stdout: "", stderr: "Error: no signatures found\n" } : { status: 0, stdout: "", stderr: "" };
    };
    const r = cli(["up"], exec);
    expect(r.code).toBe(1);
    expect(r.err).toContain("TRUST_IMAGE_REFUSED");
    expect(r.err).toContain(ORDERS);
    expect(r.err).toContain(POSTGRES);
    expect(r.err).toContain("nothing was started");
    expect(calls.some((c) => c.startsWith("docker compose") && c.includes(" up "))).toBe(false);
  });

  it("asks nothing of cosign without images.trust", () => {
    const calls: string[] = [];
    const exec: Exec = (cmd) => (calls.push(cmd), { status: 0, stdout: "", stderr: "" });
    expect(cli(["up"], exec).code).toBe(0);
    expect(calls).not.toContain("cosign");
  });

  it("is a check of doctor: ok when verified, a warning when a named image does not, a problem when required leaves one out", () => {
    const state = (exec: Exec) => doctor(root, "compose", { exec }).find((c) => c.id === "trust");
    expect(state(fakeCosign({}))).toBeUndefined();
    trust({ rules: [rule] });
    const ok = state(fakeCosign({ [ORDERS]: { stdout: signedBy() } }));
    expect(ok?.state).toBe("ok");
    expect(ok?.detail).toContain("1 image(s) verified");
    expect(state(fakeCosign({}))?.state).toBe("warning");
    trust({ required: true, rules: [rule] });
    const problem = state(fakeCosign({ [ORDERS]: { stdout: signedBy() } }));
    expect(problem?.state).toBe("problem");
    expect(problem?.detail).toContain("postgres:16.4-alpine (no rule names it)");
  });

  it("leaves no file behind: verify and doctor write nothing", () => {
    trust({ rules: [rule] });
    cli(["verify"], fakeCosign({}));
    expect(existsSync(join(root, ".generated"))).toBe(false);
    expect(existsSync(join(root, ".secrets"))).toBe(false);
  });
});
