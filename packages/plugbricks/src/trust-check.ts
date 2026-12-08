// Checking the images with cosign (D61): each image, with the rule of `images.trust` that names it, and then its attestations when the rule
// requires them. Apart from trust.ts, which platform.ts imports to validate the settings, because this reads registries and so imports
// platform.ts (the two would import each other).
import { resolve } from "node:path";
import { checkAttestations } from "./attestations.js";
import type { Exec } from "./runtime.js";
import { matchRule, type TrustResult, type TrustSettings } from "./trust.js";

/** The first line of what cosign says when it refuses: "Error: no signatures found" and the like. */
function reason(stderr: string, stdout: string): string {
  const lines = (stderr + "\n" + stdout)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const error = lines.find((l) => l.startsWith("Error:")) ?? lines[0] ?? "no answer";
  return error.replace(/^Error:\s*/, "").slice(0, 300);
}

/** The digest in what `cosign verify` prints (a JSON array, one payload per signature). */
function digestOf(stdout: string): string | undefined {
  try {
    const payloads = JSON.parse(stdout.slice(stdout.indexOf("["))) as { critical?: { image?: { "docker-manifest-digest"?: string } } }[];
    return payloads[0]?.critical?.image?.["docker-manifest-digest"];
  } catch {
    return undefined;
  }
}

/** Checks each image with the rule that names it; an image no rule names is `unlisted`, and asks nothing of cosign. */
export function verifyImages(root: string, trust: TrustSettings, images: string[], exec: Exec): TrustResult[] {
  const rules = trust.rules ?? [];
  return images.map((image): TrustResult => {
    const rule = matchRule(image, rules);
    if (!rule) return { image, status: "unlisted", detail: "no rule of images.trust names it" };
    const args = ["verify"];
    if (rule.key !== undefined) args.push("--key", resolve(root, rule.key));
    else args.push("--certificate-identity", rule.identity!, "--certificate-oidc-issuer", rule.issuer!);
    if (trust.trustedRoot !== undefined) args.push("--trusted-root", resolve(root, trust.trustedRoot));
    args.push(image);
    const r = exec("cosign", args, { cwd: root, timeoutMs: 120_000 });
    if (r.error) {
      const missing = /ENOENT/.test(r.error);
      return {
        image,
        status: "error",
        detail: missing
          ? "cosign was not found: install it (https://docs.sigstore.dev/cosign/system_config/installation/)"
          : `cosign could not run: ${r.error}`,
      };
    }
    if (r.status !== 0) return { image, status: "failed", detail: reason(r.stderr, r.stdout) };
    const digest = digestOf(r.stdout);
    const by = rule.key !== undefined ? `the key ${rule.key}` : rule.identity!;
    if (rule.attestations) {
      // Only what the signature covers is read: the digest cosign verified, not the tag, which could move between the two requests.
      if (!digest)
        return { image, status: "error", detail: "cosign gave no digest, so the attestations cannot be read at the one it verified" };
      const a = checkAttestations(root, image, digest, rule.attestations, exec);
      if (!a.ok) return { image, status: a.error ? "error" : "failed", detail: `signed by ${by}, but ${a.detail}`, digest };
      return { image, status: "verified", detail: `signed by ${by}, with ${a.detail}`, digest };
    }
    return { image, status: "verified", detail: `signed by ${by}`, ...(digest ? { digest } : {}) };
  });
}
