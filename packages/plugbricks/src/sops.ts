// SOPS for the secrets file (D54): `secrets.sops.file` of platform.json names a file that is committed, encrypted by the `sops` program
// of the company (the keys and the rules are its: age, a cloud KMS, Vault, in the company's own `.sops.yaml`), and that holds the
// platform's secrets as KEY=value lines (SOPS's dotenv format: the names stay readable, only the values are encrypted).
//
// What plugbricks does with it, around the plaintext file that Docker Compose and the Kubernetes Secret are made from, which stays
// `.secrets/secrets.env` (never committed, restricted to its user):
//   pull  (generate, up, rotate): the encrypted file is decrypted into `.secrets/secrets.env`. The encrypted file wins when both hold a
//         variable; a variable only the plaintext file holds (a platform that had its secrets before it chose SOPS, or a value given by hand)
//         is kept, and written to the encrypted file, so that nothing is lost and nothing is generated again (a retained volume still needs
//         the password it was created with);
//   push  (a secret that was generated, a rotation): the values are encrypted again into the file.
// plugbricks never reads a key and never sets one: `sops` finds its own (SOPS_AGE_KEY_FILE, the KMS credentials of the environment).
// The plaintext goes to `sops` in a file of `.secrets/` for the one call that encrypts it, never as an argument, and what `sops` prints is read
// from its standard output.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./fsutil.js";
import { issue, type Issue } from "./issues.js";
import { PlugbricksError } from "./platform.js";
import type { Project } from "./platform.js";
import type { Exec, ExecResult } from "./runtime.js";
import {
  ensureSecretsDir,
  parseSecrets,
  readSecrets,
  SECRETS_DIR,
  SECRETS_FILE,
  writePrivateFile,
  type RestrictOptions,
} from "./secrets.js";

export interface SopsSettings {
  /** The encrypted file, relative to the project, written with "/". */
  file?: string;
}

/** The oldest `sops` this was checked with: 3.8 has no `--filename-override`, which the creation rules of `.sops.yaml` need on a standard input. */
export const SOPS_MIN = [3, 9, 0] as const;

const where = (path: string) => `platform.json#/secrets/sops/${path}`;

/** What platform.json's secrets settings get wrong. */
export function checkSopsSettings(settings: { secrets?: { sops?: SopsSettings } }): Issue[] {
  const sops = settings.secrets?.sops;
  if (sops === undefined) return [];
  const file = sops.file;
  const bad = (reason: string) => [issue("SOPS_FILE_INVALID", where("file"), { reason })];
  if (typeof file !== "string" || file === "") return bad('name the encrypted file, such as "secrets/production.sops.env"');
  if (file.includes("\\") || file.includes("\0") || file.startsWith("/") || /^[A-Za-z]:/.test(file))
    return bad("write a path relative to the project, with /");
  const parts = file.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".."))
    return bad('no empty, "." or ".." part in the path: the file is inside the project');
  if (parts[0] === SECRETS_DIR) return bad(`not in ${SECRETS_DIR}/, which is never committed: the encrypted file is the one that is`);
  if (parts[0] === ".git" || parts[0] === ".platform" || parts[0] === ".generated")
    return bad(`not in ${parts[0]}/, which plugbricks or git owns`);
  if (file === "platform.json" || file === "platform.lock") return bad("not a file of plugbricks");
  return [];
}

/** The encrypted file of the project, or undefined when platform.json does not name one. */
export const sopsFileOf = (project: Pick<Project, "platform">): string | undefined => project.platform.secrets?.sops?.file;

/** What sops said, from the start (it says what failed first, and the advice last): a few lines, and no more than 600 characters. */
const said = (text: string, n = 10): string => text.trim().split(/\r?\n/).filter(Boolean).slice(0, n).join("\n").slice(0, 600);

/** Runs `sops`. `error` (not installed) becomes the refusal that says how to install it. */
function sops(exec: Exec, root: string, args: string[], input?: string): ExecResult {
  const r = exec("sops", args, { cwd: root, timeoutMs: 60_000, ...(input !== undefined ? { input } : {}) });
  if (r.error === "ETIMEDOUT") throw new PlugbricksError([issue("SOPS_TIMEOUT", "", {})]);
  if (r.error) throw new PlugbricksError([issue("SOPS_NOT_FOUND", "", { min: SOPS_MIN.join(".") })]);
  return r;
}

