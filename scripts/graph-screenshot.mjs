#!/usr/bin/env node
// Takes the picture of a `plugbricks graph` output for the documentation (D70): the Mermaid of the site draws it in a headless
// Chrome, at its own size, and Chrome saves it as a PNG. Nothing is downloaded: Mermaid is the site's dependency (docs/), Chrome
// the one installed on the machine.
//
//   plugbricks graph [--services] > shop.mmd
//   node scripts/graph-screenshot.mjs shop.mmd docs/screenshots/graph-example.png [chrome]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [source, output, chrome = "google-chrome"] = process.argv.slice(2);
if (!source || !output) {
  console.error("usage: node scripts/graph-screenshot.mjs <graph.mmd> <picture.png> [chrome]");
  process.exit(2);
}
const mermaid = fileURLToPath(new URL("../docs/node_modules/mermaid/dist/mermaid.min.js", import.meta.url));
const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const dir = mkdtempSync(join(tmpdir(), "graph-screenshot-"));
try {
  const page = join(dir, "graph.html");
  writeFileSync(
    page,
    `<!doctype html><html><head><meta charset="utf-8">
<style>html, body { margin: 0; background: #fff; } #d { display: inline-block; padding: 24px; }</style>
<script src="${pathToFileURL(mermaid)}"></script></head><body>
<div id="d"><pre class="mermaid">${escape(readFileSync(source, "utf8"))}</pre></div>
<script>
  mermaid.initialize({ startOnLoad: false, theme: "default", flowchart: { htmlLabels: true, useMaxWidth: false } });
  mermaid.run().catch((e) => {
    const p = document.createElement("p");
    p.id = "refused";
    p.textContent = e.message;
    document.body.replaceChildren(p);
  });
</script></body></html>`,
  );
  const run = (...args) =>
    execFileSync(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--allow-file-access-from-files",
        "--virtual-time-budget=8000",
        "--hide-scrollbars",
        ...args,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  // First the drawing, to read its size; then the picture, at that size and the margin around it.
  const dom = run("--dump-dom", pathToFileURL(page).href);
  const refused = /<p id="refused">([^<]*)/.exec(dom);
  if (refused) throw new Error(`Mermaid refused the graph: ${refused[1]}`);
  const svg = /<svg[^>]*\bwidth="([\d.]+)"[^>]*\bheight="([\d.]+)"/.exec(dom);
  if (!svg) throw new Error("Mermaid drew nothing");
  const [width, height] = [Math.ceil(Number(svg[1])) + 48, Math.ceil(Number(svg[2])) + 48];
  run("--force-device-scale-factor=1", `--window-size=${width},${height}`, `--screenshot=${resolve(output)}`, pathToFileURL(page).href);
  console.log(`${output}: ${width}x${height}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
