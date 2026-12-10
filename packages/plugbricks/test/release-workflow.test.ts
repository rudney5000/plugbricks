// The release workflow makes the single executable (D64, stage 3) and signs what it sends out. It runs only on a tag, so no test can run
// it: these are the things that must not drift without anyone noticing, read from the files. A signature is only worth what its identity
// is worth, so the identity people verify against (the guide) is the one the workflow signs with; the right to sign and to write a release
// is the release job's alone; every action is pinned; and the platforms the CI tests are the ones the release makes.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const read = (f: string) => readFileSync(join(repo, f), "utf8").replaceAll("\r\n", "\n");
const publish = read(".github/workflows/publish.yml");
const ci = read(".github/workflows/ci.yml");
const action = read(".github/actions/build-executable/action.yml");
const guide = read("docs/guide/executable.md");

/** The text of one job of a workflow, up to the next job. */
function job(workflow: string, name: string): string {
  const start = workflow.search(new RegExp(`^  ${name}:$`, "m"));
  if (start === -1) throw new Error(`no job ${name}`);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}
/** The platforms of a job's matrix, as `target runner file`. */
const platforms = (text: string) =>
  [...text.matchAll(/\{ target: (\S+), runner: (\S+), file: (\S+) \}/g)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);

describe("the release workflow (D64, stage 3)", () => {
  it("signs with the identity of this workflow on the tag, and the guide tells people to verify exactly that", () => {
    const release = job(publish, "release");
    expect(release).toContain(
      "SIGNER: https://github.com/${{ github.repository }}/.github/workflows/publish.yml@refs/tags/${{ github.ref_name }}",
    );
    expect(release).toContain("ISSUER: https://token.actions.githubusercontent.com");
    expect(release).toContain(
      'cosign verify-blob --bundle SHA256SUMS.sigstore.json --certificate-identity "$SIGNER" --certificate-oidc-issuer "$ISSUER" SHA256SUMS',
    );
    // The guide: the same workflow file, any version tag, the same provider.
    expect(guide).toContain("^https://github.com/rudney5000/plugbricks/.github/workflows/publish.yml@refs/tags/v[0-9]");
    expect(guide).toContain("--certificate-oidc-issuer https://token.actions.githubusercontent.com");
    expect(guide).toContain("--bundle SHA256SUMS.sigstore.json");
  });

  it("gives the right to sign and to write a release to the release job, and to no other", () => {
    const [top, jobs] = publish.split(/^jobs:$/m);
    expect(top).toMatch(/permissions:\n {2}contents: read\n/);
    expect(top).not.toContain("id-token");
    // The publish job's own id-token (the npm provenance) and the release job's: two, and the signature is made in the second.
    expect(jobs.match(/id-token: write/g)).toHaveLength(2);
    expect(jobs.match(/contents: write/g)).toHaveLength(1);
    expect(job(publish, "release")).toMatch(/permissions:[\s\S]*contents: write[\s\S]*id-token: write/);
    expect(job(publish, "executables")).not.toMatch(/id-token|contents: write/);
    expect(job(publish, "release")).toContain("cosign sign-blob --yes --bundle SHA256SUMS.sigstore.json SHA256SUMS");
  });

  it("makes the executables only after the packages are published, and the release only after every executable", () => {
    expect(job(publish, "executables")).toContain("needs: [publish]");
    expect(job(publish, "release")).toContain("needs: [executables]");
    // The release is of a tag that was checked to be on main, by the publish job it follows.
    expect(job(publish, "release")).toContain("--verify-tag");
    // A normal release, which GitHub shows as the latest one: 0.x says what it is in its version number, not in a label.
    expect(job(publish, "release")).not.toContain("--prerelease");
  });

  it("builds the platforms that the CI tests, with the same steps", () => {
    expect(platforms(job(publish, "executables")).length).toBe(4);
    // The CI builds three in a matrix, and Apple silicon in a job of its own that does not run for a pull request (its runners are scarce).
    const macos = job(ci, "standalone-macos");
    const macosPlatform = `macos-arm64 ${/runs-on: (\S+)/.exec(macos)![1]} ${/file: (plugbricks-macos-arm64)$/m.exec(macos)![1]}`;
    expect(platforms(job(publish, "executables")).sort()).toEqual([...platforms(job(ci, "standalone")), macosPlatform].sort());
    for (const text of [job(publish, "executables"), job(ci, "standalone"), macos])
      expect(text).toContain("uses: ./.github/actions/build-executable");
    // Apple silicon is left out of a pull request and nothing else is: the aggregate accepts its "skipped" for a pull request only.
    expect(macos).toContain("if: ${{ github.event_name != 'pull_request' }}");
    const executables = job(ci, "executables");
    expect(executables).toContain("needs: [standalone, standalone-macos]");
    expect(executables).toContain('pr && name === "standalone-macos" && n.result === "skipped"');
    expect(platforms(job(ci, "standalone")).filter((p) => p.startsWith("macos"))).toEqual([]);
    // What the guide lists is what is made.
    for (const [target] of platforms(job(publish, "executables")).map((p) => p.split(" "))) {
      expect(guide.replace(/\s+/g, " "), target).toContain(target);
    }
    // And it is run with no PATH before it is kept: the same test, in the action both use.
    expect(action).toContain("PLUGBRICKS_BINARY");
    expect(action).toContain("test/standalone-binary.test.ts");
  });

  it("pins every action by commit SHA, with the release it was resolved from", () => {
    for (const text of [publish, ci, action]) {
      for (const m of text.matchAll(/^\s*(?:- )?uses: (\S+)(.*)$/gm)) {
        if (m[1].startsWith("./")) continue;
        expect(m[1], m[0]).toMatch(/@[0-9a-f]{40}$/);
        expect(m[2], m[0]).toMatch(/# v\d+\.\d+\.\d+/);
      }
    }
    expect(job(publish, "release")).toContain("cosign-release: v3.1.6");
  });
});

describe("the publication of the packages is safe to run again", () => {
  it("publishes plugbricks, then create-plugbricks, each through the script that skips a version already on npm", () => {
    const steps = job(publish, "publish");
    const first = steps.indexOf("run: bash scripts/publish-if-new.sh plugbricks\n");
    const second = steps.indexOf("run: bash scripts/publish-if-new.sh create-plugbricks\n");
    expect(first).toBeGreaterThan(-1);
    expect(second, "create-plugbricks needs plugbricks at this exact version: it goes second").toBeGreaterThan(first);
    expect(steps).not.toMatch(/^\s*(run: )?npm publish/m);
    // Each publish step carries the token and nothing else does.
    expect(steps.match(/NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/g)).toHaveLength(2);
  });

  // The script itself, run with an npm that answers as the registry would. Bash is not on every Windows runner's PATH.
  describe.skipIf(process.platform === "win32")("scripts/publish-if-new.sh", () => {
    const work = join(repo, "packages/plugbricks/.test-work/publish-script");
    const fakeBin = join(work, "bin");
    const log = join(work, "calls.log");

    /** Runs the script with a fake npm: `view` answers `viewAnswer` with `viewExit`, `publish` is recorded. */
    function run(viewExit: number, viewAnswer: string, name = "plugbricks", version = "0.1.0") {
      rmSync(work, { recursive: true, force: true });
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(join(work, "packages", name), { recursive: true });
      writeFileSync(join(work, "packages", name, "package.json"), JSON.stringify({ name, version }));
      writeFileSync(
        join(fakeBin, "npm"),
        `#!/usr/bin/env bash\necho "npm $*" >> "${log}"\nif [ "$1" = view ]; then echo "${viewAnswer}"; exit ${viewExit}; fi\n`,
      );
      chmodSync(join(fakeBin, "npm"), 0o755);
      const r = spawnSync("bash", [join(repo, "scripts/publish-if-new.sh"), name], {
        cwd: work,
        encoding: "utf8",
        env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` },
      });
      const calls = (() => {
        try {
          return readFileSync(log, "utf8").trim().split("\n");
        } catch {
          return [];
        }
      })();
      return { status: r.status, out: r.stdout + r.stderr, calls };
    }

    it("publishes under latest a version the registry does not have (E404)", () => {
      const r = run(1, "npm error code E404");
      expect(r.status, r.out).toBe(0);
      expect(r.calls).toEqual(["npm view plugbricks@0.1.0 version", "npm publish -w plugbricks --tag latest"]);
    });

    it("publishes nothing, and succeeds, when that version is already there", () => {
      const r = run(0, "0.1.0");
      expect(r.status, r.out).toBe(0);
      expect(r.calls).toEqual(["npm view plugbricks@0.1.0 version"]);
      expect(r.out).toContain("already on npm");
    });

    it("stops, publishing nothing, when it cannot tell (a registry that does not answer is not a free version)", () => {
      const r = run(1, "npm error code ETIMEDOUT");
      expect(r.status).toBe(1);
      expect(r.calls).toEqual(["npm view plugbricks@0.1.0 version"]);
      expect(r.out).toContain("ETIMEDOUT");
    });

    it("publishes a pre-release version under next, never under latest", () => {
      const r = run(1, "npm error code E404", "plugbricks", "0.2.0-rc.1");
      expect(r.status, r.out).toBe(0);
      expect(r.calls).toEqual(["npm view plugbricks@0.2.0-rc.1 version", "npm publish -w plugbricks --tag next"]);
    });

    it("takes the folder of the package from the name it is given", () => {
      const r = run(1, "npm error code E404", "create-plugbricks");
      expect(r.calls).toEqual(["npm view create-plugbricks@0.1.0 version", "npm publish -w create-plugbricks --tag latest"]);
    });
  });
});
