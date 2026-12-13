// `plugbricks graph` (D70): the platform as a picture, drawn from what plugbricks knows of it and nothing else: platform.json
// (with its environment, D53), the lock and the installed manifests. The same graph is written as Mermaid (GitHub, GitLab and
// the documentation site draw it), as Graphviz's DOT, or as JSON for other tools. Read-only; nothing runs.
import { loadInstalledBricks, type BrickManifest } from "./plan.js";
import { isBrickEnabled, isBrickExternal, type Project } from "./platform.js";
import { PLATFORM_DEFAULTS } from "./schemas.js";

export const GRAPH_FORMATS = ["mermaid", "dot"] as const;
export type GraphFormat = (typeof GRAPH_FORMATS)[number];

export interface GraphNode {
  /** Unique, and the same from one run to the next: "clients", "router", "brick:<name>", "service:<brick>/<service>", "volume:<brick>/<service>/<name>". */
  id: string;
  kind: "clients" | "router" | "brick" | "service" | "volume";
  label: string;
  /** A brick: its version, and what it is to the platform. */
  version?: string;
  roles?: ("subgraph" | "web" | "provider")[];
  /** A brick: what it provides. */
  provides?: string[];
  /**
   * "external": the brick runs nothing here (its subgraph is served elsewhere, D33, or its capabilities are the company's, D55), or
   * the router is the company's own (router.kind "none", D67). "disabled": installed, not deployed.
   */
  state?: "external" | "disabled";
  /** A brick whose subgraph is served elsewhere (D33): its address. */
  url?: string;
  /** The router: the port it is published on. A service: its port. */
  port?: number;
  /** A service or a volume: the brick it belongs to. */
  brick?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  /**
   * graphql: a client or the router calls a subgraph; pages: a client opens a web brick; capability: a brick uses what another
   * provides (label: the capability); tokens: the router checks tokens with the oidc provider (D19); uses: a brick calls another
   * through the router (its manifest's dependencies); extends: a subgraph adds fields to entities of another (label: the
   * entities); runs and stores: --services, a brick's services and their volumes.
   */
  kind: "graphql" | "pages" | "capability" | "tokens" | "uses" | "extends" | "runs" | "stores";
  label?: string;
  optional?: true;
}

