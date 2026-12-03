// The CI workflow and the branch protection of main (the owner sets it in GitHub): `main` requires checks by name, and the
// Linux and Kubernetes tests are split into jobs that run side by side. Two things must not drift without anyone noticing:
// the names the protection waits for, and the end-to-end test files, none of which may be left out of every job.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const workflow = readFileSync(join(pkg, "../../.github/workflows/ci.yml"), "utf8");
const e2eFiles = readdirSync(join(pkg, "test"))
  .filter((f) => /^e2e-.*\.test\.ts$/.test(f))
  .map((f) => f.replace(/\.test\.ts$/, ""));

/** The value of `key: [a, b, c]` as a list, from the first line of the workflow that has it. */
const listOf = (key: string): string[] => {
  const m = new RegExp(`^\\s+${key}: \\[(.*)\\]$`, "m").exec(workflow);
  if (!m) throw new Error(`no "${key}: [...]" in ci.yml`);
  return m[1].split(",").map((v) => v.trim());
};

describe("the CI workflow", () => {
  it("keeps the job names that main requires: quality, ubuntu-latest, macos-latest, windows-latest, kubernetes (k3d)", () => {
    // A job of the workflow, written `    name: <name>`: compared line by line, as text.
    const lines = workflow.split("\n");
    for (const name of ["quality", "ubuntu-latest", "kubernetes (k3d)"]) expect(lines, name).toContain(`    name: ${name}`);
    // macOS and Windows are one job over the two systems: the matrix names it.
    expect(workflow).toMatch(/^ {4}name: \$\{\{ matrix\.os \}\}$/m);
    expect(listOf("os").sort()).toEqual(["macos-latest", "windows-latest"]);
  });

  it("runs every Docker end-to-end test file in a job, and every Kubernetes one on a cluster of its own", () => {
    const docker = listOf("file");
    const k8s = listOf("shard").map((s) => `e2e-k8s-${s}`);
    expect([...docker, ...k8s].sort(), "the files the jobs run, and the files in test/").toEqual([...e2eFiles].sort());
  });

  it("gives each Kubernetes shard a cluster named after itself", () => {
    expect(workflow).toContain("CLUSTER: pbtest-ci-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}");
  });

  it("makes the jobs that carry the old names wait for all of their parts, whatever happens to them", () => {
    for (const [job, needs] of [
      ["ubuntu-latest", "[linux-unit, linux-docker]"],
      ["kubernetes", "[k8s]"],
    ]) {
      const block = new RegExp(`^ {2}${job}:\\n(?: {4}.*\\n)+`, "m").exec(workflow)?.[0] ?? "";
      expect(block, job).toContain(`needs: ${needs}`);
      expect(block, job).toContain("if: ${{ always() }}");
      expect(block, job).toContain('n.result !== "success"');
    }
  });
});
