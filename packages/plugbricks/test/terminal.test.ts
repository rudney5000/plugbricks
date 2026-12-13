// What a person sees in a terminal: the banner of the long commands and of the help, and the level of a line in colour. A pipe, a
// file, a CI, --json, NO_COLOR get the text as it was, with no escape code: scripts read the same words.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main, type Io } from "../src/cli.js";
import { banner, levelColored, progressColored, showsBanner, terminalOf, type Terminal } from "../src/terminal.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/terminal");
const ESC = "\x1b[";
const version = (JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string }).version;

function run(args: string[], terminal?: Terminal) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { cwd: work, stdout: (l) => out.push(l), stderr: (l) => err.push(l), ...(terminal ? { terminal } : {}) };
  const code = main(args, io);
  return { code, out, err };
}
const TTY: Terminal = { stdout: true, stderr: true, banner: true };

describe("the terminal of a person", () => {
  it("is one when a stream is a terminal, unless NO_COLOR or a dumb terminal says no; the banner also needs standard output", () => {
    expect(terminalOf({ stdout: true, stderr: true }, {})).toEqual({ stdout: true, stderr: true, banner: true });
    expect(terminalOf({ stdout: false, stderr: true }, {})).toEqual({ stdout: false, stderr: true, banner: false });
    expect(terminalOf({ stdout: false, stderr: false }, {})).toBeUndefined();
    expect(terminalOf({ stdout: true, stderr: true }, { NO_COLOR: "1" })).toBeUndefined();
    // NO_COLOR set but empty does not count (no-color.org).
    expect(terminalOf({ stdout: true, stderr: true }, { NO_COLOR: "" })).toBeDefined();
    expect(terminalOf({ stdout: true, stderr: true }, { TERM: "dumb" })).toBeUndefined();
    expect(terminalOf({ stdout: true, stderr: true }, { PLUGBRICKS_NO_BANNER: "1" })).toEqual({
      stdout: true,
      stderr: true,
      banner: false,
    });
    expect(terminalOf({ stdout: true, stderr: true }, { PLUGBRICKS_NO_BANNER: "0" })?.banner).toBe(true);
  });

  it("the banner is for the commands that run until stopped, and for the help; never with --json", () => {
    expect(showsBanner(undefined, {})).toBe(true);
    expect(showsBanner("status", { help: true })).toBe(true);
    expect(showsBanner("admin", {})).toBe(true);
    expect(showsBanner("dev", {})).toBe(true);
    expect(showsBanner("logs", { follow: true })).toBe(true);
    expect(showsBanner("logs", {})).toBe(false);
    for (const c of ["status", "add", "check", "up", "graph"]) expect(showsBanner(c, {}), c).toBe(false);
    expect(showsBanner("admin", { json: true })).toBe(false);
  });

  it("the banner is the name in big letters with the version under its right end, coloured only when asked", () => {
    const plain = banner("1.2.3", false);
    expect(plain.at(-1)).toBe("");
    const lines = plain.slice(0, -1);
    expect(lines).toHaveLength(6);
    const width = Math.max(...lines.slice(0, -1).map((l) => l.length));
    expect(lines.at(-1)!.endsWith("1.2.3")).toBe(true);
    expect(lines.at(-1)!.length).toBe(width);
    expect(plain.join("\n")).not.toContain(ESC);
    expect(banner("1.2.3", true).join("\n")).toContain(`${ESC}36m`);
  });

  it("colours the level of a line and nothing else", () => {
    expect(levelColored("error PLATFORM_NOT_INITIALIZED: no platform.json")).toBe(
      `${ESC}1;31merror${ESC}0m PLATFORM_NOT_INITIALIZED: no platform.json`,
    );
    expect(levelColored("warning DEPRECATED_FIELD at x: y")).toBe(`${ESC}1;33mwarning${ESC}0m DEPRECATED_FIELD at x: y`);
    expect(levelColored("Platform demo: 2 brick(s)")).toBe("Platform demo: 2 brick(s)");
    expect(levelColored("errors are words too")).toBe("errors are words too");
    expect(progressColored("$ docker compose up -d")).toBe(`${ESC}36m$ docker compose up -d${ESC}0m`);
    expect(progressColored("warning: the image x is not verified")).toBe(`${ESC}1;33mwarning${ESC}0m: the image x is not verified`);
  });
});

describe("the CLI in a terminal", () => {
  it("shows the banner before the help, with the version", () => {
    const r = run(["--help"], TTY);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain(`${ESC}36m`);
    expect(r.out.slice(0, 6).join("\n")).toContain(version);
    expect(r.out.join("\n")).toContain("Usage: plugbricks <command> [options]");
  });

  it("shows no banner for a short command, and colours its error's level", () => {
    const r = run(["status"], TTY);
    expect(r.code).toBe(1);
    expect(r.out.join("\n")).not.toContain("|___/");
    expect(r.err[0]).toMatch(new RegExp(`^\\x1b\\[1;31merror\\x1b\\[0m PLATFORM_NOT_INITIALIZED: `));
  });

  it("writes plain text without a terminal: the same words a script reads", () => {
    for (const args of [["--help"], ["status"], []]) {
      const r = run(args);
      expect([...r.out, ...r.err].join("\n"), args.join(" ")).not.toContain(ESC);
      expect(r.out.join("\n"), args.join(" ")).not.toContain("|___/");
    }
    expect(run(["status"]).err[0]).toMatch(/^error PLATFORM_NOT_INITIALIZED: /);
  });

  it("with the banner refused (PLUGBRICKS_NO_BANNER), keeps the colours", () => {
    const r = run(["--help"], { ...TTY, banner: false });
    expect(r.out.join("\n")).not.toContain("|___/");
    expect(run(["status"], { ...TTY, banner: false }).err[0]).toContain(`${ESC}1;31merror`);
  });
});
