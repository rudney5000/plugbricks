// The picture of the whole platform (D70, stage 2): the graph `plugbricks graph` draws, as /api/graph serves it, placed in columns
// so that every arrow points right. No drawing library: the graph is small, and the admin ships without one.

export interface PlatformNode {
  id: string;
  kind: "clients" | "router" | "brick" | "service" | "volume";
  label: string;
  version?: string;
  roles?: ("subgraph" | "web" | "provider")[];
  provides?: string[];
  state?: "external" | "disabled";
  url?: string;
  port?: number;
  brick?: string;
}

export interface PlatformEdge {
  from: string;
  to: string;
  kind: "graphql" | "pages" | "capability" | "tokens" | "uses" | "extends" | "runs" | "stores";
  label?: string;
  optional?: true;
}

export interface PlatformGraph {
  platform: string;
  environment?: string;
  nodes: PlatformNode[];
  edges: PlatformEdge[];
}

export interface GraphResponse {
  graph: PlatformGraph;
  /** The same graph as Mermaid, as `plugbricks graph` prints it. */
  mermaid: string;
}

export interface Placed {
  node: PlatformNode;
  layer: number;
  row: number;
}

/** An arrow, and the cells it passes through on its way when it skips columns (none when it does not, or when it points back). */
export interface Route {
  edge: PlatformEdge;
  via: { layer: number; row: number }[];
}

export interface Layout {
  placed: Placed[];
  routes: Route[];
  layers: number;
  /** The most cells in one column, the ones arrows pass through included. */
  rows: number;
}

const SWEEPS = 8;

/**
 * Columns and rows for the graph, the usual way for a layered drawing:
 *  - a node goes one column right of the furthest node pointing to it, so every arrow runs right; an arrow that closes a cycle
 *    is drawn but moves nothing; a node no arrow touches (a disabled brick) goes in a column of its own at the far right;
 *  - an arrow that skips columns passes through a cell of each, so it runs between the nodes instead of over them;
 *  - each column is ordered by the mean row of its neighbours, sweeping right then left a few times, and the order with the
 *    fewest crossings is kept. Ties keep the order by id: the same graph is always placed the same way.
 */
