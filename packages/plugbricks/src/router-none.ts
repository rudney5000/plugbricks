// Keeping one's own router (D67): `router.kind: "none"` in platform.json. plugbricks renders no router: a team that keeps its Apollo
// Router, and GraphOS in front of it, uses plugbricks for what is behind (the services with their databases, queues and secrets, Keycloak,
// `create`, `dev`, `doctor`). Composing the subgraphs stays a check (D8): `add`, `status` and `check` do it as ever.
//
// What this mode adds, and nothing else changes:
// - **the subgraphs are published**, which D9 never did: on Docker Compose each on 127.0.0.1 at its `subgraphPort` (written by `add`, like
//   a webPort, D17); on Kubernetes its own Service is what the router of the team calls in the cluster, and with NetworkPolicies
//   (D57) `router.allowFrom` says which pods may. Only here: with plugbricks' own router nothing but the router is published;
// - **every published subgraph checks the token itself** (D20): its brick requires `oidc` and the platform has a provider that wires it.
//   One that would answer anyone is refused: nothing would stand in front of it;
// - **`plugbricks export rover <file>`** writes the supergraph.yaml that Rover and GraphOS read, with the published addresses and
//   the schemas. Apollo composes, with its own tools: plugbricks never runs or ships Apollo's composition.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { issue, type Issue } from "./issues.js";
import type { Plan } from "./plan.js";
import { BRICKS_DIR, isBrickEnabled, nextSubgraphPort, PlugbricksError, readProject, type Platform } from "./platform.js";
import { writeFileAtomic } from "./fsutil.js";
import { toYaml } from "./yaml.js";

/** The pods of the team's router that may call the subgraphs: a namespace, labels, or both (they must both match). */
export interface RouterCaller {
  namespace?: string;
  podLabels?: Record<string, string>;
}

export interface RouterNoneSettings {
  /** `none`: plugbricks renders no router (D67). Absent or `cosmo`: its own. */
  kind?: "cosmo" | "none";
  allowFrom?: RouterCaller[];
}

const where = (path: string) => `platform.json#/router/${path}`;

/** The first port tried for a published subgraph; the next free one is taken. */
export const FIRST_SUBGRAPH_PORT = 4001;

/** What platform.json says about a router of one's own that cannot be, before anything is rendered. */
export function checkRouterNone(settings: {
  router?: RouterNoneSettings & { tls?: unknown; gateway?: unknown; ingress?: unknown };
}): Issue[] {
  const r = settings.router;
  if (!r) return [];
  const out: Issue[] = [];
  if (r.kind !== "none") {
    if (r.allowFrom !== undefined) out.push(issue("ROUTER_NONE_ONLY", where("allowFrom"), { field: "allowFrom" }));
    return out;
  }
  // Settings that describe plugbricks' own router would be dangling: they promise a way in that does not exist.
  for (const field of ["tls", "gateway", "ingress"] as const) {
    if (r[field] !== undefined) out.push(issue("ROUTER_NONE_SETTING", where(field), { field }));
  }
  for (const [i, c] of (r.allowFrom ?? []).entries()) {
    if (c.namespace === undefined && (c.podLabels === undefined || Object.keys(c.podLabels).length === 0)) {
      out.push(issue("ROUTER_NONE_CALLER_EMPTY", where(`allowFrom/${i}`), { index: String(i) }));
    }
  }
  return out;
}

/**
 * Puts the subgraphs a router of one's own calls in the plan (D67): which service of which brick, on which port. Refuses what it
 * must not publish: a gRPC subgraph (Apollo's router does not call one), a subgraph whose brick would answer anyone, a port that
 * `add` did not give it, and, with NetworkPolicies, a platform that says no pod may call them.
 */
