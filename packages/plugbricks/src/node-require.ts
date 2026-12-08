// `require` for the packages that plugbricks loads when it needs them, and not at start (the composer is heavy, and a platform with
// no subgraph never pays for it). From its package it is Node's own `require`, which finds them in node_modules. The single
// executable (D64, stage 3) has no node_modules: the build puts the packages inside it, and the entry hands them over here.
import { createRequire } from "node:module";

const real = createRequire(import.meta.url);
let bundled: Record<string, unknown> | undefined;

/** Called once by the executable's entry, with each package it holds, by the name the code asks for. */
export function useBundledPackages(packages: Record<string, unknown> | undefined): void {
  bundled = packages;
}

/** Where Node finds a package, for a program that is started from the package's own files (not in the executable, which has none). */
export const nodeResolve = (id: string): string => real.resolve(id);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function nodeRequire(id: string): any {
  if (bundled) {
    if (Object.hasOwn(bundled, id)) return bundled[id];
    throw new Error(`plugbricks: "${id}" is not in this executable`);
  }
  return real(id);
}
