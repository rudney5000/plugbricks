import { describe, expect, it } from "vitest";
import { cellCentres, edgeText, layoutGraph, nodeDetail } from "./platformGraph.js";
import type { PlatformEdge, PlatformGraph, PlatformNode } from "./platformGraph.js";

const brick = (name: string, extra: Partial<PlatformNode> = {}): PlatformNode => ({
  id: `brick:${name}`,
  kind: "brick",
  label: name,
  version: "1.0.0",
  ...extra,
});
const edge = (from: string, to: string, kind: PlatformEdge["kind"], label?: string): PlatformEdge => ({
  from,
  to,
  kind,
  ...(label ? { label } : {}),
});

// The example of the guide: clients call the router and open orders-web; the router calls the subgraphs and checks tokens with
// keycloak; the bricks use postgres; shipping-api extends orders-api; a disabled brick touches nothing.
const shop: PlatformGraph = {
  platform: "shop",
  nodes: [
    { id: "clients", kind: "clients", label: "clients" },
    { id: "router", kind: "router", label: "router", port: 4000 },
    brick("keycloak", { roles: ["provider"], provides: ["oidc"] }),
    brick("orders-api", { roles: ["subgraph"] }),
    brick("orders-web", { roles: ["web"] }),
    brick("postgres", { roles: ["provider"], provides: ["database"] }),
    brick("shipping-api", { roles: ["subgraph"] }),
    brick("old", { state: "disabled" }),
  ],
  edges: [
    edge("clients", "router", "graphql"),
    edge("clients", "brick:orders-web", "pages"),
    edge("router", "brick:orders-api", "graphql"),
    edge("router", "brick:shipping-api", "graphql"),
    edge("router", "brick:keycloak", "tokens", "oidc"),
    edge("brick:orders-api", "brick:postgres", "capability", "database"),
    edge("brick:shipping-api", "brick:postgres", "capability", "database"),
    edge("brick:shipping-api", "brick:orders-api", "extends", "Order"),
  ],
};

const where = (g: PlatformGraph) => Object.fromEntries(layoutGraph(g).placed.map((p) => [p.node.id, [p.layer, p.row]]));

describe("layoutGraph", () => {
  it("places every node one column right of the furthest node pointing to it, so every arrow runs right", () => {
    const at = where(shop);
    expect(at.clients[0]).toBe(0);
    expect(at.router[0]).toBe(1);
    expect(at["brick:orders-web"][0]).toBe(1);
    expect(at["brick:shipping-api"][0]).toBe(2);
    // orders-api is called by the router (column 1) and extended by shipping-api (column 2): it goes after the furthest.
    expect(at["brick:orders-api"][0]).toBe(3);
    expect(at["brick:postgres"][0]).toBe(4);
    for (const e of shop.edges) expect(at[e.to][0]).toBeGreaterThan(at[e.from][0]);
  });

  it("puts a node no arrow touches in a column of its own at the far right", () => {
    const layout = layoutGraph(shop);
    expect(where(shop)["brick:old"]).toEqual([5, 0]);
    expect(layout.layers).toBe(6);
  });

  it("passes an arrow that skips columns through a cell of each, and gives every node and cell its own row", () => {
    const layout = layoutGraph(shop);
    const route = (from: string, to: string) => layout.routes.find((r) => r.edge.from === from && r.edge.to === to);
    // router (column 1) to orders-api (column 3): through column 2; shipping-api to postgres (2 to 4): through column 3.
    expect(route("router", "brick:orders-api")?.via.map((v) => v.layer)).toEqual([2]);
    expect(route("brick:shipping-api", "brick:postgres")?.via.map((v) => v.layer)).toEqual([3]);
    expect(route("clients", "router")?.via).toEqual([]);
    const cells = [
      ...layout.placed.map((p) => `${p.layer}/${p.row}`),
      ...layout.routes.flatMap((r) => r.via.map((v) => `${v.layer}/${v.row}`)),
    ];
    expect(new Set(cells).size).toBe(cells.length);
    for (let l = 0; l < layout.layers; l++) {
      const rows = cells.filter((c) => c.startsWith(`${l}/`)).map((c) => Number(c.split("/")[1]));
      expect(rows.sort((x, y) => x - y)).toEqual(rows.map((_, i) => i));
    }
  });

  it("orders a column so that arrows do not cross when they need not", () => {
    // By id, c would come before d, and the arrows a→d and b→c would cross.
    const g: PlatformGraph = {
      platform: "p",
      nodes: [brick("a"), brick("b"), brick("c"), brick("d")],
      edges: [edge("brick:a", "brick:d", "uses"), edge("brick:b", "brick:c", "uses")],
    };
    expect(where(g)).toEqual({ "brick:a": [0, 0], "brick:b": [0, 1], "brick:d": [1, 0], "brick:c": [1, 1] });
  });

  it("draws a cycle without looping, and places the same graph the same way whatever the order it comes in", () => {
    const cycle: PlatformGraph = {
      platform: "p",
      nodes: [brick("a"), brick("b"), brick("c")],
      edges: [edge("brick:a", "brick:b", "uses"), edge("brick:b", "brick:c", "uses"), edge("brick:c", "brick:a", "uses")],
    };
    expect(where(cycle)).toEqual({ "brick:a": [0, 0], "brick:b": [1, 0], "brick:c": [2, 0] });
    const shuffled = { ...shop, nodes: [...shop.nodes].reverse(), edges: [...shop.edges].reverse() };
    expect(where(shuffled)).toEqual(where(shop));
  });

  it("ignores an arrow to a node it does not know, and places an empty graph in no column", () => {
    const g: PlatformGraph = { platform: "p", nodes: [brick("a")], edges: [edge("brick:a", "brick:gone", "uses")] };
    expect(where(g)).toEqual({ "brick:a": [0, 0] });
    expect(layoutGraph({ platform: "p", nodes: [], edges: [] })).toEqual({ placed: [], routes: [], layers: 0, rows: 0 });
  });

  it("places services and volumes after their brick", () => {
    const g: PlatformGraph = {
      platform: "p",
      nodes: [
        brick("postgres"),
        { id: "service:postgres/db", kind: "service", label: "db", port: 5432, brick: "postgres" },
        { id: "volume:postgres/db/data", kind: "volume", label: "data", brick: "postgres" },
      ],
      edges: [edge("brick:postgres", "service:postgres/db", "runs"), edge("service:postgres/db", "volume:postgres/db/data", "stores")],
    };
    expect(where(g)).toEqual({ "brick:postgres": [0, 0], "service:postgres/db": [1, 0], "volume:postgres/db/data": [2, 0] });
  });
});

