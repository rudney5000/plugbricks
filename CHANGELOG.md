# Changelog

What changes from one published version of `plugbricks` and `create-plugbricks` to the next. Both packages are
published together, at the same version. The `D` numbers below point to the maintainer's private design notes.

While the version is 0.x, a minor version may change the manifest, the CLI or the lock (D24): this file says when.

## Unreleased

- `plugbricks graph` draws the platform from the project: its bricks, the capabilities between them, the router, the clients,
  the token check, what a subgraph extends and what a brick calls, and what runs elsewhere or is disabled; a Mermaid
  flowchart (GitHub, GitLab and the site draw it), Graphviz DOT with `--format dot`, or `--json`; `--services` adds each
  brick's services and volumes, `--env` reads an environment. The guide's picture of the example platform is its output,
  held by a test (D70).
- The admin has a Graph page: the same graph, drawn in the page, each brick with its live state, with services and volumes
  on request and a button that copies the Mermaid text; `GET /api/graph` serves it (D70, stage 2).
- In a terminal, `admin`, `dev`, `logs --follow` and the help start with a banner (the name and the version), and the level of
  a line is in colour (`error` red, `warning` yellow, the commands run in cyan); the words do not change. A pipe, a file, a CI
  and `--json` get plain text; `NO_COLOR` turns colours and banner off, `PLUGBRICKS_NO_BANNER` the banner.

## 0.1.0 (2026-12-10)

The first version: `npm create plugbricks <name>`.

The documentation is the guide in [`docs/guide/`](docs/guide/getting-started.md), also built as a site (D40).

### A project

- `npm create plugbricks <name>` creates a project: `platform.json`, `platform.lock`, the bricks `postgres`,
  `rabbitmq`, `nats`, `redis`, `seaweedfs`, `mariadb` and `mailpit` in `bricks/`, a README that explains every folder (D25, D41, D69).
- `redis` provides `cache` (a user and a key prefix per consumer) and `seaweedfs` provides `object-storage`, over the
  S3 protocol (a bucket and a key per consumer); a service of a manifest may give `args` to its image (D41).
- `mariadb` provides `mysql`, a capability of its own (`MYSQL_URL`: a database and a user that reaches only it, per consumer, with `backup`, `restore` and a rotation of the administrator's
  password), and `mailpit` provides `mail` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_URL`): a test mail server whose inbox is a web page on `127.0.0.1:<webPort>` (D69).
- `npm create plugbricks <name> -- --starter demo` creates the example shop, ready to `up`: PostgreSQL, the
  `orders-api` and `shipping-api` subgraphs behind the router, and the `orders-web` page (D30).

### Bricks

- A brick is a folder with a `plugin.json`, validated against
  [`plugin-manifest.schema.json`](packages/plugbricks/schemas/plugin-manifest.schema.json): its services, the
  capabilities it provides and requires (optionally, D19), its volumes and what happens to them (D3), a GraphQL
  subgraph, web pages (D17), the bricks it depends on (D21), the roles of its operations (D22). Images are pinned to
  a version or a digest.
- `add` installs a brick by name from `bricks/` or by path (D25), and proposes what it needs, asking before it adds
  anything; `--yes` for a script (D26). `remove`, `enable` and `disable` refuse what would break another brick
  (D14, D21).
- Bricks in an OCI registry (D62): `brick push <dir> oci://<registry>/<path>/<name>` publishes a brick as an OCI
  artifact tagged with its version, the same bytes for the same brick; `add oci://…:<version>` installs it and records
  the digest it pulled, and `add <name>` (or `<name>@<version>`) finds a brick that `bricks/` does not hold in the
  `catalogues` of `platform.json`; `upgrade <brick>` takes the next version of its repository, or the one given; the rules of `images.trust` check
  the signature of the artifact pulled, and `verify` lists the bricks with the images. The registry's credentials are those of `registries` or the machine's `docker login`;
  nothing to install (no `oras`).
- `create <name> --kind api|web` writes a new GraphQL subgraph or web brick, with its code and its image recipe in
  `services/` (D28); `--lang python` or `--lang go` writes the API in that language (D38, D39).

### A rule per field

