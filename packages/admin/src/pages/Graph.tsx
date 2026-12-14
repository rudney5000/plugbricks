import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { getBricks, getGraph } from "../api.js";
import { cellCentres, edgeText, layoutGraph, nodeDetail } from "../platformGraph.js";
import type { GraphResponse, Layout, PlatformEdge, PlatformNode, Placed } from "../platformGraph.js";
import type { LiveState } from "../types.js";

const NODE_W = 172;
const NODE_H = 54;
const GAP_X = 72;
const GAP_Y = 26;
const PAD = 12;

/** Written out in full: Tailwind finds a class only where its whole name is in the source. */
const DOT: Record<LiveState, string> = {
  healthy: "fill-emerald-500",
  starting: "fill-amber-500",
  unhealthy: "fill-red-500",
  stopped: "fill-slate-400",
  "not deployed": "fill-slate-300",
  unknown: "fill-slate-400",
};

const STROKE: Record<PlatformEdge["kind"], string> = {
  graphql: "stroke-blue-400",
  pages: "stroke-blue-400",
  tokens: "stroke-amber-500",
  capability: "stroke-slate-400",
  extends: "stroke-violet-400",
  uses: "stroke-violet-400",
  runs: "stroke-slate-300",
  stores: "stroke-slate-300",
};

const WHY: Record<PlatformEdge["kind"], string> = {
  graphql: "calls the GraphQL API of",
  pages: "opens the pages of",
  tokens: "checks tokens with",
  capability: "uses a capability of",
  extends: "extends entities of",
  uses: "calls, through the router,",
  runs: "runs",
  stores: "stores data in",
};

/** The height a cell an arrow passes through takes in its column. */
const PASS = 18;

type Cell = { layer: number; row: number };
const cx = (c: Cell) => PAD + c.layer * (NODE_W + GAP_X);

/**
 * Arrows run right, through the cells of the columns they skip (a straight run across each, so they pass between the nodes);
 * the label sits on the middle stretch, so the labels of arrows of different lengths fall in different columns. One that closes a cycle goes from edge to edge.
 */
function routePath(a: Placed, b: Placed, via: Cell[], cy: (c: Cell) => number): { d: string; mx: number; my: number } {
  if (b.layer > a.layer) {
    const stops: { in: number; out: number; y: number }[] = [
      { in: cx(a), out: cx(a) + NODE_W, y: cy(a) },
      ...via.map((v) => ({ in: cx(v), out: cx(v) + NODE_W, y: cy(v) })),
      { in: cx(b), out: cx(b) + NODE_W, y: cy(b) },
    ];
    let d = `M${stops[0].out},${stops[0].y}`;
    for (let k = 1; k < stops.length; k++) {
      const p = stops[k - 1];
      const q = stops[k];
      const mid = (p.out + q.in) / 2;
      d += ` C${mid},${p.y} ${mid},${q.y} ${q.in},${q.y}`;
      if (k < stops.length - 1) d += ` L${q.out},${q.y}`;
    }
    const k = Math.floor((stops.length - 1) / 2);
    const p = stops[k];
    const q = stops[k + 1];
    return { d, mx: (p.out + q.in) / 2, my: (p.y + q.y) / 2 };
  }
  const down = cy(b) >= cy(a);
  const x1 = cx(a) + NODE_W / 2;
  const y1 = cy(a) + (down ? NODE_H / 2 : -NODE_H / 2);
  const x2 = cx(b) + NODE_W / 2;
  const y2 = cy(b) + (down ? -NODE_H / 2 : NODE_H / 2);
  return { d: `M${x1},${y1} L${x2},${y2}`, mx: (x1 + x2) / 2, my: (y1 + y2) / 2 };
}

function nodeClass(n: PlatformNode): string {
  if (n.state === "disabled") return "fill-slate-50 stroke-slate-300";
  if (n.state === "external") return "fill-white stroke-slate-400";
  switch (n.kind) {
    case "clients":
      return "fill-slate-100 stroke-slate-400";
    case "router":
      return "fill-blue-50 stroke-blue-500";
    case "service":
      return "fill-white stroke-slate-300";
    case "volume":
      return "fill-amber-50 stroke-amber-300";
    default:
      return "fill-white stroke-slate-400";
  }
}

function tip(n: PlatformNode, state: LiveState | undefined): string {
  const lines = [n.kind === "brick" ? `${n.label} ${n.version ?? ""}` : n.label];
  if (n.provides?.length) lines.push(`provides ${n.provides.join(", ")}`);
  if (n.url) lines.push(`subgraph served at ${n.url}`);
  else if (n.state === "external") lines.push("served elsewhere: runs nothing here");
  if (n.state === "disabled") lines.push("disabled: installed, not deployed");
  else if (state) lines.push(`state: ${state}`);
  if (n.brick) lines.push(`of ${n.brick}`);
  return lines.join("\n");
}

