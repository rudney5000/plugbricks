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
This picture is the output of `plugbricks graph` on it, checked by a test at every change.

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
