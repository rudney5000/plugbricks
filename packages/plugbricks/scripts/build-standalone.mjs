#!/usr/bin/env node
// Builds the single executable of plugbricks (D64, stage 3): the CLI bundled in one file with esbuild, its schemas, templates and
// admin page as assets, injected into a copy of the Node that runs this script (Node's single executable applications). It makes the
// executable for the machine it runs on: Node is not cross-built. Run it after `npm run build` and `node scripts/copy-admin-ui.mjs`.
//
//   node scripts/build-standalone.mjs [out-dir]        (out-dir: dist-standalone)
//
// It writes, in out-dir: plugbricks-<os>-<arch>[.exe], THIRD-PARTY-NOTICES.txt and the licences, and prints the sha256 of the executable.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(pkg, process.argv[2] ?? "dist-standalone");
const work = join(out, ".work");

const OS = { linux: "linux", darwin: "macos", win32: "windows" }[process.platform];
const ARCH = { x64: "x64", arm64: "arm64" }[process.arch];
if (!OS || !ARCH) throw new Error(`no executable is built for ${process.platform} ${process.arch}`);
const name = `plugbricks-${OS}-${ARCH}${process.platform === "win32" ? ".exe" : ""}`;

for (const need of ["dist/bin.js", "dist/internal.js", "dist/admin/ui/index.html"]) {
  if (!existsSync(join(pkg, need))) throw new Error(`${need} is missing: run "npm run build" and "node scripts/copy-admin-ui.mjs" first`);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

// ---------- the bundle ----------
const bundle = join(work, "plugbricks.cjs");
const result = await build({
  entryPoints: [join(pkg, "sea/entry.cjs")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: bundle,
  metafile: true,
  absWorkingDir: pkg,
  legalComments: "none",
  logLevel: "warning",
  // The code was written as ES modules, where import.meta.url is the file's own address. In the bundle there is no such file, and
  // nothing may look for one: the files next to the code are assets (src/standalone.ts). The address is a name that is no file (with a drive letter, since
  // Windows takes no other as a path, and createRequire asks for one), so that a
  // module that asks whether it was started as a program ("is my file process.argv[1]?") answers no.
  define: { "import.meta.url": JSON.stringify("file:///C:/plugbricks-bundled") },
});

// ---------- the assets ----------
/** Every file under a folder, as the path relative to it with "/". */
function filesUnder(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    return e.isDirectory() ? filesUnder(full, base) : [relative(base, full).split(sep).join("/")];
  });
}
const assets = {};
const add = (key, file) => (assets[key] = file);
add("package.json", join(pkg, "package.json"));
for (const f of filesUnder(join(pkg, "schemas"))) add(`schemas/${f}`, join(pkg, "schemas", f));
for (const f of filesUnder(join(pkg, "templates"))) add(`templates/${f}`, join(pkg, "templates", f));
for (const f of filesUnder(join(pkg, "dist/admin/ui"))) add(`admin-ui/${f}`, join(pkg, "dist/admin/ui", f));
// The programs of a scheduled backup run in a pod, and are written into a ConfigMap from their built text.
for (const f of ["backup-runner", "age", "s3"]) add(`runner/${f}.js`, join(pkg, "dist", `${f}.js`));
const index = join(work, "asset-index.json");
writeFileSync(index, JSON.stringify(Object.keys(assets).sort()));
add("asset-index.json", index);

// ---------- the executable ----------
const config = join(work, "sea-config.json");
const blob = join(work, "plugbricks.blob");
writeFileSync(config, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false, assets }));
execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });

const exe = join(out, name);
copyFileSync(process.execPath, exe);
if (process.platform !== "win32") execFileSync("chmod", ["755", exe]);
// macOS refuses a binary whose signature does not match its content: the one it came with goes, and an ad hoc one is made after.
if (process.platform === "darwin") execFileSync("codesign", ["--remove-signature", exe], { stdio: "inherit" });
const { inject } = require("postject");
await inject(exe, "NODE_SEA_BLOB", readFileSync(blob), {
  sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
  ...(process.platform === "darwin" ? { machoSegmentName: "NODE_SEA" } : {}),
});
if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", exe], { stdio: "inherit" });

// ---------- the notices ----------
// What is inside is under licences that ask for their text to travel with it: the packages of the bundle, and Node itself.
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const m = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(resolve(pkg, input).split(sep).join("/"));
  if (m && existsSync(join(m[1], "package.json"))) packages.set(m[1], JSON.parse(readFileSync(join(m[1], "package.json"), "utf8")));
}
const licenceFile = (dir) => readdirSync(dir).find((f) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(f) && statSync(join(dir, f)).isFile());
let notices = "plugbricks is Apache-2.0 (LICENSE, NOTICE). This executable also holds the following, under their own licences.\n\n";
for (const [dir, info] of [...packages].sort(([, a], [, b]) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))) {
  const file = licenceFile(dir);
  notices += `${"=".repeat(78)}\n${info.name} ${info.version} (${typeof info.license === "string" ? info.license : JSON.stringify(info.license ?? "see its package")})\n${"=".repeat(78)}\n`;
  notices += file ? `${readFileSync(join(dir, file), "utf8").trim()}\n\n` : "(this package ships no licence file)\n\n";
}
// Node's licence sits beside its binary in the official archives (and in the tool cache of setup-node).
// PLUGBRICKS_NODE_LICENSE names it when Node was installed some other way (a package manager that leaves it out).
const nodeLicence = [
  process.env.PLUGBRICKS_NODE_LICENSE,
  join(dirname(process.execPath), "LICENSE"),
  join(dirname(process.execPath), "..", "LICENSE"),
].find((f) => f && existsSync(f));
if (!nodeLicence)
  throw new Error(
    "Node's LICENSE was not found next to this node (set PLUGBRICKS_NODE_LICENSE to its file): the executable would carry Node without its licence",
  );
notices += `${"=".repeat(78)}\nNode.js ${process.version} (the runtime inside this executable)\n${"=".repeat(78)}\n${readFileSync(nodeLicence, "utf8").trim()}\n`;
writeFileSync(join(out, "THIRD-PARTY-NOTICES.txt"), notices);
copyFileSync(join(pkg, "LICENSE"), join(out, "LICENSE"));
copyFileSync(join(pkg, "NOTICE"), join(out, "NOTICE"));
rmSync(work, { recursive: true, force: true });

const sum = createHash("sha256").update(readFileSync(exe)).digest("hex");
console.log(`${name}  ${(statSync(exe).size / 1e6).toFixed(1)} MB  ${packages.size} packages  sha256 ${sum}`);