function Picture({ graph, layout, states }: { graph: GraphResponse["graph"]; layout: Layout; states: Map<string, LiveState> }) {
  const at = new Map(layout.placed.map((p) => [p.node.id, p]));
  const width = PAD * 2 + layout.layers * NODE_W + Math.max(0, layout.layers - 1) * GAP_X;
  const cells = cellCentres(layout, NODE_H + GAP_Y, PASS);
  const cy = (c: Cell) => PAD + cells.centre(c.layer, c.row);
  const height = PAD * 2 + cells.height;
  const label = (id: string) => at.get(id)?.node.label ?? id;
  return (
    <svg width={width} height={height} role="img" aria-label={`The platform ${graph.platform}`} className="block">
      <defs>
        <marker id="graph-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" className="fill-slate-500" />
        </marker>
      </defs>
      {layout.routes.map(({ edge: e, via }) => {
        const a = at.get(e.from);
        const b = at.get(e.to);
        if (!a || !b) return null;
        const p = routePath(a, b, via, cy);
        const text = edgeText(e);
        return (
          <g key={`${e.from}>${e.to}>${e.kind}`}>
            <title>{`${label(e.from)} ${WHY[e.kind]} ${label(e.to)}${e.label ? `: ${e.label}` : ""}${e.optional ? " (optional)" : ""}`}</title>
            <path
              d={p.d}
              fill="none"
              className={STROKE[e.kind]}
              strokeWidth={1.5}
              strokeDasharray={e.kind === "uses" || e.optional ? "5 4" : undefined}
              markerEnd="url(#graph-arrow)"
            />
            {text && (
              <text
                x={p.mx}
                y={p.my - 4}
                textAnchor="middle"
                fontSize={10}
                className="fill-slate-500"
                stroke="white"
                strokeWidth={3}
                paintOrder="stroke"
              >
                {text}
              </text>
            )}
          </g>
        );
      })}
      {layout.placed.map((p) => {
        const n = p.node;
        const state = n.kind === "brick" ? states.get(n.label) : undefined;
        const faded = n.state === "disabled";
        const detail =
          n.state === "disabled" ? "disabled" : n.state === "external" && n.kind === "brick" ? "served elsewhere" : nodeDetail(n);
        return (
          <g key={n.id} transform={`translate(${cx(p)},${cy(p) - NODE_H / 2})`} opacity={faded ? 0.6 : 1}>
            <title>{tip(n, state)}</title>
            <rect
              width={NODE_W}
              height={NODE_H}
              rx={n.kind === "volume" ? 18 : 8}
              strokeWidth={1}
              strokeDasharray={n.state ? "5 4" : undefined}
              className={nodeClass(n)}
            />
            <text x={12} y={22} fontSize={13} fontWeight={600} className="fill-slate-900">
              {n.label}
            </text>
            <text x={12} y={40} fontSize={11} className="fill-slate-500">
              {detail.length > 27 ? `${detail.slice(0, 26)}…` : detail}
            </text>
            {state && !n.state && <circle cx={NODE_W - 14} cy={16} r={4.5} className={DOT[state]} />}
          </g>
        );
      })}
    </svg>
  );
}

export function GraphPage() {
  // In the address, so a link opens the same picture.
  const [params, setParams] = useSearchParams();
  const services = params.get("services") === "1";
  const [data, setData] = useState<GraphResponse | null>(null);
  const [states, setStates] = useState(new Map<string, LiveState>());
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    getGraph(services)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [services]);

  // The state of each brick, as the Bricks page shows it; the graph itself only knows the project.
  useEffect(() => {
    getBricks()
      .then((d) => setStates(new Map(d.bricks.map((b) => [b.name, b.state]))))
      .catch(() => setStates(new Map()));
  }, []);

  const copy = () => {
    if (!data) return;
    navigator.clipboard
      .writeText(data.mermaid)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch((e: unknown) => setError(`The Mermaid text could not be copied: ${e instanceof Error ? e.message : String(e)}`));
  };

  const layout = data ? layoutGraph(data.graph) : null;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="mb-1 text-2xl font-bold text-slate-900">Graph</h1>
          <p className="text-sm text-slate-500">
            The platform as <code className="text-xs">plugbricks graph</code> draws it: who calls whom, and what each brick uses. The dot is
            the brick&apos;s state; a dashed box runs nothing here.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={services} onChange={(e) => setParams(e.target.checked ? { services: "1" } : {})} />
            Services and volumes
          </label>
          <button
            type="button"
            onClick={copy}
            disabled={!data}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {copied ? "Copied" : "Copy Mermaid"}
          </button>
        </div>
      </div>
      {error && <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
      {data && layout && (
        <>
          {layout.placed.length === 0 ? (
            <div className="rounded-lg border border-slate-200 bg-white px-4 py-6 text-sm text-slate-500">No brick installed yet.</div>
          ) : (
            <section className="overflow-x-auto rounded-lg border border-slate-200 bg-white p-4">
              <Picture graph={data.graph} layout={layout} states={states} />
            </section>
          )}
          <details className="mt-4 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm">
            <summary className="cursor-pointer text-slate-700">Mermaid text</summary>
            <p className="mt-2 text-slate-500">
              The same graph, to paste in a README or an issue: GitHub, GitLab and the documentation site draw it.
            </p>
            <pre className="mt-2 overflow-x-auto rounded bg-slate-50 p-3 font-mono text-xs text-slate-800">{data.mermaid}</pre>
          </details>
        </>
      )}
    </div>
  );
}
