# Writing a brick

A brick is a folder with a `plugin.json`, its manifest, and the files the manifest names. Put it in your project's
`bricks/` folder and add it by name.

The manifest is checked against
[`plugin-manifest.schema.json`](../../packages/plugbricks/schemas/plugin-manifest.schema.json): an editor that reads
`$schema` completes it, and `add` refuses what is wrong with a stable error code and the faulty field.

## An example

An API that stores data in PostgreSQL:

```json
{
  "$schema": "https://raw.githubusercontent.com/rudney5000/plugbricks/main/packages/plugbricks/schemas/plugin-manifest.schema.json",
  "name": "catalog-api",
  "version": "0.1.0",
  "description": "The products of the shop.",
  "tags": ["api", "graphql"],
  "services": [
    {
      "name": "app",
      "image": "ghcr.io/example/catalog-api:1.0.0",
      "port": 4000,
      "healthcheck": { "exec": ["wget", "-qO-", "http://127.0.0.1:4000/health"] },
      "env": { "SIGNING_KEY": "${secrets.signing_key}" }
    }
  ],
  "requires": { "database": { "wait": "healthy", "timeoutSeconds": 120 } },
  "subgraph": { "service": "app", "schema": "schema.graphql", "path": "/graphql" }
}
```

## The fields

`name`, `version` and `services` are required.

