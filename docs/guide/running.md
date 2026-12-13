# Running a platform

```bash
npx plugbricks doctor                                   # what up needs, and what to fix first; changes nothing
npx plugbricks up                                       # Docker Compose
npx plugbricks up --runtime k8s --context my-cluster    # Kubernetes: you always name the cluster
npx plugbricks down                                     # stops everything; volumes and secrets are kept
npx plugbricks up --prune-volumes                       # deletes only the volumes listed in pendingDeletion
```

## `up`

`up` returns once every service runs and passes its healthcheck (Compose `--wait`, Kubernetes `rollout status`). It starts, for each consumer and capability, a wait step (the provider's `ready` command, up to `timeoutSeconds`), then the provider's provision task, then the consumer. A wait that gives up is reported as `WAIT_TIMEOUT`. When at least one brick serves a subgraph, plugbricks also starts the Cosmo router in front of them (`generate` builds its configuration from the subgraphs; it is not a brick). It is the only thing published on the host: with Compose on `127.0.0.1:<router.port>`, with Kubernetes as a ClusterIP Service (no Ingress, no NodePort), unless you open it to [clients outside this machine](#clients-outside-this-machine-tls-and-an-entry-point). `status` shows its port and its image, pinned by digest.

`doctor` checks, without changing anything, what `up` needs: Node, Docker and Compose or kubectl and the cluster, the
ports, another platform of the same name, the images to build, the logins to your registries.

`logs <brick>` and `exec <brick> -- <command>` reach a brick's service, or the router, on both runtimes
([Writing a service](./services.md)).

## Kubernetes

`--context` names the cluster and is always required: the current kubectl context is never used. Add
`--kubeconfig <file>` for a file other than kubectl's default. The cluster pulls the images itself: import an image you
built into a local cluster (`k3d image import`, `kind load docker-image`), or push it to a registry the cluster reads.

By default `up` creates a namespace named after the platform, which needs the right to create namespaces. In a
company you are usually given one namespace instead: name it in `platform.json`, or with `--namespace` for one run
.

```json
{ "kubernetes": { "namespace": "team-a" } }
```

plugbricks then uses it as it is: it never creates, labels or deletes it, and needs only the rights of that
namespace. The namespace may be shared, so every object gets the platform's name as a prefix (`shop-postgres-db`,
`shop-router`), and `down` removes only this platform's objects. `doctor` asks `kubectl auth can-i` for every right
`up` and `down` need, and names the missing ones.

### Sizes for production

What a brick needs comes from its manifest (`resources`, `scalable`, a volume's `size`); how much of it runs where is yours,
usually in an environment. In `environments/production.json`:

```json
{
  "bricks": {
    "orders-api": { "kubernetes": { "services": { "app": { "replicas": 3, "resources": { "limits": { "memory": "512Mi" } } } } } },
    "postgres": { "kubernetes": { "services": { "db": { "volumes": { "data": { "size": "50Gi", "storageClass": "fast-ssd" } } } } } }
  },
  "kubernetes": {
    "router": { "replicas": 2 },
    "nodeSelector": { "pool": "apps" },
    "tolerations": [{ "key": "dedicated", "operator": "Equal", "value": "apps", "effect": "NoSchedule" }]
  }
}
```

- `replicas` above one is refused for a service its manifest does not call `scalable` (a database is not). Two replicas or
  more get a `PodDisruptionBudget`, so a node is drained one pod at a time; back to one, `up` deletes it.
- `resources`: each of `requests` and `limits` replaces the manifest's whole.
- A volume's `size` is at least the manifest's. A claim **keeps its storage class**, and **grows only** on a class that allows
  it: change them before the first `up`, or Kubernetes refuses and `up` shows why.
- `nodeSelector` and `tolerations` apply to every pod of the platform, the router's included.
- Docker Compose reads none of it.

### Network rules

`"kubernetes": { "networkPolicies": true }` gives every pod of the platform a `NetworkPolicy` drawn from the plan
: plugbricks knows which brick talks to which, so you do not write them.

- A service takes in the pods of its own brick, the pods of the bricks that require one of its capabilities (their
  provision tasks and waits run there), and the router when it is a subgraph or the identity provider whose keys it reads.
  Nothing else, from this namespace or another: a database answers only its consumers.
- The router takes in everyone, on its port only: the services call it, and so does the company's Gateway.
- **What goes out is left alone**, unless you ask (below): DNS, the servers of the company, its proxy, the
  internet.
- **`kubernetes.egress` restricts what goes out too.** A pod then reaches DNS, what the plan connects it to (its own brick,
  the providers of what it requires, the router; the router its subgraphs and the identity provider), and the address
  ranges you list:

  ```json
  {
    "kubernetes": { "networkPolicies": true, "egress": { "to": [{ "cidr": "10.20.0.0/16", "ports": [3128] }] } },
    "bricks": { "postgres": { "kubernetes": { "egress": [{ "cidr": "192.0.2.10/32", "ports": [5432] }] } } }
  }
  ```

  `egress.to` is for every pod (the proxy, an external subgraph), `bricks.<name>.kubernetes.egress` for that brick's pods
  only. A NetworkPolicy knows addresses, not host names: a server behind a name whose address changes (a managed database,
  a cloud's S3) needs its whole range. `doctor` warns when the platform talks to the outside (a brick served elsewhere, an
  external subgraph, a proxy) and no range lets it out. Without `networkPolicies`, `egress` is refused.
- Turned off, `up` deletes them. A cluster whose network plugin does not enforce NetworkPolicies (some do not) accepts and
  ignores them: k3s enforces them.
- An account limited to a namespace needs the rights on `networkpolicies`, which `doctor` checks; the `edit` role has them.

### Services that run restricted

A brick whose manifest gives a service `security` (its user, and whether its root filesystem may be read-only, see
[Writing a brick](bricks.md)) runs that service on Kubernetes as the router runs: never as root, with no capability and
no privilege escalation. Nothing to set in `platform.json`: only the brick's author knows how its
image runs. The waits and provision tasks in its pod run as their own images say.

## Your own registry: Harbor, GitLab, Artifactory

Three optional fields of `platform.json`; without them, nothing changes.

```json
{
  "registries": { "harbor.example.com": { "secret": "harbor" } },
  "images": {
    "mirror": { "docker.io": "harbor.example.com/dockerhub", "ghcr.io": "harbor.example.com/ghcr" },
    "onlyListedRegistries": true
  },
  "router": { "port": 4000, "image": "harbor.example.com/platform/cosmo-router:0.372.0@sha256:..." }
}
```

- **`images.mirror`**: per source registry, the prefix that replaces it, as a Harbor proxy cache project or a GitLab
  dependency proxy expects. `postgres:16.4-alpine` becomes `harbor.example.com/dockerhub/library/postgres:16.4-alpine`
  (an official Docker Hub image gets its `library/` namespace). The tag and the digest are kept. It applies to every
  image, the router's included.
- **`registries`**: the registries pulled from with credentials. The credentials are never in `platform.json`: write
  them in `.secrets/registries/<secret>.env`, a robot account or a token that can pull:

  ```bash
  mkdir -p -m 700 .secrets && mkdir -p .secrets/registries
  printf 'username=%s\npassword=%s\n' 'robot$plugbricks' '<token>' > .secrets/registries/harbor.env
  ```

  On Kubernetes, `up` applies one pull Secret per registry and puts it on every pod that pulls from it. On Docker
  Compose, the machine pulls with its own login: run `docker login harbor.example.com` once. `doctor` checks both.
- **`images.onlyListedRegistries`**: refuses, at `add` and at `up`, an image whose registry (after the mirror) is not
  in `registries`. Off by default.
- **`router.image`**: a mirrored or rebuilt Cosmo router, with a digest only; `doctor` warns when it is not the
  version plugbricks checked.

## Behind a company proxy

Two optional fields of `platform.json`; without them, nothing changes.

```json
{
  "network": {
    "proxy": { "http": "http://proxy.example.com:3128", "https": "http://proxy.example.com:3128", "noProxy": [".example.com", "10.0.0.0/8"] },
    "caCertificates": "certs/company-ca.pem"
  }
}
```

- **`network.proxy`** gives every container of the platform (the services, the provision and wait tasks, the router) the
  proxy variables. The platform's own services, `localhost` and, on Kubernetes, the names of the cluster are always kept out
  of the proxy; `noProxy` adds yours. The address carries no user name or password: `platform.json` is read by everyone who
  reads the project, and a proxy that asks for credentials is not supported yet.
- **`network.caCertificates`** is a PEM file of the project with the certification authorities that a service must trust to
  call your internal HTTPS addresses. It is mounted read-only in every container, and named by `SSL_CERT_FILE`,
  `NODE_EXTRA_CA_CERTS` and `REQUESTS_CA_BUNDLE`. Put **all** the authorities a service needs in it, not only the company's:
  the first and the last replace the system's list (`NODE_EXTRA_CA_CERTS` adds to it). A file with a private key in it is
  refused. Change the file and run `up` again: the containers are recreated.
- A brick's own `environment` wins over what is given here. `doctor` checks that the file is readable and valid, and warns a
  month before an authority expires.

What this does not do: the **pulls of images** are made by the Docker daemon and by the cluster, so their proxy is set there
(the daemon's `proxies` in `~/.docker/config.json` or its service file, the nodes' for Kubernetes); a
**Java** image such as Keycloak reads its own trust store; and `curl` reads only the lower-case `http_proxy` for an `http://`
address, which is not set (it would send the health checks of the bricks, which run the BusyBox `wget` against `localhost`, to
the proxy): a brick that needs it sets `http_proxy` in its own `environment`. Python 3.13 and later refuse an authority that
lacks the `keyUsage` extension.

The **images that `create` builds** download their packages behind the same network: the `docker build` that `create` and
`doctor` print, and that `dev` runs, carries the proxy (`--build-arg HTTPS_PROXY=...`) and the authorities
(`--secret id=plugbricks-ca,src=...`). The bundle is mounted only while `npm ci`, `pip install` or `go mod download` runs, and
never stays in the image. It needs BuildKit (Docker's builder by default since Docker 23). A service created before keeps its
Dockerfile: copy the `RUN` lines of a new one.

## Secrets that your company creates

By default plugbricks generates the passwords into `.secrets/` and, on Kubernetes, applies a Secret of its own. In production
the Secret is usually created by the company's tools, from a vault:

```json
{ "kubernetes": { "namespace": "shop", "secret": "shop-secrets" } }
```

```bash
npx plugbricks secrets list --runtime k8s      # the keys that Secret must hold, and what each is
npx plugbricks up --runtime k8s --context my-cluster
```

- With `kubernetes.secret`, plugbricks **generates no value and writes no Secret**: the pods read the Secret you name, as it is.
  Create it with External Secrets, a CSI driver, Sealed Secrets or `kubectl create secret generic`, with one key per line of
  `secrets list` (the key is the name of the variable).
- `up` looks at the names of the keys first (never a value) and **refuses to start** while the Secret does not exist or lacks a
  key, instead of leaving the pods in `CreateContainerConfigError`. `doctor --runtime k8s` makes the same check beforehand.
- An export holds none of the platform's secrets: its README says which Secret to create.
- An environment may name its own Secret (`environments/production.json`); Docker Compose keeps the
  file in `.secrets/`, or encrypted in git with SOPS ([below](#secrets-in-git-with-sops)).

### Secrets in git with SOPS

A team that runs Compose in production keeps its secrets in the repository, encrypted with [SOPS](https://github.com/getsops/sops).
Install `sops` (3.9.0 or later), give it the rule for the file in your `.sops.yaml` (age keys, or your KMS), and name the file in the
environment:

```yaml
# .sops.yaml
creation_rules:
  - path_regex: secrets/.*\.sops\.env$
    age: age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p
```

```json
{ "secrets": { "sops": { "file": "secrets/production.sops.env" } } }
```

```bash
npx plugbricks up --env production      # generates the secrets, encrypts them into secrets/production.sops.env
git add secrets/production.sops.env     # commit it: the names are readable, the values are not
```

- On a machine that has the file and a key (a checkout, a CI), `up` decrypts it into `.secrets/secrets.env` and starts the platform with the
  passwords its volumes were made with: nothing is generated again. `.secrets/secrets.env` is still what Compose reads: restricted to you, and
  never committed.
- The encrypted file wins over `.secrets/secrets.env` when both hold a variable. A variable only `.secrets/secrets.env` holds (a platform
  that had its secrets before it chose SOPS, or a value you give by hand) is encrypted into the file, so nothing is lost or made again.
- A secret `up` generates and a rotation (`plugbricks secrets rotate`) are encrypted into the file; `up` says when it wrote it: commit it. To change a
  value yourself, `sops secrets/production.sops.env`.
- Your keys are `sops`'s, never plugbricks's: `SOPS_AGE_KEY_FILE` for age, the credentials of your KMS otherwise. `doctor` checks that `sops` is
  there and that the file decrypts with the key of this machine, and tells how many secrets it holds, never their values.
- The same file feeds `--runtime k8s` (the Secret plugbricks applies is made from it), unless `kubernetes.secret` names the company's own.

### Filled from your vault by the External Secrets Operator

When the cluster runs the [External Secrets Operator](https://external-secrets.io) (0.17 or later) and your company has set
up a `SecretStore` (or a `ClusterSecretStore`) that reaches its vault, plugbricks can render the `ExternalSecret` that fills
the Secret for you:

```json
{
  "kubernetes": {
    "namespace": "shop",
    "secret": "shop-secrets",
    "externalSecret": { "store": "corp-vault", "key": "shop/production" }
  }
}
```

- The secret `key` of the vault (a path of Vault's KV engine, a secret of a cloud secret manager holding JSON) holds **one
  property per line of `secrets list`**, named as the variable. `secrets list --runtime k8s` says so with the key and the store.
- `generate` writes `.generated/k8s/external-secret.yaml` (`external-secrets.io/v1`): no value, only where the values are. The
  operator creates the Secret `shop-secrets` and owns it.
- `up` applies it first, **waits** until the operator reports it `Ready` and the Secret holds every key (60 s at most), then
  starts the platform. Without the operator in the cluster, or when the store cannot read a property, it refuses with the
  operator's own message, and nothing is started. `doctor --runtime k8s` checks the operator and the `ExternalSecret` beforehand.
- `storeKind` (`SecretStore` by default, or `ClusterSecretStore`) and `refreshInterval` (`1h` by default, a Go duration) are
  optional. The operator reads the vault again at that interval; the pods see a new value when they restart.
- `down` keeps the `ExternalSecret` and its Secret, as it keeps every secret. An export holds `external-secret.yaml`, and its
  README applies and waits for it before `resources.yaml`.

## Rotating a secret

```bash
npx plugbricks secrets list                                     # the secrets, by variable and by what each is
npx plugbricks secrets rotate postgres/orders-api/consumer_password
npx plugbricks secrets rotate postgres/superuser_password --runtime k8s --context my-cluster
```

`secrets rotate` gives one secret a new value in `.secrets/secrets.env`, applies it as its brick says
([`rotation`](./bricks.md#rotating-its-secrets)), and runs `up`:

- A consumer's password (`restart` in the brick): the provision task sets it again when the consumer restarts. Docker Compose
  recreates every container whose values changed; on Kubernetes the Secret is applied and the Deployments that read it are
  restarted (`rollout restart`) and waited for.
- A superuser's password: the brick's command changes it in the running database first, then the same. The database must be
  running. If the command fails, nothing is changed. If plugbricks stops between the two, `.secrets/rotation.env` holds both
  values, and the next rotation refuses until you have put the one that works in `secrets.env` and deleted that file.
- The examples say how to rotate the passwords of every consumer, the administrators of `redis` and `seaweedfs`, and the
  superuser of `postgres`. Not yet the administrators of `rabbitmq` and `keycloak`: `secrets rotate` refuses them and says why.
- With [the Secret your company creates](#secrets-that-your-company-creates) the value is the company's: change it in the vault
  (and, for a superuser, in the database), then `secrets rotate <secret> --restart-only --runtime k8s ...` restarts what reads
  it. With an `ExternalSecret`, wait for its `refreshInterval` first, or ask the operator to read the vault again.
- A value that you give for an external brick is changed in your system and in `secrets.env`, then `up`.

A restart closes the connections of what restarts; the old pods of a Deployment may fail to open new ones until they are
replaced, a few seconds.

## Backups

A provider that says how (`backup` and `restore` in its manifest, as the examples `postgres` and `seaweedfs` do) lets you save what each
of its consumers stores, and put it back. The platform must be running.

```bash
npx plugbricks backup                                  # every consumer's data
npx plugbricks backup orders-api                       # one brick's
npx plugbricks restore orders-api .backups/demo-2026-12-06T10-20-30Z
```

- A backup is a dated folder in `.backups/`: one file per consumer and capability, written by the provider's own tool
  (`pg_dump` for PostgreSQL; for a SeaweedFS bucket, a shell script that reads its objects over S3), and `backup.json`, which holds the sha256 of each one. `.backups/` is restricted to you, like
  `.secrets/`, and never committed: it holds the platform's data.
- Elsewhere: `--to <folder>`, or `"backup": { "folder": "/mnt/backups/demo" }` in `platform.json` or in an environment.
  Copy the folders to another machine yourself: a backup kept on the disk it saves is lost with it.
- `restore` checks every file against its sha256, **stops the brick's services**, has the provider put its data back (the
  example `postgres` replaces the database in one transaction), and starts them again, even when the restore fails. The
  provider must be the brick that made the backup.
- A **bucket** (`seaweedfs`) is saved object by object, as a stream, with the names, the bytes and the content type of each: not the metadata,
  tags, ACLs or versions. It is not a snapshot (stop the consumer for a consistent one), and `restore` makes the bucket what the backup
  holds: it deletes the objects that are not in it first.
- With `--runtime k8s` (and `--context`), the commands run in the provider's pod, and the brick is scaled to zero meanwhile.
- **Encrypted**: name the [age](https://age-encryption.org) public keys that may read them, usually in the environment that
  holds the real data. `plugbricks backup-key <file>` makes a key (as `age-keygen` does) and prints its public key:

  ```bash
  npx plugbricks backup-key ~/keys/demo-backups.key     # Public key: age1…
  ```

  ```json
  { "backup": { "folder": "/mnt/backups/demo", "recipients": ["age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"] } }
  ```

  Every file is then `….backup.age`, and its clear copy is removed at once. `restore` needs one of the private keys:
  `--identity <file>`, and decrypts into a temporary folder of yours before it stops anything, so a wrong key changes
  nothing. Nothing is installed for it: plugbricks writes and reads age's format itself, so the `age` program opens these
  files too, and `age-keygen` keys work here (not a key behind a passphrase, an SSH key or a plugin's). Keep the key apart
  from the backups: one lost with the other is no backup.
- **On a schedule**: plugbricks runs no daemon; the machine's own scheduler runs `backup`, with `--keep <n>` (or
  `"keep": 7` in `backup`) so that only the n newest backups of the same bricks stay. It deletes only folders it made for
  this platform, and never the one it has just written. A crontab line, every night at 02:30:

  ```bash
  30 2 * * * cd /srv/demo && npx plugbricks backup --env production --keep 7 >> /var/log/plugbricks-backup.log 2>&1
  ```

  A failed backup exits with 1 and keeps nothing: watch for it as for any job. On Kubernetes the same line runs on a machine
  that holds the context (`--runtime k8s --context …`).
- **To an object storage** (S3, MinIO, SeaweedFS, a cloud's), encrypted only: the bucket exists, plugbricks creates none.

  ```json
  {
    "backup": {
      "recipients": ["age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"],
      "objectStorage": { "endpoint": "https://s3.eu-west-1.amazonaws.com", "bucket": "acme-backups", "prefix": "demo/production", "region": "eu-west-1" }
    }
  }
  ```

  Its keys are two secrets, `PB_BACKUP_S3_ACCESS_KEY_ID` and `PB_BACKUP_S3_SECRET_ACCESS_KEY`, in `.secrets/secrets.env`
  (or, on Kubernetes, in the company's Secret that `kubernetes.secret` names). Give them only the rights to put, get, list and
  delete in that prefix. `backup` makes the backup in a temporary folder of yours, sends its files and then `backup.json`
  (a backup whose sending stopped has none, and is never taken for one), and keeps no copy here. `--keep` works in the
  bucket. `restore orders-api demo-2026-12-06T10-20-30Z` fetches a backup of the bucket by its name. `--to <folder>` still
  writes to a folder. Without `recipients` the bucket is refused; `http://` only for a server on this machine. Nothing to
  install: plugbricks speaks S3 itself, signing each request; the files are streamed, never held in memory.
- **On a schedule in the cluster** (Kubernetes only), with an object storage: `"schedule": "30 2 * * *"` in `backup` (five
  cron fields, in the cluster's time zone) renders a `CronJob` that `up` applies and takes away once the schedule is gone.

  ```json
  {
    "backup": {
      "recipients": ["age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"],
      "objectStorage": { "endpoint": "https://s3.eu-west-1.amazonaws.com", "bucket": "acme-backups", "prefix": "demo/production", "region": "eu-west-1" },
      "schedule": "30 2 * * *",
      "keep": 14
    }
  }
  ```

  Its pod dumps each consumer's data with its provider's command, in the provider's image, reaching the provider over the
  network (the provider's manifest says how: `backup.job`, which the example `postgres` has); then a Node container
  (`node:22-alpine`, pinned by digest) encrypts every file with age for the recipients, writes `backup.json` and sends
  everything to the bucket, and deletes the older backups beyond `keep`. It runs plugbricks' own programs, mounted from a
  ConfigMap: there is no image to build, nothing to download, no account of the cluster in the pod (it never execs into
  another), and a backup it makes is restored from a machine like any other: `restore orders-api <name> --identity <file>`.
  The bucket's keys come from the platform's Secret, so give them as above. One backup runs at a time, a failed one is not
  tried again (`kubectl get jobs` shows it, `kubectl logs job/<name> --all-containers` says why), and
  `kubectl create job --from=cronjob/backup backup-now` runs one now. With `kubernetes.networkPolicies` the backup pod may
  reach the providers it dumps; with `kubernetes.egress`, let it reach the bucket with a range of `kubernetes.egress.to`.
  An `http://` endpoint is taken for a Service of the cluster (`http://minio.storage.svc:9000`).
- A command that saves nothing it was told to is refused (an empty backup), but only putting a backup back proves it: try
  one now and then on a copy of the platform.

## Traces and metrics to your collector

The router starts with its telemetry off. To see what it and the services do, give the address of an OpenTelemetry collector that you
run, which forwards to OpenSearch or to whatever you use:

```json
{ "observability": { "otlp": { "endpoint": "http://otel-collector:4318" }, "samplingRate": 0.25 } }
```

- **The router** sends its traces and its metrics over OTLP/HTTP, to `/v1/traces` and `/v1/metrics` of that address; **every service**
  is given the variables of the OpenTelemetry SDKs (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, ...). A service whose code has
  no SDK ignores them; the example APIs have none.
- Each signal carries the platform's name (`service.namespace`) and, with `--env`, the environment (`deployment.environment.name`).
  `traces` and `metrics` can each be turned off, and `samplingRate` keeps a share of the traces.
- The address is one your containers reach: a service name on the platform's network, a host name, or `host.docker.internal`. Not
  `localhost`, which is the container itself. If you also set a proxy ([above](#behind-a-company-proxy)), add the collector to
  `network.proxy.noProxy` when it is inside your network.
- **The admin's audit log** goes to the same collector, as log records to `/v1/logs` ([the admin](./admin.md#for-a-team)); `"audit": false`
  keeps it in its file only.
- Nothing is sent without the field, and nothing goes anywhere but that address. `doctor` says where it goes. The logs of the containers
  stay the runtime's (`plugbricks logs`) unless you ask for them [below](#the-logs-on-docker-compose).

**On a laptop**, the brick `observability` runs the collector and OpenSearch with its dashboards, so that there is something to send to:

```bash
npx plugbricks add observability      # prints the line to add to platform.json
npx plugbricks up
```

Add `"observability": { "otlp": { "endpoint": "http://observability-collector:4318" } }` and run `up` again: the traces and the metrics
of the router are then in OpenSearch, and its dashboards are on `127.0.0.1:<webPort>` (`plugbricks status` says which). It needs about
1.5 GB of memory and runs OpenSearch with **its security plugin off**, one node, reached from the platform's network only: it is for
development and demonstrations. In production, give the address of your own collector.

### The logs, on Docker Compose

`"logs": true` in `observability` sends the logs of the router and of every service to the collector too, as
log records in OpenSearch (the brick's collector keeps them with the traces):

```json
{ "observability": { "otlp": { "endpoint": "http://observability-collector:4318" }, "logs": true } }
```

- It uses **Docker's `fluentd` logging driver**, which the Docker daemon runs from this machine: it dials the collector's `fluentforward`
  receiver itself, so the address is not `otlp.endpoint`. With the brick, the collector publishes that receiver on `127.0.0.1:24224` (the
  loopback only, nothing else of the brick is published). With a collector of your own, give its address:
  `"logs": { "address": "10.0.0.5:24224" }`, which the daemon of this machine reaches.
- Each line is a record whose body is the line, tagged `<platform>.<service>` (`fluent.tag`), with the container's name and `stdout` or
  `stderr`. The router's request lines carry the `trace_id` of the trace, so a log is found from its trace.
- `plugbricks logs` and `docker logs` keep working: Docker keeps its own copy of every line.
- Docker sends in the background (`fluentd-async`), so a container starts even when the collector is not up yet. **A line written
  before the collector listens is not in OpenSearch**, and is in `plugbricks logs`: start the collector first, or restart a service to
  see its start again.
- If port 24224 is taken, `up` says so and names `observability.logs`: give another receiver's address. The tasks that run once
  (provision, wait) keep the runtime's logs.
- **Kubernetes** gets nothing from this setting: a cluster already has an agent that takes the logs of its pods (a `filelog` receiver, Fluent
  Bit, the provider's own), and plugbricks does not ship another. `doctor` says so.

## A database that your company runs

The bricks `postgres`, `redis` or `seaweedfs` run a container, which suits a laptop. In production a company has its own managed
PostgreSQL, Redis or S3. Say that a brick is served elsewhere, in `platform.json` or, better, in an
environment, so that development keeps its container:

In `environments/production.json`:

```json
{ "bricks": { "postgres": { "external": true } } }
```

```bash
npx plugbricks secrets list --env production    # what you must give, by name
npx plugbricks up --runtime k8s --context my-cluster --env production
```

- With `external`, **nothing of that brick runs here and nothing is created on your server**: no container, no volume, no role,
  no database. Your DBA prepares them.
- Each brick that requires the capability receives the same variables as before (`DATABASE_URL`, for the database), but **you
  give each one whole**: `secrets list` names them, such as `PB_POSTGRES__ORDERS_API__DATABASE_URL`, and the value is the
  address your server expects (`postgres://orders:...@db.example.com:5432/orders`).
- Give them in `.secrets/secrets.env` (one `PB_NAME=value` line each, with no space, quote or `$`), or, on Kubernetes, in the
  Secret that you create ([above](#secrets-that-your-company-creates)). `generate` and `up` refuse to go on until they are there.
- Behind a proxy ([`network.proxy`](#behind-a-company-proxy)), add your server to `network.noProxy`
  (`db.corp.example.com`, or `.corp.example.com`): plugbricks cannot know its address, which is in a secret, and an HTTP
  client such as the one of an S3 library would otherwise send its calls to the proxy.
- A server on your own machine is `host.docker.internal` in the address (never `localhost`, which is the consumer's own
  container): on Docker Compose the consumers of an external brick are given that name, a Linux engine included.
- `doctor` reads the host and port of each address you gave in `.secrets/secrets.env` (never the user or the password). It
  reports an address on `localhost` and, on Docker Compose, tries to connect to each server from this machine, with
  `host.docker.internal` as the gateway of Docker's bridge. On Kubernetes it tries nothing, since the cluster's names are not
  your machine's, and it does not read the Secret your company creates. It leaves the brick's images out, and
  `status --runtime` shows the brick as served by a system of your own.
- A brick that serves a subgraph or web pages cannot be external, except one that provides `oidc` (below). Left for later:
  plugbricks creating the role and the database itself.

## An identity provider that your company runs

The `keycloak` brick runs a Keycloak for a laptop. In a company, the identity provider is already there (Keycloak, Entra ID, Okta, or any
OpenID Connect provider), and the tokens come from it. Keep the brick installed, say it is served elsewhere, and
say where its tokens come from (in an [environment](#one-platform-several-environments), so that development keeps its container):

```json
{
  "bricks": {
    "keycloak": {
      "external": {
        "oidc": {
          "issuer": "https://idp.corp.example/realms/corp",
          "jwksUrl": "https://idp.corp.example/realms/corp/protocol/openid-connect/certs",
          "audience": "plugbricks-router",
          "tokenUrl": "https://idp.corp.example/realms/corp/protocol/openid-connect/token"
        }
      }
    }
  }
}
```

- **These four are addresses and a name, not secrets**: the router reads them when its configuration is written. `issuer` is the `iss` of the
  tokens, written as the provider writes it (it is compared as it is: a trailing `/` counts). `jwksUrl` and `tokenUrl` are fetched from
  containers, so not `localhost` (`host.docker.internal` for a provider on your machine). `audience` is what the router requires in `aud`.
- **Each service that requires `oidc` is given the same variables as before** (`OIDC_ISSUER`, `OIDC_JWKS_URL`, `OIDC_AUDIENCE`,
  `OIDC_TOKEN_URL`), **plus its own client**, which you give: `plugbricks secrets list` names `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`
  of each (`PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_ID`...). The client id is whatever your provider calls it: the roles of the API are read
  under it.
- **Nothing is created in your provider**: no administrator account of yours passes through plugbricks. `generate` and `doctor` say what it
  must hold: for each service, a client, the roles its API asks of a token, the roles of the APIs it calls that its account must hold, and
  the scopes of the protected fields it reads. Create them with your own tools. With Keycloak, the brick's
  script `provision/create-client.sh` does it (it is what `up` runs for the brick); the test of this feature uses it that way.
- **The router waits for nothing of yours**: it fetches the keys when it starts and stops if it cannot, and the platform starts it
  again. `doctor` reads the keys and the provider's discovery document from this machine on Docker Compose and refuses an issuer that is
  not the one the provider says (every token would be refused); on Kubernetes it tries nothing.
- `plugbricks admin` signs in at that issuer when `--issuer` is not given. Behind a proxy, add the provider to `network.noProxy`.
- What the roles are made of is the provider's business: a token must carry the roles under `resource_access.<client id>.roles` (what Keycloak
  writes), and the scopes in `scope`. Entra ID and Okta write them elsewhere; map them to these claims in the provider (a claims mapping).

## Clients outside this machine: TLS and an entry point

By default the router is reachable from this machine only: `127.0.0.1` with Docker Compose, a `ClusterIP` Service on
Kubernetes. Each runtime opens it its own way, usually from an environment.

**Kubernetes: your Gateway.** In `environments/production.json`:

```json
{ "router": { "gateway": { "name": "edge", "namespace": "infra", "sectionName": "https", "hostname": "api.example.com" } } }
```

- `up` applies an `HTTPRoute` (`gateway.networking.k8s.io/v1`) that attaches the router to that Gateway, for that host name,
  and sends it **`/graphql` only**: its health endpoints stay inside the cluster. Clients call `https://api.example.com/graphql`.
- The Gateway is yours, and so is its certificate (cert-manager, or a Secret you give its listener). It must allow routes
  from the platform's namespace (`allowedRoutes` of its listener). A cluster needs a Gateway API implementation (its CRDs and
  a controller): without one `up` stops with `K8S_GATEWAY_API_NOT_INSTALLED`.
- `doctor` checks that the cluster serves the API, and whether the Gateway accepted the route, with its reason when it did not.
  Without `router.gateway`, `up` and `down` delete the route.

**Kubernetes without the Gateway API: an Ingress.** On a cluster whose entry point is an Ingress controller (Traefik,
ingress-nginx, a cloud's):

```json
{
  "router": {
    "ingress": {
      "hostname": "api.example.com",
      "className": "nginx",
      "tlsSecret": "api-example-com-tls",
      "annotations": { "cert-manager.io/cluster-issuer": "letsencrypt" }
    }
  }
}
```

- `resources.yaml` holds an `Ingress` (`networking.k8s.io/v1`) for that host name that sends **`/graphql` only** (an exact
  path) to the router's Service. Clients call `https://api.example.com/graphql`.
- `className` is the controller's IngressClass; without it, the cluster's default class. `tlsSecret` is a Secret of the
  platform's namespace that holds the certificate (`kubernetes.io/tls`, yours or cert-manager's); without it, the
  controller's own certificate, or a load balancer in front that holds it. `annotations` go on the Ingress as they are, for
  the controller or cert-manager.
- `doctor` checks that the cluster has that IngressClass (or a default one), and asks for the rights on `ingresses`. Without
  `router.ingress`, `up` deletes the Ingress. `router.gateway` and `router.ingress` are one or the other
  (`ROUTER_GATEWAY_AND_INGRESS`).

**Docker Compose: the router serves TLS itself.** In `environments/server.json`:

```json
{
  "router": {
    "address": "0.0.0.0",
    "tls": { "certificate": ".secrets/tls/router.crt", "key": ".secrets/tls/router.key" }
  }
}
```

- With `tls` the router speaks HTTPS only, with that certificate (and its chain) and its unencrypted key, two PEM files of the
  project; a plain HTTP request is refused. The key is read in place, never copied into `.generated/`. A renewed certificate
  restarts the router at the next `up`.
- On Linux the router runs as the **owner of the key** (never root), so keep the file yours and private: `chmod 600`.
  `doctor` says when it is readable by others, and when the certificate expires within 30 days. With a rootless Docker
  engine, the owner seen in the container differs: make the key readable by the router's user instead.
- `address` publishes it beyond this machine (`0.0.0.0`, or one address of the machine). **Any address other than a loopback
  one is refused without `tls`**: GraphQL never goes in clear over a network.
- `export` refuses `tls`: the key stays on this machine. Export with an environment without it.

**Both: pages served elsewhere.** A browser page on another origin may call the router only when that origin is listed:
`"allowedOrigins": ["https://app.example.com"]` (https, or http on this machine). The host name of the Gateway or the Ingress
is allowed by itself.

`router.tls` and `router.address` are Compose's, `router.gateway` and `router.ingress` are Kubernetes': each runtime refuses the other's
(`ROUTER_COMPOSE_ONLY`, `ROUTER_GATEWAY_KUBERNETES_ONLY`), so give each its own environment. Inside the platform, services
still talk in plain text: mutual TLS between them is a service mesh's job.

## One platform, several environments

The same platform runs on a laptop, in a test cluster and in production, with other ports, registries, namespaces or proxies
. `environments/<name>.json` is an overlay of `platform.json`: only what differs.

```json
{
  "router": { "port": 4500 },
  "kubernetes": { "namespace": "shop-staging" },
  "images": { "mirror": { "docker.io": "harbor.example.com/dockerhub" } },
  "bricks": { "mail": { "enabled": false } }
}
```

```bash
npx plugbricks up --runtime k8s --context my-cluster --env staging     # or PLUGBRICKS_ENV=staging
npx plugbricks status --env staging                                     # says which environment it reads
```

- An overlay may hold `router` (its port, image and [access](#clients-outside-this-machine-tls-and-an-entry-point)), `registries`, `images`, `kubernetes`, `network`, and the `enabled`, `webPort`, `external` and [`kubernetes`](#sizes-for-production) of a brick that
  is installed. Objects are merged field by field; a list or a value is replaced. It may not rename the platform or add a
  brick: the bricks and the lock are the same everywhere, so what you test in staging is what runs in production.
- `--env` applies to `generate`, `up`, `down`, `status`, `doctor`, `logs`, `exec` and `export`. The commands that change
  `platform.json` (`add`, `remove`, `enable`, `disable`, `create`) refuse it and ignore `PLUGBRICKS_ENV`: an overlay is never
  written into `platform.json`.
- `.generated/` and `.secrets/` belong to the project, not to an environment: rendering two environments in turn leaves the
  files of the last one.

## Checking the images before they run

Who built this image? `images.trust` says who must have signed which one, and `plugbricks verify` checks it with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/), which you install
:

```json
{
  "images": {
    "trust": {
      "rules": [
        {
          "images": "ghcr.io/acme/*",
          "identity": "https://github.com/acme/app/.github/workflows/images.yml@refs/heads/main",
          "issuer": "https://token.actions.githubusercontent.com"
        },
        { "images": "registry.corp/db", "key": "keys/cosign.pub" }
      ]
    }
  }
}
```

```bash
npx plugbricks verify            # each image: verified, FAILED, or unlisted (no rule names it)
npx plugbricks doctor            # the same check, among the others
```

- A rule names an image **without its tag**, exactly or as a prefix ending with `*`; it says who signed it with a keyless identity and its issuer, or a public key of the project. The first rule
  that names an image applies. An image no rule names is `unlisted`: most upstream images (PostgreSQL, Redis, Keycloak) are not signed, so nothing is asked of them.
- **`up` warns** of an image that a rule names and that does not verify, and starts. **`"required": true`** makes `up` refuse, before anything starts, any image that is not verified, the unlisted ones
  included: use it in an environment (`environments/production.json`) where you have signed what you run.
- **A closed network:** keep the Sigstore trust root in the project (`cosign initialize` writes `trusted_root.json` under `~/.sigstore/root/`; copy it and set `"trustedRoot": "certs/trusted_root.json"`). A
  keyless signature is then checked without reaching Sigstore: only the registry must answer. Renew the file when Sigstore rotates its root.
- **Attestations.** An image built with BuildKit's `--sbom` and `--provenance` carries an SBOM and a provenance in its index, which the signature covers. A rule can require them:
  `"attestations": { "sbom": true, "provenance": { "source": "https://github.com/acme/app" } }` asks for an SBOM (SPDX or CycloneDX) for every image of the index, and for a SLSA v1 provenance that is about
  that image and says the build came from that repository (a `.git` ending is ignored). `"provenance": true` asks for the provenance only. plugbricks reads them in the registry, with the credentials and the
  authorities it uses for it, **at the digest the signature was verified for**, and only when the signature verifies; an image that is not an index (built without them, or copied by a mirror without them) fails.
  What this says is what the signer wrote: a workflow that signs what it built and records its repository, not a proof by a builder you trust on its own.
- The check is of the tag as the registry gives it now. For more, put a digest in the manifest (`image@sha256:...`). With a mirror the images are the mirrored ones: the mirror must
  serve the signatures.
- **Bricks of a registry** ([how to add them](./project.md#bricks-from-a-registry-a-company-s-catalogue)) are checked by the same rules: a rule names the repository (`harbor.example.com/bricks/*`), and the artifact is
  checked by the digest pulled, when `add` or `upgrade` pulls it (refused before it is installed with `required`, a warning otherwise) and by `verify`. The platform team signs what it pushed:
  `cosign sign harbor.example.com/bricks/postgres@sha256:…`, the digest `brick push` prints. A brick of a folder has no artifact, and nothing is asked of it.

### The images of the examples

The images that this repository publishes (`ghcr.io/rudney5000/plugbricks/...`, the ones the example bricks run) are signed by its images workflow, with no key: the signer is the workflow itself, on `main`, as
GitHub vouches for it. Each also carries its SBOM (SPDX) and its build provenance (SLSA), in the registry, next to the image. To check them before they run:

```json
{
  "images": {
    "trust": {
      "rules": [
        {
          "images": "ghcr.io/rudney5000/plugbricks/*",
          "identity": "https://github.com/rudney5000/plugbricks/.github/workflows/images.yml@refs/heads/main",
          "issuer": "https://token.actions.githubusercontent.com"
        }
      ]
    }
  }
}
```

By hand, the same: `cosign verify --certificate-identity https://github.com/rudney5000/plugbricks/.github/workflows/images.yml@refs/heads/main --certificate-oidc-issuer https://token.actions.githubusercontent.com ghcr.io/rudney5000/plugbricks/orders-api:0.1.1`.
The SBOM and the provenance of an image published from now on: `docker buildx imagetools inspect <image> --format '{{ json .SBOM }}'` (and `.Provenance`). They are part of the image index that the signature covers.
The versions published before signing existed (0.1.1) are signed, and have no SBOM or provenance: what was built then cannot be told after the fact, and a rule that requires `attestations` of them fails; the next versions have them, and
`"attestations": { "sbom": true, "provenance": { "source": "https://github.com/rudney5000/plugbricks" } }` in the rule above checks them.

## A new version of a brick

Edit the brick in `bricks/<name>/` (raise its `version`), then:

```bash
npx plugbricks upgrade orders-api --dry-run     # what it would change, nothing written
npx plugbricks upgrade orders-api
npx plugbricks up
```

`upgrade` replaces the installed brick by the new version, where `add` would refuse it. The brick's volumes, its
secrets and the port of its pages stay: they are named after it. It refuses a version that is not newer, a capability that another brick
requires and that the new version no longer provides, a volume the new version drops or renames (its data would be left behind: `remove`
keeps the volume and `add` puts it back), and a change that **breaks the clients of the router** (a field removed, an argument made required),
which `--allow-breaking` accepts when the break is meant. It changes the project's files and nothing runs: `up` applies it.

## Checking a pull request

What does this change do to the clients of your router? `plugbricks check` answers without starting anything, and
a CI can fail the pull request on it:

```bash
git worktree add ../base origin/main                  # the base branch, in a folder of its own
npx plugbricks check --base ../base
```

```yaml
# .github/workflows/check.yml, in your project
- uses: actions/checkout@v7
  with: { path: head }
- uses: actions/checkout@v7
  with: { ref: "${{ github.base_ref }}", path: base }
- run: npx plugbricks check --base ../base
  working-directory: head
```

- It reads the project (`platform.json` and the lock agree), checks that every installed brick is as the lock says and that the subgraphs
  compose, that the plan builds on Docker Compose and on Kubernetes, that each environment (`environments/<name>.json`) can be used,
  and what `doctor` can tell from the files alone. Nothing is started, written or asked of Docker, a cluster or the network.
- With `--base` it also compares **the schema your clients see**, composed from the installed bricks of both folders: a field removed or
  an argument made required is a **problem**, an enum value added a warning, a field added nothing. Pass `--allow-breaking` when the break is
  meant. `plugbricks schema diff --base ../base` prints the changes one by one (`--json` for a program).
- `check --json` gives a report a program can read, one entry per check.

## Leaving: `export`

```bash
npx plugbricks export ./deploy                      # the Compose file, to run with plain docker compose
npx plugbricks export ./deploy-k8s --runtime k8s    # or the Kubernetes manifests, for kubectl apply
```

The folder holds what `up` runs, with a `README.md` that gives the commands and lists the images. No secret value is
written unless you add `--with-secrets`. The folder must not exist yet, and plugbricks never reads it again.

## What really runs: `status --runtime`

`plugbricks status` shows the declared state: the installed bricks, the composition, the router. `plugbricks status --runtime <compose|k8s>` also asks the runtime what it really runs, and puts the two side by side. It only reads: one `docker compose ps --all --format json` and one `docker inspect` restricted to the restart counts, or one `kubectl get deployments,pods,services --output json`. It never execs into a container, never reads logs, Secrets or environment variables, and never sends a request to a service: the health it reports is the runtime's own. Every call has a 15 s timeout (kubectl also gets `--request-timeout=10s`).

```bash
npx plugbricks status --runtime compose            # a table
npx plugbricks status --runtime compose --json     # the versioned JSON report
npx plugbricks status --runtime k8s --context my-cluster [--kubeconfig file] [--json]
```

There is no runtime field in `platform.json`: name the runtime, as for `up` and `down`. Kubernetes needs the same explicit `--context` (and optional `--kubeconfig`) as `up`, with the same refusals (`K8S_CONTEXT_REQUIRED`, `K8S_CONTEXT_REFUSED`, `K8S_KUBECONFIG_NOT_FOUND`).

For each installed brick and each of its services, and for the router: `enabled` (installed and not disabled in `platform.json`, see [disabling a brick](./project.md)), `deployed` (the runtime has a container or a Deployment for it), `state`, a short `reason`, the restart count and the container or pod names. A difference between the two is flagged: `mismatch` is `not-deployed` (enabled, nothing running) or `not-declared` (running under the platform's name, not in `platform.json`, listed under `undeclared`). The router also gives its published address (Compose: `127.0.0.1:<port>`; Kubernetes: `<cluster IP>:<port>` of its Service), the digest of the image the runtime reports, and the state of each subgraph service it calls.

| `state`        | Meaning                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `healthy`      | Running, and its health check (Compose healthcheck, Kubernetes readiness probe) passes.                    |
| `starting`     | Not ready yet: health check not passed yet, init containers running, rollout in progress.                  |
| `unhealthy`    | Running but failing: failing health check, restart loop, CrashLoopBackOff, image pull error, unschedulable. |
| `stopped`      | Exited (with its exit code), created but never started, or scaled to 0.                                    |
| `not deployed` | The runtime has nothing for it.                                                                             |
| `unknown`      | Running with no health check to tell (the router on Compose: its image has no shell), or a state plugbricks does not know. Never counted as a problem. |

Exit codes of `status --runtime`: **0** every enabled service and the router are `healthy` or `unknown`; **1** the declared state is inconsistent (the same problems as `status`) or the cluster is refused; **2** usage error; **3** an enabled service or the router is `starting`, `unhealthy`, `stopped` or `not deployed`; **4** the runtime cannot be read (`RUNTIME_UNAVAILABLE`: not installed, not answering, or slower than the timeout). Something running but not declared is reported and does not change the exit code.

`--json` prints one document, `"version": 1`, described by [`packages/plugbricks/schemas/status-runtime.schema.json`](../../packages/plugbricks/schemas/status-runtime.schema.json). Key names are stable within a version; no field holds a time, so two reads of the same runtime state give the same bytes. Shortened example (Compose, the shipping service stopped):

```json
{
  "version": 1,
  "platform": "demo",
  "runtime": "compose",
  "context": null,
  "state": "degraded",
  "bricks": [
    {
      "name": "shipping",
      "enabled": true,
      "tags": ["api", "graphql"],
      "services": [
        {
          "name": "shipping-api-app",
          "service": "app",
          "enabled": true,
          "deployed": true,
          "state": "stopped",
          "reason": "exited with code 0",
          "restarts": 0,
          "instances": ["demo-shipping-app-1"],
          "subgraph": true,
          "mismatch": null
        }
      ]
    }
  ],
  "router": {
    "name": "router",
    "enabled": true,
    "deployed": true,
    "state": "unknown",
    "reason": "running; no health check",
    "restarts": 0,
    "instances": ["demo-router-1"],
    "mismatch": null,
    "address": "127.0.0.1:4000",
    "image": "ghcr.io/wundergraph/cosmo/router:0.372.0@sha256:bfe6d89a…0205",
    "digest": "sha256:bfe6d89a…0205",
    "subgraphs": [
      { "brick": "orders", "name": "orders-api-app", "state": "healthy" },
      { "brick": "shipping", "name": "shipping-api-app", "state": "stopped" }
    ]
  },
  "undeclared": [],
  "problems": []
}
```

## In a terminal

In a terminal, `plugbricks admin`, `dev`, `logs --follow` and the help start with the name of plugbricks in big letters and its
version, and the level of a line is in colour: `error` in red, `warning` in yellow, the commands that plugbricks runs (`$ docker
compose …`) in cyan. Only the colours change, never the words, so a script that reads `error CODE` reads the same text.

![plugbricks in a terminal: plugbricks admin --dev starts with the name in big letters and the version, then the address of the admin; plugbricks remove postgres is refused, its error in red](../screenshots/terminal.png)

A pipe, a file, a CI and `--json` get plain text, with no banner and no colour. `NO_COLOR=1` turns both off in a terminal too,
and `PLUGBRICKS_NO_BANNER=1` the banner alone.

The picture is taken with `node scripts/terminal-screenshot.mjs docs/screenshots/terminal-session.txt docs/screenshots/terminal.png`,
from a session captured with `script -qc "plugbricks admin --dev" /dev/null`.
