# plugbricks

Assemble a federated GraphQL platform from bricks, and run it on Docker Compose or Kubernetes from one `platform.json`.

A **brick** is an API, a database, a message queue, an identity provider… described by a manifest (`plugin.json`).
plugbricks checks that the bricks fit together, wires them (connection strings, credentials, tokens), composes the
GraphQL schemas of the APIs, and starts them behind one [Cosmo](https://cosmo-docs.wundergraph.com/) router.

- **A tool, not a framework.** Your code never imports plugbricks. A brick is a container image and a manifest; it reads
  the environment variables it was promised (`DATABASE_URL`, `OIDC_*`, …). Write the services in TypeScript, Python or Go,
  or bring the ones you already run (GraphQL, gRPC, REST).
- **Checked before it runs.** The composition of the schemas, the capabilities each brick needs, the pinned images and the
  secrets are verified when a brick is added, not when it fails in production.
- **Not locked in.** `plugbricks export` writes plain Docker Compose or Kubernetes files whenever you want to leave.
- **One description, two runtimes.** The same `platform.json` runs on Docker Compose and on Kubernetes.

![plugbricks in a terminal: plugbricks admin --dev starts with the name in big letters and the version, then the address of the admin; plugbricks remove postgres is refused, its error in red](docs/screenshots/terminal.png)

## Quick start

You need Node 22.12 or newer, and Docker with Compose v2.

```bash
npm create plugbricks my-shop -- --starter demo   # the example shop; without --starter, an empty project
cd my-shop
npm install
npx plugbricks up      # the router answers at http://127.0.0.1:4000/graphql
npx plugbricks down    # stops everything; volumes and secrets are kept
```

Without Node, a [single executable](docs/guide/executable.md) is published for Linux, macOS and Windows.

![The Bricks page of the admin: four healthy bricks, their tags, ports, subgraphs and router endpoint](docs/screenshots/admin-bricks.png)

## Documentation

| Page                                                       | For                                                                                    |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [Getting started](docs/guide/getting-started.md)           | a first API behind the router, step by step                                            |
| [A project and its bricks](docs/guide/project.md)          | `add`, `remove`, `disable`, the files of a project                                     |
| [Writing a service](docs/guide/services.md)                | `create` (TypeScript, Python, Go), `dev`, `logs`, `exec`                               |
| [Writing a brick](docs/guide/bricks.md)                    | the manifest, field by field                                                           |
| [Databases, queues and tokens](docs/guide/capabilities.md) | `postgres`, `mariadb`, `rabbitmq`, `nats`, `redis`, `seaweedfs`, `mailpit`, `keycloak` |
| [Existing services](docs/guide/existing-services.md)       | a subgraph that runs elsewhere, gRPC, REST                                             |
| [Coming from Apollo](docs/guide/from-apollo.md)            | `import` a federation, what the router's configuration becomes                         |
| [Running a platform](docs/guide/running.md)                | `up`, `status`, `doctor`, Kubernetes, secrets, backups, observability, `export`        |
| [The admin](docs/guide/admin.md)                           | the local web interface                                                                |
| [Versions and support](docs/guide/contract.md)             | what may be relied on from one version to the next                                     |
| [Known limits](docs/guide/limits.md)                       | what plugbricks does not do                                                            |
| [Architecture](docs/architecture.md)                       | how the pieces fit together, from the manifest to the running containers               |

## Status

plugbricks is **0.x**: Docker Compose and Kubernetes both run end to end in its tests, but until 1.0 a minor version may
still change the files it reads. [CHANGELOG.md](CHANGELOG.md) says so for each version, and
[Versions and support](docs/guide/contract.md) says what is promised from 1.0.

The command line runs on Linux, macOS and Windows; the end-to-end tests of the platforms run on Linux.

## Contributing, support, security

- To contribute: [CONTRIBUTING.md](CONTRIBUTING.md) (how to build, test and propose a change).
- For a question: [SUPPORT.md](SUPPORT.md).
- For a vulnerability, do not open an issue: [SECURITY.md](SECURITY.md).

## License

Apache License 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE).
