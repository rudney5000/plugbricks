// SOPS for the secrets file (D54): `secrets.sops.file` names an encrypted file that is committed, and plugbricks decrypts it into
// .secrets/secrets.env on generate and up, and encrypts what it generated or rotated back into it. With a fake `sops` (each value written
// as ENC[fake:<base64>], a MAC line, the failures the real one has) and a fake docker: what plugbricks asks of sops, in what order, with what
// on its standard input, and what it does when sops fails. The real sops, with age and a real Compose, is e2e-sops.test.ts.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import { checkSopsSettings, parseSopsVersion, type SopsSettings } from "../src/sops.js";
import type { Exec, ExecResult } from "../src/runtime.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/sops");
const root = join(work, "demo");
const FILE = "secrets/production.sops.env";
const SUPERUSER = "PB_POSTGRES__SUPERUSER_PASSWORD";
const CONSUMER = "PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD";

const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });
const refused = (stderr: string): ExecResult => ({ status: 128, stdout: "", stderr });

interface Call {
  line: string;
  args: string[];
  input?: string;
}
/** What the fake sops is, and every call that reached it. */
interface Sops {
  calls: Call[];
  installed: boolean;
  version: string;
  /** Whether this machine holds a key that is a recipient of the file. */
  key: boolean;
  encryptFails: boolean;
}
const newSops = (): Sops => ({ calls: [], installed: true, version: "3.13.3", key: true, encryptFails: false });
const wrap = (value: string) => `ENC[fake:${Buffer.from(value).toString("base64")}]`;
const unwrap = (text: string) => Buffer.from(/ENC\[fake:([^\]]*)\]/.exec(text)![1], "base64").toString();

/** A sops that encrypts each value of a dotenv file, and a docker and a kubectl that answer every call. */
function fake(sops: Sops): Exec {
  return (cmd, args, opts) => {
    if (cmd !== "sops") {
      if (cmd === "docker" && args[0] === "ps") return ok("c0ffee\n");
      if (args.includes("get") && args.includes("secret")) return ok(`${CONSUMER}\n${SUPERUSER}\n`);
      return ok();
    }
    sops.calls.push({ line: [cmd, ...args].join(" "), args, ...(opts.input !== undefined ? { input: opts.input } : {}) });
    if (!sops.installed) return { status: null, stdout: "", stderr: "", error: "ENOENT" };
    if (args[0] === "--version") return ok(`sops ${sops.version}\n`);
    if (args.includes("--decrypt")) {
      if (!sops.key) return refused("Failed to get the data key required to decrypt the SOPS file.\n\nGroup 0: FAILED\n  age1xyz: FAILED");
      const text = readFileSync(join(opts.cwd, args[args.length - 1]), "utf8");
      return ok(
        text
          .split("\n")
          .filter((l) => l.startsWith("PB_"))
          .map((l) => `${l.slice(0, l.indexOf("="))}=${unwrap(l)}`)
          .join("\n") + "\n",
      );
    }
    if (args.includes("--encrypt")) {
      if (sops.encryptFails) return refused("error loading config: no matching creation rules found");
      const input = readFileSync(join(opts.cwd, args[args.length - 1]), "utf8");
      sops.calls[sops.calls.length - 1].input = input;
      const lines = input
        .split("\n")
        .filter(Boolean)
        .map((l) => `${l.slice(0, l.indexOf("="))}=${wrap(l.slice(l.indexOf("=") + 1))}`);
      return ok([...lines, "sops_version=3.13.3", "sops_mac=ENC[fake:mac]", ""].join("\n"));
    }
    return refused("unknown");
  };
}

let counter = 0;
function cli(args: string[], exec?: Exec) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { ...(exec ? { exec } : {}), random: () => `value${++counter}` },
  });
  return { code, out, err };
}
const file = (path: string) => readFileSync(join(root, path), "utf8");
const cache = () =>
  new Map(
    file(".secrets/secrets.env")
      .split("\n")
      .filter((l) => l.startsWith("PB_"))
      .map((l) => l.split("=") as [string, string]),
  );
/** The values the encrypted file holds, read as the fake sops does. */
const stored = () =>
  new Map(
    file(FILE)
      .split("\n")
      .filter((l) => l.startsWith("PB_"))
      .map((l) => [l.slice(0, l.indexOf("=")), unwrap(l)] as [string, string]),
  );
const setPlatform = (change: (p: Record<string, unknown>) => void) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const useSops = (path = FILE) => setPlatform((p) => (p.secrets = { sops: { file: path } }));
const encryptCalls = (s: Sops) => s.calls.filter((c) => c.args.includes("--encrypt"));
const decryptCalls = (s: Sops) => s.calls.filter((c) => c.args.includes("--decrypt"));