export function applyPublishedSubgraphs(
  plan: Plan,
  platform: Platform,
  manifests: Map<string, { subgraph?: { service?: string; url?: string; path?: string; grpc?: unknown } }>,
): Plan {
  if (platform.router?.kind !== "none") return plan;
  const issues: Issue[] = [];
  const published: NonNullable<Plan["published"]> = [];
  for (const [brick, m] of [...manifests].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isBrickEnabled(platform, brick) || !m.subgraph || m.subgraph.url !== undefined) continue;
    if (m.subgraph.grpc) {
      issues.push(issue("ROUTER_NONE_GRPC", "", { brick }));
      continue;
    }
    const service = plan.services.find((s) => s.brick === brick && s.service === m.subgraph!.service);
    if (!service) continue;
    // It checks the token itself when its brick requires oidc and the platform wires it (D20).
    if (!plan.requirements.some((r) => r.consumer === brick && r.capability === "oidc")) {
      issues.push(issue("ROUTER_NONE_OPEN_SUBGRAPH", `platform.json#/bricks/${brick}`, { brick }));
      continue;
    }
    const hostPort = Object.hasOwn(platform.bricks, brick) ? platform.bricks[brick].subgraphPort : undefined;
    if (hostPort === undefined) {
      issues.push(issue("SUBGRAPH_PORT_MISSING", `platform.json#/bricks/${brick}`, { brick, port: String(nextSubgraphPort(platform)) }));
      continue;
    }
    published.push({ brick, service: service.name, port: service.port, hostPort, path: m.subgraph.path ?? "/graphql" });
  }
  const callers = platform.router?.allowFrom ?? [];
  if (plan.networkPolicies && published.length && callers.length === 0) {
    issues.push(issue("ROUTER_NONE_NO_CALLER", where("allowFrom"), {}));
  }
  if (issues.length) throw new PlugbricksError(issues);
  return { ...plan, published, ...(callers.length ? { routerCallers: callers } : {}) };
}

export interface RoverExportResult {
  /** The supergraph.yaml written, and the schema files beside it. */
  files: string[];
  /** Subgraphs listed, each with the address the router of the team calls. */
  subgraphs: { name: string; url: string; where: "published" | "elsewhere" }[];
}

/**
 * `plugbricks export rover <file>` (D67): the supergraph.yaml that Rover and GraphOS read, with the subgraphs' addresses and a copy of
 * each schema beside it. Never overwrites. The addresses are those of the runtime: 127.0.0.1 and the `subgraphPort` on Docker Compose,
 * the Service in the namespace on Kubernetes; a subgraph that runs elsewhere (D33) keeps its own.
 */
export function exportRover(root: string, runtime: "compose" | "k8s", file: string, plan: Plan): RoverExportResult {
  const namespace = plan.namespace;
  const project = readProject(root);
  if (project.platform.router?.kind !== "none") throw new PlugbricksError([issue("EXPORT_ROVER_NEEDS_NONE", "", {})]);
  const target = resolve(file);
  const dir = dirname(target);
  const subgraphs: RoverExportResult["subgraphs"] = [];
  const schemas: { name: string; from: string }[] = [];
  const entries: Record<string, { routing_url: string; schema: { file: string } }> = {};
  for (const brick of Object.keys(project.lock.bricks).sort()) {
    if (!isBrickEnabled(project.platform, brick)) continue;
    const m = JSON.parse(readFileSync(join(project.root, BRICKS_DIR, brick, "plugin.json"), "utf8")) as {
      subgraph?: { service?: string; url?: string; schema: string; path?: string };
    };
    if (!m.subgraph) continue;
    const published = (plan.published ?? []).find((p) => p.brick === brick);
    let url: string;
    if (m.subgraph.url !== undefined) url = m.subgraph.url;
    else if (published) {
      url =
        runtime === "compose"
          ? `http://127.0.0.1:${published.hostPort}${published.path}`
          : `http://${published.service}.${namespace}.svc.cluster.local:${published.port}${published.path}`;
    } else continue;
    subgraphs.push({ name: brick, url, where: m.subgraph.url !== undefined ? "elsewhere" : "published" });
    entries[brick] = { routing_url: url, schema: { file: `./${brick}.graphql` } };
    schemas.push({ name: brick, from: join(project.root, BRICKS_DIR, brick, m.subgraph.schema) });
  }
  if (!subgraphs.length) throw new PlugbricksError([issue("EXPORT_ROVER_NOTHING", "", {})]);
  const names = [target, ...schemas.map((s) => join(dir, `${s.name}.graphql`))];
  const taken = names.filter((n) => existsSync(n));
  if (taken.length) throw new PlugbricksError([issue("EXPORT_FILE_EXISTS", "", { files: taken.join(", ") })]);
  mkdirSync(dir, { recursive: true });
  for (const s of schemas) copyFileSync(s.from, join(dir, `${s.name}.graphql`));
  // Rover reads "2" as the latest Federation 2: Apollo composes, so the pin is the team's to choose.
  writeFileAtomic(
    target,
    `# Written by plugbricks (D67). Rover and GraphOS compose this; plugbricks does not run Apollo's composition.\n` +
      toYaml({ federation_version: 2, subgraphs: entries }),
  );
  return { files: names, subgraphs };
}