- `@authenticated` and `@requiresScopes` in a brick's schema are applied by the router. plugbricks refuses a schema
  where such a rule can be gone around through an interface, a union or `@requires` (D43), and gives a consumer the
  scopes its dependencies list (D44). The example APIs apply the rules themselves, for a direct call (D45); the services `create` writes, in Node, Python and Go, check the token (D46) the roles of an `authorization` block (D48) and the rules of the schema per field (D49).
- The example bricks `orders-api`, `shipping-api` and `orders-web` are at 0.1.1, with their images: the two APIs apply the
  rules per field of their schema (D45), and the page and the schema of `shipping-api` name the bricks as they are called now.
  A project created before keeps its 0.1.0 bricks and images.

### Running a platform

- A router port that another program holds is reported as such by `up`, every time, and never as "up" (D47).

- `generate`, `up` and `down` on Docker Compose and on Kubernetes, from files plugbricks writes itself (D5), with
  generated secrets kept in `.secrets/` and restricted to the user (D6). `up --prune-volumes` deletes only the volumes
  listed for deletion (D3).
- The Cosmo router in front of the subgraphs, whose composition is checked when a brick is added (D8, D9); on Docker
  Compose it is published on the loopback address only, and it accepts browser calls only from the platform's own
  pages (D17).
- A gRPC service as a subgraph, through Cosmo Connect: `subgraph.grpc` names the proto and the mapping that
  `wgc grpc-service generate` writes; the router calls the service at `<service>:<port>`, composed with the other
  subgraphs and given the token as gRPC metadata. The proto and the mapping are checked when the brick is added (D35).
- An external subgraph: a brick without services whose subgraph is a GraphQL service that runs elsewhere
  (`subgraph.url`), composed and routed like the others; the token goes to it only when its manifest asks, and
  `schema check <brick>` says when its service no longer serves what the file says (D33).
- Capabilities provided by the example bricks: `database` (PostgreSQL), `queue` (RabbitMQ, NATS: D11 to D13),
  `oidc` (Keycloak: D18, D19).
- With an `oidc` provider: the router requires a token, the APIs check it again themselves, and each operation
  needs its role (D19, D20, D22).
- `status`, and `status --runtime` for what the runtime really runs, read-only (D10). One changing command at a
  time per platform (D16).
