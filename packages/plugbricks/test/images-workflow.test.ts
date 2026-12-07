// The images workflow signs what it publishes (D61, stage 2). It runs only on main, so no test can run it: these are the things that must not
// drift without anyone noticing, read from the file: a signature is only worth what its identity is worth, so the identity people verify
// against (the guide) is the one the workflow signs with; the permission to sign is given to the job that signs, only to publish; every
// action is pinned; and nothing is pushed or signed from a pull request.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(join(repo, ".github/workflows/images.yml"), "utf8");
const guide = readFileSync(join(repo, "docs/guide/running.md"), "utf8");

/** The text of the step that has this name, up to the next step or the end of the job. */
function step(name: string): string {
  const start = workflow.indexOf(`- name: ${name}`);
  if (start === -1) throw new Error(`no step "${name}" in images.yml`);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {6}(- |# )/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("the images workflow signs what it publishes (D61, stage 2)", () => {
  it("signs with the identity of the workflow on main, and the guide tells people to verify exactly that", () => {
    expect(workflow).toContain("SIGNER: https://github.com/${{ github.repository }}/.github/workflows/images.yml@refs/heads/main");
    expect(workflow).toContain("ISSUER: https://token.actions.githubusercontent.com");
    // The guide's example for our images: the same identity, written out for this repository.
    expect(guide).toContain('"images": "ghcr.io/rudney5000/plugbricks/*"');
    expect(guide).toContain("https://github.com/rudney5000/plugbricks/.github/workflows/images.yml@refs/heads/main");
    // `PUBLISH` is on main only, never on a pull request: a signature of another ref would carry another identity.
    expect(workflow).toContain("PUBLISH: ${{ github.event_name != 'pull_request' && github.ref == 'refs/heads/main' }}");
  });

  it("gives the right to sign to the job and not to the workflow", () => {
    const [top, jobs] = workflow.split(/^jobs:$/m);
    expect(top).not.toContain("id-token");
    expect(jobs.match(/id-token: write/g)).toHaveLength(1);
    expect(top).toMatch(/permissions:\n {2}contents: read\n/);
  });

  it("installs cosign, logs in, pushes and signs only when it publishes", () => {
    for (const marker of [
      "- uses: sigstore/cosign-installer",
      "- name: Log in to GitHub Container Registry",
      "- name: Sign the images, with no key",
    ]) {
      const at = workflow.indexOf(marker);
      expect(at, marker).toBeGreaterThan(-1);
      expect(workflow.slice(at, at + 400), marker).toMatch(/if: env\.PUBLISH == 'true'/);
    }
    const build = step("Build, and publish the versions not published yet");
    // The only way to push is the branch of the script that publishes; a pull request writes the result to a file.
    expect(build).toContain(
      'if [ "$PUBLISH" = true ]; then output=(--push); else output=(--output "type=oci,dest=$RUNNER_TEMP/image.tar"); fi',
    );
    expect(build.match(/--push/g)).toHaveLength(1);
    expect(workflow).not.toMatch(/docker push/);
  });

  it("signs the digest, not the tag, and checks each signature against the identity it signs with", () => {
    const sign = step("Sign the images, with no key");
    expect(sign).toContain('cosign sign --yes "$image@$digest"');
    expect(sign).toContain('cosign verify --certificate-identity "$SIGNER" --certificate-oidc-issuer "$ISSUER" "$image@$digest"');
    // The check that follows the signature must fail the job (set -e, a call of its own), and an image already signed is left alone.
    expect(sign).toContain("set -euo pipefail");
    expect(sign).toMatch(/cosign sign [^\n]*\n\s+verify\n/);
    expect(sign).toContain("already signed");
    // Every image of the examples, the ones published before signing existed included: the list is the script's, not a list of new ones.
    expect(sign).toContain("node packages/plugbricks/scripts/example-images.mjs");
  });

  it("makes the SBOM and the provenance with BuildKit, with the scanner pinned by digest", () => {
    const build = step("Build, and publish the versions not published yet");
    expect(build).toContain("docker buildx build");
    expect(build).toContain("--provenance=mode=max");
    expect(build).toContain('--sbom="generator=$SCANNER"');
    expect(build).toMatch(/SCANNER: docker\/buildkit-syft-scanner@sha256:[0-9a-f]{64}\n/);
    // A pull request builds the same way: what breaks the attestations is seen before main.
    expect(workflow).toContain("docker/setup-buildx-action@");
    expect(workflow).not.toMatch(/^\s+docker build /m);
  });

  it("pins every action by a commit SHA, with the release it comes from", () => {
    const uses = [...workflow.matchAll(/^\s+- uses: (\S+)(.*)$/gm)];
    expect(uses.length).toBeGreaterThan(0);
    for (const [, action, rest] of uses) {
      expect(action, action).toMatch(/@[0-9a-f]{40}$/);
      expect(rest, action).toMatch(/# v\d+\.\d+\.\d+$/);
    }
    // The version of cosign is fixed too: the one the check of the images was made with (D61, stage 1).
    expect(workflow).toContain("cosign-release: v3.1.6");
  });
});
