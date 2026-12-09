// The compatibility matrix of the guide (D64, stage 2) says what the CI tests: this keeps it equal to what the CI
// workflow runs and to what tools.json and package.json pin, so that the page never claims a version nobody tests.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const page = read("../../../docs/guide/contract.md");
const workflow = read("../../../.github/workflows/ci.yml");
const tools = JSON.parse(read("../../../tools.json"));
const pkg = JSON.parse(read("../package.json"));
const nodeVersion = read("../../../.node-version").trim();

/** The row of the matrix whose first cell is `what`, as its three cells. */
function row(what: string): string[] {
  const line = page.split("\n").find((l) => l.startsWith(`| ${what} |`));
  if (!line) throw new Error(`no row "${what}" in the compatibility matrix`);
  return line
    .split("|")
    .slice(1, -1)
    .map((c) => c.trim());
}

/** A job of the workflow, from its key to the next job. */
const job = (key: string) => new RegExp(`^ {2}${key}:\\n(?: {4}.*\\n| *\\n)+`, "m").exec(workflow)?.[0] ?? "";
const minor = (v: string) => /^v?(\d+\.\d+)\./.exec(v)![1];

describe("the compatibility matrix of the guide", () => {
  it("names the Node versions the CI runs: .node-version, the other lines, and the minimum of package.json", () => {
    const [, tested, supported] = row("Node (the CLI)");
    expect(tested).toContain(`${nodeVersion} (\`.node-version\`)`);
    const lines = /node: \[([^\]]*)\]/
      .exec(job("node"))![1]
      .split(",")
      .map((v) => v.trim());
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(tested).toContain(line);
      expect(supported).toContain(line);
    }
    const minimum = /^>=(\d+\.\d+\.\d+)$/.exec(pkg.engines.node)![1];
    expect(job("node-minimum")).toContain(`node-version: ${minimum}`);
    expect(job("node-minimum")).toContain("npm test -w plugbricks -- dist");
    expect(tested).toContain(`${minimum}: the published package`);
    expect(supported).toContain(`Node ${minimum.split(".")[0]} from ${minimum}`);
  });

  it("names the Kubernetes versions the CI clusters run, and their kubectl", () => {
    const [, tested, supported] = row("Kubernetes");
    const latest = minor(tools.images.k3s.tag);
    const oldest = minor(tools.images["k3s-oldest"].tag);
    expect(tested).toContain(`k3s ${latest}, every end-to-end test`);
    expect(tested).toContain(`k3s ${oldest}, the core one, with kubectl ${minor(tools.tools["kubectl-oldest"].version)}`);
    expect(supported).toContain(`${oldest} to ${latest}`);
    // The core shard runs on the oldest too, with its own image and kubectl.
    const k8s = job("k8s");
    expect(k8s).toMatch(/include:\n\s+- shard: core\n\s+kubernetes: oldest/);
    expect(k8s).toContain("K3S: ${{ matrix.kubernetes == 'oldest' && 'k3s-oldest' || 'k3s' }}");
    expect(k8s).toContain("KUBECTL: ${{ matrix.kubernetes == 'oldest' && 'kubectl-oldest' || 'kubectl' }}");
  });

  it("names the router pinned, and the systems the CLI is tested on", () => {
    expect(row("The router")[1]).toContain(`Cosmo router ${tools.images.router.tag}, pinned by digest`);
    expect(row("Systems (the CLI)")[1]).toBe("Linux, macOS and Windows");
    // macOS and Windows, one job: its check is named macos-latest and windows-latest, as main requires; macOS runs on macos-15.
    expect(workflow).toMatch(/\{ os: macos-latest, runner: macos-15 \}/);
    expect(workflow).toMatch(/\{ os: windows-latest, runner: windows-latest \}/);
  });

  it("says that the Docker versions tested are written in the summary of each end-to-end job", () => {
    expect(row("Docker Engine and Compose v2")[1]).toContain("written in the summary of each end-to-end job");
    expect(job("linux-docker")).toContain('>> "$GITHUB_STEP_SUMMARY"');
  });
});