export interface PlatformGraph {
  platform: string;
  environment?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

const brickId = (b: string) => `brick:${b}`;

/** The graph of a project. `services`: also each brick's services and their volumes. */
export function platformGraph(
  project: Project,
  options: { services?: boolean; environment?: string; manifests?: Map<string, BrickManifest> } = {},
): PlatformGraph {
  const { platform, lock } = project;
  const manifests = options.manifests ?? loadInstalledBricks(project);
  const names = Object.keys(lock.bricks).sort();
  const enabled = (b: string) => isBrickEnabled(platform, b);
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const routerKind = platform.router?.kind;
  const hasRouter = lock.federation !== undefined;
  const webs = names.filter((b) => enabled(b) && manifests.get(b)?.web);
  if (hasRouter || webs.length) nodes.push({ id: "clients", kind: "clients", label: "clients" });
  if (hasRouter) {
    const port = platform.router?.port ?? PLATFORM_DEFAULTS.routerPort;
    nodes.push(
      routerKind === "none"
        ? { id: "router", kind: "router", label: "your router", state: "external" }
        : { id: "router", kind: "router", label: "router", port },
    );
    edges.push({ from: "clients", to: "router", kind: "graphql" });
  }

  for (const b of names) {
    const m = manifests.get(b);
    const locked = lock.bricks[b];
    const roles: GraphNode["roles"] = [];
    if (m?.subgraph) roles.push("subgraph");
    if (m?.web) roles.push("web");
    if (locked.provides.length) roles.push("provider");
    const url = m?.subgraph?.url;
    const state = !enabled(b) ? "disabled" : isBrickExternal(platform, b) || url !== undefined ? "external" : undefined;
    nodes.push({
      id: brickId(b),
      kind: "brick",
      label: b,
      version: locked.version,
      roles,
      provides: [...locked.provides].sort(),
      ...(state ? { state } : {}),
      ...(url !== undefined ? { url } : {}),
    });
  }

  for (const b of names) {
    if (!enabled(b)) continue;
    const m = manifests.get(b);
    if (hasRouter && m?.subgraph) edges.push({ from: "router", to: brickId(b), kind: "graphql" });
    if (m?.web) edges.push({ from: "clients", to: brickId(b), kind: "pages" });
    for (const [cap, req] of Object.entries(lock.bricks[b].requires).sort(([a], [c]) => a.localeCompare(c))) {
      const provider = req.provider ?? lock.capabilities[cap];
      if (provider === undefined || !enabled(provider)) continue;
      edges.push({ from: brickId(b), to: brickId(provider), kind: "capability", label: cap, ...(req.optional ? { optional: true } : {}) });
    }
    for (const x of m?.extends ?? []) {
      if (!Object.hasOwn(lock.bricks, x.plugin) || !enabled(x.plugin)) continue;
      edges.push({ from: brickId(b), to: brickId(x.plugin), kind: "extends", label: [...x.entities].sort().join(", ") });
    }
    for (const d of m?.dependencies ?? []) {
      if (!Object.hasOwn(lock.bricks, d.plugin) || !enabled(d.plugin)) continue;
      edges.push({ from: brickId(b), to: brickId(d.plugin), kind: "uses", ...(d.optional ? { optional: true } : {}) });
    }
  }

  // The router checks tokens with the oidc provider whose manifest says how (D19), as the plan does; not a router of one's own.
  if (hasRouter && routerKind !== "none") {
    const issuer = names.find((b) => enabled(b) && manifests.get(b)?.oidc !== undefined && manifests.get(b)?.provides?.oidc !== undefined);
    if (issuer !== undefined) edges.push({ from: "router", to: brickId(issuer), kind: "tokens", label: "oidc" });
  }

  if (options.services) {
    for (const b of names) {
      const m = manifests.get(b);
      if (!m || nodes.find((n) => n.id === brickId(b))?.state === "external") continue;
      for (const s of m.services) {
        const id = `service:${b}/${s.name}`;
        nodes.push({ id, kind: "service", label: s.name, port: s.port, brick: b });
        edges.push({ from: brickId(b), to: id, kind: "runs" });
        for (const v of s.volumes ?? []) {
          const vid = `volume:${b}/${s.name}/${v.name}`;
          nodes.push({ id: vid, kind: "volume", label: v.name, brick: b });
          edges.push({ from: id, to: vid, kind: "stores" });
        }
      }
    }
  }

  return { platform: platform.name, ...(options.environment !== undefined ? { environment: options.environment } : {}), nodes, edges };
}

const TOKEN_LABEL = "tokens";

/** What an edge says, in a picture. */
function edgeText(e: GraphEdge): string | undefined {
  const base =
    e.kind === "capability"
      ? e.label
      : e.kind === "extends"
        ? `extends ${e.label}`
        : e.kind === "tokens"
          ? TOKEN_LABEL
          : e.kind === "runs" || e.kind === "stores"
            ? undefined
            : e.kind;
  return base !== undefined && e.optional ? `${base} (optional)` : base;
}

/** What a node says, in a picture: its name, then what it is. */
function nodeLines(n: GraphNode): string[] {
  switch (n.kind) {
    case "clients":
      return ["clients"];
    case "router":
      return n.state === "external" ? ["your router", "router.kind none"] : ["router", `port ${n.port}`];
    case "service":
      return [n.label, `port ${n.port}`];
    case "volume":
      return [n.label];
    case "brick": {
      const lines = [`${n.label} ${n.version}`];
      const what = [
        ...(n.roles?.includes("subgraph") ? ["subgraph"] : []),
        ...(n.roles?.includes("web") ? ["web"] : []),
        ...(n.provides?.length ? [`provides ${n.provides.join(", ")}`] : []),
      ];
      if (what.length) lines.push(what.join(" · "));
      if (n.url !== undefined) lines.push(`at ${n.url}`);
      else if (n.state === "external") lines.push("served elsewhere");
      if (n.state === "disabled") lines.push("disabled");
      return lines;
    }
  }
}

/** Mermaid ids: letters, digits and _ only. Brick, service and volume names are lowercase letters, digits and -. */
const mermaidId = (id: string) => id.replace(/[^a-z0-9]/g, "_");
const mermaidText = (s: string) => s.replace(/"/g, "#quot;");

function mermaidNode(n: GraphNode): string {
  const text = `"${nodeLines(n).map(mermaidText).join("<br/>")}"`;
  const id = mermaidId(n.id);
  switch (n.kind) {
    case "clients":
      return `${id}([${text}])`;
    case "router":
      return `${id}{{${text}}}`;
    case "volume":
      return `${id}[(${text})]`;
    case "brick":
      return n.roles?.includes("provider") && !n.roles.includes("subgraph") && !n.roles.includes("web")
        ? `${id}[(${text})]`
        : `${id}[${text}]`;
    default:
      return `${id}[${text}]`;
  }
}

/** The graph as a Mermaid flowchart, left to right. */
export function toMermaid(g: PlatformGraph): string {
  const lines = ["flowchart LR"];
  const inBrick = (b: string) => g.nodes.filter((n) => n.brick === b);
  for (const n of g.nodes) {
    if (n.brick !== undefined) continue;
    const own = n.kind === "brick" ? inBrick(n.label) : [];
    if (!own.length) {
      lines.push(`  ${mermaidNode(n)}`);
      continue;
    }
    // With --services a brick is a box that holds its services and their volumes; the edges to the brick go to the box.
    lines.push(`  subgraph ${mermaidId(n.id)} ["${nodeLines(n).map(mermaidText).join("<br/>")}"]`, "    direction TB");
    for (const p of own) lines.push(`    ${mermaidNode(p)}`);
    lines.push("  end");
  }
  for (const e of g.edges) {
    // Inside a box, that a brick runs a service is said by the box.
    if (e.kind === "runs") continue;
    const text = edgeText(e);
    const arrow = e.kind === "uses" || e.optional ? "-.->" : "-->";
    lines.push(`  ${mermaidId(e.from)} ${arrow}${text !== undefined ? `|"${mermaidText(text)}"|` : ""} ${mermaidId(e.to)}`);
  }
  const external = g.nodes.filter((n) => n.state === "external").map((n) => mermaidId(n.id));
  const disabled = g.nodes.filter((n) => n.state === "disabled").map((n) => mermaidId(n.id));
  if (external.length) lines.push("  classDef external stroke-dasharray: 5 5", `  class ${external.join(",")} external`);
  if (disabled.length) lines.push("  classDef disabled opacity:0.5,stroke-dasharray: 2 2", `  class ${disabled.join(",")} disabled`);
  return lines.join("\n");
}

const dotText = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

function dotNode(n: GraphNode): string {
  const shape =
    n.kind === "clients"
      ? "oval"
      : n.kind === "router"
        ? "hexagon"
        : n.kind === "volume" ||
            (n.kind === "brick" && n.roles?.includes("provider") && !n.roles.includes("subgraph") && !n.roles.includes("web"))
          ? "cylinder"
          : "box";
  const style = n.state === "external" ? ', style="dashed"' : n.state === "disabled" ? ', style="dotted", fontcolor="gray"' : "";
  return `${dotText(n.id)} [label=${dotText(nodeLines(n).join("\n"))}, shape=${shape}${style}];`;
}

/** The graph in Graphviz's DOT language, left to right; with --services, each brick's parts in a cluster of its own. */
export function toDot(g: PlatformGraph): string {
  const lines = [`digraph ${dotText(g.platform)} {`, "  rankdir=LR;", '  node [fontname="sans-serif"];', '  edge [fontname="sans-serif"];'];
  for (const n of g.nodes) {
    if (n.brick !== undefined) continue;
    lines.push(`  ${dotNode(n)}`);
    const own = n.kind === "brick" ? g.nodes.filter((p) => p.brick === n.label) : [];
    if (own.length) {
      lines.push(`  subgraph ${dotText(`cluster_${n.label}`)} {`, `    label=${dotText(n.label)};`);
      for (const p of own) lines.push(`    ${dotNode(p)}`);
      lines.push("  }");
    }
  }
  for (const e of g.edges) {
    const text = edgeText(e);
    const attrs = [
      ...(text !== undefined ? [`label=${dotText(text)}`] : []),
      ...(e.kind === "uses" || e.optional ? ['style="dashed"'] : []),
    ];
    lines.push(`  ${dotText(e.from)} -> ${dotText(e.to)}${attrs.length ? ` [${attrs.join(", ")}]` : ""};`);
  }
  lines.push("}");
  return lines.join("\n");
}
