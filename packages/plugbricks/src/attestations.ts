// The attestations of an image (D61, stage 3): what BuildKit puts in the index of an image it builds with `--sbom` and
// `--provenance`, an SPDX document and a SLSA provenance for each image, read from the registry and judged against what a rule of
// `images.trust` requires. cosign checks who signed the index; those statements are inside what it signed (the index names the
// attestation manifests by digest, and they name their statements), so once the signature is verified they say what the
// builder wrote. This is the claim of whoever signed, not a proof by a builder plugbricks trusts on its own: a workflow that signs
// what it built, with a provenance that names its repository, is what a rule is able to ask for.
import { splitImage } from "./registries.js";
import { projectAt, callRegistry } from "./registry-client.js";
import type { OciAttestations } from "./oci.js";
import { PlugbricksError } from "./platform.js";
import type { Exec } from "./runtime.js";

/** What a rule requires of the attestations. */
export interface AttestationRules {
  /** An SBOM (SPDX or CycloneDX) for each image of the index. */
  sbom?: boolean;
  /** A SLSA provenance for each image; with `source`, one that says the build came from this repository. */
  provenance?: boolean | { source?: string };
}

export type AttestationVerdict = { ok: true; detail: string } | { ok: false; error: boolean; detail: string };

/** A repository as a person writes it and as BuildKit records it (`https://host/org/repo.git`): without `.git` or a final `/`. */
export function sameSource(a: string, b: string): boolean {
  const plain = (s: string) => {
    let t = s.trim();
    while (t.endsWith("/")) t = t.slice(0, -1);
    if (t.endsWith(".git")) t = t.slice(0, -4);
    return t.toLowerCase();
  };
  return plain(a) === plain(b);
}

const SBOM_TYPES = ["https://spdx.dev/Document", "https://cyclonedx.org/bom"];
const isSbom = (type: string) => SBOM_TYPES.some((t) => type === t || type.startsWith(`${t}/`) || type.startsWith(`${t}#`));

/** What was read, against what is required. Pure: the tests give it the facts. */
export function judgeAttestations(facts: OciAttestations, required: AttestationRules): AttestationVerdict {
  const refuse = (detail: string): AttestationVerdict => ({ ok: false, error: false, detail });
  if (!facts.index) return refuse("it is a single image, with no attestations (an image built with --sbom and --provenance is an index)");
  if (facts.images.length === 0) return refuse("its index holds no image");
  const wantedSource = typeof required.provenance === "object" ? required.provenance.source : undefined;
  const sources = new Set<string>();
  for (const image of facts.images) {
    const at = image.attestation;
    if (!at) return refuse(`${image.platform}: no attestations (the build had no --sbom and --provenance)`);
    if (required.sbom && !at.predicateTypes.some(isSbom))
      return refuse(`${image.platform}: no SBOM (it has ${at.predicateTypes.join(", ") || "none"})`);
    if (required.provenance) {
      const p = at.provenance;
      if (!p)
        return refuse(
          `${image.platform}: no provenance of a form that is read (SLSA v1; it has ${at.predicateTypes.join(", ") || "none"})`,
        );
      // The statement must be about this very image, or it could be another's, copied beside it.
      if (!p.subjects.includes(image.digest)) return refuse(`${image.platform}: its provenance is not about ${image.digest}`);
      if (wantedSource !== undefined) {
        if (p.source === undefined) return refuse(`${image.platform}: its provenance does not say what the build came from`);
        if (!sameSource(p.source, wantedSource)) return refuse(`${image.platform}: built from ${p.source}, not from ${wantedSource}`);
      }
      if (p.source !== undefined) sources.add(p.source);
    }
  }
  const parts = [required.sbom ? "an SBOM" : undefined, required.provenance ? "a provenance" : undefined].filter(Boolean);
  const from = [...sources][0];
  return { ok: true, detail: `${parts.join(" and ")}${from !== undefined && required.provenance ? `, built from ${from}` : ""}` };
}

/** The registry's name for Docker Hub's API is not the one in an image name. */
const apiHost = (registry: string) => (registry === "docker.io" ? "registry-1.docker.io" : registry);

/**
 * The attestations of `image`'s index, at the digest the signature was verified for (never the tag, which may have moved), read
 * with the credentials, the authorities and the mirror that the rest of plugbricks uses for a registry.
 */
export function checkAttestations(root: string, image: string, digest: string, required: AttestationRules, exec: Exec): AttestationVerdict {
  const { registry, path } = splitImage(image);
  let facts: OciAttestations;
  try {
    facts = callRegistry<OciAttestations>(
      projectAt(root),
      { registry: apiHost(registry), repository: path },
      image,
      "read the attestations of",
      { op: "attestations", reference: digest },
      { exec },
    );
  } catch (e) {
    const detail = e instanceof PlugbricksError ? e.issues.map((i) => i.message).join("; ") : e instanceof Error ? e.message : String(e);
    return { ok: false, error: true, detail };
  }
  return judgeAttestations(facts, required);
}
