// SOPS (D54) with the real `sops` and a real Docker Compose, and an age key made by `plugbricks backup-key`: what the fake sops of
// sops.test.ts cannot say. That the encrypted file is one the real sops reads and plugbricks's decryption of it gives back the secrets;
// that a machine with no plaintext file (a checkout) brings the platform up with the very passwords its database was created with, which
// only the first start of PostgreSQL sets; that a rotation changes the file that is committed; and that a key that is not a recipient
// is refused with sops's own words and changes nothing.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, project, ready, removeProjectsAfterAll, why } from "./helpers/compose-e2e.js";

removeProjectsAfterAll();

const sopsVersion = spawnSync("sops", ["--version", "--disable-version-check"], { encoding: "utf8" });
const can = ready && sopsVersion.status === 0;
const missing = can ? "" : " (skipped: needs the sops program)";
const name = "pbtest-sops";
const FILE = "secrets/production.sops.env";
const SUPERUSER = "PB_POSTGRES__SUPERUSER_PASSWORD";
const keyBefore = process.env.SOPS_AGE_KEY_FILE;

beforeAll(() => {
  // The real sops, which asks GitHub for its latest version only when it is not told not to.
  process.env.SOPS_DISABLE_VERSION_CHECK = "1";
});
afterAll(() => {
  if (keyBefore === undefined) delete process.env.SOPS_AGE_KEY_FILE;
  else process.env.SOPS_AGE_KEY_FILE = keyBefore;
  delete process.env.SOPS_DISABLE_VERSION_CHECK;
});

describe("SOPS, with the real sops and Docker Compose (D54)", () => {
  it.skipIf(!can)(
    `encrypts the secrets, brings a platform up from the encrypted file alone, rotates into it, and refuses a key that is not a recipient${missing}${why}`,
    () => {
      const work = project(name, []);
      const key = join(work, "recipient.key");
      const other = join(work, "other.key");
      const made = cli(work, ["backup-key", key]);
      expect(made.code, made.err).toBe(0);
      const publicKey = /age1[a-z0-9]+/.exec(made.out)![0];
      expect(cli(work, ["backup-key", other]).code).toBe(0);
      // The company's rule, as sops reads it: the file of the platform is for this recipient.
      writeFileSync(join(work, ".sops.yaml"), `creation_rules:\n  - path_regex: secrets/.*\\.sops\\.env$\n    age: ${publicKey}\n`);
      process.env.SOPS_AGE_KEY_FILE = key;

      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      const platform = JSON.parse(readFileSync(join(work, "platform.json"), "utf8"));
      platform.secrets = { sops: { file: FILE } };
      writeFileSync(join(work, "platform.json"), JSON.stringify(platform, null, 2) + "\n");
      const doctor = cli(work, ["doctor"]);
      expect(doctor.out).toContain(`${FILE} does not exist yet`);

      // The first up: the secrets are generated, and the committed file is the encrypted one.
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      expect(up.out).toContain(`Secrets: ${FILE} was updated`);
      const plain = (file: string) =>
        new Map(
          readFileSync(file, "utf8")
            .split("\n")
            .filter((l) => l.startsWith("PB_"))
            .map((l) => l.split("=") as [string, string]),
        );
      const generated = plain(join(work, ".secrets/secrets.env"));
      const password = generated.get(SUPERUSER)!;
      const encrypted = readFileSync(join(work, FILE), "utf8");
      expect(encrypted).toContain(`${SUPERUSER}=ENC[AES256_GCM`);
      expect(encrypted).toContain("sops_age__list_0__map_recipient=" + publicKey);
      for (const v of generated.values()) expect(encrypted).not.toContain(v);
      // The real sops reads what plugbricks wrote, and gives the same values.
      const decrypted = spawnSync("sops", ["--decrypt", "--input-type", "dotenv", "--output-type", "dotenv", FILE], {
        cwd: work,
        encoding: "utf8",
      });
      expect(decrypted.status, decrypted.stderr).toBe(0);
      expect(
        new Map(
          decrypted.stdout
            .split("\n")
            .filter(Boolean)
            .map((l) => l.split("=") as [string, string]),
        ),
      ).toEqual(generated);
      const checked = cli(work, ["doctor"]);
      expect(checked.out).toContain(`${FILE} decrypts with the key of this machine (${generated.size} secret`);

      // A machine that has only the encrypted file (a checkout): the platform comes up with the passwords its database was made with.
      expect(cli(work, ["down"]).code).toBe(0);
      rmSync(join(work, ".secrets"), { recursive: true });
      const again = cli(work, ["up"]);
      expect(again.code, `${again.out}\n${again.err}`).toBe(0);
      expect(again.out).toContain(`decrypted from ${FILE}`);
      expect(again.out).not.toContain("Created");
      expect(plain(join(work, ".secrets/secrets.env"))).toEqual(generated);
      expect(readFileSync(join(work, FILE), "utf8"), "the file that is committed did not change").toBe(encrypted);
      // PostgreSQL sets the superuser's password when its volume is created, and only then: a login with it proves it is the same one. Over the
      // container's own address, not the loopback, where the image trusts every connection.
      const login = (pw: string) =>
        spawnSync(
          "docker",
          [
            "compose",
            "--project-name",
            name,
            "exec",
            "-T",
            "-e",
            `PGPASSWORD=${pw}`,
            "postgres-db",
            "psql",
            "-h",
            "postgres-db",
            "-U",
            "postgres",
            "-tA",
            "-c",
            "select 1",
          ],
          { encoding: "utf8" },
        );
      expect(login(password).status, login(password).stderr).toBe(0);

      // A rotation changes the file that is committed, and the next decryption holds the new value.
      const rotated = cli(work, ["secrets", "rotate", "postgres/superuser_password"]);
      expect(rotated.code, `${rotated.out}\n${rotated.err}`).toBe(0);
      const next = plain(join(work, ".secrets/secrets.env")).get(SUPERUSER)!;
      expect(next).not.toBe(password);
      const redecrypted = spawnSync("sops", ["--decrypt", "--input-type", "dotenv", "--output-type", "dotenv", FILE], {
        cwd: work,
        encoding: "utf8",
      });
      expect(redecrypted.stdout).toContain(`${SUPERUSER}=${next}`);
      expect(readFileSync(join(work, FILE), "utf8")).not.toBe(encrypted);
      expect(login(next).status, login(next).stderr).toBe(0);
      expect(login(password).status, "the old password no longer works").not.toBe(0);

      // A key that is not a recipient of the file: sops's own words, nothing changed, and nothing started.
      process.env.SOPS_AGE_KEY_FILE = other;
      const before = readFileSync(join(work, ".secrets/secrets.env"), "utf8");
      const refused = cli(work, ["generate"]);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("SOPS_DECRYPT_FAILED");
      expect(refused.err).toContain("Failed to get the data key");
      expect(readFileSync(join(work, ".secrets/secrets.env"), "utf8")).toBe(before);
      expect(cli(work, ["doctor"]).out).toContain("could not decrypt");
      process.env.SOPS_AGE_KEY_FILE = key;
      expect(existsSync(join(work, FILE))).toBe(true);
      expect(cli(work, ["down"]).code).toBe(0);
    },
    600_000,
  );
});
