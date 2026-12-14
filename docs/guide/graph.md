# Drawing the platform

`plugbricks graph` draws the platform from what the project says: `platform.json` (with an environment's overlay, `--env`),
`platform.lock` and the manifests of the installed bricks. It runs nothing and reads no runtime, so the picture is the one of the
project as it is, and it changes with it.

```bash
npx plugbricks graph                    # a Mermaid flowchart
npx plugbricks graph --services         # also each brick's services and volumes
npx plugbricks graph --format dot | dot -Tsvg > platform.svg   # Graphviz
npx plugbricks graph --json             # the nodes and the edges, for another tool
```

GitHub, GitLab and this site draw a ` ```mermaid ` block: paste the output into a README or a pull request, between the fences.

The [admin](./admin.md#its-pages) draws the same graph on its Graph page, with each brick's live state.

## What it shows

- **The clients** (a browser, an application) and **the router** with its port: the clients call the router, and the router each
  subgraph. With `router.kind: "none"` the router is your team's own, drawn dashed.
- **Each brick**, with its version and what it is: a subgraph, a web brick (the clients open its pages), a provider of
  capabilities (a database is drawn as a cylinder).
- **The capabilities between bricks**: an arrow from the brick that uses one to the brick that provides it, named after it
  (`database`, `oidc`, `queue`…). An optional one says so.
- **The token check**: when an identity provider checks the tokens, the router asks it for its keys (`tokens`).
- **What a brick calls through the router**: the `dependencies` of its manifest, dashed (`uses`).
- **What a subgraph extends**: the entities of another subgraph it adds fields to (`extends Order`), as federation
  composes them.
- **What runs elsewhere**, dashed: a subgraph served at an address of its own, with that address, and a brick whose capabilities
  the company runs. **A disabled brick** is greyed, with nothing going to it.
- With `--services`, each brick is a box holding its services (and their ports) and the volumes they store into.

## The example platform

The example platform of [Getting started](./getting-started.md): a database, an identity provider, two subgraphs and a web page.
This is how GitHub or this site draws `plugbricks graph` on it:

![The example platform drawn by plugbricks graph: the clients call the router and open the pages of orders-web and keycloak; the router calls the orders-api and shipping-api subgraphs and checks the tokens with keycloak; the subgraphs and keycloak use the database of postgres; shipping-api extends the Order of orders-api](../screenshots/graph-example.png)

With `--services`, each brick holds its services, their ports, and the volumes they store into (here postgres's `data`):

![The same platform with --services: each brick is a box with its app service and its port; postgres holds its db service and its data volume](../screenshots/graph-services.png)

The text the command writes, which the pictures above are drawn from, is checked by a test at every change:

<!-- graph:example -->

```mermaid
flowchart LR
  clients(["clients"])
  router{{"router<br/>port 4000"}}
  brick_keycloak["keycloak 0.1.0<br/>web · provides oidc"]
  brick_orders_api["orders-api 0.1.1<br/>subgraph"]
  brick_orders_web["orders-web 0.1.1<br/>web"]
  brick_postgres[("postgres 1.0.0<br/>provides database")]
  brick_shipping_api["shipping-api 0.1.1<br/>subgraph"]
  clients -->|"graphql"| router
  clients -->|"pages"| brick_keycloak
  brick_keycloak -->|"database"| brick_postgres
  router -->|"graphql"| brick_orders_api
  brick_orders_api -->|"database"| brick_postgres
  brick_orders_api -.->|"oidc (optional)"| brick_keycloak
  clients -->|"pages"| brick_orders_web
  brick_orders_web -.->|"oidc (optional)"| brick_keycloak
  brick_orders_web -.->|"uses"| brick_orders_api
  brick_orders_web -.->|"uses (optional)"| brick_shipping_api
  router -->|"graphql"| brick_shipping_api
  brick_shipping_api -->|"database"| brick_postgres
  brick_shipping_api -.->|"oidc (optional)"| brick_keycloak
  brick_shipping_api -->|"extends Order"| brick_orders_api
  router -->|"tokens"| brick_keycloak
```

<!-- /graph:example -->

The pictures are taken with `node scripts/graph-screenshot.mjs <graph.mmd> <picture.png>`: the Mermaid of the site draws the
graph in a headless Chrome, at its own size.