- Private registries, in `platform.json`: `registries` with their credentials in `.secrets/registries/` (pull Secrets
  and `imagePullSecrets` on Kubernetes, the machine's `docker login` on Compose), `images.mirror` per source registry
  for a Harbor proxy cache or a GitLab dependency proxy, `images.onlyListedRegistries`, and `router.image` pinned by
  digest; `doctor` checks the logins and the credentials (D51).
- Kubernetes in a namespace you are given: `kubernetes.namespace` in `platform.json` or `--namespace`, used as it is
  and never created; every object gets the platform's name as a prefix, so the namespace may be shared, and `down`
  removes only this platform's objects; `doctor` checks the rights with `kubectl auth can-i` (D52).
- Behind a company proxy: `network.proxy` and `network.caCertificates` in `platform.json` give every container of the platform
  the proxy variables (the platform's own services always kept out of the proxy) and a mounted bundle of certification
  authorities, on Docker Compose and on Kubernetes, kept by `export` and checked by `doctor` (D63). The images that `create`
  builds download their packages behind it too: the `docker build` that `create`, `doctor` and `dev` give carries the proxy as
  build arguments and the bundle as a build secret, never kept in the image (D63, stage 2).
- Environments: `environments/<name>.json` is an overlay of `platform.json` (the router, the registries and mirror, the
  namespace, the company network, and the `enabled` and `webPort` of an installed brick), read with `--env <name>` or
  `PLUGBRICKS_ENV`. One platform and one lock; the commands that change `platform.json` refuse `--env`, and what was read
  with an overlay is never written back (D53).
- A Secret that the company creates: `kubernetes.secret` in `platform.json` names a Secret of the namespace that the pods read;
  plugbricks then generates no value and writes no Secret, `up` refuses to start while that Secret or one of its keys is
  missing (and `doctor` says so beforehand), and `plugbricks secrets list` names the keys (D54).
  With `kubernetes.externalSecret` (a store and a key of the company's vault), plugbricks renders the `ExternalSecret`
  (`external-secrets.io/v1`) that fills that Secret, one property per key; `up` applies it and waits until the operator has
  filled the Secret, and refuses with the operator's message when it cannot; `doctor` checks that the operator is installed
  and the `ExternalSecret` ready (D54).
- `plugbricks secrets rotate <secret> [--restart-only]`: a new value for one secret, applied as its brick's manifest says
  (`rotation`: `restart` when every start applies it, or a command run in the brick's service with both values on standard
  input), then `up`, and on Kubernetes a restart of what reads it. The example bricks declare it for every consumer's
  password, the administrators of `redis` and `seaweedfs` and the superuser of `postgres` (D54).
- Observability: `observability` in `platform.json` (or in an environment) sends the router's traces and metrics and the traces of
  every service to an OpenTelemetry collector that the company runs, over OTLP/HTTP; the router takes a `telemetry` section of
  its `router.yaml`, the services the variables of the OpenTelemetry SDKs. Nothing is sent without it (D58).
- `secrets.sops.file` in `platform.json` or an environment: the secrets are kept in a file that you commit, encrypted with `sops` (your keys and
  your `.sops.yaml`), decrypted into `.secrets/secrets.env` by `generate` and `up`, and encrypted again when a secret is generated or rotated;
  `doctor` checks `sops` (D54).
- The admin's Audit page shows, for each entry, the group of the sign-in token that gave the role and the identity provider's identifier of the person (D64).
- `backup` and `restore` for the buckets of the brick `seaweedfs` (`object-storage`): the objects' names, bytes and content types, streamed over
  S3 by a script that runs in the service, and by the scheduled backup of a cluster (D59).
- `observability.logs` (Docker Compose): the logs of the router and of every service go to the collector too, by Docker's `fluentd` logging
  driver, to the brick's `fluentforward` receiver (published on `127.0.0.1:24224`) or to an address you give; `plugbricks logs` keeps
  working. On Kubernetes the cluster's own agent takes them (D58).
- The brick `observability`, shipped in new projects: an OpenTelemetry collector and OpenSearch with its dashboards, for a laptop (no
  security, about 1.5 GB). A manifest can name another service of its brick, `${service.<name>.host}` and `.port`, and carry a
  `notice` that `add` prints (D58).
- `plugbricks schema diff --base <dir>` says what a change does to the clients of the router (breaking, dangerous or safe, by the rules
  of GraphQL Inspector), from the composed schema of two projects; `plugbricks check` is what a CI runs on a pull request, and nothing
  of it runs: the project, its bricks, its plan, its environments, what `doctor` knows from the files, and with `--base` the schema
  changes (D60).
- `plugbricks upgrade <brick>` replaces an installed brick by a newer version in one step, keeping its volumes, secrets and web port;
  it refuses a version that does not grow, a capability or a volume that goes, and a change that breaks the clients of the router unless
  `--allow-breaking`; `--dry-run` writes nothing (D60).
- `plugbricks import <supergraph.yaml>` brings the subgraphs of an Apollo federation without moving them: one brick per subgraph, with its
  address and its schema, added with the check that they compose; what cannot be imported is named and the others go on. A guide says what the
  Apollo Router's configuration becomes and what has no equivalent (D66).
- `router.kind: "none"` keeps your own router, Apollo Router for example, in front of what plugbricks runs: no router is rendered, each subgraph whose brick
  checks the token itself is published (on 127.0.0.1 at its `subgraphPort` on Docker Compose; its Service in the cluster, with `router.allowFrom` for the
  NetworkPolicies), and `plugbricks export rover <file>` writes the `supergraph.yaml` for Rover and GraphOS (D67).
- `images.trust` says who must have signed which image (a keyless identity or a key), and `plugbricks verify` checks the images of the platform with cosign, which you
  install; `up` warns of an image that does not verify and refuses it with `required: true`, before anything starts. With the Sigstore trust root as a file, a
  keyless signature is checked with Sigstore's services out of reach (D61).
- The example images are published signed: the images workflow signs each one with no key, with the identity of the workflow on `main`, and adds its SBOM (SPDX) and its build
  provenance (SLSA). The guide gives the `images.trust` rule that checks them; the versions published before are signed, without SBOM or provenance (D61).
- A rule of `images.trust` can also require `attestations`: an SBOM, and a provenance that says the image was built from a repository (`"provenance": { "source": "https://github.com/acme/app" }`).
  plugbricks reads them in the registry, at the digest the signature was verified for, for every image of the index; they count only when the signature verifies (D61).
- A database, a cache or a bucket that the company runs: `bricks.<name>.external` in `platform.json` (or in an environment) makes
  the brick run nothing here and create nothing on that system; each brick that requires it is given every variable it would
  receive (a `DATABASE_URL`, for example) as a secret that the company provides, from `.secrets/secrets.env` or its own Secret
  (D55).
  On Docker Compose those consumers are given `host.docker.internal`, for a server on the machine itself, and `doctor` checks
  each address given (a `localhost` refused; the server tried from this machine, by host and port only) (D55).
- An identity provider that the company runs (Keycloak, Entra ID, Okta, any OpenID Connect one): `bricks.keycloak.external.oidc` gives its issuer, keys, audience and token address,
  and the brick runs nothing. The router checks its tokens, each service gets those addresses and its own client (a secret you give), and `generate` and `doctor` say what the provider
  must hold and whether it answers and names the issuer you wrote (D55).
- The router in front of clients: on Kubernetes, `router.gateway` attaches it to the company's Gateway with an `HTTPRoute`
  (`/graphql` only, for one host name), applied and taken away by `up`, deleted by `down`, checked by `doctor`; on Docker
  Compose, `router.tls` makes it serve HTTPS only with a certificate and key of the project (read in place, the router running
  as the key's owner), and `router.address` publishes it beyond this machine, never without TLS; `router.allowedOrigins` adds
  the origins of pages served elsewhere (D56).
- `router.ingress {hostname, className, tlsSecret, annotations}` gives the router an `Ingress` on a cluster without the
  Gateway API, for `/graphql` only, taken away by `up` once removed; `doctor` checks the cluster's IngressClass and asks for
  the rights on `ingresses` (D56, stage 2).
- Kubernetes for production: a manifest gives each service its `resources` and says whether it is `scalable`, and each volume
  its `size`; `bricks.<name>.kubernetes` (usually in an environment) sets a service's replicas and resources and a volume's
  size and storage class, `kubernetes.router` the router's, and `kubernetes.nodeSelector` and `kubernetes.tolerations` place
  every pod; two replicas or more get a `PodDisruptionBudget`, deleted by `up` once back to one (D57, stage 1).
- `kubernetes.networkPolicies` renders one `NetworkPolicy` per pod, drawn from the plan: a service takes in only the pods of
  its brick, of the bricks that require its capabilities and, for a subgraph or the identity provider, the router; the router
  takes in everyone, on its port. What goes out is left alone. `up` deletes them once turned off; `doctor` asks for the rights
  on `networkpolicies` (D57, stage 2).
- `plugbricks backup [<brick>...]` saves what the bricks store, with the commands their providers declare
  (`provides.<cap>.backup` and `restore`; the example `postgres` uses `pg_dump` and `pg_restore`), into a dated folder of
  `.backups/` (or `--to`, or `backup.folder`) restricted to you, with the sha256 of each file; `plugbricks restore <brick>
  <backup>` checks them, stops the brick, puts its data back and starts it again (D59, stage 1).
- `backup.recipients` (age public keys, usually in an environment) encrypts every backup file with age, keeping no clear
  copy; `restore --identity <file>` decrypts into a temporary folder of yours before anything stops (D59, stage 2).
- `backup --keep <n>` (or `backup.keep`) then deletes the older backups of the same bricks, keeping the n newest and never
  the one just made, so that a scheduled backup (cron, a systemd timer) does not fill the disk (D59, stage 3).
- `backup.objectStorage {endpoint, bucket, prefix, region}` sends every backup to an S3 bucket instead of a folder,
  encrypted only, with its keys in the secrets; `restore <brick> <name>` fetches one from it, and `--keep` prunes it.
  plugbricks speaks S3 itself, with nothing to install (D59, stage 4).
- `backup.schedule` (Kubernetes, with an object storage) renders a `CronJob`: each consumer's data dumped in its provider's
  image over the network (a manifest's `backup.job.env`), then encrypted with age and sent to the bucket by a pinned Node
  image running plugbricks' own programs from a ConfigMap; the age format is written by plugbricks itself, compatible with
  the age program both ways. `up` takes it away once the schedule is gone (D59, stage 5).
- `backup` and `restore` encrypt and decrypt with that same code: the age program is no longer needed, and
  `plugbricks backup-key <file>` makes a key as `age-keygen` does (D59, stage 5).
- A manifest's `services[].security {user, group, readOnlyRootFilesystem}` runs that service restricted on Kubernetes, as
  the router is: its user (never root), no capability, no privilege escalation, the default seccomp profile, its volumes
  given to its group, and with a read-only root an empty `/tmp` (D57, stage 3).
- `kubernetes.egress` restricts what goes out of the pods too: DNS, what the plan connects each pod to, and the address
  ranges of `kubernetes.egress.to` (every pod) and `bricks.<name>.kubernetes.egress` (one brick); `doctor` warns when the
  platform talks to the outside and no range lets it out (D57, stage 4).

### Writing a service

- `dev <brick>` rebuilds the image of a brick from `services/<brick>`, takes its new schema (and proto), restarts that
  service alone, and the router when the schema changed, in a running platform, then follows its logs. Docker Compose
  only; a change of manifest still needs `remove` and `add` (D37).

### When something goes wrong

- `doctor` checks what `up` needs and says what to fix, without changing anything: Node, Docker and Compose or
  kubectl and the cluster, the ports, another platform of the same name, the images to build (D31).
- `logs <brick>` and `exec <brick> -- <command>` reach a brick's service, or the router, on both runtimes, without
  looking for its Docker or Kubernetes name (D32).

### Versions and support

- The contract (D64): what is stable within a major version, written in the guide, and held by a test that compares the
  error codes and the published schemas with `contract.json` (nothing removed, nothing made required). A deprecated field
  is warned of by every command and reported by `check`, one minor version before the major removes it. Community
  support, written in `SUPPORT.md`: fixes for the latest minor, security fixes for the previous one for 6 months, from 1.0.
- The compatibility matrix (D64), in the guide and tested in CI: Node 22 (from 22.12.0, the published package), 24 and
  26; Kubernetes 1.35 to 1.37 (k3s 1.35 with kubectl 1.35 runs the core end-to-end test, beside every test on 1.37);
  the Docker Engine and Compose of the runner, written in each job's summary. A test keeps the table equal to the CI
  workflow, `tools.json` and `package.json`. No managed Kubernetes is tested.
- The admin for a team (D64): `admin.roles` in `platform.json` gives the roles of the admin from the groups (or roles) of your identity provider's ID token, and the admin's audit
  log is also sent to your collector as OpenTelemetry log records (`observability.otlp.endpoint`, `observability.audit`); each entry of the file now carries the provider's `sub`
  and the value that gave the role.
- plugbricks as one executable per platform, with no Node needed (D64): Linux x64 and arm64, macOS arm64 and Windows x64, built and started with no PATH by the CI
  on each, and published in the GitHub release with a `SHA256SUMS` signed with no key by the release workflow. The guide's page "The executable" says how to check it.

### Leaving

- `export <dir>` writes the Compose file (or, with `--runtime k8s`, the Kubernetes manifests) into a new folder, with
  the router's configuration, the provision scripts, a README and the list of the images, to run with `docker compose
  up -d` or `kubectl apply` and no plugbricks. No secret value unless `--with-secrets`; it changes nothing of the
  platform (D34).

### The admin

- `plugbricks admin`: a local web UI with OIDC sign-in, the bricks, their dependencies, the router and an audit log,
  and the actions `add`, `enable`, `disable`, `remove` and `up` run through the CLI (D15, D21).

### Example bricks

- `postgres`, `rabbitmq`, `nats`, `keycloak`, `orders-api`, `shipping-api`, `orders-web`, `queue-consumer`,
  `catalog-grpc` (a gRPC service, D35), `stock-rest` and `stock-api` (a REST service and its GraphQL adapter, D36); the
  images of the application examples are published as `ghcr.io/rudney5000/plugbricks/<name>:0.1.0` (amd64, D29).

### Licence

- Apache-2.0 (D23).
