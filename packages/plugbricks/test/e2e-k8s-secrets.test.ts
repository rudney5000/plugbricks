// A Secret that the company creates (D54, platform.json kubernetes.secret) on a real, throwaway k3d cluster: `up` refuses to
// start while the Secret is missing or lacks a key, the pods read the company's values once it is complete, plugbricks creates
// no Secret of its own, and `down` leaves the company's Secret where it is.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanUpAfterAll, cli, kc, names, project, ready, why } from "./helpers/k8s-e2e.js";

cleanUpAfterAll();

describe("a Secret of the company's on Kubernetes (D54)", () => {
  it.skipIf(!ready)(
    `refuses to start without it, reads its values once it is complete, creates no Secret of its own, and is never deleted${why}`,
    () => {
      const ns = "pbtest-k8s-secrets";
      const secret = "shop-secrets";
      const work = project(ns, []);
      expect(cli(work, ["init", "--name", ns]).code).toBe(0);
      expect(cli(work, ["add", "postgres"]).code).toBe(0);
      const file = join(work, "platform.json");
      const platform = JSON.parse(readFileSync(file, "utf8"));
      // The namespace and the Secret are the company's: given, and created by its own tools, before plugbricks runs.
      platform.kubernetes = { namespace: ns, secret };
      writeFileSync(file, JSON.stringify(platform, null, 2) + "\n");

      const listed = JSON.parse(cli(work, ["secrets", "list", "--runtime", "k8s", "--json"]).out) as {
        source: string;
        secret: { name: string; namespace: string };
        secrets: { name: string }[];
      };
      expect(listed.source).toBe("existing-secret");
      expect(listed.secret).toEqual({ name: secret, namespace: ns });
      const keys = listed.secrets.map((s) => s.name);
      expect(keys).toContain("PB_POSTGRES__SUPERUSER_PASSWORD");

      // 1. No Secret yet: refused, and nothing was started.
      expect(kc(["create", "namespace", ns]).status).toBe(0);
      const missing = cli(work, ["up"]);
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("K8S_SECRET_NOT_FOUND");
      expect(names(ns, "deployment")).toEqual([]);

      // 2. A Secret that lacks a key: refused, naming it, and nothing was started.
      expect(kc(["--namespace", ns, "create", "secret", "generic", secret, "--from-literal=SOMETHING_ELSE=x"]).status).toBe(0);
      const lacking = cli(work, ["up"]);
      expect(lacking.code).toBe(1);
      expect(lacking.err).toContain("K8S_SECRET_KEYS_MISSING");
      expect(lacking.err).toContain("PB_POSTGRES__SUPERUSER_PASSWORD");
      expect(names(ns, "deployment")).toEqual([]);

      // 3. The complete Secret: up starts the platform, with the company's values.
      expect(kc(["--namespace", ns, "delete", "secret", secret]).status).toBe(0);
      const value = "company-vault-value-1";
      const literals = keys.map((k) => `--from-literal=${k}=${value}`);
      expect(kc(["--namespace", ns, "create", "secret", "generic", secret, ...literals]).status).toBe(0);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const env = kc(["--namespace", ns, "exec", `deployment/${ns}-postgres-db`, "--", "printenv", "PB_POSTGRES__SUPERUSER_PASSWORD"]);
      expect(env.stdout.trim(), env.stderr).toBe(value);
      // plugbricks created no Secret: the company's is the only one.
      expect(names(ns, "secret")).toEqual([`secret/${secret}`]);

      // 4. down removes the platform, never the company's Secret.
      expect(cli(work, ["down"]).code).toBe(0);
      expect(names(ns, "secret")).toEqual([`secret/${secret}`]);
      console.log("k8s secrets: refused without the Secret and with a key missing; read the company's values; created none; kept it");
    },
    600_000,
  );
});
