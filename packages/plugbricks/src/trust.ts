// Checking the images before they run (D61, stage 1): the images of a platform are checked against the identities that platform.json
// lists, with the official tool, `cosign`, which the person installs as they installed Docker. Nothing is signed here: that is the
// publishers' job (stage 2 signs the example images). `images.trust` says, by image name, who must have signed it:
// - `identity` and `issuer`: a keyless signature, by the identity the certificate carries (a workflow of a repository, for instance)
//   and the provider that vouched for it;
// - `key`: a public key of the project.
// `trustedRoot` is the file of the Sigstore trust root (`trusted_root.json`): with it a keyless signature is checked with no access to
// Sigstore's services, which a closed network needs (checked with cosign 3.1.6: only the registry has to answer).
// By default `up` warns of an image that is not verified, and refuses only with `required: true`, since most upstream images are
// unsigned. The check is of the tag as the registry gives it now: it is no guard against a registry that serves another image when
// it is pulled (a digest in the manifest is).
import { isAbsolute } from "node:path";
import type { AttestationRules } from "./attestations.js";
import { issue, type Issue } from "./issues.js";

export interface TrustRule {
  /** An image name without its tag or digest: exact, or a prefix ending with `*` (`ghcr.io/acme/*`). */
  images: string;
  identity?: string;
  issuer?: string;
  /** A public key of the project, as a path. */
  key?: string;
  /** What the signed image must also carry (D61, stage 3): an SBOM, a provenance, and the repository it says it was built from. */
  attestations?: AttestationRules;
}

export interface TrustSettings {
  /** Refuse, before anything starts, an image that no rule verifies. */
  required?: boolean;
  /** The Sigstore trust root of the project, as a path: keyless signatures are then checked without reaching Sigstore. */
  trustedRoot?: string;
  rules?: TrustRule[];
}

const where = (path: string) => `platform.json#/images/trust/${path}`;

/** A path inside the project, written with "/", no "..": what a bundle of keys or roots must be. */
function insideProject(path: string): boolean {
  const segments = path.split("/");
  return !(
    path === "" ||
    isAbsolute(path) ||
    /^[A-Za-z]:/.test(path) ||
    path.includes("\\") ||
    segments.includes("..") ||
    segments.includes("")
  );
}

/** What a rule's `attestations` gets wrong. */
function checkAttestationRules(a: AttestationRules | undefined, at: string, index: number): Issue[] {
  if (a === undefined) return [];
  const bad = (reason: string) => [issue("TRUST_RULE_INVALID", where(at), { index: String(index), reason })];
  if (a === null || typeof a !== "object" || Array.isArray(a)) return bad("attestations is an object: { sbom, provenance }");
  const known = Object.keys(a).filter((k) => k !== "sbom" && k !== "provenance");
  if (known.length) return bad(`attestations has no "${known[0]}": only sbom and provenance`);
  if (a.sbom !== undefined && typeof a.sbom !== "boolean") return bad("attestations.sbom is true or false");
  const p = a.provenance;
  if (p !== undefined && typeof p !== "boolean") {
    if (p === null || typeof p !== "object" || Array.isArray(p)) return bad("attestations.provenance is true, or an object with a source");
    const extra = Object.keys(p).filter((k) => k !== "source");
    if (extra.length) return bad(`attestations.provenance has no "${extra[0]}": only source`);
    if (p.source !== undefined && !/^https?:\/\/\S+$/.test(p.source))
      return bad("attestations.provenance.source is the address of the repository, such as https://github.com/acme/app");
  }
  if (!a.sbom && !p) return bad("attestations requires nothing: ask for sbom, provenance, or both");
  return [];
}

