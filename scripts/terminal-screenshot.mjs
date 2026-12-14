#!/usr/bin/env node
// Takes the picture of a terminal session for the README and the guide: a text file with the escape codes plugbricks writes in a
// terminal (captured with `script`, see below) is drawn in a terminal window by a headless Chrome, and saved as a PNG. Nothing is
// downloaded: Chrome is the one installed on the machine.
//
//   script -qc "plugbricks admin --dev" /dev/null > session.txt      (then stop it; lines starting "$ " are drawn as prompts)
//   node scripts/terminal-screenshot.mjs session.txt docs/screenshots/terminal.png [title] [chrome]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [source, output, title = "plugbricks", chrome = "google-chrome"] = process.argv.slice(2);
if (!source || !output) {
  console.error("usage: node scripts/terminal-screenshot.mjs <session.txt> <picture.png> [title] [chrome]");
  process.exit(2);
}

const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** The SGR codes plugbricks writes (src/terminal.ts), as classes; any other escape sequence is dropped. */
const ESC = String.fromCharCode(0x1b);
const ESCAPE_SEQUENCE = new RegExp(`(${ESC}\\[[0-9;]*[A-Za-z])`);
const SGR = new RegExp(`^${ESC}\\[([0-9;]*)m$`);
const CLASSES = { 1: "bold", 2: "dim", 31: "red", 32: "green", 33: "yellow", 36: "cyan" };
function toHtml(line) {
  if (line.startsWith("$ ")) return `<span class="prompt">$</span> ${escape(line.slice(2))}`;
  let html = "";
  let open = false;
  for (const part of line.split(ESCAPE_SEQUENCE)) {
    const sgr = SGR.exec(part);
    if (sgr) {
      if (open) html += "</span>";
      const classes = sgr[1]
        .split(";")
        .map((c) => CLASSES[c])
        .filter(Boolean);
      open = classes.length > 0;
      if (open) html += `<span class="${classes.join(" ")}">`;
    } else if (!part.startsWith(ESC)) html += escape(part);
  }
  return open ? html + "</span>" : html;
}

const lines = readFileSync(source, "utf8").replace(/\r/g, "").replace(/\n+$/, "").split("\n");
const dir = mkdtempSync(join(tmpdir(), "terminal-screenshot-"));
try {
  const page = join(dir, "terminal.html");
  writeFileSync(
    page,
    `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: transparent; }
  .window { display: inline-block; margin: 16px; border-radius: 10px; overflow: hidden; background: #1d1f23;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35); font: 15px/1.45 "DejaVu Sans Mono", "Menlo", "Consolas", monospace; }
  .bar { position: relative; height: 34px; background: #2b2d31; color: #c9ccd1; font-family: sans-serif; font-size: 13px;
    font-weight: 600; text-align: center; line-height: 34px; }
  .dots { position: absolute; left: 14px; top: 11px; display: flex; gap: 8px; }
  .dots i { width: 12px; height: 12px; border-radius: 50%; display: block; }
  pre { margin: 0; padding: 16px 22px 20px; color: #d6d8dc; white-space: pre; }
  .prompt { color: #7ee787; font-weight: bold; }
  .bold { font-weight: bold; } .dim { opacity: 0.6; }
  .red { color: #ff6b6b; } .green { color: #7ee787; } .yellow { color: #f2cc60; } .cyan { color: #56d4dd; }
</style></head><body><div class="window" id="w">
<div class="bar"><span class="dots"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i></span>${escape(title)}</div>
<pre>${lines.map(toHtml).join("\n")}</pre></div>
<script>const r = document.getElementById("w").getBoundingClientRect(); document.title = Math.ceil(r.right + 16) + "x" + Math.ceil(r.bottom + 16);</script>
</body></html>`,
  );
  const run = (...args) =>
    execFileSync(chrome, ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  // First the window, to read its size; then the picture at that size, its corners transparent.
  const size = /<title>(\d+)x(\d+)<\/title>/.exec(run("--dump-dom", pathToFileURL(page).href));
  if (!size) throw new Error("the window was not drawn");
  run(
    "--force-device-scale-factor=2",
    "--default-background-color=00000000",
    `--window-size=${size[1]},${size[2]}`,
    `--screenshot=${resolve(output)}`,
    pathToFileURL(page).href,
  );
  console.log(`${output}: ${size[1]}x${size[2]} (at twice the size, for sharp screens)`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