/** `[major, minor, patch]` of `sops --version`, or undefined when its first line does not say. */
export function parseSopsVersion(text: string): [number, number, number] | undefined {
  const m = /^sops (\d+)\.(\d+)\.(\d+)/m.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

const older = (a: readonly number[], b: readonly number[]): boolean => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

/**
 * The version of the `sops` that runs. `--disable-version-check`: without it `sops --version` asks GitHub whether a newer one exists,
 * and plugbricks sends nothing anywhere the platform did not name (D9). Throws when it is not installed or older than SOPS_MIN.
 */
export function sopsVersion(exec: Exec, root: string): string {
  const r = sops(exec, root, ["--version", "--disable-version-check"]);
  const version = parseSopsVersion(r.stdout || r.stderr);
  if (r.status !== 0 || !version) throw new PlugbricksError([issue("SOPS_NOT_FOUND", "", { min: SOPS_MIN.join(".") })]);
  if (older(version, SOPS_MIN))
    throw new PlugbricksError([issue("SOPS_TOO_OLD", "", { found: version.join("."), min: SOPS_MIN.join(".") })]);
  return version.join(".");
}

const DOTENV = ["--input-type", "dotenv", "--output-type", "dotenv"];

/** The values of the encrypted file. Throws with what `sops` said (never a value: it prints none) when it cannot decrypt. */
export function decryptSecrets(exec: Exec, root: string, file: string): Map<string, string> {
  const r = sops(exec, root, ["--decrypt", ...DOTENV, file]);
  if (r.status !== 0) throw new PlugbricksError([issue("SOPS_DECRYPT_FAILED", "", { file, detail: said(r.stderr || r.stdout) })]);
  const parsed = parseSecrets(r.stdout, file);
  if (!parsed.ok) throw new PlugbricksError([parsed.issue]);
  // sops writes its own bookkeeping as sops_* lines of the encrypted file only: a decrypted file holds none.
  return parsed.values;
}

/** The text a secrets file holds: a header, then the variables in name order. */
export const secretsText = (values: Map<string, string>, header?: string): string =>
  [...(header !== undefined ? [header] : []), ...[...values.keys()].sort().map((k) => `${k}=${values.get(k)}`), ""].join("\n");

/** The file the plaintext is written to for the one call that encrypts it: in the folder that is restricted to the user, and removed at once. */
const ENCRYPT_INPUT = `.encrypting-${process.pid}.env`;

/**
 * Encrypts the values into the file. The rules of the company's `.sops.yaml` apply to the path of the file (`--filename-override`: the
 * input is another file). The plaintext is written to `.secrets/` for that one call, as it is in secrets.env: `/dev/stdin` would keep it
 * off the disk, but sops cannot open it when its standard input is a socket, which is what a program that starts it with input gets. The file
 * is replaced only when sops succeeded and printed an encrypted file.
 */
export function encryptSecrets(exec: Exec, root: string, file: string, values: Map<string, string>): void {
  const input = join(root, SECRETS_DIR, ENCRYPT_INPUT);
  // Written with "/" as sops is given every path, on Windows too.
  const rel = `${SECRETS_DIR}/${ENCRYPT_INPUT}`;
  writePrivateFile(input, secretsText(values));
  let r: ExecResult;
  try {
    r = sops(exec, root, ["--encrypt", ...DOTENV, "--filename-override", file, rel]);
  } finally {
    rmSync(input, { force: true });
  }
  if (r.status !== 0 || !r.stdout.includes("sops_mac=")) {
    throw new PlugbricksError([issue("SOPS_ENCRYPT_FAILED", "", { file, detail: said(r.stderr || r.stdout) })]);
  }
  writeFileAtomic(join(root, file), r.stdout, 0o644);
}

export interface Pulled {
  file: string;
  /** How many variables the encrypted file did not hold and now does (the plaintext file's, or none). */
  gained: number;
}

/**
 * Decrypts the encrypted file into `.secrets/secrets.env` (see the top of this file), and writes it again when the plaintext file
 * held variables it did not. Undefined when the project names no encrypted file.
 */
export function pullSecrets(project: Project, exec: Exec, restrict: RestrictOptions = {}): Pulled | undefined {
  const file = sopsFileOf(project);
  if (file === undefined) return undefined;
  // Before anything is generated: a secret made while sops cannot encrypt it would exist only in the plaintext file.
  sopsVersion(exec, project.root);
  const dir = ensureSecretsDir(project.root, restrict);
  if (!dir.ok) throw new PlugbricksError([dir.issue]);
  const cacheFile = join(dir.dir, SECRETS_FILE);
  const cached = readSecrets(cacheFile);
  if (!cached.ok) throw new PlugbricksError([cached.issue]);
  const stored = existsSync(join(project.root, file)) ? decryptSecrets(exec, project.root, file) : new Map<string, string>();
  const merged = new Map([...cached.values, ...stored]);
  const gained = [...merged.keys()].filter((k) => !stored.has(k)).length;
  // Written only when it changes: the file is read by Compose on every command.
  const text = secretsText(merged, `# Decrypted by plugbricks from ${file}. Never commit or share this file.`);
  if (merged.size > 0 && (!existsSync(cacheFile) || readFileSync(cacheFile, "utf8") !== text)) writePrivateFile(cacheFile, text);
  if (gained > 0) encryptSecrets(exec, project.root, file, merged);
  return { file, gained };
}

/** Encrypts what `.secrets/secrets.env` holds into the encrypted file: after a secret was generated or rotated. */
export function pushSecrets(project: Project, exec: Exec): string | undefined {
  const file = sopsFileOf(project);
  if (file === undefined) return undefined;
  const read = readSecrets(join(project.root, SECRETS_DIR, SECRETS_FILE));
  if (!read.ok) throw new PlugbricksError([read.issue]);
  encryptSecrets(exec, project.root, file, read.values);
  return file;
}