beforeEach(() => {
  counter = 0;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("checkSopsSettings", () => {
  const codes = (sops: unknown) => checkSopsSettings({ secrets: { sops: sops as SopsSettings } }).map((i) => i.code);

  it("accepts a path of the project, and no settings", () => {
    expect(checkSopsSettings({})).toEqual([]);
    expect(codes({ file: FILE })).toEqual([]);
    expect(codes({ file: "production.sops.env" })).toEqual([]);
  });

  it("refuses no file, a path out of the project, the folder that is never committed, and the files plugbricks or git own", () => {
    for (const bad of [
      {},
      { file: "" },
      { file: 7 },
      { file: "/etc/secrets.env" },
      { file: "C:/secrets.env" },
      { file: "..\\secrets.env" },
      { file: "../secrets.env" },
      { file: "secrets/../../x" },
      { file: "secrets//x" },
      { file: "./secrets.env" },
      { file: ".secrets/secrets.sops.env" },
      { file: ".git/secrets" },
      { file: ".platform/x" },
      { file: ".generated/x" },
      { file: "platform.json" },
      { file: "platform.lock" },
    ])
      expect(codes(bad), JSON.stringify(bad)).toEqual(["SOPS_FILE_INVALID"]);
  });

  it("is refused by generate with the path of the field, and allowed in an environment", () => {
    useSops("../out.env");
    const r = cli(["generate"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("SOPS_FILE_INVALID at platform.json#/secrets/sops/file");
    setPlatform((p) => delete p.secrets);
    mkdirSync(join(root, "environments"), { recursive: true });
    writeFileSync(join(root, "environments/production.json"), JSON.stringify({ secrets: { sops: { file: FILE } } }));
    const sops = newSops();
    const g = cli(["generate", "--env", "production"], fake(sops));
    expect(g.code, g.err).toBe(0);
    expect(existsSync(join(root, FILE))).toBe(true);
    // Without the environment the platform keeps its plain file and asks nothing of sops.
    rmSync(join(root, FILE));
    sops.calls.length = 0;
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    expect(sops.calls).toEqual([]);
    expect(existsSync(join(root, FILE))).toBe(false);
  });
});

describe("parseSopsVersion", () => {
  it("reads the first line, and nothing else", () => {
    expect(parseSopsVersion("sops 3.13.3\n")).toEqual([3, 13, 3]);
    expect(parseSopsVersion("sops 3.9.0 (latest)\n\n[warning] a future version")).toEqual([3, 9, 0]);
    expect(parseSopsVersion("not sops")).toBeUndefined();
  });
});

describe("generate and up", () => {
  it("asks nothing of sops without secrets.sops: the plain file as it always was", () => {
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    expect(sops.calls).toEqual([]);
    expect(file(".secrets/secrets.env")).toContain("# Generated by plugbricks");
  });

  it("creates the secrets, encrypts them into the file (the plaintext in a file of .secrets/ for that call, never as an argument), and tells what to commit", () => {
    useSops();
    const sops = newSops();
    const r = cli(["generate"], fake(sops));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`Secrets: ${FILE} was updated with the secrets it did not hold: commit it`);
    const values = cache();
    expect(values.size).toBeGreaterThan(0);
    expect(stored()).toEqual(values);
    // The encrypted file holds no value in the clear, and keeps the names.
    for (const v of values.values()) expect(file(FILE)).not.toContain(v);
    expect(file(FILE)).toContain(`${SUPERUSER}=ENC[`);
    // No call of sops names a value: the plaintext was in a file of .secrets/, which is gone once sops has answered.
    for (const c of sops.calls) for (const v of values.values()) expect(c.line, c.line).not.toContain(v);
    const [encrypt] = encryptCalls(sops);
    expect(encrypt.args.slice(0, 7)).toEqual([
      "--encrypt",
      "--input-type",
      "dotenv",
      "--output-type",
      "dotenv",
      "--filename-override",
      FILE,
    ]);
    expect(encrypt.args[7]).toMatch(/^\.secrets\/\.encrypting-\d+\.env$/);
    expect(existsSync(join(root, encrypt.args[7]))).toBe(false);
    expect(encrypt.input).toContain(`${SUPERUSER}=${values.get(SUPERUSER)}`);
    // The plaintext file is the one Compose reads, and stays restricted to its user.
    expect(file(".secrets/secrets.env")).toContain(`${SUPERUSER}=${values.get(SUPERUSER)}`);
  });

  it("decrypts on the next run and writes nothing: the file is as it was, no secret is generated", () => {
    useSops();
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    const before = file(FILE);
    const values = cache();
    sops.calls.length = 0;
    const again = cli(["generate"], fake(sops));
    expect(again.code, again.err).toBe(0);
    expect(again.out).toContain(`Secrets: decrypted from ${FILE} into .secrets/secrets.env`);
    expect(encryptCalls(sops)).toEqual([]);
    expect(decryptCalls(sops)).toHaveLength(1);
    expect(file(FILE)).toBe(before);
    expect(cache()).toEqual(values);
  });

  it("makes the plaintext file from the encrypted one on a machine that has none (a checkout, a CI)", () => {
    useSops();
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    const values = cache();
    rmSync(join(root, ".secrets"), { recursive: true });
    const r = cli(["generate"], fake(sops));
    expect(r.code, r.err).toBe(0);
    expect(cache()).toEqual(values);
    expect(r.out).not.toContain("Created");
    expect(file(".secrets/secrets.env")).toContain(`# Decrypted by plugbricks from ${FILE}`);
  });

  it("keeps the secrets a platform had before it chose SOPS: they are encrypted, not generated again", () => {
    expect(cli(["generate"]).code).toBe(0);
    const before = cache();
    useSops();
    const sops = newSops();
    const r = cli(["generate"], fake(sops));
    expect(r.code, r.err).toBe(0);
    expect(cache()).toEqual(before);
    expect(stored()).toEqual(before);
    expect(r.out).toContain("was updated");
  });

  it("lets the encrypted file win over the plaintext one, and keeps a value only the plaintext one holds", () => {
    useSops();
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    // A colleague rotated the password and committed the file; this machine's plaintext file is old and holds a value of its own.
    const colleague = new Map(stored());
    colleague.set(SUPERUSER, "colleaguevalue");
    writeFileSync(join(root, FILE), [...colleague].map(([k, v]) => `${k}=${wrap(v)}`).join("\n") + "\nsops_mac=ENC[fake:mac]\n");
    writeFileSync(join(root, ".secrets/secrets.env"), file(".secrets/secrets.env") + "PB_ELSEWHERE__URL=http://db.example:5432\n");
    const r = cli(["generate"], fake(sops));
    expect(r.code, r.err).toBe(0);
    expect(cache().get(SUPERUSER)).toBe("colleaguevalue");
    expect(cache().get("PB_ELSEWHERE__URL")).toBe("http://db.example:5432");
    expect(stored().get("PB_ELSEWHERE__URL")).toBe("http://db.example:5432");
    expect(stored().get(SUPERUSER)).toBe("colleaguevalue");
  });

  it("reads the same file for Kubernetes: the Secret it applies is made from the decrypted values", () => {
    useSops();
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    const password = cache().get(SUPERUSER)!;
    rmSync(join(root, ".secrets"), { recursive: true });
    const k8s = cli(["generate", "--runtime", "k8s"], fake(sops));
    expect(k8s.code, k8s.err).toBe(0);
    // The Secret holds the decrypted value, as it does for a plaintext file.
    expect(file(".secrets/k8s-secret.yaml")).toMatch(new RegExp(`PB_POSTGRES__SUPERUSER_PASSWORD: "?${password}"?`));
  });

  it("stops before anything changes when sops cannot decrypt: the plaintext file stays as it was", () => {
    useSops();
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    const before = file(".secrets/secrets.env");
    const encrypted = file(FILE);
    sops.key = false;
    const r = cli(["generate"], fake(sops));
    expect(r.code).toBe(1);
    expect(r.err).toContain("SOPS_DECRYPT_FAILED");
    expect(r.err).toContain("Failed to get the data key");
    expect(r.err).toContain("SOPS_AGE_KEY_FILE");
    expect(file(".secrets/secrets.env")).toBe(before);
    expect(file(FILE)).toBe(encrypted);
  });

  it("leaves the encrypted file as it is when sops cannot encrypt (no rule of .sops.yaml), and says so", () => {
    useSops();
    const sops = newSops();
    sops.encryptFails = true;
    const r = cli(["generate"], fake(sops));
    expect(r.code).toBe(1);
    expect(r.err).toContain("SOPS_ENCRYPT_FAILED");
    expect(r.err).toContain("no matching creation rules");
    expect(r.err).toContain(".sops.yaml");
    expect(existsSync(join(root, FILE))).toBe(false);
    // The plaintext written for that call is gone, though sops failed.
    expect(readdirSync(join(root, ".secrets")).filter((f) => f.startsWith(".encrypting"))).toEqual([]);
  });

  it("does not replace the file with something that is not an encrypted one", () => {
    useSops();
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    const before = file(FILE);
    const lying: Exec = (cmd, args, opts) =>
      cmd === "sops" && args.includes("--encrypt")
        ? ok(readFileSync(join(opts.cwd, args[args.length - 1]), "utf8"))
        : fake(sops)(cmd, args, opts);
    writeFileSync(join(root, ".secrets/secrets.env"), file(".secrets/secrets.env") + "PB_NEW__VALUE=plain\n");
    const r = cli(["generate"], lying);
    expect(r.code).toBe(1);
    expect(r.err).toContain("SOPS_ENCRYPT_FAILED");
    expect(file(FILE)).toBe(before);
  });

  it("says how to install sops when it is not there", () => {
    useSops();
    const sops = newSops();
    sops.installed = false;
    const r = cli(["generate"], fake(sops));
    expect(r.code).toBe(1);
    expect(r.err).toContain("SOPS_NOT_FOUND");
    expect(r.err).toContain("https://github.com/getsops/sops/releases");
    expect(existsSync(join(root, ".secrets/secrets.env"))).toBe(false);
  });
});

describe("secrets rotate", () => {
  it("encrypts the new value into the file before the platform restarts, so that the next decryption holds it", () => {
    useSops();
    const sops = newSops();
    const exec = fake(sops);
    expect(cli(["generate"], exec).code).toBe(0);
    const before = new Map(stored());
    const r = cli(["secrets", "rotate", "postgres/orders-api/consumer_password"], exec);
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    const after = stored();
    expect(after.get(CONSUMER)).not.toBe(before.get(CONSUMER));
    expect(after.get(CONSUMER)).toBe(cache().get(CONSUMER));
    expect(after.get(SUPERUSER)).toBe(before.get(SUPERUSER));
    // up, which the rotation runs, decrypts the file and finds the new value: the rotation is not undone.
    expect(cli(["generate"], exec).code).toBe(0);
    expect(cache().get(CONSUMER)).toBe(after.get(CONSUMER));
  });

  it("rotates what the encrypted file holds, not what an old plaintext file holds", () => {
    useSops();
    const sops = newSops();
    const exec = fake(sops);
    expect(cli(["generate"], exec).code).toBe(0);
    const colleague = new Map(stored());
    colleague.set(SUPERUSER, "colleaguevalue");
    writeFileSync(join(root, FILE), [...colleague].map(([k, v]) => `${k}=${wrap(v)}`).join("\n") + "\nsops_mac=ENC[fake:mac]\n");
    expect(cli(["secrets", "rotate", "postgres/orders-api/consumer_password"], exec).code).toBe(0);
    // The superuser's password is the colleague's, in the file and in the plaintext one.
    expect(stored().get(SUPERUSER)).toBe("colleaguevalue");
    expect(cache().get(SUPERUSER)).toBe("colleaguevalue");
  });
});

describe("doctor", () => {
  const check = (sops: Sops) => doctor(root, "compose", { exec: fake(sops), portFree: () => true }).find((c) => c.id === "sops");

  it("says nothing without secrets.sops", () => {
    expect(check(newSops())).toBeUndefined();
  });

  it("says that the file does not exist yet, and that it decrypts, with how many secrets and none of them", () => {
    useSops();
    const sops = newSops();
    expect(check(sops)).toMatchObject({ state: "ok", detail: expect.stringContaining(`${FILE} does not exist yet`) });
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    const c = check(sops)!;
    expect(c.state).toBe("ok");
    expect(c.detail).toContain(`sops 3.13.3: ${FILE} decrypts with the key of this machine (${cache().size} secrets)`);
    for (const v of cache().values()) expect(JSON.stringify(c)).not.toContain(v);
  });

  it("is a problem when sops is missing, too old, or has no key for the file", () => {
    useSops();
    const sops = newSops();
    expect(cli(["generate"], fake(sops)).code).toBe(0);
    sops.installed = false;
    expect(check(sops)).toMatchObject({ state: "problem", detail: expect.stringContaining("not installed") });
    sops.installed = true;
    sops.version = "3.8.1";
    expect(check(sops)).toMatchObject({
      state: "problem",
      detail: expect.stringContaining("sops 3.8.1 is installed, and plugbricks needs 3.9.0"),
    });
    sops.version = "3.13.3";
    sops.key = false;
    expect(check(sops)).toMatchObject({ state: "problem", detail: expect.stringContaining("could not decrypt") });
  });

  it("never calls sops with a command that reaches the network: the version is asked with --disable-version-check", () => {
    useSops();
    const sops = newSops();
    check(sops);
    expect(sops.calls[0].args).toEqual(["--version", "--disable-version-check"]);
  });
});
