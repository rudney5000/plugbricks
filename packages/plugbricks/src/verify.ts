// `plugbricks verify` (D61): the images of this platform, and its bricks of registries (D62), against `images.trust`. Read-only:
// it asks cosign, which asks the registry, and writes nothing. The images are those the plan names, as they would be pulled (a
// mirror's included); the bricks, the artifacts by the digest that was pulled.
import { imagesOf } from "./plan-images.js";
import { planProject } from "./plan.js";
import { readProject } from "./platform.js";
import { defaultExec, k8sPlacement, type Exec, type K8sTarget, type Runtime } from "./runtime.js";
import { verifyImages } from "./trust-check.js";
import type { TrustResult, TrustSettings } from "./trust.js";
import { verifyInstalledBricks } from "./brick-oci.js";

export interface VerifyReport {
  /** Absent when platform.json has no images.trust: nothing says who must have signed what. */
  trust?: TrustSettings;
  results: TrustResult[];
  /** The images that fail the command: a rule names them and they do not verify, or `required` and they are not verified. */
  failing: TrustResult[];
  ok: boolean;
}

export function verifyProject(root: string, runtime: Runtime, deps: { exec?: Exec; k8s?: K8sTarget } = {}): VerifyReport {
  const project = readProject(root);
  const trust = project.platform.images?.trust;
  if (!trust) return { results: [], failing: [], ok: true };
  const plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, deps.k8s) : {});
  // The images, then the bricks of registries by the digest that was pulled (D62, stage 4).
  const results = [
    ...verifyImages(root, trust, imagesOf(plan), deps.exec ?? defaultExec),
    ...verifyInstalledBricks(project, deps.exec ?? defaultExec),
  ];
  const failing = results.filter(
    (r) => r.status === "failed" || r.status === "error" || (trust.required === true && r.status === "unlisted"),
  );
  return { trust, results, failing, ok: failing.length === 0 };
}
