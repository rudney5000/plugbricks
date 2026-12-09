import type { Plan } from "./plan.js";

/** Every image the exported files name, without duplicates, sorted. */
export function imagesOf(plan: Plan): string[] {
  const images = new Set<string>();
  for (const s of plan.services) images.add(s.image);
  for (const r of plan.requirements) {
    if (r.wait) images.add(r.wait.image);
    images.add(r.provision.image);
  }
  if (plan.router) {
    images.add(plan.router.image);
    if (plan.router.auth?.wait) images.add(plan.router.auth.wait.image);
  }
  return [...images].sort();
}
