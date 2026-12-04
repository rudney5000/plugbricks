#!/usr/bin/env node
// Says which tests passed only on a second try: node scripts/retried-tests.mjs <vitest-json-report>
// The Kubernetes tests of CI are run with `--retry=1`, because a call from a pod to a Service that was created a moment ago
// can fail on a cluster that is not yet programmed, and a failed run costs six minutes. A retry must not hide anything:
// this lists each test that needed one, with the first failure, as a warning of the job and in its summary. It never
// fails the job (a test that failed twice has already failed it).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The tests of a vitest JSON report that passed after at least one failed attempt: their file, name and first failure. */
export function retried(report) {
  const out = [];
  for (const file of report?.testResults ?? []) {
    for (const t of file.assertionResults ?? []) {
      // vitest keeps the failures of the earlier attempts of a test that finally passed.
      if (t.status !== "passed" || !t.failureMessages?.length) continue;
      const first =
        String(t.failureMessages[0])
          .split("\n")
          .find((l) => l.trim() !== "")
          ?.trim() ?? "";
      out.push({
        file: String(file.name ?? "").replace(/^.*[/\\]test[/\\]/, "test/"),
        test: t.fullName ?? t.title ?? "",
        attempts: t.failureMessages.length + 1,
        first,
      });
    }
  }
  return out;
}

/** GitHub's workflow command for a warning: a line of the log that the job shows, with its own title. */
const escape = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
export const warning = (r) =>
  `::warning title=${escape("Passed on a retry")}::${escape(`${r.file}: "${r.test}" failed once, then passed (${r.first})`)}`;

/** A value in a cell of a Markdown table: the backslash first, then the bar that would end the cell, one line. */
const cell = (s) =>
  s
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\s*\n\s*/g, " ");

export function summary(list) {
  if (!list.length) return "";
  return [
    "### Tests that passed on a retry",
    "",
    "A passing run that needed a second try is a flaky test or a flaky cluster: look at the first failure.",
    "",
    "| Test | Attempts | First failure |",
    "| --- | --- | --- |",
    ...list.map((r) => `| ${cell(`${r.file}: ${r.test}`)} | ${r.attempts} | ${cell(r.first)} |`),
    "",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file] = process.argv.slice(2);
  if (!file) {
    console.error("usage: node scripts/retried-tests.mjs <vitest-json-report>");
    process.exit(2);
  }
  // No report: the run stopped before it wrote one, which the job already says.
  if (!existsSync(file)) process.exit(0);
  const list = retried(JSON.parse(readFileSync(file, "utf8")));
  for (const r of list) console.log(warning(r));
  if (!list.length) console.log("no test needed a retry");
  if (list.length && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(list));
}