describe("cellCentres", () => {
  it("gives a node its height and a cell an arrow passes through less, and centres each column on the tallest", () => {
    const layout = layoutGraph({
      platform: "p",
      nodes: [brick("a"), brick("b"), brick("c"), brick("d")],
      edges: [
        edge("brick:a", "brick:b", "uses"),
        edge("brick:b", "brick:c", "uses"),
        edge("brick:a", "brick:c", "uses"),
        edge("brick:d", "brick:c", "uses"),
      ],
    });
    const { centre, height } = cellCentres(layout, 80, 20);
    // Column 0: a and d (160); column 1: b and the cell of a→c (100); column 2: c (80).
    expect(height).toBe(160);
    expect([centre(0, 0), centre(0, 1)]).toEqual([40, 120]);
    expect(centre(2, 0)).toBe(80);
    const column1 = [centre(1, 0), centre(1, 1)].sort((x, y) => x - y);
    expect(column1[1] - column1[0]).toBe(50);
    expect(column1[0]).toBeGreaterThanOrEqual(30);
  });
});

describe("nodeDetail and edgeText", () => {
  it("says what a node is and where it runs", () => {
    expect(nodeDetail(shop.nodes[0])).toBe("browsers, apps");
    expect(nodeDetail(shop.nodes[1])).toBe("GraphQL · :4000");
    expect(nodeDetail({ id: "router", kind: "router", label: "your router", state: "external" })).toBe("served elsewhere");
    expect(nodeDetail(brick("postgres", { roles: ["provider"], provides: ["database"] }))).toBe("1.0.0 · provides database");
    expect(nodeDetail(brick("orders-web", { roles: ["subgraph", "web"] }))).toBe("1.0.0 · subgraph · web");
    expect(nodeDetail({ id: "s", kind: "service", label: "db", port: 5432, brick: "postgres" })).toBe("postgres · :5432");
    expect(nodeDetail({ id: "s", kind: "service", label: "db" })).toBe("service");
    expect(nodeDetail({ id: "v", kind: "volume", label: "data", brick: "postgres" })).toBe("volume of postgres");
  });

  it("writes the capability on its arrow, and nothing on the arrows to services and volumes", () => {
    expect(edgeText(edge("a", "b", "capability", "database"))).toBe("database");
    expect(edgeText(edge("a", "b", "tokens", "oidc"))).toBe("oidc");
    expect(edgeText(edge("a", "b", "extends", "Order"))).toBe("extends");
    expect(edgeText(edge("a", "b", "uses"))).toBe("uses");
    expect(edgeText(edge("a", "b", "runs"))).toBe("");
  });
});
