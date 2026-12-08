// What the single executable (D64, stage 3) does when plugbricks starts it as one of its own programs, with `__internal <name>` as its
// arguments, instead of as the CLI. From the package the same programs are files that `node` runs (oci.ts, s3.ts, the one-line
// scripts of `node -e`); the executable has no `node` to give them to, so it is its own.
//
// The programs read what they are asked on their standard input (never an argument: those are visible to anyone who lists the
// processes) and write the answer on their standard output, as the files do.
import { runAsProgram as runOci } from "./oci.js";
import { runAsProgram as runS3 } from "./s3.js";
import { runDiffProgram } from "./schema-diff.js";

/**
 * Runs the program named by `args` (what follows `__internal`). `evaluate` runs the text of a one-line script as `node -e` would: its
 * `require` is the embedder's, which gives Node's own modules, and `process.argv.slice(1)` is the arguments after the script.
 */
export function runInternal(args: string[], evaluate: (script: string) => void): void {
  const [name, ...rest] = args;
  switch (name) {
    case "oci":
      return runOci();
    case "s3":
      return runS3();
    case "schema-diff":
      return runDiffProgram();
    case "eval": {
      const [script, ...argv] = rest;
      process.argv = [process.execPath, ...argv];
      return evaluate(script ?? "");
    }
    default:
      process.stderr.write(`plugbricks: unknown internal program "${name ?? ""}"\n`);
      process.exitCode = 2;
  }
}
