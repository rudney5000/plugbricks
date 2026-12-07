// Checking the images before they run (D61), with the real cosign (its official image, 3.1.6) and a real signature: the image of cosign
// itself, signed with no key by Sigstore's own identity. What the fake cosign of trust.test.ts cannot say: that the commands plugbricks
// writes are the ones cosign accepts, that its answer is read as it is, that a wrong identity fails, and that with the trust root as a
// file a keyless signature is checked while the services of Sigstore (TUF, Rekor, Fulcio) are out of reach: only the registry answers.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import type { Exec } from "../src/runtime.js";
import { ready, why, workRoot } from "./helpers/compose-e2e.js";

const COSIGN = "ghcr.io/sigstore/cosign/cosign:v3.1.6";
const IDENTITY = "keyless@projectsigstore.iam.gserviceaccount.com";
const ISSUER = "https://accounts.google.com";
const SIGSTORE = ["tuf-repo-cdn.sigstore.dev", "rekor.sigstore.dev", "fulcio.sigstore.dev", "ctfe.sigstore.dev"];

const work = join(workRoot, "trust");
const project = join(work, "demo");

/** The cosign of the platform's machine is the container: the project is mounted where it is, so that a path in a rule is the same inside. */
const cosign =
  (blocked: string[] = []): Exec =>
  (cmd, args) => {
    if (cmd !== "cosign") return { status: 0, stdout: "", stderr: "" };
    const block = blocked.flatMap((h) => ["--add-host", `${h}:127.0.0.1`]);
    const r = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--user",
        `${process.getuid?.() ?? 1000}`,
        "-e",
        "HOME=/tmp",
        "--tmpfs",
        "/tmp",
        ...block,
        "-v",
        `${project}:${project}:ro`,
        COSIGN,
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 180_000,
      },
    );
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ...(r.error ? { error: r.error.message } : {}) };
  };

function cli(args: string[], exec: Exec) {
  let out = "";
  let err = "";
  const code = main(args, { cwd: project, stdout: (s) => (out += s + "\n"), stderr: (s) => (err += s + "\n"), runtime: { exec } });
  return { code, out, err };
}

function setUp(trust: unknown) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(project, "bricks/signed"), { recursive: true });
  writeFileSync(
    join(project, "bricks/signed/plugin.json"),
    JSON.stringify({ name: "signed", version: "0.1.0", services: [{ name: "app", image: COSIGN, port: 8080 }] }),
  );
  expect(cli(["init", "--name", "trust"], cosign()).code).toBe(0);
  expect(cli(["add", "signed"], cosign()).code).toBe(0);
  const file = join(project, "platform.json");
  const p = JSON.parse(readFileSync(file, "utf8"));
  p.images = { trust };
  writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
}

describe("images.trust with the real cosign (D61)", () => {
  it.skipIf(!ready)(
    `verifies a keyless signature by its identity, refuses another identity and an unsigned image, and verifies with Sigstore out of reach given the trust root${why}`,
    () => {
      const rule = { images: "ghcr.io/sigstore/cosign/cosign", identity: IDENTITY, issuer: ISSUER };
      setUp({ rules: [rule] });

      // The signature of the image, by the identity that signed it.
      const good = cli(["verify"], cosign());
      expect(good.code, good.out + good.err).toBe(0);
      expect(good.out).toMatch(new RegExp(`verified\\s+${COSIGN} \\(sha256:[0-9a-f]{64}\\): signed by ${IDENTITY}`));

      // Another identity is not that signature.
      setUp({ rules: [{ ...rule, identity: "someone@example.com" }] });
      const wrong = cli(["verify"], cosign());
      expect(wrong.code).toBe(1);
      expect(wrong.out).toMatch(/FAILED\s+ghcr.io\/sigstore\/cosign\/cosign:v3.1.6: .*(identity|certificate)/i);

      // An image of ours, which nothing has signed with this identity.
      setUp({ rules: [{ ...rule, images: "ghcr.io/rudney5000/plugbricks/*" }] });
      const p = JSON.parse(readFileSync(join(project, "bricks/signed/plugin.json"), "utf8"));
      p.services[0].image = "ghcr.io/rudney5000/plugbricks/orders-api:0.1.1";
      writeFileSync(join(project, "bricks/signed/plugin.json"), JSON.stringify(p));
      expect(cli(["remove", "signed"], cosign()).code).toBe(0);
      expect(cli(["add", "signed"], cosign()).code).toBe(0);
      const unsigned = cli(["verify"], cosign());
      expect(unsigned.code).toBe(1);
      expect(unsigned.out).toMatch(/FAILED\s+ghcr.io\/rudney5000\/plugbricks\/orders-api:0.1.1/);
    },
    300_000,
  );

  it.skipIf(!ready)(
    `checks a keyless signature with the services of Sigstore unreachable when the project holds the trust root, and not without it${why}`,
    () => {
      const rule = { images: "ghcr.io/sigstore/cosign/cosign", identity: IDENTITY, issuer: ISSUER };
      // The trust root, fetched once where there is a network: cosign initialize writes it under HOME.
      const home = mkdtempSync(join(tmpdir(), "pb-cosign-"));
      try {
        const init = spawnSync(
          "docker",
          ["run", "--rm", "--user", `${process.getuid?.() ?? 1000}`, "-e", "HOME=/h", "-v", `${home}:/h`, COSIGN, "initialize"],
          {
            encoding: "utf8",
            timeout: 120_000,
          },
        );
        expect(init.status, init.stderr).toBe(0);
        setUp({ rules: [rule], trustedRoot: "certs/trusted_root.json" });
        mkdirSync(join(project, "certs"), { recursive: true });
        copyFileSync(
          join(home, ".sigstore/root/tuf-repo-cdn.sigstore.dev/targets/trusted_root.json"),
          join(project, "certs/trusted_root.json"),
        );

        const offline = cli(["verify"], cosign(SIGSTORE));
        expect(offline.code, offline.out + offline.err).toBe(0);
        expect(offline.out).toContain(`signed by ${IDENTITY}`);

        // The control: the same, without the file: cosign has to reach TUF, which is out of reach.
        setUp({ rules: [rule] });
        const without = cli(["verify"], cosign(SIGSTORE));
        expect(without.code).toBe(1);
        expect(without.out).toMatch(/FAILED[\s\S]*(TUF|trusted root)/i);
      } finally {
        // The files cosign wrote are the user's own: they can be removed.
        rmSync(home, { recursive: true, force: true });
      }
    },
    300_000,
  );
});