| Field           | What it says                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| `$schema`       | The address of the manifest's JSON Schema, for your editor.                                                  |
| `name`          | The brick's identity: lower case letters, digits and dashes. Its services are `<name>-<service>` at run time. |
| `version`       | The brick's version (semver).                                                                                |
| `description`   | What the brick is for.                                                                                       |
| `notice`        | A message `plugbricks add` prints once the brick is installed: what to do next (one paragraph, text only).  |
| `tags`          | Free labels (`api`, `graphql`, `database`, …), shown by the admin and the JSON reports.                      |
| `services`      | The containers of the brick (see below). Empty only for a [subgraph that runs elsewhere](./existing-services.md). |
| `subgraph`      | The GraphQL API the brick adds to the router: `service` and `schema`, with `path`, `grpc`, or a `url`.       |
| `extends`       | Entities of another brick that this subgraph adds fields to: `[{ "plugin": "orders-api", "entities": ["Order"] }]`. |
| `requires`      | The capabilities the brick needs ([database, queue, tokens](./capabilities.md)).                             |
| `provides`      | The capabilities the brick offers to the others (see below).                                                 |
| `dependencies`  | Other bricks it needs besides its capabilities, for example an API it calls.                                 |
| `authorization` | The role a token needs to query or to mutate this API ([tokens](./capabilities.md#tokens)).                  |
| `web`           | The service that serves web pages (see below).                                                               |
| `oidc`          | For an identity provider only: what the router needs to check its tokens.                                    |
| `rotation`      | How each of its secrets gets a new value with `plugbricks secrets rotate` (see below).                       |

## Services

Each service needs a `name`, an `image` and a `port`.

- **`image`** is pinned: a digest, or a tag that starts with at least `MAJOR.MINOR` (`16.4-alpine`, `v1.2.3`). `latest`,
  `16` and `alpine` are refused.
- **`healthcheck.exec`** is a command run inside the container; the platform waits for it. Without one the service is
  reported as running, with unknown health.
- **`args`** are the arguments given to the image's entrypoint, in place of its default command: `["server", "-s3"]`.
  No shell runs them unless they name one, and nothing is substituted: a value goes in `env`, which a shell script reads
  as `$NAME` (`${...}` is refused).
- **`env`** holds fixed variables. The templates are `${secrets.<name>}`, a secret plugbricks generates for this
  brick; `${service.<name>.host}` and `${service.<name>.port}`, another service of the same brick (its runtime name, which
  starts with the platform's name in a namespace that is given, and its port: a collector that must reach its database);
  and, on a web brick's own web service, `${web.origin}`. Never write a secret in clear.
- **`volumes`** are kept by default when the brick is removed (`retention: "retain"`); `"delete"` marks them for
  `up --prune-volumes`.
- **`extraPorts`** names additional ports, reachable inside the platform only.
- **`resources`** (Kubernetes) are what the container asks for and may not exceed, as you measured them:
  `{ "requests": { "cpu": "100m", "memory": "128Mi" }, "limits": { "memory": "256Mi" } }`. An environment may change them.
- **`scalable`** (Kubernetes) says that more than one replica may run at once: the service keeps no state of its own. Not with
  a volume. An environment chooses how many.
- **`volumes[].size`** (Kubernetes) is what its claim asks for (`1Gi` without it); an environment may ask for more, never less.
- **`security`** (Kubernetes) says the service runs restricted, as you tried it: `{ "user": 1000, "readOnlyRootFilesystem": true }`.
  It then runs as that user (never root, `group` is the user's number without it), with no capability, no privilege
  escalation and the runtime's default seccomp profile; its volumes are given to its group. With `readOnlyRootFilesystem`,
  it writes only to its volumes and to `/tmp`, an empty folder of its own. Without `security`, it runs as its image says.

## Requirements

```jsonc
"requires": {
  "database": { "wait": "healthy", "timeoutSeconds": 120 },
  "oidc": { "optional": true }
}
```

`wait` says when the brick may start: once the provider answers (`healthy`, the default) or as soon as it runs
(`started`). After `timeoutSeconds` (120 by default) `up` fails with `WAIT_TIMEOUT`. An `optional` capability is wired
when a provider is installed, even later, and ignored otherwise.

## Providing a capability

A provider says which service offers the capability, how to know it is ready, a task that prepares each consumer, and
the variables the consumer receives:

```jsonc
"provides": {
  "database": {
    "service": "db",
    "ready": { "exec": ["pg_isready", "-h", "${provider.host}"] },
    "provision": { "image": "postgres:16.4-alpine", "command": ["/bin/sh", "/provision/create-database.sh"], "scripts": "provision" },
    "inject": { "DATABASE_URL": "postgres://${consumer.name}:${secrets.consumer_password}@${provider.host}:${provider.port}/${consumer.name}" },
    "backup": { "exec": ["pg_dump", "--username=postgres", "--format=custom", "--dbname=${consumer.name}"] },
    "restore": { "exec": ["pg_restore", "--username=postgres", "--clean", "--if-exists", "--single-transaction", "--dbname=${consumer.name}"] }
  }
}
```

The provision task runs once per consumer, before it starts, and must be safe to run again. A platform has one provider
per capability. [`examples/postgres`](../../packages/plugbricks/examples/postgres/plugin.json) is the complete example.

`backup` and `restore`, together or not at all, say how a consumer's data is saved and put back
([running](./running.md#backups)). Each command runs in the provider's running `service`, once per consumer, without a shell
unless it asks for one: `backup` writes everything on its standard output, `restore` reads it on its standard input and
replaces the consumer's data, all or nothing if it can. Only `${consumer.name}` is replaced in them, never a secret: the
command runs inside the provider, where it can reach its data as its own administrator. `timeoutSeconds` gives each one
more than an hour.

`backup.job.env` lets the backup also run on a schedule in the cluster (`backup.schedule`, Kubernetes only): the same
command then runs in a pod of the provider's image, which reaches the provider over the network. These variables tell it
where, and may use `${provider.host}`, `${provider.port}` and the provider's secrets (the example `postgres` gives `PGHOST`,
`PGPORT` and `PGPASSWORD`: `"job": { "env": { "PGHOST": "${provider.host}", … } }` beside `exec`). A provider without it is
backed up from a machine only.

## Rotating its secrets

`plugbricks secrets rotate` ([running](./running.md#rotating-a-secret)) gives a secret a new value only when the brick says
how that value is applied, secret by secret, under the name `${secrets.<name>}` gives it:

```jsonc
"rotation": {
  "consumer_password": "restart",
  "superuser_password": { "service": "db", "exec": ["/bin/sh", "-c", "IFS= read -r current; IFS= read -r next; ..."] }
}
```

- `"restart"`: every start applies the current value. A provision task that sets the consumer's password again each time
  (as all the example providers do), or a service that reads it when it starts. plugbricks writes the new value and
  restarts what reads it.
- A command: for a value that only the first start applied, such as a superuser's password kept in the database's volume. It
  runs in the brick's running `service`, without a shell unless it asks for one, reads the current value then the new one on
  its standard input (never on a command line), changes it there, and exits 0 only once the new value works. Only for a
  secret that the brick's own services use.

A secret that is not listed cannot be rotated by plugbricks: `secrets rotate` says so and changes nothing.

## Dependencies

```jsonc
"dependencies": [
  { "plugin": "orders-api", "description": "the page reads its orders from it", "operations": ["queries"] }
]
```

`add` proposes a missing dependency from `bricks/`. `remove` refuses to take away a brick that an installed one declares,
and `disable` while the declaring brick is enabled. `"optional": true` shows the link and protects nothing. With an
identity provider, `operations` gives the brick the roles it needs to call that API, and `scopes` the ones its protected
fields ask for ([a rule on one field](./capabilities.md#a-rule-on-one-field)).

## Web pages

`"web": { "service": "app", "path": "/orders" }` publishes that service on `127.0.0.1:<webPort>` (the port `add` chose
in `platform.json`, from 8080); on Kubernetes it stays inside the cluster. With a router, the service receives
`GRAPHQL_URL` (the router inside the platform) and `PUBLIC_GRAPHQL_URL` (for code that runs in the browser), and the
router accepts browser calls from those pages only.

The example `orders-web` (source [`apis/orders-web`](../../apis/orders-web)) is the shop's orders page: its server reads the orders
and their shipment through the router, and when shipping does not answer it still lists the orders with
the shipment marked unavailable.

![The orders page of orders-web on 127.0.0.1:8080, refreshed by the browser through the router](../screenshots/web-orders-page.png)

With the shipping container stopped, the same page:

![The orders page with shipping stopped: the orders are listed, the shipment is unavailable](../screenshots/web-orders-shipping-down.png)
