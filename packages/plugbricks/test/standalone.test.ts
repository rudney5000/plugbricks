// plugbricks as one executable (D64, stage 3), the parts that can be told without building it: how the programs are started in each
// case, where the files next to the code are found, what the executable's internal programs do, and that nothing in the sources reads
// a file next to the code or starts `process.execPath` in a way the executable would not understand. The executable itself is
// standalone-binary.test.ts, built and run by the CI on each platform.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runInternal } from "../src/internal.js";
import { nodeRequire, useBundledPackages } from "../src/node-require.js";
import { forceStandalone, internalCommand, isStandalone, nodeEval, nodeProgram, packageFile, packageText } from "../src/standalone.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));

afterEach(() => {
  forceStandalone(undefined);
  useBundledPackages(undefined);
});

describe("starting the programs", () => {
  it("starts a script with node -e, and a program by its file, from the package", () => {
    expect(isStandalone()).toBe(false);
    expect(nodeEval("process.exit(0)", "a", "b")).toEqual({ cmd: process.execPath, args: ["-e", "process.exit(0)", "a", "b"] });
    expect(nodeProgram("oci", "/x/oci.js")).toEqual({ cmd: process.execPath, args: ["--no-warnings", "/x/oci.js"] });
  });

  it("starts the executable itself, with the name of the program, in the executable", () => {
    forceStandalone(true);
    expect(isStandalone()).toBe(true);
    expect(nodeEval("process.exit(0)", "a", "b")).toEqual({
      cmd: process.execPath,
      args: ["__internal", "eval", "process.exit(0)", "a", "b"],
    });
    expect(nodeProgram("s3", "/x/s3.js")).toEqual({ cmd: process.execPath, args: ["__internal", "s3"] });
    expect(internalCommand("schema-diff")).toEqual({ cmd: process.execPath, args: ["__internal", "schema-diff"] });
  });
});

describe("the files next to the code", () => {
  it("are the package's own, from the package", () => {
    expect(packageFile("schemas")).toBe(join(pkg, "schemas"));
    expect(JSON.parse(packageText("package.json")).name).toBe("plugbricks");
    expect(packageText("schemas/platform.schema.json")).toContain('"$id"');
  });
});

describe("the executable's own programs", () => {
  it("refuses a name it does not know, and says so", () => {
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    const code = process.exitCode;
    process.stderr.write = ((chunk: string) => (written.push(chunk), true)) as typeof process.stderr.write;
    try {
      runInternal(["bogus"], () => undefined);
      expect(process.exitCode).toBe(2);
    } finally {
      process.stderr.write = write;
      process.exitCode = code;
    }
    expect(written.join("")).toContain('unknown internal program "bogus"');
  });

  it("runs a script as node -e does: process.argv is the executable and the arguments after the script", () => {
    const argv = process.argv;
    let seen: { script: string; argv: string[] } | undefined;
    try {
      runInternal(["eval", "SCRIPT", "one", "two"], (script) => (seen = { script, argv: process.argv.slice() }));
    } finally {
      process.argv = argv;
    }
    expect(seen).toEqual({ script: "SCRIPT", argv: [process.execPath, "one", "two"] });
  });
});

describe("the packages loaded with a require at run time", () => {
  it("come from node_modules from the package, and from the bundle in the executable, and only those", () => {
    expect(nodeRequire("graphql").parse).toBeTypeOf("function");
    useBundledPackages({ graphql: { parse: "inside" } });
    expect(nodeRequire("graphql").parse).toBe("inside");
    expect(() => nodeRequire("@wundergraph/composition")).toThrow('"@wundergraph/composition" is not in this executable');
  });

  it("are all in the entry of the executable: every package the sources require is a package the bundle hands over", () => {
    const entry = readFileSync(join(pkg, "sea/entry.cjs"), "utf8");
    const wanted = new Set<string>();
    for (const file of sourceFiles()) {
      for (const m of readFileSync(file, "utf8").matchAll(/nodeRequire\(\s*(?:"([^"]+)"|`([^`$]+)`)/g)) wanted.add(m[1] ?? m[2]);
      // composerVersion asks for the package.json of the composer by a template: its name is a constant of federation.ts.
    }
    wanted.delete("${COMPOSER_NAME}/package.json");
    wanted.add("@wundergraph/composition/package.json");
    expect(wanted.size).toBeGreaterThan(4);
    for (const id of wanted) expect(entry, id).toContain(`get ${/^[a-z]+$/.test(id) ? id : JSON.stringify(id)}()`);
  });
});

// ---------- what the sources may do ----------

function sourceFiles(dir = join(pkg, "src")): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") ? [full] : [];
  });
}

describe("the sources and the single executable", () => {
  const shown = (f: string) => relative(pkg, f).split("\\").join("/");

  it("start a program with process.execPath only where the executable's own programs are told apart", () => {
    // Anywhere else, the executable would start the whole CLI again instead of the script it was given.
    const allowed = new Set(["src/standalone.ts", "src/internal.ts", "src/admin/actions.ts"]);
    const found = sourceFiles()
      .filter((f) => /\bprocess\.execPath\b/.test(readFileSync(f, "utf8")))
      .map(shown);
    expect(found.filter((f) => !allowed.has(f))).toEqual([]);
  });

  it("read a file next to the code only through standalone.ts, or in a program that is a file of the package", () => {
    // import.meta.url as an address of a file is the executable's no-file: schemas, templates and the page are assets (packageFile).
    const allowed = new Set([
      "src/standalone.ts", // the package's own folder
      "src/node-require.ts", // createRequire, for the package; the executable hands the packages over
      "src/oci.ts", // "is this file the program that was started?"
      "src/s3.ts",
      "src/backup-runner.ts",
      "src/registry-client.ts", // the path of oci.js or oci.ts, started by node
      "src/backup.ts", // the path of s3.js or s3.ts
      "src/drivers/k8s.ts", // the programs written into a ConfigMap, from the files (or the assets, in the executable)
      "src/admin/actions.ts", // bin.js, from the package (the executable is itself)
      "src/cli.ts", // the admin's page, from the package (an asset in the executable)
    ]);
    const found = sourceFiles()
      .filter((f) => /\bimport\.meta\.url\b/.test(readFileSync(f, "utf8")))
      .map(shown);
    expect(found.filter((f) => !allowed.has(f))).toEqual([]);
  });
});