/** What `images.trust` gets wrong, before anything is checked. */
export function checkTrustSettings(settings: { images?: { trust?: TrustSettings } }): Issue[] {
  const t = settings.images?.trust;
  if (!t) return [];
  const out: Issue[] = [];
  if (t.trustedRoot !== undefined && !insideProject(t.trustedRoot))
    out.push(issue("TRUST_PATH_INVALID", where("trustedRoot"), { field: "trustedRoot", path: t.trustedRoot }));
  if (t.required && (t.rules ?? []).length === 0) out.push(issue("TRUST_REQUIRED_WITHOUT_RULES", where("required"), {}));
  for (const [i, r] of (t.rules ?? []).entries()) {
    const at = `rules/${i}`;
    const stars = (r.images.match(/\*/g) ?? []).length;
    // No tag: the last segment holds no colon (a registry's port is in an earlier one, `localhost:5000/app`).
    const tagged = r.images.slice(r.images.lastIndexOf("/") + 1).includes(":");
    if (r.images === "" || stars > 1 || (stars === 1 && !r.images.endsWith("*")) || r.images === "*" || /[\s@]/.test(r.images) || tagged) {
      out.push(
        issue("TRUST_RULE_INVALID", where(`${at}/images`), {
          index: String(i),
          reason: 'name an image without tag or digest, exact or as a prefix ending with "*" (ghcr.io/acme/*)',
        }),
      );
    }
    out.push(...checkAttestationRules(r.attestations, `${at}/attestations`, i));
    const keyless = r.identity !== undefined || r.issuer !== undefined;
    if (keyless && r.key !== undefined) {
      out.push(issue("TRUST_RULE_INVALID", where(at), { index: String(i), reason: "a rule is a keyless identity or a key, not both" }));
    } else if (keyless) {
      if (!r.identity || !r.issuer)
        out.push(issue("TRUST_RULE_INVALID", where(at), { index: String(i), reason: "a keyless rule needs both identity and issuer" }));
      else if (!/^https?:\/\//.test(r.issuer))
        out.push(
          issue("TRUST_RULE_INVALID", where(`${at}/issuer`), {
            index: String(i),
            reason: "issuer is the address of the provider, such as https://token.actions.githubusercontent.com",
          }),
        );
    } else if (r.key === undefined) {
      out.push(issue("TRUST_RULE_INVALID", where(at), { index: String(i), reason: "a rule needs an identity and an issuer, or a key" }));
    } else if (!insideProject(r.key)) {
      out.push(issue("TRUST_PATH_INVALID", where(`${at}/key`), { field: `rules/${i}/key`, path: r.key }));
    }
  }
  return out;
}

/** The name of an image without its tag and its digest: `ghcr.io/acme/app:1.0@sha256:...` is `ghcr.io/acme/app`. */
export function imageName(image: string): string {
  const noDigest = image.split("@")[0];
  const slash = noDigest.lastIndexOf("/");
  const colon = noDigest.indexOf(":", slash + 1);
  return colon === -1 ? noDigest : noDigest.slice(0, colon);
}

/** The first rule that names the image, by its name: exact, or a prefix. */
export function matchRule(image: string, rules: TrustRule[]): TrustRule | undefined {
  const name = imageName(image);
  return rules.find((r) => (r.images.endsWith("*") ? name.startsWith(r.images.slice(0, -1)) : name === r.images));
}

export type TrustStatus = "verified" | "failed" | "unlisted" | "error";

export interface TrustResult {
  image: string;
  /** For a brick of a registry (D62): its name; `image` is then the artifact, by its digest. */
  brick?: string;
  status: TrustStatus;
  /** What the check says: who signed, or why it did not pass. */
  detail: string;
  /** The digest the signature is of, when cosign gave it. */
  digest?: string;
}

/**
 * What the policy makes of the results. Without `required`, an image that a rule names and that does not verify is a warning, and
 * one no rule names is left alone. With it, every image must verify: anything else is a refusal.
 */
export function judge(trust: TrustSettings, results: TrustResult[]): { refused: TrustResult[]; warned: TrustResult[] } {
  const bad = results.filter((r) => r.status !== "verified" && (trust.required ? true : r.status !== "unlisted"));
  return trust.required ? { refused: bad, warned: [] } : { refused: [], warned: bad };
}

/** The refusal `up` raises when `required` is on and an image does not verify. */
export function trustRefusal(refused: TrustResult[]): Issue[] {
  return refused.map((r) => issue("TRUST_IMAGE_REFUSED", "", { image: r.image, status: r.status, detail: r.detail }));
}
