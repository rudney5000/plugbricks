# A project and its bricks

## Add, remove, disable

```bash
npx plugbricks add postgres              # a brick of bricks/, by name
npx plugbricks add ./my-brick            # or any brick folder, by path
npx plugbricks add oci://harbor.example.com/bricks/postgres:1.2.0   # or a brick of a registry
npx plugbricks status                    # add --json for machine-readable output
npx plugbricks disable shipping-api      # installed but no longer deployed
npx plugbricks enable shipping-api       # deploy it again
npx plugbricks remove orders-api
```

A name (`postgres`) adds the brick of the project's `bricks/` folder; a new project has `postgres`, `mariadb`, `rabbitmq`, `nats`,
`redis`, `seaweedfs` and `mailpit` there, the bricks whose images are public. Without such a brick, a name still adds the folder of that name
where you typed the command; when both exist, `add` refuses and asks for a path (`./postgres` or `bricks/postgres`).
Anything with a `/` is a path.

`add` also proposes what the brick needs from `bricks/`: the providers of what it requires and the bricks it declares
in `dependencies`, and what those need in turn (`add orders-web` proposes `postgres` and `orders-api`). In a terminal it
asks; `--yes` adds them without asking; in a CI or a script without `--yes` it refuses a brick that cannot work without
them, and says what it would add and the command to run again. When several bricks of `bricks/` provide the same
capability, it asks which one, and `--yes` refuses.

A brick can be **disabled without being removed**: `plugbricks disable <name>` writes `enabled: false` in `platform.json`; its services stop (the next `up` removes them), while its volumes and secrets stay. `enable` brings it back, and the federated schema is recomposed either way. `status` marks it `disabled`, and `status --runtime` reports it `stopped` with `enabled: false`, without making the platform degraded.

A brick may also declare `tags` (`api`, `graphql`, `database`, `queue`, …) in its `plugin.json`; they are kept in `platform.lock` and shown in the JSON reports, for filtering in the admin.

## Bricks from a registry: a company's catalogue

A platform team publishes its validated bricks once, with versions, to the OCI registry the company already runs (Harbor,
GitLab, GitHub, Artifactory, the CNCF registry), and every team adds them by name (D62):

```bash
# The platform team: the brick of ./postgres, tagged with the version of its plugin.json
npx plugbricks brick push ./postgres oci://harbor.example.com/bricks/postgres
# A team: by its reference, or by its name from the catalogues of platform.json
npx plugbricks add oci://harbor.example.com/bricks/postgres:1.2.0
npx plugbricks add postgres
npx plugbricks add postgres@1.2.0
```

```json
{ "catalogues": ["oci://harbor.example.com/bricks"] }
```

- **What is pushed.** An OCI artifact of type `application/vnd.plugbricks.brick.v1`: an empty config and one layer,
  the brick's folder as a `tar.gz` of the standard layer type. It holds the files `add` copies, with the line endings it
  writes, and nothing of the machine (no owner, no time): the same brick pushed twice gives the same digest. The tag is
  the brick's `version`, and the last segment of the path its `name`; `brick push` refuses anything else, because a
  catalogue finds a brick by name and version.
- **What is recorded.** `add` writes the reference with the digest it pulled, in `platform.lock` and `platform.json`
  (`oci://harbor.example.com/bricks/postgres:1.2.0@sha256:…`): the brick installed is the one that was checked, and
  `add` with a digest gets those bytes or nothing. The copy in `.platform/bricks/` and its integrity hash are the same as
  for a folder, so `generate`, `up`, `status` and `check` work as before, offline.
- **The catalogues.** A name is looked for in `bricks/` and here first, as before and without the network; only when
  neither holds it is it looked for under each catalogue, at `<catalogue>/<name>`. The highest version that is not a
  pre-release is taken, or the one of `<name>@<version>`. A name that two catalogues hold is refused
  (`CATALOGUE_AMBIGUOUS`): add it by its reference. What a brick needs is still proposed from `bricks/` only.
- **The credentials.** Those of `registries` for the registry's host (D51, `.secrets/registries/<secret>.env`), or the
  machine's `docker login`: its `config.json`, or the credential helper it names. The registry's token is asked for as
  Harbor, GitLab and Docker Hub expect it. `https` everywhere, `http` on this machine only (a registry for tests).
- **Signatures.** The rules of `images.trust` ([running](./running.md#checking-the-images-before-they-run)) apply
  to the bricks of registries: the one that names the repository says who must have signed the artifact, which `add`
  and `upgrade` check by the digest they pulled, before installing it, and `verify` again. Sign it after `brick push`
  with `cosign sign <registry>/<path>/<name>@<digest>`.
- **`upgrade`.** For a brick added from a registry, `plugbricks upgrade postgres` takes the highest version of its
  repository above the installed one (never a pre-release unasked), and `plugbricks upgrade postgres 1.3.0` that
  version; a reference works too (`upgrade postgres oci://harbor.example.com/bricks/postgres:1.3.0`). The checks of
  `upgrade` apply as for a folder: breaking schema changes, a capability or a volume dropped, `--dry-run`.

Not verified: that GitLab's registry takes the artifact (it refuses media types it does not know, and takes this form
for attestations since 18.6, according to a third party), and how Harbor shows it. CI pushes to and pulls from the CNCF
registry with a password.

## The files of a project

`plugbricks` keeps these in a project:

- `platform.json` — what you want: installed bricks and where each came from, and `router.port` (default 4000, 1024 to 65535): the port the router is published on, on `127.0.0.1` unless `router.address` says otherwise, with Docker Compose, and the port of its ClusterIP Service on Kubernetes. `router.tls`, `router.address`, `router.gateway`, `router.ingress` and `router.allowedOrigins` open it to clients ([running](./running.md#clients-outside-this-machine-tls-and-an-entry-point)).
- `platform.lock` — what was resolved: versions, an integrity hash per brick, which brick provides each capability, wait settings with their defaults made explicit, the volumes kept after a removal (`retainedVolumes`) and the volumes marked for deletion (`pendingDeletion`). A driver deletes only the volumes in `pendingDeletion`, and only with `up --prune-volumes` (milestone 3); see the [decisions](../decisions.md). Deterministic: the same `add` twice leaves identical files.
- `.platform/bricks/<name>/` — a copy of each installed brick; `status` reports a copy that was edited.
- `.generated/<runtime>/` — what `generate` (and `up`) writes from the lock and the copies: `compose/compose.yaml`, or `k8s/namespace.yaml` and `k8s/resources.yaml`, and `router-config.json` beside them when an installed brick serves a subgraph. Never edited, never committed (the folder ignores itself).
- `.secrets/` — generated passwords (`secrets.env`, and `k8s-secret.yaml` for Kubernetes). Restricted to your user and checked before every write; never committed. Removing a brick keeps its secrets.

## Refusals

Every refusal prints `error <CODE>: <message>` with a stable code from [`messages.ts`](../../packages/plugbricks/src/messages.ts). Exit codes: 0 success, 1 refused or inconsistent, 2 usage error.

Commands that change the platform (`add`, `remove`, `enable`, `disable`, `generate`, `up`, `down`) run **one at a time**: each holds `.platform/lock` while it runs, and another one meanwhile is refused with `PLATFORM_BUSY`, whether it comes from a terminal or from the admin. A lock left by a process that died is taken over.