export function layoutGraph(graph: PlatformGraph): Layout {
  const ids = new Set(graph.nodes.map((n) => n.id));
  const edges = graph.edges
    .filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind));
  const out = new Map<string, string[]>();
  const into = new Set<string>();
  for (const e of edges) {
    out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
    into.add(e.to);
  }
  const linked = (id: string) => out.has(id) || into.has(id);

  const layer = new Map<string, number>();
  const onPath = new Set<string>();
  const place = (id: string, depth: number) => {
    if (onPath.has(id) || (layer.get(id) ?? -1) >= depth) return;
    layer.set(id, depth);
    onPath.add(id);
    for (const next of out.get(id) ?? []) place(next, depth + 1);
    onPath.delete(id);
  };
  const sorted = [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id));
  for (const n of sorted) if (linked(n.id) && !into.has(n.id)) place(n.id, 0);
  // Nodes only reachable through a cycle: start from the first one left.
  for (const n of sorted) if (linked(n.id) && !layer.has(n.id)) place(n.id, 0);
  const deepest = Math.max(-1, ...layer.values());
  for (const n of sorted) if (!linked(n.id)) layer.set(n.id, deepest + 1);
  const layers = layer.size ? Math.max(...layer.values()) + 1 : 0;

  // The cells of each column, and the links between neighbouring columns; an arrow that skips columns gets a cell in each.
  const columns: string[][] = Array.from({ length: layers }, () => []);
  for (const n of sorted) columns[layer.get(n.id) as number].push(n.id);
  const left = new Map<string, string[]>();
  const right = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    right.set(a, [...(right.get(a) ?? []), b]);
    left.set(b, [...(left.get(b) ?? []), a]);
  };
  const cells = edges.map((e, i) => {
    const from = layer.get(e.from) as number;
    const to = layer.get(e.to) as number;
    if (to <= from) return [];
    const via: string[] = [];
    for (let l = from + 1; l < to; l++) {
      const id = `~${i}/${l}`;
      columns[l].push(id);
      via.push(id);
    }
    const chain = [e.from, ...via, e.to];
    for (let k = 1; k < chain.length; k++) link(chain[k - 1], chain[k]);
    return via;
  });

  const crossings = (order: string[][]) => {
    let count = 0;
    for (let l = 0; l + 1 < order.length; l++) {
      const at = new Map(order[l + 1].map((id, r) => [id, r]));
      const pairs = order[l].flatMap((id, r) => (right.get(id) ?? []).map((t) => [r, at.get(t) as number]));
      for (let a = 0; a < pairs.length; a++)
        for (let b = a + 1; b < pairs.length; b++) if ((pairs[a][0] - pairs[b][0]) * (pairs[a][1] - pairs[b][1]) < 0) count++;
    }
    return count;
  };
  const sweep = (order: string[][], l: number, side: Map<string, string[]>, from: string[]) => {
    const at = new Map(from.map((id, r) => [id, r]));
    const weight = (id: string, r: number) => {
      const near = (side.get(id) ?? []).map((n) => at.get(n)).filter((x): x is number => x !== undefined);
      return near.length ? near.reduce((a, b) => a + b, 0) / near.length : r;
    };
    order[l] = order[l]
      .map((id, r) => ({ id, r, w: weight(id, r) }))
      .sort((a, b) => a.w - b.w || a.r - b.r)
      .map((c) => c.id);
  };
  let order = columns.map((c) => [...c]);
  for (let l = 1; l < layers; l++) sweep(order, l, left, order[l - 1]);
  let best = order.map((c) => [...c]);
  let fewest = crossings(best);
  for (let s = 0; s < SWEEPS && fewest > 0; s++) {
    order = best.map((c) => [...c]);
    if (s % 2 === 0) for (let l = layers - 2; l >= 0; l--) sweep(order, l, right, order[l + 1]);
    else for (let l = 1; l < layers; l++) sweep(order, l, left, order[l - 1]);
    const count = crossings(order);
    if (count < fewest) {
      best = order;
      fewest = count;
    }
  }

  const row = new Map(best.flatMap((c) => c.map((id, r) => [id, r] as const)));
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const placed = sorted.map((n) => ({
    node: byId.get(n.id) as PlatformNode,
    layer: layer.get(n.id) as number,
    row: row.get(n.id) as number,
  }));
  const routes = edges.map((edge, i) => ({
    edge,
    via: cells[i].map((id) => ({ layer: Number(id.slice(id.indexOf("/") + 1)), row: row.get(id) as number })),
  }));
  return { placed, routes, layers, rows: Math.max(0, ...best.map((c) => c.length)) };
}

/**
 * The height of each cell, from the top: a node takes `node`, a cell an arrow passes through takes `pass`, and each column is
 * centred on the tallest one. `centre(layer, row)` is the middle of a cell; `height` the height of the tallest column.
 */
export function cellCentres(
  layout: Layout,
  node: number,
  pass: number,
): { centre: (layer: number, row: number) => number; height: number } {
  const spans: number[][] = Array.from({ length: layout.layers }, () => []);
  for (const p of layout.placed) spans[p.layer][p.row] = node;
  for (const r of layout.routes) for (const v of r.via) spans[v.layer][v.row] = pass;
  const totals = spans.map((c) => c.reduce((a, b) => a + b, 0));
  const height = Math.max(0, ...totals);
  const centres = spans.map((c, l) => {
    let top = (height - totals[l]) / 2;
    return c.map((span) => {
      const mid = top + span / 2;
      top += span;
      return mid;
    });
  });
  return { centre: (layer, row) => centres[layer][row], height };
}

/** What is written under a node's name: what it is, and where it runs. */
export function nodeDetail(n: PlatformNode): string {
  switch (n.kind) {
    case "clients":
      return "browsers, apps";
    case "router":
      return n.state === "external" ? "served elsewhere" : n.port !== undefined ? `GraphQL · :${n.port}` : "GraphQL";
    case "service":
      return [n.brick ?? "service", n.port !== undefined ? `:${n.port}` : undefined].filter(Boolean).join(" · ");
    case "volume":
      return n.brick ? `volume of ${n.brick}` : "volume";
    case "brick": {
      const what = [...(n.roles ?? []).filter((r) => r !== "provider"), ...(n.provides ?? []).map((p) => `provides ${p}`)];
      return [n.version, ...what].filter(Boolean).join(" · ");
    }
  }
}

/** What is written on an arrow: short; the tooltip says the rest. */
export function edgeText(e: PlatformEdge): string {
  switch (e.kind) {
    case "capability":
    case "tokens":
      return e.label ?? e.kind;
    case "extends":
      return "extends";
    case "runs":
    case "stores":
      return "";
    default:
      return e.kind;
  }
}
