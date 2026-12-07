# Coming from Apollo

A team that runs Apollo Federation keeps its subgraphs: they are standard GraphQL services, and plugbricks can federate them where they
run. `plugbricks import` brings them in, and you move them under plugbricks one at a time, or never ([D66](../decisions.md)).

## Import the subgraphs

`import` reads the `supergraph.yaml` that Rover reads:

```yaml
federation_version: =2.9.0
subgraphs:
  products:
    routing_url: https://products.example.com/graphql
    schema:
      file: ./products.graphql
  reviews:
    routing_url: http://localhost:4002/graphql
    schema:
      subgraph_url: http://localhost:4002/graphql
      introspection_headers:
        Authorization: Bearer ${env.REVIEWS_TOKEN}
```

```bash
npx plugbricks init
npx plugbricks import supergraph.yaml
npx plugbricks up
```

For each subgraph it writes a brick in `bricks/<name>/` (no service: the address and the schema, as
[a subgraph that runs elsewhere](./existing-services.md#a-subgraph-that-runs-elsewhere)) and adds it, which checks that the subgraphs
compose. **Nothing of your services moves**: each runs where it did, and the router that `up` starts calls it there.

```json
{
  "name": "products",
  "version": "0.1.0",
  "services": [],
  "subgraph": { "url": "https://products.example.com/graphql", "schema": "schema.graphql" }
}
```

- **What it reads:** `routing_url`, and the schema from `schema.file` or from `schema.subgraph_url` (read once, with `_service { sdl }`, from this
  machine). `${env.NAME}` and `${env.NAME:-default}` are expanded; the headers of an introspection are used for that one call and
  written nowhere. `federation_version` is not used: the subgraphs are composed here with Cosmo's composition, not Apollo's. Cosmo composes
  Federation 1 and Federation 2 subgraphs, mixed or not.
- **What it changes, and says:** an address that names this machine (`localhost`, `127.0.0.1`) becomes `host.docker.internal`, the only way for
  the router, in its container, to reach it (on Linux the service must listen on the address of Docker's bridge, not on `127.0.0.1` only). A
  name that is not a brick name (`Product_Catalog`) becomes `product-catalog`.
- **What it does not read:** a GraphOS graph ref (`schema.graphref`), which needs an Apollo API key that plugbricks does not keep: give the schema
  as a file.
- **What it refuses, by name, while the others go on:** an address with a user name or a password, a schema file that is missing, two names that
  become one, a brick or a folder of `bricks/` that exists, and a subgraph that does not compose with the others (the composer says why). The exit
  code is 1 when one was left out. A subgraph that extends another one's entity is added after it, whatever the order of the file.

`plugbricks schema check <name>` compares a schema file with what the service serves, and `plugbricks check --base ../base` says what a change does to
your clients ([Running a platform](./running.md#checking-a-pull-request)).

## What the router's configuration becomes

| Apollo Router                                  | plugbricks                                                                                                                                      |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `cors`                                         | The origins of the web bricks, and `router.allowedOrigins` ([D17](../decisions.md)); any other origin is refused.                               |
| `authentication.router.jwt`                    | A brick that provides `oidc` (Keycloak): the router then requires a token of that issuer ([D19](../decisions.md)). Another provider is not supported yet. |
| `headers` (propagation)                        | The token goes on to the platform's subgraphs, and to an external one only when its brick says `"forwardAuthorization": true` ([D20](../decisions.md)). |
| `@authenticated`, `@requiresScopes`            | The same directives in the schema, with the scopes a consumer needs in `dependencies[].scopes` ([D42, D43, D44](../decisions.md)).              |
| `telemetry` (OTLP)                             | `observability.otlp.endpoint` ([D58](../decisions.md)): the router's traces and metrics, and the traces of every service.                       |
| `tls`, `listen`                                | `router.tls` on Docker Compose, `router.gateway` or `router.ingress` on Kubernetes ([D56](../decisions.md)).                                     |
| the router's own address and port              | `router.port`, and `router.address` for the address clients use.                                                                                |

**No equivalent:** Rhai scripts, coprocessors and Rust plugins; and what GraphOS provides: managed federation (a supergraph updated from Uplink:
here the router reads a configuration `generate` wrote), contracts, schema checks in Studio (`plugbricks check` and `schema diff` do the
comparison, without Studio), and persisted queries.

## Keeping your Apollo Router

You may keep your router, and GraphOS in front of it, and use plugbricks for what is behind: the services with their databases, queues and secrets, Keycloak,
`create`, `dev`, `doctor` ([D67](../decisions.md)). Say that the router is yours:

```json
{ "router": { "kind": "none" } }
```

plugbricks then renders no router, and **publishes the subgraphs** for yours: on Docker Compose each on `127.0.0.1` at its `subgraphPort` (written by `add`, from 4001);
on Kubernetes its Service in the cluster, which your router calls (`<service>.<namespace>.svc`). With `kubernetes.networkPolicies`, name the pods that may call them:

```json
{ "router": { "kind": "none", "allowFrom": [{ "namespace": "apollo", "podLabels": { "app": "router" } }] } }
```

```bash
npx plugbricks export rover supergraph.yaml     # the file Rover and GraphOS read, with each schema beside it
rover supergraph compose --config supergraph.yaml
```

- **Every published subgraph checks the token itself** ([D20](../decisions.md)): its brick requires `oidc`, with a provider such as `keycloak`. One that would answer anyone is
  refused, since nothing stands in front of it; a gRPC subgraph is refused too, which Apollo's router does not call.
- Only here: with plugbricks' own router nothing but the router is published. A subgraph that runs elsewhere is not published: `export rover` lists it at its own address.
- Apollo composes, with its own tools: plugbricks composes with Cosmo's only as a check, and never runs or ships Apollo's composition. Web bricks get no `GRAPHQL_URL`: set it in the
  brick's `environment`. `router.kind` may differ by environment: plugbricks' router in development, yours in production.

## One service at a time

An imported brick is a subgraph that runs elsewhere. To bring one under plugbricks, write a brick with its container (a database, a token check, its
roles) and replace the imported one: `plugbricks remove products`, then `plugbricks add` the new brick. `schema check` and `schema diff` say that nothing broke on the way.
