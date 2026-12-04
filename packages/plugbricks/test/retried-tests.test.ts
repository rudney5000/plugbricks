// scripts/retried-tests.mjs: the tests of a vitest JSON report that passed only on a retry (the Kubernetes tests of CI run
// with one), named in a warning and a summary so that a retry never hides a flaky test.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain script of the repository, with no types
import { retried, summary, warning } from "../../../scripts/retried-tests.mjs";

const script = fileURLToPath(new URL("../../../scripts/retried-tests.mjs", import.meta.url));
const work = fileURLToPath(new URL("../.test-work/retried-tests", import.meta.url));

const report = (...tests: { status: string; failureMessages: string[]; fullName?: string }[]) => ({
  testResults: [
    {
      name: "/home/runner/work/plugbricks/plugbricks/packages/plugbricks/test/e2e-k8s-core.test.ts",
      assertionResults: tests.map((t, i) => ({ title: `t${i}`, fullName: t.fullName ?? `test ${i}`, ...t })),
    },
  ],
});
const first = "Error: curl: (28) Operation timed out after 10002 milliseconds";

describe("retried", () => {
  it("lists the tests that passed after a failed attempt, with the first failure and the number of attempts", () => {
    const list = retried(
      report(
        { status: "passed", failureMessages: [] },
        { status: "passed", failureMessages: [`\n${first}\n  at somewhere`], fullName: "stores keep their keys" },
        { status: "passed", failureMessages: [first, "Error: again"], fullName: "twice" },
        { status: "failed", failureMessages: [first, first], fullName: "never passed" },
        { status: "skipped", failureMessages: [] },
      ),
    );
    expect(list.map((r: { test: string }) => r.test)).toEqual(["stores keep their keys", "twice"]);
    expect(list[0]).toEqual({ file: "test/e2e-k8s-core.test.ts", test: "stores keep their keys", attempts: 2, first });
    expect(list[1].attempts).toBe(3);
  });

  it("lists nothing for a clean run, or for something that is not a report", () => {
    expect(retried(report({ status: "passed", failureMessages: [] }))).toEqual([]);
    expect(retried({})).toEqual([]);
    expect(retried(undefined)).toEqual([]);
  });

  it("writes a GitHub warning that one line holds, and a table for the summary", () => {
    const r = { file: "test/e2e-k8s-core.test.ts", test: "a | b", attempts: 2, first: "50% of\nit" };
    expect(warning(r)).toMatch(/^::warning title=Passed on a retry::/);
    expect(warning(r)).not.toContain("\n");
    expect(warning(r)).toContain("50%25 of%0Ait");
    expect(summary([])).toBe("");
    expect(summary([r])).toContain("| test/e2e-k8s-core.test.ts: a \\| b | 2 |");
    // A backslash is escaped too, so that it cannot undo the escape of the bar after it.
    expect(summary([{ ...r, test: "a\\|b", first: "x\ny" }])).toContain("| test/e2e-k8s-core.test.ts: a\\\\\\|b | 2 | x y |");
  });
});

describe("the script", () => {
  const run = (file: string) => {
    mkdirSync(work, { recursive: true });
    const summaryFile = join(work, "summary.md");
    rmSync(summaryFile, { force: true });
    const out = execFileSync("node", [script, file], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile } });
    let text = "";
    try {
      text = readFileSync(summaryFile, "utf8");
    } catch {
      // no summary written
    }
    return { out, text };
  };

  it("warns about a retried test and exits 0; says so when none was needed; ignores a report that was never written", () => {
    mkdirSync(work, { recursive: true });
    const file = join(work, "r.json");
    writeFileSync(file, JSON.stringify(report({ status: "passed", failureMessages: [first], fullName: "stores" })));
    const retriedRun = run(file);
    expect(retriedRun.out).toContain("::warning title=Passed on a retry::");
    expect(retriedRun.text).toContain("Tests that passed on a retry");

    writeFileSync(file, JSON.stringify(report({ status: "passed", failureMessages: [] })));
    const clean = run(file);
    expect(clean.out).toContain("no test needed a retry");
    expect(clean.text).toBe("");

    expect(run(join(work, "never-written.json")).out).toBe("");
  });
});
