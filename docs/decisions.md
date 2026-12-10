# Design decisions

Decisions taken before they are implemented, with the evidence behind them.
Each entry says which milestone implements it. Status: **accepted** = agreed, not built yet;
**implemented** = built and tested; **superseded** = replaced by a later decision, kept for its evidence.

---

## D1. plugbricks ships its own pinned Score provisioners

- **Status:** superseded by D5 (milestone 3): the drivers do not use Score at all. The concern
  behind D1 (no floating image tag reaches the runtime) holds, and D5 meets it without Score.
- **Context:** experiment D showed that the built-in score-k8s `postgres` provisioner runs
  `mirror.gcr.io/postgres:17-alpine`, a floating tag. Our manifests forbid floating tags
  (`IMAGE_FLOATING_TAG`), so a brick delivered by Score would bypass that rule.
- **Decision:** the drivers **generate** the Score provisioners from the manifests of the
  installed bricks (`provides`, `ready`, `provision`, `inject`), into
  `.generated/k8s/provisioners.yaml` and `.generated/compose/provisioners.yaml`. Nothing is
  written by hand. The Score projects are initialised with
  `init --no-default-provisioners --provisioners <generated file>`, so a built-in
  provisioner can never be picked by accident.
- **Consequences:** a test checks that every image in the generated provisioner files
  passes `checkImagePin`. A Score resource type that no installed brick provides fails at
  `generate` time instead of silently using a built-in.

### Evidence: `--no-default-provisioners` in the pinned versions

Checked on 2026-11-16. Every archive was verified against the release `checksums.txt`
before extraction (linux/amd64).

| Tool          | Version | sha256 of the archive                                              | Flag in `init --help` | Behaviour                               |
| ------------- | ------- | ------------------------------------------------------------------ | --------------------- | --------------------------------------- |
| score-k8s     | 0.23.0  | `36a99aea22b5f87a5e6545854086b6dcb2f8d3cafc7f52e02d4b52ae6d62d944` | yes                   | no provisioner loaded, `generate` fails |
| score-k8s     | 0.22.0  | `d32f190d6278943d85cfecfacdee31146ff56b5fa148d6fe2850da1fa237d2f0` | yes                   | same                                    |
| score-compose | 0.50.0  | `7257a7eed0079f92382668ff3ea4abc3158d93bce4b5b2f40b1476d84d313564` | yes                   | same                                    |
| score-compose | 0.49.0  | `4d69d33049c5042e47e432d28f1021aee068c75ab766341e2689cb9b85646c6d` | yes                   | same                                    |

The help text says only "Disable generation of the default provisioners file", so the
behaviour was checked as well, offline, for each version:

1. `init --no-default-provisioners --no-sample`: exit 0, `.score-k8s/` (or `.score-compose/`)
   holds only `state.yaml` (plus `mounts/` for score-compose), no `zz-default.provisioners.yaml`.
2. `provisioners list`: 0 rows. No provisioner is compiled into the binary.
3. `generate` of a workload with a `postgres` resource fails, exit 1:
   - score-k8s: `resource 'postgres.default#client.db' is not supported by any provisioner`
   - score-compose: `failed to provision: resource 'postgres.default#client.db' is not supported by any provisioner`

Proposed pins for milestone 3: **score-k8s 0.23.0** (validated end to end in experiment D)
and **score-compose 0.50.0** (released the same day). score-k8s 0.22.0 and 0.23.0 generated
identical manifests for the experiment D scenario; score-compose has not been run end to
end yet.

---

## D2. The wait patch depends on one score-k8s annotation only, guarded by a contract test

- **Status:** superseded by D5 (milestone 3): without score-k8s there is no annotation to depend
  on and no patch; the wait init container is written by the Kubernetes driver itself.
- **Context:** the experiment D patch template finds the consumer Deployment through
  `k8s.score.dev/workload-name` (set by score-k8s itself on the Deployment) and the
  provider Service through `k8s.score.dev/source-workload` (set by the built-in
  provisioner template). If score-k8s renames either, the patch silently stops matching:
  no initContainer, and the consumer fails at start exactly as without the patch.
- **Decision:**
  - Because of D1 the provider manifests come from **our** provisioners, so the
    provider-side link uses our own key: `plugbricks/consumer: <workload name>`. It has no
    domain prefix because we do not own a domain. `plugbricks` is a valid annotation
    prefix (a single DNS label); this was not checked against a cluster yet.
  - The only remaining score-k8s dependency is `k8s.score.dev/workload-name` on the
    Deployment.
  - A contract test, `test/contract/score-k8s.test.ts`, runs the pinned score-k8s binary
    (version and sha256 in a single `tools.json`) with `generate` on a fixture workload
    that consumes `database`. No cluster is needed. It asserts:
    1. the Deployment carries `k8s.score.dev/workload-name` with the workload name;
    2. the wait patch adds exactly one initContainer, targeting the provider Service.
  - Locally the test is skipped when the binary is absent. When `CI` is set and the binary
    is missing, the test **fails**, so it can never pass silently.
- **Consequences:** bumping score-k8s in `tools.json` reruns the contract test before
  anything else uses the new version.

---

## D3. A volume is deleted only when it is listed, and only with --prune-volumes

- **Status:** implemented. Lock side in milestone 2; driver side in milestone 3
  (`up --prune-volumes`, `confirmPruned`).
- **Context:** the first version of `remove` dropped volumes with `retention: delete` from
  the lock and relied on the driver to delete "whatever is no longer in the lock". Deleting
  by absence is unsafe: a hand-edited lock, a lock from another branch, a failed write or a
  volume created outside plugbricks would all look like "absent", and the data would be gone.
- **Decision:**
  - `platform.lock` has two explicit lists, both required by its schema:
    - `retainedVolumes`: volumes of removed bricks with `retention: retain`. Never deleted.
    - `pendingDeletion`: volumes of removed bricks with `retention: delete`.
  - `plugbricks remove` writes these lists. Adding the brick back removes its entries from both:
    a retained volume is re-attached, a pending deletion is cancelled.
  - A driver deletes **only** the volumes in `pendingDeletion`, and **only** when run with an
    explicit flag: `plugbricks up --prune-volumes`. Compose: `docker volume rm <platform>_<volume>`
    (a volume already gone counts as deleted); Kubernetes: `kubectl delete persistentvolumeclaim`.
    A failed deletion is reported as `VOLUME_PRUNE_FAILED` and the entry stays pending. Without the flag, nothing is
    deleted and the pending list stays as it is. After a successful deletion the driver removes
    the entry from `pendingDeletion`.
  - A volume that is in neither list is **never** deleted, whatever the runtime contains.
  - The drivers get the list from `volumesToPrune(lock)` (in `src/platform.ts`), never by
    comparing the runtime with the lock.
  - `plugbricks` refuses a lock where the two lists contradict each other or the installed
    bricks (`LOCK_INCONSISTENT`): a volume both retained and pending deletion, or a volume of
    an installed brick in either list. Such a lock could make a driver delete live data.
- **Tests (scenarios in `test/fixtures/cli/`):** `remove-deletes-volume`,
  `remove-retains-volume`, `remove-then-add-reattaches`, `remove-then-add-cancels-deletion`,
  `volume-in-no-list-is-kept`, `installed-delete-volume-not-pruned`,
  `lock-inconsistent-pending-installed`, `lock-inconsistent-both-lists`. Each checks what
  `volumesToPrune` would return.

---

## D4. Linux, macOS and Windows behave the same

- **Status:** accepted, implemented before milestone 3. CI runs `npm ci`, `npm run typecheck` and
  `npm test` on `ubuntu-latest`, `macos-latest` and `windows-latest` with the exact Node version
  in `.node-version` (`.github/workflows/ci.yml`, actions pinned by commit SHA).
- **Line endings.** `.gitattributes` checks out every text file with LF on every OS (bricks,
  fixtures, the create template, shell scripts). Independently of git, brick integrity is
  computed after turning CRLF into LF in text files; binary files are hashed as is. A file is
  text only when, over its whole length, it is valid UTF-8 and has no control byte other than
  tab, LF, form feed and CR (`isText`). The git heuristic (no NUL in the first 8000 bytes) was
  not enough once the copy is normalized too: a certificate or compressed blob without a NUL
  byte would have lost its `0D 0A` byte pairs. `add` writes the copy in `.platform/bricks/`
  with the same normalization, so the installed copy is exactly what was hashed: a brick added
  from a CRLF checkout gets an LF copy (file modes kept), and its shell scripts run under
  `/bin/sh` in a Linux container. Hashing the normalized content without normalizing the copy
  would have hidden a CRLF script that then fails with `illegal option -^M`. CI also fails if any
  tracked file is checked out with CRLF. Generated projects get the same `.gitattributes`.
- **Paths.** Every path stored in `platform.json` and `platform.lock` uses `/`, computed with the
  running OS's path rules and joined with `path.posix.sep` (`portableRelative`, `brickSource`).
  `add` refuses with `BRICK_PATH_NOT_PORTABLE`, before writing anything, a brick whose folder is
  on another Windows drive than the platform (no relative path exists, and an absolute `D:/…`
  would mean nothing elsewhere), or whose folder name or one of whose file names contains a
  backslash (legal on Linux and macOS, a separator on Windows). The message names the brick and
  the exact folder, file or drive. `status` never stops because of one brick: such a problem in
  an installed brick is reported for that brick, any other error while reading it (`EACCES`,
  `ENOTDIR`, …) is reported as `BRICK_UNREADABLE`, and the other bricks are still checked. The
  scenario tests check the parsed path fields (`source`) of both files, not their raw text, since
  JSON escapes quotes with a backslash.
- **`.secrets/` permissions.**
  - Linux, macOS: `chmod 700`, then `stat` to confirm the mode is exactly 700.
  - Windows: POSIX modes do not exist (Node's `chmod` only toggles read-only), so
    `npm create plugbricks` runs one PowerShell script (`WINDOWS_ACL_SCRIPT` in
    `create-plugbricks/lib/create.js`, folder passed through an environment variable) that
    **replaces the whole DACL** with a new protected one holding a single entry: full control for
    the current user's SID. It reads the ACL back with
    `GetAccessRules(..., [SecurityIdentifier])` and prints it as JSON; the generator then checks
    that the DACL is protected, nothing is inherited, every allow entry is the user's SID, and
    the user has full control. Only SIDs are compared, never names.
  - Why not icacls: the first CI run on `windows-latest` showed that
    `icacls /inheritance:r /grant:r` leaves explicit entries in place (`BUILTIN\Administrators`
    kept access), and that `icacls /save` writes SDDL aliases instead of SIDs (the runner's user
    is the built-in Administrator account, written `LA`), so a SID comparison on that output
    reports the user as a foreign account. Earlier versions parsed the text output of `icacls`,
    which also depended on the console code page; neither applies any more.
  - Second CI run: the `Set-Acl` cmdlet failed on `windows-latest` ("the module could not be
    loaded"), so the folder kept its inherited ACL and the generator correctly reported it. The
    script now calls `[System.IO.Directory]::GetAccessControl` / `SetAccessControl` directly,
    which needs no module. A test forbids `Get-Acl` and `Set-Acl` in the script.
  - Members of Administrators can still take ownership of the folder and read it, as root can on
    Linux and macOS. The protection is against other ordinary accounts.
  - If any step fails, on any OS, the generator prints
    `warning SECRETS_NOT_RESTRICTED: …` with the reason and still creates the project (exit 0):
    the folder is empty at that point. Nothing fails silently.
  - `plugbricks generate` and `up` run the same check before writing any secret (milestone 3,
    `ensureSecretsDir` in `src/secrets.ts`): a missing `.secrets/` is created and restricted, an
    existing one is only checked (owner and mode 700 on Linux and macOS; on Windows the same ACL
    rules, read with `WINDOWS_ACL_CHECK_SCRIPT`, which changes nothing). Not restricted: refused
    with `SECRETS_NOT_RESTRICTED`, nothing written. The restriction code moved from
    `create-plugbricks` into `plugbricks`, which re-exports it.
- **Symbolic links.** Creating one needs Developer Mode or administrator rights on Windows. The
  scenario that checks that bricks with symlinks are refused declares `"needs": ["symlinks"]`;
  the runner probes once whether a symlink can be created and, if not, skips that scenario with
  the reason in its title. It never fails or passes silently. The test helpers link
  `node_modules` with a junction on Windows, which needs no privilege.
- **Running npm and tar in tests.** npm is always run as `node <npm-cli.js>`, never through a
  shell (on Windows `npm` is a `.cmd` file, which Node no longer spawns without a shell, and a
  shell would split paths that contain spaces). `npm-cli.js` comes from `npm_execpath` only when
  that really is `npm-cli.js` (under yarn it is `yarn.js`, under pnpm `pnpm.cjs`), otherwise from
  the npm bundled with the running Node, otherwise from the `npm` on PATH resolved to its
  `npm-cli.js` (distribution packages install it elsewhere, e.g. `/usr/share/nodejs/npm`; on
  Windows `npm.cmd` sits next to `node_modules/npm/bin/npm-cli.js`). `npm pack` tarballs are extracted in
  JavaScript (the `tar` found first on Windows runners may be GNU tar from Git, which reads
  `C:\…` as a remote host).
- **Tools.** `tools.json` pins k3d v5.9.0 and kubectl v1.37.2 for linux, darwin and windows on
  amd64 and arm64, each entry with its version and the sha256 from the official release checksum
  file (score-k8s and score-compose were removed with D5). k3d publishes no windows/arm64 build:
  that entry says so explicitly (`available: false` and a reason). The checksum files were
  fetched over HTTPS from the official release pages. On 2026-11-17 the linux-amd64 binaries of
  k3d and kubectl were downloaded and matched their sha256.
- **Docker installed as a snap** (Ubuntu) cannot see `/tmp`: a bind mount from there arrives
  empty in the container. The tests work under the package's `.test-work/`, inside the home
  folder.

---

## D5. The drivers render their files themselves; Score is not used

- **Status:** implemented (milestone 3), replaces D1 and D2.
- **Who decided:** the decision to drop Score was taken by Dedy (the project owner). The
  verification of the Kubernetes driver on a real cluster was postponed by Dedy, and is the end-to-end
  test `packages/plugbricks/test/e2e-k8s.test.ts` (CI job "kubernetes (k3d)"; added 2026-11-17, first green on pull request 4).
- **Context:** first run of score-compose 0.50.0 (2026-11-17). Only score-compose was looked at
  for this decision; **no reason below was checked with score-k8s**. The three reasons are not
  equally solid, and the evidence below was re-run on 2026-11-17 to say exactly what it shows.
  1. **`wait-for-resources` uses a floating tag. Confirmed.** `generate` adds a
     `wait-for-resources` service with image `alpine`, a floating tag that our manifests forbid
     (`IMAGE_FLOATING_TAG`), the same problem D1 was about.
  2. **The consumer only waits for the provision task to be started. Does not apply to the
     built-in provisioner.** The observation was made with a provisioner written by us, whose
     task the consumer depended on with `condition: service_started`. With score-compose's own
     postgres provisioner, the same test gives `service_healthy` on the database and
     `service_completed_successfully` on the init task (evidence below): the consumer cannot
     start before its database exists. This reason only holds if plugbricks supplies its own
     provisioners, which is what D1 planned and what is no longer the case.
  3. **Names do not match our convention. Confirmed.** A Score workload is one pod or one
     Compose service named `<workload>-<container>`, and provisioned resources get random names
     (`pg-e3W8IV`); our convention (one network name `<brick>-<service>` per service) does not
     map onto it.
     Together, the confirmed reasons (1, 3) can be patched with patch templates, but each driver
     would then depend on an external binary, its state file (`.score-compose/state.yaml`, with
     secrets in clear) and its version, and would no longer be a pure function plan → files. That
     trade-off, not a failure of Score, is the reason for the decision.
     **Kubernetes: the reasons are an extrapolation, the driver is now verified.** score-k8s 0.22.0
     and 0.23.0 were tested earlier on a k3d cluster, only for the init-container wait of D2, which
     worked. None of the three reasons above was verified with score-k8s, so dropping score-k8s
     still rests on the Compose observations and on the dependency argument. What changed on
     2026-11-17 is that plugbricks' own Kubernetes driver ran on a real cluster (see Consequences).
- **Evidence** (score-compose 0.50.0, `linux_amd64` archive sha256
  `7257a7eed0079f92382668ff3ea4abc3158d93bce4b5b2f40b1476d84d313564`, equal to the published
  checksums file; run offline with the built-in provisioners):

  ```
  $ cat score.yaml
  apiVersion: score.dev/v1b1
  metadata:
    name: client
  containers:
    main:
      image: postgres:17.11-alpine
      variables:
        PGHOST: ${resources.db.host}
  resources:
    db:
      type: postgres

  $ score-compose init --no-sample && score-compose generate score.yaml
  INFO: Provisioned 1 resources
  INFO: Converting workload 'client' to Docker compose

  $ grep -E "^\s+image:" compose.yaml
      image: postgres:17.11-alpine
      image: mirror.gcr.io/postgres:17-alpine
      image: mirror.gcr.io/postgres:17-alpine
      image: alpine

  $ grep -E "^  [a-z][^ ]*:$" compose.yaml
    client-main:
    pg-e3W8IV:
    pg-e3W8IV-init:
    wait-for-resources:
    pg-e3W8IV-data:

  $ awk '/^  wait-for-resources:/,/^volumes:/' compose.yaml
    wait-for-resources:
      command:
        - echo
      image: alpine
      depends_on:
        pg-e3W8IV:
          condition: service_healthy
          required: true
        pg-e3W8IV-init:
          condition: service_completed_successfully
          required: true
  ```

  - Reason 1: the last `image:` line, `alpine`, belongs to `wait-for-resources`, which no
    provisioner controls. The two `mirror.gcr.io/postgres:17-alpine` lines are the provisioner's
    own images, with a major-version tag that is also floating.
  - Reason 2: `wait-for-resources` depends on `service_healthy` and
    `service_completed_successfully`, and `client-main` depends on `wait-for-resources`
    completing. Not reproduced.
  - Reason 3: the services are `client-main` (workload `client` + container `main`) and
    `pg-e3W8IV` (random), not `<brick>-<service>`.

- **Decision:**
  - `src/plan.ts` builds a runtime-independent plan from `platform.lock` and the installed
    copies (integrity checked, manifests re-validated). `src/drivers/compose.ts` and
    `src/drivers/k8s.ts` are pure functions plan → files, tested by golden files
    (`test/fixtures/cli/generate-*`), with no Docker and no cluster.
  - Order of start, identical on both runtimes, for each consumer and required capability:
    provider started → **wait** (only with `wait: healthy`: the provider's `ready` command,
    from outside, every `ready.intervalSeconds`, at most `timeoutSeconds`) → **provision**
    (the provider's task, idempotent) → the consumer's services. Compose: one-shot services
    `<consumer>-wait-<cap>` and `<consumer>-provision-<cap>` chained with
    `service_completed_successfully`. Kubernetes: init containers `wait-<cap>` and
    `provision-<cap>` in each consumer pod; provision scripts come from a ConfigMap.
  - The wait script needs `/bin/sh`, `date` and `sleep` in the `ready` image (default: the
    provider's image).
  - Kubernetes runs the provision step in every pod of the consumer (one per service), so a
    consumer with two services provisions twice, possibly at the same moment. The task must be
    idempotent anyway; if two runs race on a create, one fails, its init container is restarted
    and the second attempt finds everything in place. Compose runs one shared task per consumer.
  - Provision scripts are mounted read-only and executable (`0555` on Kubernetes, the file's own
    mode through the Compose bind mount).
  - Nothing is published on the host until the router exists (milestone 4).
  - Runtime names must be unique and valid DNS labels (≤ 63 characters): services, tasks,
    volumes (including volumes kept after a removal, so a new brick never attaches another
    brick's data), secrets, ConfigMaps. `add` refuses a brick that would break this
    (`RUNTIME_NAME_CONFLICT`, `RUNTIME_NAME_INVALID`) before writing anything.
  - Kubernetes: `up` applies the namespace, the Secret, then the resources; deletes the
    Deployments, Services and ConfigMaps of removed bricks by label (never a
    PersistentVolumeClaim, never the Secret); then waits for each rollout. `down` deletes the
    same kinds for all bricks and keeps the data.
- **Consequences:** `tools.json` no longer pins score-k8s and score-compose; it keeps k3d and
  kubectl for a Kubernetes end-to-end test. The Compose driver is tested end to end against a
  real Docker engine (`test/e2e-compose.test.ts`, skipped with its reason where no Linux engine
  answers). The Kubernetes driver is tested by golden files and a fake `kubectl`, and **since
  2026-11-17 also on a real k3d cluster** (`test/e2e-k8s.test.ts`, CI job "kubernetes (k3d)").
  First green run, pull request 4 (workflow run 44053589871): `up` with postgres, orders and a
  volume brick (three pods `Running`), a GraphQL `createOrder`, `down` keeping both
  PersistentVolumeClaims, `remove` then `up --prune-volumes` deleting only the pending one, and
  `WAIT_TIMEOUT` after 304 s; the job took 6 min 13 s, of which the `WAIT_TIMEOUT` test is about
  five minutes (Kubernetes has no fast failure for a crash-looping init container, so `up` waits
  for the rollout deadline). **Changed on 2026-11-23:** that wait was 5 of the 16 minutes the job had
  grown to. `up` now waits for a service that waits on a capability in slices of 15 s
  (`ROLLOUT_SLICE_SECONDS`) and reads its wait init containers between them, so a wait that exited 124 is
  reported after the first slice or so, as Compose does; a `rollout status` failure that is not its own
  timeout is reported at once. The k3d scenario asserts `WAIT_TIMEOUT` in less than 120 s. Behaviour
  change: a wait that times out once and succeeds after Kubernetes restarts it used to let `up` succeed
  if it happened before the deadline; it is now reported, as on Compose, where a wait task that exits 124
  fails `up` too. The decision stands. That run shows the driver works; it does not
  compare it with score-k8s, so the Score reasons above stay as evidence, not as a measurement.
  Not yet tested on a cluster: killing the database pod and running `up` again (roadmap).
  - plugbricks now owns what Score provided: the YAML for Compose and Kubernetes objects
    (`src/yaml.ts`, `src/drivers/`), the start order, and the wait and provision steps.
- **Kubernetes safety** (added 2026-11-17): `up` and `down` with `--runtime k8s` never use the
  current kubectl context. They require `--context <name>` (and accept `--kubeconfig <file>`),
  and every kubectl command carries these flags. The contexts `platform` and `k3d-platform`
  (the name k3d gives to a cluster called `platform`) are refused unless `--allow-context`
  names the same context. Error codes: `K8S_CONTEXT_REQUIRED`, `K8S_CONTEXT_REFUSED`,
  `K8S_KUBECONFIG_NOT_FOUND`. `generate --runtime k8s` only writes files and needs no cluster.

---

## D6. Templates and secrets

- **Status:** implemented (milestone 3).
- **Templates** are checked when a brick is added (`TEMPLATE_UNKNOWN`), per field:

  | Field                                    | Allowed                                                    |
  | ---------------------------------------- | ---------------------------------------------------------- |
  | `services[].env`                         | `${secrets.<name>}`                                        |
  | `provides.<cap>.ready.exec`              | `${provider.host}`, `${provider.port}`                     |
  | `provides.<cap>.provision.command`       | `${provider.host}`, `${provider.port}`, `${consumer.name}` |
  | `provides.<cap>.provision.env`, `inject` | all four                                                   |

  Secrets never go on a command line, where every process can read them (`ps`). Any other
  `${...}` is refused, so a typo never reaches a container as literal text. A lone `$` is
  literal; the drivers double it, because Compose and Kubernetes both read `$$` as `$`.

- **Scope of a secret:** a secret name that the brick's own `services[].env` uses belongs to
  the brick (`PB_<BRICK>__<NAME>`, e.g. the postgres superuser password), even when `provision`
  or `inject` use it too. Any other secret used in `provision.env` or `inject` is generated
  **per consumer** (`PB_<PROVIDER>__<CONSUMER>__<NAME>`, e.g. each consumer's own database
  password). Two keys that would map to the same variable are refused.
- **Storage:** `.secrets/secrets.env` (`KEY=value`, mode 0600), 32 random letters and digits
  per secret (no escaping needed in a URL, an env file or YAML). Compose reads it with
  `--env-file`, and the Compose file refers to `${PB_X:?…}`, so a missing secret stops Compose
  instead of starting with an empty password. Kubernetes: `.secrets/k8s-secret.yaml` (a Secret
  holding only the secrets in use); containers read each secret into its own variable and
  refer to it as `$(PB_X)`. No secret value is ever written to `.generated/`.
- **Never deleted:** removing a brick keeps its secrets. A retained volume attached again still
  needs the password it was initialised with (PostgreSQL reads `POSTGRES_PASSWORD` only on its
  first start).

---

## D7. Code quality: formatting, linting, git hooks, CI checks, security scans

- **Status:** implemented (2026-11-17).
- **Context:** the code is read and changed by several people and several assistants. A stray
  character pasted at the start of `test/helpers/pack.ts` (`лimport ...`) went unnoticed until
  the type check failed. Checks that run on every commit and on every pull request catch that kind of
  slip when it is cheap to fix. The design is inspired by common practice; no file from another
  repository was copied.
- **Decision:**
  - **Prettier** (3.10.1, `.prettierrc.json`: 140 columns, double quotes, semicolons, trailing commas,
    LF) formats code, JSON and YAML. Markdown, GraphQL and the Dockerfile are not formatted.
    **ESLint** (9.39.5, flat config `eslint.config.mjs`, `@eslint/js` + `typescript-eslint` recommended
    rules, `eslint-config-prettier`) looks for bugs only; style is Prettier's job. The rules are not
    type-aware yet (faster, no project setup).
  - **Never formatted, never linted** (`.prettierignore` and `ignores` in `eslint.config.mjs`, the same
    list): `test/fixtures/**` (scenario bricks and golden files), `packages/plugbricks/examples/**`
    (their integrity hash is recorded in golden lock files), `packages/create-plugbricks/template/**`
    (copied as is), `dist/`, `node_modules/`, `.test-work/`, `coverage/`, `.generated/`, `.secrets/`,
    `.platform/`, `package-lock.json`. Formatting any of them would change a hash or a byte-for-byte
    comparison and break a test.
  - **Scripts** (root `package.json`): `format`, `format:check`, `lint`, `typecheck`, `test`,
    `test:unit` (everything except the Docker and Kubernetes end-to-end tests), `coverage`, `quality`
    (`format:check`, `lint`, `typecheck`, `test`, in this order), `hooks:install`.
  - **Git hooks** live in `.githooks/` (no husky). `npm run hooks:install` sets
    `core.hooksPath`; the dev container runs it after `npm ci`. There is deliberately no `prepare`
    script: it would run on every `npm ci`, including in CI and when the package is installed as a
    dependency, and would change a git setting without being asked.
    - `pre-commit` (fast, on the **staged content**, not the working tree): whitespace errors
      (`git diff --cached --check`); forbidden files (`.env` and `.env.*` and `*.env` except
      `.env.example`, `.env.sample`, `.env.template`; `.secrets/`, `.generated/`, `.test-work/`, `.kube/`;
      private keys and certificate bundles; kubeconfig files); secret patterns (private key blocks, AWS
      access keys and secret keys, GitHub tokens, GitLab tokens); a source file (`.ts`, `.js`, `.mjs`,
      `.json`, `.yml`...) that starts with a non-ASCII character or a byte order mark; Prettier and
      ESLint on each staged code file. It lists every problem, not only the first. The golden files under
      `test/fixtures/*/*/expected/.generated/` are the one allowed use of `.generated/`.
    - `pre-push`: `npm run typecheck` and `npm run test:unit`.
    - The rules are pure functions in `scripts/hooks/checks.mjs`, tested in
      `packages/plugbricks/test/hooks.test.ts`.
  - **CI** (`.github/workflows/ci.yml`, job `quality`, Linux only; the three-OS test matrix is
    unchanged): `npm run quality`, then `npm audit --omit=dev --audit-level=high`, then a coverage
    report written to the job summary (V8, **no threshold**). Actions are pinned by commit SHA.
  - **Security**: `.github/dependabot.yml` (npm at the root and in `apis/orders`, and GitHub Actions;
    weekly, grouped) and `.github/workflows/codeql.yml` (CodeQL for JavaScript and TypeScript on
    pushes to `main`, on pull requests and weekly; actions pinned by SHA).
- **Skipping a hook, in an emergency only:** `git commit --no-verify` or `git push --no-verify`.
  Do not make it a habit: the hooks are the only check that runs before the code leaves your
  machine, and a secret that is committed is public in the history even if a later commit removes
  it. CI runs the same formatting, lint, type and test checks, so a skipped hook only moves the
  failure to the pull request, but CI does **not** scan for secrets or forbidden files.
- **Not covered:**
  - **No container image scan.** plugbricks has no image of its own; the example API's image
    (`apis/orders/Dockerfile`) and the images named in bricks are not scanned, and are pinned by
    tag, not always by digest.
  - **No secret scanning of the history or in CI**: the hooks check only what is staged, and
    `--no-verify` skips them. Turn on GitHub secret scanning and push protection in the repository
    settings for that.
  - **Known advisories in development dependencies**: the test runner (vitest 2.1.9 and what it pulls
    in: vite, esbuild, tinypool) has open advisories; the fix is a major upgrade (vitest 5). The CI
    audit looks at production dependencies only, which have none.
  - ESLint is not type-aware (no `no-floating-promises` and similar rules).
  - Licenses of dependencies are not checked. CodeQL and Dependabot need the repository settings that
    allow them (code scanning, Dependabot updates); until they have run on GitHub, their behaviour is
    unverified.

---

## D8. The subgraphs are composed with @wundergraph/composition, before anything is written

- **Status:** implemented for the check (milestone 4, step 4b-1). The router and the second API
  come in the following steps.
- **Context:** bricks can serve a GraphQL subgraph and extend entities of other bricks
  (`subgraph` and `extends` in the manifest). Two bricks that disagree on a type must be refused
  when the second one is added, with a message that says who disagrees on what. Three libraries
  were compared on 2026-11-17, on the same cases (valid pair; the same entity field and the same
  value type with incompatible types; an extension of a type nobody defines; an undefined type; a
  `@key` on a missing field; a syntax error):
  - `@wundergraph/composition` (0.68.1 when compared, 0.68.2 pinned today): Apache-2.0, 116 packages in its
    production closure.
    Steady-state call 1.3 to 3.2 ms. Errors are plain `Error` objects with a message only, no code,
    and the same problem can appear twice.
  - `@apollo/composition` 2.14.4: **Elastic-2.0**, 3 packages under that licence, 73 packages in
    total. Steady-state call 4.4 to 17 ms. Errors carry stable codes (`FIELD_TYPE_MISMATCH`,
    `EXTENSION_WITH_NO_BASE`, ...). Its output is a supergraph schema for Apollo's router, not
    the configuration the Cosmo router reads.
  - the `wgc` binary 0.133.12: 565 packages, 271 MB, 3.3 s per call: rejected as a dependency.
- **Decision:** `@wundergraph/composition` 0.68.2, exact version, with `@wundergraph/cosmo-shared`
  0.50.2 (added now, used from step 4b-3). Raised from 0.68.1 and 0.50.1 on 2026-11-25 to follow
  `wgc` 0.133.13 (PR #61); the comparison above was made with 0.68.1.
  1. **One chain.** The router reads a `router-config.json` built from the composition result.
     Checking with one composer and configuring with another would let them disagree. The
     configuration built in process from this library was accepted by the router 0.372.0
     (spike of 2026-11-17: health, `__typename` and a query across two subgraphs, with mock
     subgraphs), including without the empty `featureFlagConfigs` that `wgc` writes.
  2. **Licence.** Elastic-2.0 is not an open source licence (it forbids offering the software as a
     hosted service, among other things). A command line tool that people run themselves is
     probably allowed, but we would rather not carry the question. Both Apache-2.0 and the
     permissive licences of the rest of the tree are reviewed in
     `docs/pre-publication-checklist.md`.
  3. **Speed**, 3 to 5 times lower per call.
     The error texts of the composer are shown as they are (it names the bricks, because a subgraph
     is named after its brick, the type and the field) and are not parsed: only their codes and
     structure would be stable with Apollo's library, and we accepted that trade.
- **`extends` exercised by a real second API (4b-2, 2026-11-17):** `examples/shipping` extends
  `Order` of `examples/orders`. A test composes all the example bricks together and expects
  success; scenarios on the real example bricks show `EXTENDS_OWNER_MISSING` while orders is not
  installed, a successful add after it, and `EXTENDS_IN_USE` when orders is removed. On Docker
  Compose the two APIs ran on their own databases: the shipping role is refused on the orders
  database (`permission denied for database "orders"`), and shipping answers `_entities` for an
  `Order` it never stored. The router itself (4b-3) was not involved.
- **Where it runs:** `add` and `remove` compose the subgraphs the platform would have, before any
  file is written; `status` composes again. The library is loaded the first time it is needed:
  a platform with no subgraph never loads it. It is a CommonJS package, loaded with `require`, so
  `add`, `remove` and `status` stay synchronous (an `import()` would have made them, `main` and
  every caller asynchronous, for the same laziness).
- **Refusals:** `COMPOSITION_FAILED` (one issue per distinct composer error, its text as it is),
  `SUBGRAPH_SCHEMA_INVALID` (file, line, column; nothing else is tried after a syntax error),
  `EXTENDS_OWNER_MISSING`, `EXTENDS_ENTITY_MISSING`, `EXTENDS_ENTITY_NOT_DECLARED` (the extending
  brick's own schema must declare each entity listed in `extends.entities`: an object type, or its
  extension, with `@key`), and `EXTENDS_IN_USE` for `remove`, which refuses to remove a brick whose
  entity an installed brick extends. `status` reports `FEDERATION_CHANGED`.
- **What no composer can see:** a type `Ghost @key(fields: "id")` defined by one subgraph and by
  nobody else composes without error: composition has no notion of what a brick meant to extend
  (case 3b). The `extends` field says it, and plugbricks checks it (`EXTENDS_ENTITY_MISSING`).
  The other direction is not checked: a brick that defines an entity another brick owns, without
  listing it in `extends`, composes too.
- **Known limits, observed through the router on Docker Compose (4b-4, 2026-11-17).** Neither is fixed
  on purpose; the end-to-end test asserts the first, so that fixing it makes the test say so.
  - **`shipOrder` accepts an order id that does not exist.** Shipping has its own database and cannot
    know which orders exist. Through the router: `mutation { shipOrder(orderId: "999999", carrier: "ups")
{ carrier status } }` answers `{"data":{"shipOrder":{"carrier":"ups","status":"SHIPPED"}}}`; the
    shipment is then visible only by asking shipping directly, `{ shipment(orderId: "999999") { carrier
status } }` answers `{"data":{"shipment":{"carrier":"ups","status":"SHIPPED"}}}`, and never through an
    `Order`: `{ order(id: "999999") { id shipment { carrier } } }` answers `{"data":{"order":null}}`.
    The shipment of an order that was never created is an orphan row in the shipping database.
  - **No implicit `extends` detection.** With the `extends` field removed from the shipping manifest,
    `add` succeeds, the federation is `orders, shipping`, and through the router the graph behaves the
    same: `{ order(id: "1") { id total shipment { carrier status } } }` answers
    `{"data":{"order":{"id":"1","total":10,"shipment":{"carrier":"dhl","status":"SHIPPED"}}}}`. What is
    lost is the protection: `remove orders` is then accepted (exit 0), because nothing says shipping
    depends on it, and shipping alone keeps defining `Order`, so the graph silently loses the order fields.
- **The lock:** a `federation` section, only when at least one brick serves a subgraph: the
  composer's name and version, `routerCompatibilityVersion`, the sorted list of subgraphs and the
  sha256 of the federated schema (its definitions sorted by kind and name, then printed). No date.
  The lock version stays 1: the section is optional. `status` fails only when the schema hash
  differs; a different composer version is shown and accepted. A brick without a subgraph is
  ignored; with no subgraph at all nothing is composed and the section is absent.
- **A brick copy that cannot be read** is left out, as in the runtime name check, unless a
  federation is involved (a subgraph is being added, or the lock already records one): then `add`
  and `remove` refuse with `BRICK_UNREADABLE`, because composing without it would record a wrong
  hash.
- **Dependency override.** `@wundergraph/composition` 0.68.2 and `@wundergraph/cosmo-shared` 0.50.2
  both declare `@graphql-tools/utils` `^12.1.0`, so the override is no longer what keeps the fixed
  version in the tree; it is left in place (it pins 12.1.0, the version the tree resolves anyway)
  and removed with the next dependency pass. It was added when 0.68.1 and 0.50.1 asked for 11.x
  and 8.x, which have two high advisories (prototype pollution in `mergeDeep` and
  `mergeIncrementalResult`; fixed in 12.0.1). The composition code only requires
  `@graphql-tools/merge`; `federation.ts` uses `printSchemaWithDirectives` from this package
  directly, hence the direct dependency in `packages/plugbricks/package.json`. The router
  configuration built with `cosmo-shared` and the override is byte-identical to the one built
  before it (checked on 2026-11-17 on the two subgraphs of the spike). The CI audit of production
  dependencies passes with it and fails without it at the old versions.
- **Majors held back (2026-11-25).** The composer asks for `graphql` `^16.9` and `@graphql-tools/utils` `^12.1`, so
  the root packages stay on graphql 16 and utils 12 (the example APIs, standalone, are on graphql 17). Dependabot
  proposed the next majors twice (#62, #65); `.github/dependabot.yml` now ignores the major updates of both for the
  root directory, and still proposes their patches and minors. The rule goes when the composer accepts the new majors.
- **Risks:**
  - the router configuration (step 4b-3) reuses about 25 lines of `wgc` (`constructRouterSubgraph`
    in its `router compose` command) with `buildRouterConfig` from `cosmo-shared`: these lines are
    not a public API and can change. A CI job comparing our output with `wgc router compose` (version
    pinned) is the planned protection; until it exists, the equality was checked once, by hand, and
    differs only by `featureFlagConfigs`;
  - the composer and the router are released independently: 0.68.2 and 0.372.0 are known to work
    together (the 2026-11-17 spike, then the `wgc` cross-check of PR #61), nothing more;
  - the schema hash depends on the composer's output: a new composer version that prints another
    schema makes `status` report `FEDERATION_CHANGED` until the bricks are added again.

---

## D9. The router is rendered by plugbricks and is not a brick; loopback only

- **Status:** implemented (milestone 4, steps 4b-3, 4b-4 and 4b-5). 4b-3 rendered it and ran it by hand against
  its image with fake subgraphs. 4b-4 tests it on Docker Compose with the real orders and shipping APIs and real
  databases, with real requests through it (the `e2e-compose` test "the router in front of orders and
  shipping"). 4b-5 runs it on Kubernetes in the k3d CI job, with real requests through it on the cluster, and
  cross-checks its configuration against `wgc router compose` (see below).
- **Decision:**
  - **Not a brick.** A brick declares exec probes and a wait step that runs a shell in an image. The
    Cosmo router image (`ghcr.io/wundergraph/cosmo/router:0.372.0`, pinned by the digest of its
    multi-architecture index, `sha256:bfe6d89a…0205`, re-read from the registry on 2026-11-17) is
    distroless: **no `/bin/sh`, no `wget`**, so an exec healthcheck or wait step cannot run in it. It
    belongs to no brick either: it exists because some brick serves a subgraph. `plan.ts` adds it to the
    plan when at least one installed brick has a subgraph, and the two drivers render it. With no
    subgraph there is no router, no `router-config.json`, and the next `generate`, `up` or `down`
    removes what an earlier run created (Compose `--remove-orphans`; Kubernetes `up` deletes the objects
    labelled `plugbricks/component=router`, `down` deletes everything plugbricks created).
  - **Its configuration** (`router-config.json`, one text, byte-identical for the same bricks) is built
    in process by `src/federation.ts`, the only file that imports the composer and
    `@wundergraph/cosmo-shared`: `federateSubgraphs` then `buildRouterConfig` (D8). Each subgraph is
    reached at `http://<brick>-<service>:<port><path>`, the runtime names our drivers already use. It is
    written to `.generated/<runtime>/router-config.json` (mode 0644: the container runs as another
    user). Its sha256 is put on the container (Compose label) and on the pod (annotation), because the
    router reads its configuration once, at start: a changed configuration recreates it.
  - **Published on the loopback address only.** Compose: `127.0.0.1:<router.port>:3002`, the long port
    syntax with `host_ip`, and nothing else in the file has a `ports` entry. Kubernetes: a ClusterIP
    Service (port `router.port`, target 3002), no Ingress, no NodePort, no LoadBalancer, no hostPort, no
    hostNetwork. Tests look for all of these in the rendered output. `router.port` is in `platform.json`
    (integer from 1024 to 65535, default 4000), refused by every command otherwise; `status` shows the
    port and the image.
  - **Compose** waits for each subgraph service with `service_healthy`, or `service_started` for a
    service that declares no healthcheck (Compose refuses `service_healthy` without one). The router has
    no healthcheck. **Kubernetes** uses HTTP probes, `/health/ready` for readiness and `/health/live` for
    liveness (both answered 200 in the spike), the configuration in a ConfigMap (refused with
    `ROUTER_CONFIG_TOO_LARGE` above 1,000,000 bytes, before anything is written), and `up` waits for the
    rollout like for the other workloads.
- **What was verified by running the image** (2026-11-17, router 0.372.0, digest above):
  - **Playground:** by default `GET /` answers 200 (the playground). With `PLAYGROUND_ENABLED=false`,
    `GET /` answers 404. The variable still works but the router logs that it is deprecated in favour of
    the `playground.enabled` option of its YAML configuration; we keep the variable (one file less) and
    this is the first thing to revisit when the router is upgraded. Introspection is not changed.
  - **Telemetry, a surprise:** with the default settings, and with `TRACING_ENABLED`,
    `METRICS_OTLP_ENABLED` and `PROMETHEUS_ENABLED` set to `false`, **the router opens an HTTPS
    connection to `eu.i.posthog.com` at start** (anonymous usage tracking), even with no graph token. A
    capture inside the container's network namespace showed the DNS question and the connection. The
    router's source (`router/core/router.go`, tag `router@0.372.0`) skips that tracker when
    `COSMO_TELEMETRY_DISABLED=true` or `DO_NOT_TRACK=1`; with both set, the same 25 s capture showed no
    DNS question and no outgoing connection. Both are set. The router without a graph token does not
    contact the Cosmo control plane (it logs that Cosmo Cloud features are disabled).
  - **Non-root:** the router starts and answers (`/health/ready` 200, `{ __typename }`) with
    `--user 65532:65532`, and also with `--read-only --cap-drop ALL --security-opt no-new-privileges`.
    It therefore runs as uid/gid 65532 with a read-only root filesystem and no capability on both
    runtimes (`runAsNonRoot`, `runAsUser`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`,
    `drop: [ALL]` and the `RuntimeDefault` seccomp profile on Kubernetes). Its 3002 port is above 1024.
  - **No `no-new-privileges` on Compose** (changed 2026-11-21). With Docker 29.8.0 installed as a snap
    (Ubuntu), the router restarted forever (exit 255, `exec /router: operation not permitted`), so
    `status --runtime` and the admin showed it `unhealthy` and not published. Running its image by hand
    with one option at a time on that engine: `--user 65532:65532`, `--read-only` and `--cap-drop ALL`
    each start it; `--security-opt no-new-privileges:true` alone is enough to make the exec fail. The
    Compose service therefore keeps the non-root user, the read-only root filesystem and `cap_drop: ALL`,
    and no longer sets `security_opt`. What is lost: a setuid or file-capability binary in the image
    could no longer be refused the privileges it grants. The image is distroless with a single static
    binary (`/router`); and with every capability dropped from the bounding set, a setuid-root binary
    would run as uid 0 but with no capability, on a read-only root filesystem. The remaining risk is
    small; it would grow if the image changed. Kubernetes keeps
    `allowPrivilegeEscalation: false`, which runs on k3d in CI. Why the snap engine refuses the exec
    (its AppArmor confinement is the likely cause) was not investigated further.
- **Verified on Docker first, then on a kubelet:** `runAsNonRoot` (a numeric `runAsUser` 65532),
  `readOnlyRootFilesystem` and the HTTP probes were first verified by running the image with Docker (`--user`,
  `--read-only`, `curl` on the health paths). The k3d CI job of pull request 9 (workflow runs 44087159424 and
  44091435148, job "kubernetes (k3d)", both green) then deployed the router on a real cluster: its test expects
  the four pods `orders-app`, `postgres-db`, `router` and `scratch-redis` to be `Running`, and `up` waits for the
  router's rollout, which waits for its readiness probe. So the kubelet accepted the security context and the
  readiness probe passed. Not shown there: the liveness probe failing or not over time. A request through the
  router on the cluster is shown by 4b-5, below.
- **4b-5, the router and shipping on a real cluster (the cluster result is in: the job is green).**
  `e2e-k8s.test.ts` now runs postgres, orders, shipping and the router on a throwaway k3d cluster, with real requests
  through the router only (`kubectl port-forward service/router`, bound to 127.0.0.1 on a free port: it needs no
  client image, it uses the same HTTP client as the Compose test, and the router-to-subgraph path through the Service
  names and ClusterIPs is exercised by the federated queries themselves). It asserts: the four pods are `Running`
  and every container `Ready`; no Ingress, only ClusterIP services, no `nodePort`, `hostPort` or host network; the
  Compose scenario (createOrder, order with `shipment: null`, shipOrder, the order with fields from both services in
  one request, a validation error on an unknown field, `GET /` is 404); `remove shipping` then `up` rolls the router
  Deployment (a new `plugbricks/router-config-sha256` annotation, a higher generation, a new pod) and the
  `shipment` field is gone; `add shipping` then `up` rolls it again, the annotation is the original value and the
  field is back with its data; `down` removes the Deployments, the Services and the plugbricks ConfigMaps, router
  included, and keeps the postgres PersistentVolumeClaim (D3) and the Secret (D6). The first green run was the one
  of pull request #14 (workflow run 44271309209, 2026-11-18); the job has been green on `main` since (run
  44286645462 for the merge of #13, 9m14): the pods were ready, the responses above came back, the router rolled
  when the composition changed and `down` removed the workloads. The restart behaviour (a rollout when the
  configuration changes, a new pod, the old one terminating) is what the test asserts; how the router behaves when
  its pod is killed is not tested.
- **Cross-check against the official tool (done, and run by the CI `quality` job).** `router-crosscheck.test.ts` gives `wgc router compose`
  (wgc 0.133.12, pinned in `tools/wgc-crosscheck`, a standalone package with its own lockfile that is not a
  dependency of plugbricks) the same two subgraphs (the installed copies of the schemas of orders and shipping,
  the URLs of our runtime names) and compares its `router-config.json` with ours, field by field. Result: **equal,
  except the one field the test sets aside**: `featureFlagConfigs`, an empty object that wgc always writes and that
  we do not write (the test requires it to be exactly `{}`, so nothing real can hide behind it). The same 6862 bytes
  of JSON apart from that field. The test fails and lists the differing paths when anything else differs (checked
  by changing a URL on wgc's side). Facts found while doing it: wgc contacts the network to check for a newer
  version before every command unless `DISABLE_UPDATE_CHECK=true`, and reports telemetry unless
  `COSMO_TELEMETRY_DISABLED` or `DO_NOT_TRACK` is set; with the three set it ran in a network namespace with no
  network at all and produced the same bytes. The test is skipped, with the reason in its title, where wgc is not
  installed (`npm run crosscheck:install`) and on Windows; the CI `quality` job installs it, the matrix jobs do not.
  The tool brings 565 packages, which is why it is not a root devDependency; its lockfile pins every package with its
  integrity hash.
- **Not verified:** a real multi-node cluster (the CI cluster has one
  node, so scheduling, node-to-node networking and several router replicas are untested); macOS and Windows (the
  rendering is pure text, the router runs only in Linux containers, the end-to-end tests are skipped there);
  that the router keeps working after an upgrade of its image (the digest is pinned on purpose).
- **Node versions:** the router configuration loads `@wundergraph/cosmo-shared`, an ES module, with
  `require()`. Run on 2026-11-17 in containers: Node 20.18.3 fails with `ERR_REQUIRE_ESM`; Node 20.19.0 and
  22.12.0 build the same configuration (6862 bytes for orders and shipping). `engines` is therefore
  `>=22.12.0` for the root, `plugbricks` and `create-plugbricks`: 22.12 is the first Node 22 with `require()`
  of ES modules on by default and CI tests Node 22 (`.node-version`); 20.19 works but nothing tests it, so
  it is not claimed. On 22.12.0 Node printed an ExperimentalWarning because the requiring file was outside
  `node_modules`; whether it prints for an installed package was not checked.
- **Risks:** the router image is large (145 MB) and comes from ghcr.io, which is not pinned by a
  mirror; the playground variable is deprecated; the telemetry switch is a variable that the router could
  rename (the check is a capture, not a test in CI); the composer version appears in the configuration
  (`compatibilityVersion: 1:0.68.2`), so a new composer changes the text and the hash of the file.

---

## D10. status --runtime is read-only and never queries GraphQL

- **Status:** implemented (step 5a): `src/live.ts` (pure parsing and the report), `statusRuntime` in
  `src/runtime.ts` (the calls), `schemas/status-runtime.schema.json` (the JSON report, version 1).
- **Decision:** `plugbricks status --runtime` reports what the runtime runs using only the runtime's
  own listings and health state: `docker compose ps --all --format json`, `docker inspect` with a Go
  template that prints the restart count and the OOM flag and nothing else, or one
  `kubectl get deployments,pods,services --output json` in the platform's namespace. It never execs into a
  container, never reads logs, Secrets, ConfigMaps or environment variables, and never sends a request
  (GraphQL or HTTP) to a subgraph or to the router. Reasons are fixed wordings built from exit codes and
  the runtime's reason codes (`CrashLoopBackOff`, `ImagePullBackOff`, `Unschedulable`), never a runtime
  message or a log line. Every call is killed after 15 s; a runtime that cannot be read is
  `RUNTIME_UNAVAILABLE`, exit code 4.
- **Why:**
  - **Safe to run anywhere, any time, by anyone allowed to list.** A status command is run often, by
    scripts and later by an admin page; it must not change anything, need exec rights, or put load on the
    services it observes. Listing rights are enough.
  - **No secret can leak.** Pod specs and container configurations hold environment values, and logs can
    hold anything; the report is built from a short list of status fields only, and the tests check that no
    secret value or environment variable reaches it (`test/live.test.ts`, the `e2e-compose` scenario).
  - **The runtime already knows.** Compose runs the healthcheck of each service and Kubernetes its
    readiness probe; reporting their verdict keeps one definition of "healthy", the one `up` waits on. A
    GraphQL request would test something else (the request path through the router), would depend on the
    schema, and would fail differently from what the runtime acts on.
- **Consequences:**
  - The router has no health check on Compose (its image has no shell and no `wget`, D9): there it is
    `unknown` ("running; no health check") and does not fail the exit code. On Kubernetes its HTTP
    readiness probe makes it `healthy`.
  - Whether the router can actually reach a subgraph is not tested by this command; each subgraph's own
    state is shown under the router instead.
  - Compose prints the exit code of a restarting container only in `Status` ("Restarting (255) …";
    `ExitCode` is 0 then), and no publisher while it restarts: the address is null at that moment.
  - Kubernetes cannot tell "not ready yet" from "failing" for a container that is running and not ready:
    plugbricks says `starting` while the Deployment is still rolling out, `unhealthy` once the rollout
    is over.
  - `platform.json` has no runtime field and was not changed: the runtime is named with `--runtime`, as
    for `up` and `down`.
  - `enabled` is "installed in platform.json" for now: there is no switch to disable an installed brick.

---

## D11. The queue capability: one broker shared by every consumer, RabbitMQ first

- **Status:** implemented (step 5b): `examples/rabbitmq/plugin.json`, capability `queue`; tested by the
  CLI golden scenario `generate-rabbitmq` and end to end on Docker Compose, with the same scenario
  written for the k3d job (CI is its reference run). Kafka and NATS are deferred; NATS (and its
  JetStream/accounts) will be re-examined after this. **The shared-account and single-port parts of
  D11 are superseded by D12** (one vhost and user per consumer, through `extraPorts`).
- **Decision:**
  - **One capability, one provider.** `queue` follows `database`: a platform has at most one queue
    provider (the lock maps the capability to one brick; a second provider is refused with
    `CAPABILITY_ALREADY_PROVIDED`). Any number of bricks may `requires.queue`; each receives the
    provider's `inject`.
  - **One broker shared by every consumer.** `examples/rabbitmq` runs one RabbitMQ broker
    (`rabbitmq:4.1.4-management`, data volume `retain`); its `ready` is a TCP check (`nc -z`, from
    `busybox:1.36`), and its `provision` task gives each consumer its own vhost and user (D12). Each
    consumer gets `AMQP_URL` (its own credentials) and `QUEUE_NAME=<consumer.name>`. The consumer
    declares its own queue: the topology belongs to the application, not to the brick.
  - **The account was shared at first (superseded by D12).** The image's default user (`plugbricks`)
    is an administrator; D11 first injected its password into every consumer, with a per-consumer
    `QUEUE_NAME` only. D12 replaced that by a vhost and user per consumer.
- **Why it was not per consumer at first (resolved by D12):** creating a vhost and a user is an
  administrative operation that AMQP (5672) does not carry. RabbitMQ exposes it only through the
  management HTTP API (15672) or `rabbitmqctl` over the Erlang distribution (4369, 25672), and a brick
  declared a single port per service: the Kubernetes driver rendered a Service with that one port, so
  the provision task (a different pod) could not reach 15672 on k3d. Compose would have allowed it (one
  Docker network), Kubernetes would not: plugbricks does not give a runtime-dependent behaviour. D12
  adds `extraPorts` on a service, which is what made per-consumer accounts possible.
- **Consequences and limits:**
  - The management port 15672 is never published on the host. Since D12 it is an extra port of the
    Service (ClusterIP); only the provision task holds the administrator password.
  - Security: each consumer has its own vhost and user (D12); the shared account described above was
    the first step and is gone. The administrator credential lives in the broker's own environment and
    in the provision task, never in a consumer.
  - Secrets: the broker's administrator secret (`PB_RABBITMQ__DEFAULT_PASSWORD`) is used by the broker
    and the provision task; each consumer gets its own `...__CONSUMER_PASSWORD`, never printed by the
    end-to-end tests.
  - Kafka can create its topics and ACLs over its own protocol (9092), so it will not need
    `extraPorts`; NATS core needs no extra port either, but accounts and JetStream need a
    configuration file or command line the manifest cannot express today (a service has no
    `command`/config field), so NATS stays deferred.

---

## D12. extraPorts, and one RabbitMQ account per consumer

- **Status:** implemented (step 5b-bis): `services[].extraPorts` in the manifest schema, the plan and
  the Kubernetes driver; `PORT_CONFLICT` for names and numbers; the RabbitMQ provision task creates a
  vhost and a user per consumer. Supersedes the shared-account and single-port parts of D11.
- **Decision:**
  - **`extraPorts`.** A service may declare additional ports (`name`, `port`): they become extra
    ports of its Kubernetes Service, so that a provision task or an operator inside the platform can
    reach a management API. Compose renders nothing extra: containers of the platform network already
    reach any port. Nothing new is ever published on the host (D9).
  - **Names follow Kubernetes.** A port name is at most 15 characters, lowercase letters, digits and
    dashes; `main` is reserved for the primary port; a name or a number may appear once per service.
    Violations are refused with `PORT_CONFLICT` (tests: three invalid manifests).
  - **One account per consumer.** `examples/rabbitmq` exposes its management API as the `management`
    port (15672), and its provision task (image `curlimages/curl:8.11.1`, script
    `provision/create-vhost.sh`) creates, through that API, the consumer's vhost, user and permissions.
    The broker's administrator password is only in the broker and in the provision task's environment;
    each consumer gets `AMQP_URL=amqp://<consumer>:<its secret>@<broker>:5672/<consumer>` and
    `QUEUE_NAME=<consumer>`.
- **Consequences:**
  - The management port is in the Service (ClusterIP) but never published. Without a NetworkPolicy,
    any pod of the namespace could reach it, but only the provision task holds the administrator
    password; consumer users have no management tag and are limited to their vhost.
  - Per-consumer secrets are back (D6): revoking one consumer means deleting/rotating its user without
    touching the others.
  - The provision script retries until the management API answers (it can start a moment after AMQP);
    a consumer's start waits for its provision task, as for postgres.
  - Kafka can provision topics/ACLs over 9092 and will not need this feature; NATS accounts and
    JetStream still need a configuration file or command line the manifest cannot express.
- **Tests:** the golden scenario `generate-rabbitmq` (management port, provision script, one secret per
  consumer); the Compose e2e checks `rabbitmqctl list_vhosts`, `list_users`, `list_permissions` and that
  `AMQP_URL` uses the consumer's own user and vhost without printing it; the k3d e2e checks the
  Service ports and the vhosts. A real consumer (`examples/queue-consumer`, source
  `apis/queue-consumer`) publishes one message and consumes it, and its `/health` only answers 200
  after that round-trip: the Compose and k3d e2e both start it against the broker.

---

## D13. NATS core: a second queue provider, without accounts or JetStream

- **Status:** implemented (step 5c): `examples/nats/plugin.json`, capability `queue`; golden scenario
  `generate-nats`, and end-to-end tests on Docker Compose and k3d with a pinned `nats-box` client.
- **Decision:** `nats:2.11.6-alpine` on port 4222, no volume, no healthcheck (the image exposes no
  monitoring listener without a command, and the manifest cannot pass one); `ready` is a TCP check
  (`nc -z`, from `busybox:1.36`), `provision` is a no-op, and each consumer gets
  `NATS_URL=nats://<broker>:4222` and `SUBJECT=<consumer.name>`. Core NATS only: publish/subscribe.
- **Why not JetStream or accounts:** both need a configuration file or a command line (`-js`, `-m`,
  account/user definitions) that a service manifest cannot express today. They are deferred with the
  same reasoning as D11/D12; when the manifest grows a `command`/config field, a NATS brick can offer
  JetStream and per-consumer accounts.
- **Alternatives, not complements:** `queue` has one provider per platform, as `database` does. NATS
  and RabbitMQ are two implementations of that capability; a platform installs one.
- **Tests:** `natsio/nats-box:0.19.2` (pinned) is used as a client in the tests, not as a brick: on
  Compose a subscriber container and a publisher container on the project network; on k3d a
  `nats-sub` pod that subscribes and receives the published message in its log.
- **Consequences:** no persistence, no per-consumer credentials, no JetStream; the broker is not
  published and has no healthcheck, so `status --runtime` reports it as `unknown` ("running; no
  health check"), never as healthy.

---

## D14. `enabled` and `tags`: installed but not deployed, and labels for the admin

- **Status:** implemented (step 5d, ahead of the admin): `enabled` in `platform.json`, `tags` in
  `plugin.json`, the `enable`/`disable` commands, the plan filter and the live report. Tested by the
  CLI scenarios `disable-brick`, `enable-brick`, `disable-provider-in-use`, `disable-extended-owner`,
  and by a live-report test.
- **Decision:**
  - **A brick is enabled unless `platform.json` says otherwise.** `add` writes no flag; `disable
<name>` writes `enabled: false`; `enable <name>` removes it. A disabled brick is still installed:
    its lock entry, volumes and secrets are kept, and its name stays reserved; `generate` and `up`
    simply do not render it. Compose `--remove-orphans` and the Kubernetes cleanup remove its
    workloads; its volumes (PVCs) and the secret file are kept.
  - **Refusals keep the platform consistent:** disabling a provider that an enabled brick still
    requires is `CAPABILITY_IN_USE`; disabling an owner whose entity an enabled brick extends is
    `EXTENDS_IN_USE`; adding or enabling a consumer whose provider is disabled is `PROVIDER_DISABLED`
    (enable the provider first). The federated schema is recomposed on every toggle, exactly as
    `add`/`remove` do.
  - **`status --runtime`** reports a disabled brick with `enabled: false`; its services are `stopped`
    with the reason "disabled in platform.json" and `mismatch: null` (not "not-deployed"). It is never
    counted as degraded: exit code 0 stays 0. `status` (text) marks the brick `disabled`.
  - **`tags`** are optional labels in `plugin.json` (lowercase, dashed), sorted in the lock, and shown
    in `status --json` and in the live report (`bricks[].tags`). They are for filtering in the admin;
    they never affect rendering.
- **Limits:** the `enabled` flag is not per service; a brick is enabled or not as a whole. Secrets of a
  disabled brick are kept in `.secrets/` (and re-projected into the Kubernetes Secret when it is
  enabled again). A hand-edited `platform.json` that disables a provider while a consumer stays enabled
  is an inconsistent platform: `generate` refuses rather than guessing.

---

## D15. The admin: a local React/Vite server, OIDC, read-only first

- **Status:** implemented (step 6: the actions in 6c, the real OIDC in 6d): `plugbricks admin`,
  `packages/admin`, OIDC (public or confidential client) and dev authentication, `/api/session`,
  `/api/bricks`, `/api/actions`, `/api/audit`, the Bricks, Router and Audit pages, and their actions.
- **Decision:**
  - **A local command, not a brick:** `plugbricks admin` serves the UI on `127.0.0.1:4100` and exits
    only when killed. The CLI stays synchronous: the listening server keeps the process alive. Flags:
    `--port`, `--runtime`, `--context`, `--kubeconfig`, `--allow-context`, `--dev`, `--issuer`,
    `--client-id`; the Kubernetes target follows the same rules as `status --runtime`.
  - **The UI and the server are separate:** React 19 + Vite + Tailwind in `packages/admin` (built to
    `packages/admin/dist`); the HTTP server lives in the core (`src/admin/server.ts`) and serves the
    built assets. The core's `prepack` copies the build to `dist/admin/ui`, which the published
    package ships (inside `files: dist`) and which `plugbricks admin` prefers; in the monorepo it
    falls back to the sibling `packages/admin/dist`. A `dist` test checks the tarball and serves the
    packed UI. The admin API is read-only and returns the same data as the CLI: `platformStatus`,
    `statusRuntime`, plus the installed manifests for port, subgraph and `extends`.
  - **OIDC, or an explicit dev mode:** authorization code + PKCE against any issuer, roles
    `plugbricks-viewer` (read) and `plugbricks-admin` (actions). The client may be **public** (PKCE
    only, no secret) or **confidential** (the secret is read from `PLUGBRICKS_OIDC_CLIENT_SECRET`,
    never a flag); with a public client, openid-client is told `none` explicitly because Keycloak does
    not advertise that method. `--dev` turns authentication off, for local use only; without a session
    `/api/*` answers 401 and the SPA shows the sign-in page. A real Keycloak walkthrough (external
    issuer, public client, realm roles in the ID token) is in `docs/keycloak.md`.
  - **OIDC details:** the issuer must be `https`; plain `http` is accepted only on `127.0.0.1`,
    `localhost` or `[::1]` (`ADMIN_OIDC_ISSUER_INVALID` otherwise). The roles are read from the **ID
    token** (`realm_access.roles` or `roles`): with Keycloak, the realm roles mapper must have "Add to ID
    token" on. The sign-in `state` is also set in a short HttpOnly cookie (`pb_oidc_state`, 10 minutes,
    path `/auth/callback`) and must match at the callback, so a callback link from someone else's
    sign-in is refused (login CSRF). A discovery that fails is not cached: the next sign-in tries again.
  - **Sessions** are in memory (a restart signs everyone out), carried by an HttpOnly, SameSite=Lax
    cookie, and end on the **server** after 8 hours whatever the cookie says; expired sessions and
    sign-ins are pruned. Sign-out is a `POST`. No secret is read by the admin or sent to the UI; the
    API is `no-store`; internal errors go to the terminal, never to the browser.
  - **Loopback only, and addressed to it:** the server listens on `127.0.0.1` and answers only requests
    whose `Host` is `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`, and whose `Origin`, when
    sent, is one of those. Listening on the loopback interface does not stop DNS rebinding (a hostile
    page whose name resolves to 127.0.0.1); this check does, including in `--dev`. Every response has
    `nosniff`, `X-Frame-Options: DENY` and `no-referrer`; the page has a CSP that allows only its own
    scripts, styles and API. The Vite dev proxy presents itself as `127.0.0.1:4100`.
  - **The runtime is read without blocking:** `/api/bricks` uses `statusRuntimeAsync`, the same steps
    and the same report as `status --runtime` (one generator, two drivers), with each call run as an
    asynchronous child process (no shell, 15 s timeout). Concurrent page loads share one read. The
    brick state is its worst service in the order of `status --runtime`, with the restarts of all of
    them. When the platform cannot be planned (an unreadable copy, a composition error, a missing
    `webPort`, a name conflict), `/api/bricks` still answers 200: the issues are in `problems`, the
    router configuration is `null`, and the table shows the bricks with an `unknown` state.
  - **Actions, as the CLI itself:** `POST /api/actions` accepts `add` (a `source` path relative to
    the platform root), `enable`/`disable`/`remove` (a `brick` name) and `up` (no field). The request
    must be `application/json` and at most 16 KiB; the admin role is required (a viewer gets 403, no
    session 401). Names are checked against the schema's pattern and paths against `-`, `/`, `\`, a
    drive letter, a `..` segment and NUL before anything runs. `202 {id}` is answered at once; the
    action runs in a child process of the built CLI, never with a shell, from the platform root, with
    `--runtime` and, for `up` on Kubernetes, `--context`, `--kubeconfig` and `--allow-context` exactly
    as the admin received them. The OIDC client secret is removed from the child's environment. No
    `--prune-volumes`: deleting data stays a terminal decision, and the admin cannot turn a misclick
    into data loss. One action at a time in this server: a second is 409 `BUSY` while one runs; the
    platform lock (D16) still refuses a terminal command meanwhile, and the CLI's `PLATFORM_BUSY` is
    reported as the action's result. The last 50 actions are kept in memory, with the last 2000
    output lines, and SIGKILL after 30 minutes.
  - **The Router page:** `/api/bricks` also returns the router configuration: its hash and size from the
    plan (`configSha256`, bytes), the generated source (`.generated/<runtime>/router-config.json`), the
    composition (subgraphs, extended entities of the enabled manifests) and the composed SDL
    (`engineConfig.graphqlSchema`), all read-only. It uses the same plan and runtime read as the CLI.
  - **Reading an action:** `GET /api/actions` and `GET /api/actions/:id` (any signed-in role) give the
    state (`running`/`succeeded`/`failed`), exit code, output lines, the issue codes parsed from
    `error <CODE>` lines, the user and the times. The UI polls every second, shows the output, and
    refreshes the Bricks table when the action ends.
  - **Audit:** every action writes two lines to `.admin/audit.log` (JSONL): one when accepted
    (`result: "Accepted"`: the request was accepted) and one when it ends (`Success`, `Refused` for
    exit 1/2 with issue codes, `Failed` otherwise), with the action id and duration in `details`. The
    user is the session name and subject, the role is the session role. No output and no secret is
    ever written. `.admin/` is created 0700 and `audit.log` 0600 (POSIX), with a `.gitignore` holding
    `*`.
- **Tested:** `test/admin.test.ts` against a local OIDC provider (discovery, keys, token endpoint, RS256
  ID tokens; no network): admin and viewer roles, no role (403, no session), a callback without or
  with another state cookie, a state used twice, expiry after 8 hours, discovery retried, the `Host` and
  `Origin` checks, the headers, path traversal, a slow runtime that does not block other requests, and
  `RUNTIME_UNAVAILABLE` (503), and the real sign-in against Keycloak (the e2e test starts a real
  Keycloak container when its image is already on the machine, imports a realm with a public client
  and a realm-role mapper, and signs `demo` in; it is skipped when the image is absent). The actions
  are tested: roles (401/403/202, and dev), every validation
  refusal, the exact argv (with the k8s flags, and only for `up`), the stripped secret, 409 and a
  non-blocking `/api/session` while an action runs, the issue codes and the audit results, two audit
  lines per action with the POSIX modes, a cross-site POST refused, and enable/disable through the
  real built CLI. Not tested: a real Keycloak in CI (CI does not pull its image, so the e2e test above
  runs only on a machine that has it), any other real provider, a browser, macOS/Windows
  (the audit modes are POSIX-only), and Kubernetes actions on a cluster. The `dist` test also checks
  that the tarball contains `dist/admin/ui/index.html` and that the packed CLI serves that UI. The Keycloak brick is not
  provided: a platform service is not published on the host (D9) and a provider-level setup task does
  not exist yet, so the supported path is an external issuer; a brick would need both.
- **Limits:** actions live in the admin's memory (a restart forgets them, the audit log stays); the
  UI polls instead of streaming the output; there is no `--prune-volumes` from the admin.

---

## D16. One changing command at a time: a lock file per platform

- **Status:** implemented (step 6b, before the admin actions): `src/lock.ts`, taken by the CLI for
  `add`, `remove`, `enable`, `disable`, `generate`, `up` and `down`. Tested by `test/lock.test.ts`, with
  a real second process holding the lock.
- **Decision:** a command that changes the platform first creates `.platform/lock` with `O_EXCL`
  (`openSync(…, "wx")`) and writes its pid, the command with its arguments and the time; the file is
  removed when the command ends, also when it fails. Another changing command meanwhile is refused with
  `PLATFORM_BUSY` (exit code 1), which names that command and its process. `init`, `status` (with or
  without `--runtime`) and `admin` do not take the lock: reading is never blocked.
- **Why:**
  - **The admin runs the CLI.** Its actions are `plugbricks` commands in a child process (next step);
    a person can run `up` in a terminal at the same time. Two writers of `platform.lock`, of
    `.generated/` or of the runtime at once would leave either one's result, or a mix.
  - **A file, not a lock in the admin's memory:** only a file is seen by every process, the terminal's
    included. `O_EXCL` creation is atomic on every OS we support, local file systems included.
- **A holder that died:** a process killed with `SIGKILL`, or a machine that crashed, leaves its lock.
  The next command checks the pid with `process.kill(pid, 0)` (sends nothing); a process that no longer
  exists has its lock taken over. An empty lock file (its holder is still writing it) gets a second look
  100 ms later before it counts as stale.
- **Limits:**
  - The pid is only meaningful on the same machine: a platform folder shared between machines (a
    network drive) is not protected, and a pid reused by an unrelated process keeps a stale lock until
    that process ends (the message names the file and the process).
  - The lock does not wait: a busy platform is refused, not queued.
  - The lock file is in `.platform/`, beside the bricks, which a project may commit: `init` writes
    `.platform/.gitignore` with `/lock` in it. A platform created before this has none: add
    `.platform/lock` to its `.gitignore` (a refused command must not change any file, so the lock
    does not write one).

---

## D17. Web bricks: one loopback port per brick, and a router that accepts only their origins

- **Status:** step 7a (point 1 below, the router's origins) implemented on 2026-11-21: `allowedOrigins`
  in the plan, `routerEnv` in `src/drivers/common.ts`, golden files for both runtimes, and an end-to-end
  test on Docker Compose (`e2e-compose`, "accepts browser calls only from its allowed origins"): a
  `text/plain` and a JSON mutation with `Origin: http://evil.example` get 403, a preflight from it gets
  403, and the number of orders does not change. A request with the router's own origin runs (200); a
  *preflight* with it gets 400, because the router treats it as a same-origin request, which never needs
  one. Not run on k3d yet. Step 7b (points 2 to 7, the web bricks) implemented on 2026-11-21: `web` in
  the manifest, `webPort` in `platform.json` (written by `add`), the service published on
  `127.0.0.1:<webPort>` by Compose, `GRAPHQL_URL` and `PUBLIC_GRAPHQL_URL` set on it, the router's origins
  following the web bricks, `status` showing "pages on 127.0.0.1:<port>", the admin's Hosts column, and
  `examples/orders-web` (source `apis/orders-web`). Tested by the CLI scenarios `web-brick-generate`
  (golden files for both runtimes), `web-port-next-free`, `web-port-conflict` and
  `add-web-env-reserved`, by the admin test, and end to end on Docker Compose (`e2e-compose`, "a web
  brick in front of the router"): only the router and the page are published, both on 127.0.0.1; an
  order created and shipped through the router shows on the page, rendered by its server through
  `GRAPHQL_URL`; the page's two origins get 204 and their own origin back on a preflight, and a request
  from the page's origin runs, while `http://evil.example` gets 403; with the shipping container stopped
  the page still lists the order and marks its shipment "Unavailable". A real browser (headless Chrome)
  clicking "Refresh" on the page got HTTP 200 from the router, from the page's own origin. The k3d
  scenario (`e2e-k8s`, "serves a web brick's page through port-forward on its webPort") is written on
  2026-11-22: every Service a ClusterIP, the two variables on the Deployment (`GRAPHQL_URL` is
  `http://router:4000/graphql` there), the page reached by a port-forward whose local port is its
  webPort, the router's origins, and shipping scaled to zero. The local machine could not hold a k3d
  cluster with this platform, so it first ran in the CI job "kubernetes (k3d)" of pull request 34, green.
  D17 is implemented in full. Chosen by Dedy on
  2026-11-21 between two options: a web
  gateway (one published reverse proxy in front of the pages and `/graphql`) and one published port per
  web brick. The second was chosen: simpler to start, no new component to pin and harden.
- **Context:** the admin mockup shows a shop page served by an `orders-web` brick. Until now only the
  router is published (D9), and the router serves GraphQL only, so a page needs its own entry. With one
  port per web brick, the page's origin (`http://127.0.0.1:<its port>`) differs from the router's
  (`http://127.0.0.1:<router.port>`): every GraphQL call from the browser is cross-origin, so the router's
  CORS settings decide what works and what is allowed.
- **Observed on the router 0.372.0** (2026-11-21, the pinned digest, on Docker 29.8.0):
  - **Today it accepts every origin.** A preflight from `http://127.0.0.1:8080` gets
    `Access-Control-Allow-Origin: *` with `Access-Control-Allow-Credentials: true`. Worse, a request no
    browser preflights, a `POST` with `content-type: text/plain` and an `Origin: http://evil.example`
    header, carrying `mutation { createOrder(total: 1) { id } }`, answered 200 and created the order.
    Any web page the user opens can therefore read the platform's graph and run its mutations through
    `127.0.0.1:<router.port>`. That is true whether or not web bricks exist.
  - **`CORS_ALLOW_ORIGINS` closes it.** With `CORS_ALLOW_ORIGINS=http://127.0.0.1:8080,http://localhost:8080`:
    a preflight from either origin gets that origin back (204); a preflight from `http://evil.example`
    gets 403; and the same `text/plain` and `application/json` mutations with `Origin: http://evil.example`
    get **403 and are not executed** (the router refuses the request itself, not only the response
    headers). A request without an `Origin` header (curl, a server, the tests) is not affected.
- **Decision:**
  1. **The router always restricts origins**, also with no web brick: `CORS_ALLOW_ORIGINS` lists
     `http://127.0.0.1:<p>` and `http://localhost:<p>` for the port `p` of each enabled web brick, and
     with none, only the router's own origin (`http://127.0.0.1:<router.port>`), which no other page
     has. This step comes first and stands alone: it fixes the hole above for every platform.
  2. **The manifest** gains an optional `web: { "service": "<name>", "path": "/" }`: the service that
     serves pages on its `port`, and the entry path shown by the admin (default `/`). A brick may have
     both `subgraph` and `web`. `UNKNOWN_SERVICE` (the code `subgraph` and `provides` already use) when
     the service does not exist.
  3. **The host port is the platform's choice, not the brick's:** `platform.json` gets
     `bricks.<name>.webPort` (1024 to 65535). `add` writes the first port from 8080 upwards that no other
     web brick and not `router.port` uses, so the same `add` twice still gives identical files; the user
     may change it. Two equal ports, or a web port equal to `router.port`, are refused by every command
     (`WEB_PORT_CONFLICT`). The admin's own port (4100 by default, a flag) is not in `platform.json`; a
     clash with it shows as the admin failing to listen.
  4. **Exposure, D9 amended:** on Compose the web service is published on `127.0.0.1:<webPort>` only,
     with the same long syntax and `host_ip` as the router; nothing else gains a `ports` entry. On
     Kubernetes nothing new is published: the service already has a ClusterIP Service, reached with
     `kubectl port-forward` (the allowed origins assume the same local port as `webPort`).
  5. **What the web service is given**, only when a router exists: `GRAPHQL_URL`, the router's internal
     address (`http://router:3002/graphql` on Compose, `http://router:<router.port>/graphql` on
     Kubernetes), for server-side calls or for proxying `/graphql` itself (then the browser makes no
     cross-origin call at all); and `PUBLIC_GRAPHQL_URL`, `http://127.0.0.1:<router.port>/graphql`, for
     code that runs in the browser. A manifest that sets either name in that service's `env` is refused
     (`WEB_ENV_RESERVED`).
  6. **The admin** shows `http://127.0.0.1:<webPort><path>` in the Hosts column for a web brick, as a
     link on Compose; `status --runtime` reports the published address of the web service.
  7. **An example**, `examples/orders-web` with its source in `apis/orders-web`: a small page that lists
     the orders through `PUBLIC_GRAPHQL_URL` and shows the shipment as unavailable when shipping does not
     answer, like the mockup.
- **Tests planned:** golden files for both runtimes (one `ports` entry per web brick plus the router,
  `CORS_ALLOW_ORIGINS` in the router's environment, the two injected variables); the refusals; end to end
  on Docker Compose: the page answers on `127.0.0.1:<webPort>` and on no other address, a preflight from
  its origin is accepted, one from another origin is refused, and the cross-site `text/plain` mutation is
  refused and creates nothing; the same scenario in the k3d job through port-forward.
- **Limits:** each web brick costs one published port; the origins list follows `webPort`, so a page
  reached through another host name (a tunnel, a LAN address) is refused by the router, which is the
  point; there is no TLS on these loopback ports, as for the router. Each page server answers only
  requests addressed to its loopback name and its own `WEB_ORIGIN` (the brick's `webPort`), with no
  foreign `Origin`; `orders-web` still calls the router with **its own** service-account token, so
  anyone who can reach it on this machine reads the orders. Carrying the user's own token is a later
  decision; this step adds no user login. When the router refuses that token (a reset realm, rotated keys),
  `orders-web` drops it and asks for a new one, once, instead of failing until it expires (`TokenSource.invalidate`).

---

## D18. A Keycloak brick: a web brick with its own built image, a realm without users, the admin pointed at it

- **Status:** implemented (2026-11-23). Point 1 (an image of our own, built once) was chosen by Dedy on
  2026-11-23, and points 2 to 7 accepted by him the same day. `${web.origin}` (context `webServiceEnv` in
  `src/templates.ts`), `WEB_PORT_MISSING`, `apis/keycloak` (Dockerfile, entry script, realm without users),
  `examples/keycloak`. Tested by the CLI scenarios `keycloak-generate` (golden files for both runtimes),
  `add-web-origin-outside` and `web-port-missing`, and end to end on Docker Compose (`e2e-oidc`, "the
  keycloak brick"): `up` returns once the realm answers, its issuer is `http://127.0.0.1:<webPort>/realms/plugbricks`,
  the realm has no user, a user created with the brick's generated administrator and given
  `plugbricks-admin` signs into `plugbricks admin` and gets an admin session. On k3d since 2026-11-23 (`e2e-k8s`, "requires Keycloak's tokens through the router and in orders itself"): the
  brick, its realm and its clients on a cluster, the issuer reached through a port-forward on its webPort, no token
  401 through the router, `orders-web`'s token 200 with `createdBy`, a pod calling `orders-app` directly 401
  without a token and 200 with one, and `orders-web`'s page reading the orders with its own token (about 5 minutes,
  most of it Keycloak's first start). The sign-in to `plugbricks admin` stays on Docker Compose only.
- **Context:** the admin signs people in with OIDC against an external issuer (D15, `docs/keycloak.md`).
  The mockup also has the identity provider inside the platform. D17 removed the first obstacle (a brick
  can publish its pages on its own loopback port); what was left unknown is how Keycloak behaves as a
  brick. It was measured on 2026-11-23 on the development machine (4 CPUs, 7.8 GB of RAM, Docker 29.8.0
  installed as a snap), Keycloak 26.7.3, digest `sha256:29be7252db0a…d6c4`, in production mode (`start`)
  against PostgreSQL 16.4:
  - **The image** is 756 MB, runs as uid 1000, and has **neither curl nor wget**, only bash.
  - **Realm import** (`--import-realm`, a JSON file in `/opt/keycloak/data/import`) created the realm, its
    roles `plugbricks-admin` and `plugbricks-viewer` and the admin's public client. On a restart Keycloak
    logged `Realm 'plugbricks' already exists. Import skipped`: the import runs once, so a later change to
    the file is not applied to an existing database.
  - **Health:** with `KC_HEALTH_ENABLED=true`, `/health/ready` answers on the management port 9000. A
    check written with bash alone works: open `/dev/tcp/127.0.0.1/9000`, send the request, look for `"UP"`.
  - **Memory:** about 570 to 590 MB for Keycloak, 45 MB for its PostgreSQL.
  - **Start times** (until the realm's discovery document answers 200):

    | Case | Official image (`start`) | Image built with `kc.sh build` (`start --optimized`) |
    |---|---|---|
    | new container, new database | about 200 s, of which 84 s rebuilding itself | 119 s |
    | container recreated, database kept | the same 84 s again, plus the start | 58 s |

    A plain `docker restart` of an already built container took 40 s; `up` recreates containers, so that
    is not the case that matters. The 119 s of the first start are mostly the database schema and the import.
- **Decision (proposed):**
  1. **An image of our own** (chosen): `apis/keycloak`, `FROM` the official image pinned by digest, `kc.sh build`
     for PostgreSQL with the health endpoints, then `start --optimized --import-realm`. Built like the other
     example images (`plugbricks-example/keycloak:0.1.0`); the brick never rebuilds Keycloak at start.
  2. **The realm ships in that image, without any user:** the realm `plugbricks`, its two roles, and the
     public client `plugbricks-admin` whose redirect URI is the admin's default, `http://127.0.0.1:4100/auth/callback`.
     The test realm of D15 (`test/fixtures/keycloak/realm.json`) has a user `demo` with a known password; it
     stays a test fixture and never goes into the brick.
  3. **A web brick requiring `database`** (`examples/keycloak`): `web: { service: "app", path: "/admin/" }`,
     so the console is at `http://127.0.0.1:<webPort>/admin/`. The `postgres` brick gives it its own role
     and database, but injects `DATABASE_URL` (`postgres://user:password@host:port/db`), while Keycloak
     reads `KC_DB_URL` (JDBC), `KC_DB_USERNAME` and `KC_DB_PASSWORD`: a small entry script in the image
     splits `DATABASE_URL` into those three before starting Keycloak. The provider stays generic.
  4. **Keycloak must know the address the browser uses** (`KC_HOSTNAME`), or its issuer and redirects
     point elsewhere. That address is `http://127.0.0.1:<webPort>`, chosen by the platform, so the manifest
     gains one template, `${web.origin}`, allowed in the env of a web brick's own service only (refused
     elsewhere with `TEMPLATE_UNKNOWN`). The issuer is then `http://127.0.0.1:<webPort>/realms/plugbricks`.
  5. **The first administrator:** `KC_BOOTSTRAP_ADMIN_USERNAME=admin` and `KC_BOOTSTRAP_ADMIN_PASSWORD` from
     a generated secret (`${secrets.admin_password}`, in `.secrets/`, D6). With it, the person signs into the
     console, creates the platform's users and gives them `plugbricks-admin` or `plugbricks-viewer`.
  6. **The admin is pointed at it by hand** for now: `plugbricks admin --issuer
     http://127.0.0.1:<webPort>/realms/plugbricks --client-id plugbricks-admin`; `status` shows the webPort.
     An `oidc` capability, so that the admin and later the router find the issuer by themselves, comes
     with token checks in the data plane (a later decision): no brick consumes it yet.
  7. **Waiting:** the healthcheck has a start period of 180 s, so that a first start (119 s measured) is not
     counted as failures. **It asks for the realm, not for `/health/ready`:** while building the plan, a
     platform `up` returned after 26 s with Keycloak "healthy" and the realm still answering 503. Keycloak's
     readiness endpoint on port 9000 said UP during its bootstrap (schema creation and realm import), which
     took about 100 s more. The check therefore sends `GET /realms/plugbricks/.well-known/openid-configuration`
     on port 8080 with bash and requires a 200; with it, `down` then `up` (container recreated, database kept)
     returned after 50 s with the realm already answering.
- **Tests planned:** a CLI scenario with golden files for both runtimes (the template, the secret, the
  published port); refusal of `${web.origin}` outside a web brick's service; end to end on Docker Compose
  only: `postgres` and `keycloak` up, the discovery document on `127.0.0.1:<webPort>` with that issuer, a
  user created with the bootstrap administrator through Keycloak's admin API, and a real sign-in to
  `plugbricks admin` with that user (the flow of the D15 test). Not on k3d at first (the image is large and its
  first start long); the token scenario was added to the k3d job on 2026-11-23 (Status), which grew by about 5
  minutes for it.
- **Limits:** the realm file is applied on the first start only; the redirect URI assumes the admin on port
  4100; about 600 MB of memory; a first start of about two minutes. `add` picks the first port from 8080
  that this platform does not use, not one that is free on the machine: with another platform's web brick
  already on 8080, `up` failed with "Bind for 127.0.0.1:8080 failed: port is already allocated", and the
  webPort had to be changed in `platform.json` (true of every web brick, D17). Since 2026-11-23 `up` on
  Docker Compose reports it as `HOST_PORT_BUSY`, naming the port, what the platform publishes there and the
  `platform.json` field to change (`composeBusyPorts`, scenarios `up-compose-web-port-busy` and
  `up-compose-router-port-busy`; run against a real port held by another platform). A port held by a program
  of the host, which Docker reports as "listen tcp4 127.0.0.1:<port>: bind: address already in use", is
  reported the same way (scenario `up-compose-host-port-busy`, Docker's wording reproduced, not run against a
  real program). The realm has `sslRequired: external` (plain HTTP only from loopback and private addresses,
  which the browser on this machine and the containers are) and brute-force protection (a temporary lockout
  after 10 failures); a realm imported before keeps its old settings until it is changed in the console. The
  provision task refuses a client of the consumer's name it did not create (public, with a browser sign-in or
  without a service account), restores the audience mapper of one it did, and removes its kcadm session folder
  on exit; both paths are run against the real Keycloak of `e2e-oidc`.

---

## D19. Tokens in the data plane: the router requires a JWT when the platform has an `oidc` provider

- **Status:** accepted (2026-11-23), its assumptions verified the same day (below). Point 1 (optional
  requirements) implemented on 2026-11-23: `optional` in the manifest's `requires`, an optional requirement
  recorded in the lock without a provider (`{ "optional": true, wait, timeoutSeconds }`, the lock schema
  refusing one with both or neither), resolved by `buildPlan`, ignored by the refusals of `add`, `remove`,
  `disable` and `enable`, and shown by `status` as wired, not provided, or provider disabled. Tested by the
  CLI scenarios `optional-requires-no-provider`, `optional-requires-provider-later`,
  `optional-requires-provider-gone`, `lock-requirement-both` and `lock-requirement-neither`. Point 2
  (Keycloak provides `oidc`) implemented the same day: `provides.oidc` in `examples/keycloak` with
  `provision/create-client.sh`, and `orders-web` requiring `oidc` optionally (300 s). No secret goes on a
  command line: `kcadm.sh` reads the administrator's password from `KC_CLI_PASSWORD` and the client, with
  its secret, from standard input (`-f -`). Run on Docker Compose (postgres, keycloak, orders-web): `up`
  took 176 s, the provision 16 s; with only the variables injected into it, `orders-web` got a token at
  `http://keycloak-app:8080/…/token` with `iss=http://127.0.0.1:<webPort>/realms/plugbricks`,
  `aud=["plugbricks-router","account"]` and `azp=orders-web`; a second `up` (25 s) ran the provision again,
  which found the client and set its secret again. Tested by the CLI scenario `keycloak-provides-oidc`
  (golden files for both runtimes) and in `e2e-oidc` ("gives a brick that requires oidc its own client").
  Points 3 to 6 (the router requires a token, starts after the provider; `orders-web` sends its own)
  implemented the same day: the manifest's `oidc` block (`OIDC_NOT_PROVIDED` on a brick that does not provide
  the capability), `PlanRouter.auth`, `router.yaml` with `CONFIG_PATH` on both runtimes, its hash on the
  container and the pod, Compose `depends_on` the provider `service_healthy`, a `wait-oidc` init container on
  Kubernetes (300 s, `ROUTER_OIDC_WAIT_SECONDS`, added to the router's rollout deadline), and in `orders-web`
  a token cache (`src/token.ts`: renewed 30 s before it expires, one request shared by concurrent callers)
  and `/api/orders` for its "Refresh". Run on Docker Compose (postgres, keycloak, orders, orders-web): `up`
  took 188 s, the router started after Keycloak was healthy; through it, `createOrder` without a token got
  401, with `orders-web`'s token 200, and a real Keycloak token of the master realm 401; `orders-web`'s
  page listed the order. **Found on the way:** without the shipping brick, the composed schema has no
  `shipment` on `Order`, and the router refused the page's whole query ("Cannot query field "shipment" on
  type "Order""), so the page showed no order; it now asks again without that field and shows the shipment
  unavailable. Tested by the CLI scenario `router-requires-token` (golden files for both runtimes, with
  `router.yaml`), the unit tests of `apis/orders-web` (token cache, refresh, the fallback), and in
  `e2e-oidc` ("puts the router behind tokens"); the D17 web brick test without Keycloak still passes. Not
  on k3d, as D18. Point 7 (the admin finds the issuer) implemented the same day: `platformOidcIssuer` in
  `src/plan.ts` (the enabled brick that provides `oidc` and describes it, its web origin plus `issuerPath`,
  the same rule as the router's), used by `plugbricks admin` when `--issuer` is not given and announced on
  the terminal; `--client-id` stays required. Tested by `admin.test.ts` (present, disabled, absent), the CLI
  scenarios `admin-no-issuer` and `admin-issuer-no-client-id`, and the real sign-in of `e2e-oidc`, which now
  uses the issuer found in the platform. **D19 is implemented in full.** Chosen by Dedy on 2026-11-23: A1 (require a token only when
  an enabled brick provides `oidc`) and B1 (each service gets its own Keycloak client through the
  `provides` / `requires` wiring), over A2 (always require one) and B2 (one service account shared by all).
- **Context:** since D17 a web page of another site cannot call the router (CORS), but any program on the
  machine can, without credentials: read the orders, create them, ship them. Since D18 the platform can run
  its own Keycloak. Nothing yet ties the two.
- **Observed on the router 0.372.0** (2026-11-23, the pinned digest, Docker 29.8.0; a local JWKS server and
  RS256 tokens signed by the probe, not Keycloak, to spare the machine):
  - **Configuration:** a YAML file named by `CONFIG_PATH` ("Config file provided. Values in the config file
    have higher priority than environment variables"); its schema, embedded in the binary, has
    `authentication.jwt.jwks[]` with `url`, `issuers`, `audiences`, `algorithms`, `refresh_interval`, and
    `authorization.require_authentication` (also the variable `REQUIRE_AUTHENTICATION`).
  - **With `require_authentication: true`**, `{ __typename }` answered 200 with a valid token and
    `401 {"errors":[{"message":"unauthorized"}]}` with no token, an expired one, one signed by another
    key, a wrong issuer, a wrong audience, no audience, `alg: none`, and a string that is not a JWT.
  - **With `require_authentication: false`**, the same, except that a request without a token answered 200:
    a token that is present must be valid.
  - **Without a token**, `/health/ready` and `/health/live` answered 200, and a CORS preflight from an
    allowed origin answered 204 with `Authorization` among the allowed headers.
  - **The keys are fetched at start.** With the JWKS URL not answering, the router logged `Could not start
    router … could not setup authenticators: failed to create HTTP client storage for JWK…`, never listened,
    and **exited after 18 s with code 0**; it did not come back when the JWKS did.
  - The Keycloak image (D18) has `kcadm.sh`, Keycloak's admin command line, and `sh`, `date` and `sleep`,
    which the wait script of D5 needs.
- **Decision:**
  1. **Optional requirements.** A requirement may say `"optional": true`. Without a provider the brick is
     added and runs as before: nothing is injected and nothing waits. With a provider (enabled), it is wired
     like any requirement: wait, provision, inject. It is resolved when the plan is built, not frozen at
     `add`, so a provider added later wires the bricks already installed. Removing or disabling that
     provider is allowed (no `CAPABILITY_IN_USE`); their next `up` runs them without it. This is what lets
     `orders-web` run with or without Keycloak.
  2. **Keycloak provides `oidc`.** `ready`: its realm's discovery document answers 200 (bash, as its
     healthcheck, D18). `provision`, once per consumer and idempotent: with `kcadm.sh` and the brick's
     administrator password, create in the realm a confidential client named after the consumer, with a
     service account, the consumer's own generated secret, and an audience mapper adding `plugbricks-router`
     to its tokens. `inject`: `OIDC_TOKEN_URL` (the realm's token endpoint at the provider's address inside
     the platform), `OIDC_CLIENT_ID` (the consumer's name), `OIDC_CLIENT_SECRET` (`${secrets.client_secret}`,
     per consumer, D6).
  3. **What the router needs from the provider** is not in the capability's environment: the manifest of a
     brick that provides `oidc` gains `oidc: { "issuerPath": "/realms/plugbricks", "jwksPath":
     "/realms/plugbricks/protocol/openid-connect/certs", "audience": "plugbricks-router" }`. Such a brick
     must be a web brick: its issuer is its web origin plus `issuerPath` (the address the browser uses, as
     the tokens say, D18).
  4. **The router (A1).** When an enabled brick provides `oidc`, plugbricks renders a router configuration
     file (`.generated/<runtime>/router.yaml`, mounted read-only, named by `CONFIG_PATH`) with that JWKS (the
     provider's service address inside the platform plus `jwksPath`), that issuer only, that audience only,
     `RS256` only, and `require_authentication: true`. With no such brick, no file and no change: the router
     works as today. The file's hash goes on the container and the pod with the configuration's (D9), so a
     change recreates the router.
  5. **The router starts after the provider is ready**, since it cannot start without the keys. Compose:
     `depends_on` the provider's service with `service_healthy`. Kubernetes: the router gets the wait init
     container of D5 for `oidc` (the provider's ready command, in the provider's image), and its rollout
     deadline grows by that wait.
  6. **`orders-web`** requires `oidc` optionally. Its server asks `OIDC_TOKEN_URL` for a token with its
     client's credentials, keeps it until shortly before it expires, and sends it to the router. Its
     "Refresh" button calls its own server (`/api/orders`) instead of the router: a browser has no token to
     send. `PUBLIC_GRAPHQL_URL` and the router's origins (D17) stay for pages that sign their users in.
  7. **The admin finds the issuer** when `--issuer` is not given and an enabled brick provides `oidc`
     (its web origin plus `issuerPath`); `--issuer` still wins.
- **Verified before building on it** (2026-11-23, Docker 29.8.0: the D18 image of Keycloak and its
  PostgreSQL on one network, Keycloak's service named `keycloak-app`, `KC_HOSTNAME=http://127.0.0.1:18092`;
  the pinned router on the same network; a `node:22.23.5-alpine` container asking for tokens from inside it):
  - **The issuer is the browser's, whatever address the token is asked at.** A `client_credentials` token
    asked at `http://keycloak-app:8080/realms/plugbricks/protocol/openid-connect/token` carried
    `iss=http://127.0.0.1:18092/realms/plugbricks`, `alg` RS256, and expired in 300 s. A wrong secret got
    `401 unauthorized_client`.
  - **The audience mapper works:** the client created with it got `aud=["plugbricks-router","account"]`, one
    created without it `aud="account"`.
  - **The router accepts Keycloak's real tokens, configured as point 4 says** (JWKS at
    `http://keycloak-app:8080/realms/plugbricks/protocol/openid-connect/certs`, issuer
    `http://127.0.0.1:18092/realms/plugbricks`, audience `plugbricks-router`, RS256, required): `{ __typename }`
    answered 200 with the `orders-web` token, and 401 with no token, with the token without the audience,
    and with a string that is not a JWT.
  - **Provision with `kcadm.sh`** (log in to the master realm with the brick's administrator, look the client
    up by `clientId`, create it with a service account, its secret and the audience mapper, or set its secret
    again when it exists) took 21 s, 17 s and, run again on an existing client, 16 s: most of it is the JVM of
    `kcadm.sh` starting. The second run found the client and changed nothing else.
- **Tests planned:** CLI scenarios with golden files (optional requirement with and without provider,
  provider added after the consumer, router file present only with a provider); end to end on Docker
  Compose with Keycloak: no token 401, `orders-web`'s own token 200 and its page listing the orders, a
  token of another audience 401, the router starting only after Keycloak is ready. On k3d too since 2026-11-23
  (D18, Status).
- **Limits:** every request through the router then needs a token, the end-to-end tests' included; the
  subgraphs did not see who called when this was written (the router did not forward the token), which D20
  lifted: the router passes the token on and each API checks it; a client
  created for a consumer is not deleted when that consumer is removed. The router's wait for its provider is
  an init container on Kubernetes: `up` reports its timeout (exit 124) as `WAIT_TIMEOUT` after the first
  rollout slice, as for a service's waits (scenario `up-k8s-router-oidc-wait-timeout`). On Docker Compose,
  `--wait-timeout` gives the router the provider's chain plus its own start, also when no service waits for
  the provider (scenario `up-compose-router-oidc-wait`). A `WEB_PORT_MISSING` says what needs the webPort
  (an env of the brick, what a provider injects into a consumer, or the router's issuer), and offers
  "add it again" only for a brick that declares `web`.

---

## D20. The router passes the token on, and each API checks it itself

- **Status:** accepted (2026-11-23). Step 1 (points 1 and 2) implemented the same day: the propagate rule in
  `router.yaml`, `${provider.web.origin}` in the `inject` context only (`TEMPLATE_UNKNOWN` elsewhere,
  `WEB_PORT_MISSING` for a provider without a webPort), and `OIDC_ISSUER`, `OIDC_JWKS_URL`, `OIDC_AUDIENCE`
  injected by the Keycloak brick. Tested by the golden files of `router-requires-token` and
  `keycloak-provides-oidc`, and the scenarios `add-provider-origin-in-service-env` and
  `provider-origin-without-webport`; the propagate rule itself was run on the pinned router (below). Step 2
  (point 3) implemented on 2026-11-23: `src/auth.ts` in `apis/orders` and `apis/shipping` (the same file), with
  `jose` 6.2.16 pinned (MIT, no dependency; 6.2.18 was five days old, so the version before it, two weeks old,
  was taken), `createApp` taking the check as an option (401 with `WWW-Authenticate: Bearer` on `/graphql`
  without a valid token, `/health` open, the caller in the GraphQL context), and `orders` and `shipping`
  requiring `oidc` optionally (300 s). Tested by `test/auth.test.ts` in each API (a valid token; refused: none,
  malformed, `Basic`, expired, another issuer, another audience, no audience, no `sub`, another key,
  `alg: none`; the server's 401, a forged `X-User-Sub` refused, `/health` open), their full suites still
  passing, and in `e2e-oidc` with Keycloak: through the router `orders-web`'s token creates an order (passed on
  by the router, checked again by `orders`), and from a container of the platform calling `orders-app`
  directly, past the router, no token and a forged `X-User-Sub` both get 401, a valid token 200. Point 4
  (`createdBy`) implemented on 2026-11-23: a second migration of `orders` adds `created_by`, `createOrder` records
  the verified caller (`preferred_username`, else `sub`, from the token `orders` checked itself, never a header),
  and `Order.createdBy` is a nullable field of the schema, null without a token check. Tested in `apis/orders`
  (null without a check, the caller with one and a forged `X-User-Sub` ignored, on every read and through
  `_entities`, and a database created before the column upgraded with its orders kept), in `e2e-oidc` and on
  k3d (`createdBy` is `service-account-orders-web` through the router). An existing platform reports
  `FEDERATION_CHANGED` until `orders` is added again (D8). Chosen by Dedy on 2026-11-23: B (the router propagates the token,
  every API verifies it) over A (the router sets identity headers from the token's claims, the APIs trust them).
- **Context:** since D19 the router lets a request through only with a valid token, but the subgraphs behind it do
  not know who called, and they answer anything that reaches them: they are not published (D9), yet any container
  of the platform reaches them by name.
- **Observed on the router 0.372.0** (2026-11-23, the pinned digest, Docker 29.8.0: a fake subgraph named
  `orders-app` recording the headers it receives, a local JWKS, an RS256 token signed by the probe; the token check
  of D19 configured and required):
  - **By default nothing is passed on:** the subgraph got no `Authorization` and none of the caller's headers
    (a custom `X-Client` was dropped).
  - **`headers.all.request: [{ op: propagate, named: Authorization }]`** passed the whole token (`Bearer eyJ…`).
  - **`[{ op: set, name: X-User-Sub, expression: "request.auth.claims.sub" }]`** is accepted by this version and set
    the header to the token's `sub`; a caller sending its own `X-User-Sub: admin-forged` through the router saw it
    replaced by the claim.
  - **But a container of the platform calling the subgraph directly**, past the router, with
    `X-User-Sub: admin-forged` and no token, was answered (200), and the subgraph saw `admin-forged`: identity
    headers prove nothing to a service that cannot tell the router from any other caller. This is why B was chosen.
- **Decision:**
  1. **The router propagates `Authorization`** to every subgraph when it checks tokens (D19): one more rule in the
     `router.yaml` it already renders. Without an `oidc` provider there is no token and no rule.
  2. **What an API needs to check a token** comes with the `oidc` capability it requires (optionally, D19): the
     Keycloak brick also injects `OIDC_ISSUER` (the issuer the tokens carry, the provider's web origin plus its
     realm), `OIDC_JWKS_URL` (its keys, inside the platform) and `OIDC_AUDIENCE` (`plugbricks-router`, the
     audience of the tokens the router accepts). The issuer needs the provider's web origin in its `inject`, so
     that context gains `${provider.web.origin}` (`http://127.0.0.1:<the provider's webPort>`); it is refused
     anywhere else, and for a provider that is not a web brick (`WEB_PORT_MISSING` when it has no webPort).
  3. **`orders` and `shipping` require `oidc` optionally**, and when `OIDC_ISSUER` is set they refuse every
     GraphQL request without a valid token (`401`): signature (keys fetched from `OIDC_JWKS_URL`, kept and
     refreshed by the library), issuer, audience, expiry, RS256 only. `/health` stays open. Without
     `OIDC_ISSUER` they behave as today. The check uses `jose`, pinned to an exact version, rather than code of
     our own: it is the security-sensitive part, and a library that only does that is easier to trust. A
     **partial** configuration is refused at start-up: none of the three variables means no check, all three
     mean a check, and one or two make the API exit non-zero with a message naming the missing variables
     (never their values). The `Bearer` scheme is case-insensitive (RFC 7235); the router forwards the header
     unchanged.
  4. **They know who called:** `orders` records on each new order who created it, `createdBy`, from the verified
     token (its `preferred_username`, else its `sub`), and serves it as a nullable field of `Order`. Without a
     token check it stays null. The composed schema changes with that field, so an existing platform reports
     `FEDERATION_CHANGED` until `orders` is added again (D8).
- **Side effect:** requiring `oidc` gives `orders` and `shipping` their own Keycloak clients too (D19, point 2):
  unused for now, they are what these services would use to call another API in their own name.
- **Tests planned:** CLI scenarios with golden files (the propagate rule in `router.yaml`, the new variables, the
  new template refused elsewhere); unit tests of the check in each API (valid, expired, another issuer, another
  audience, another key, `alg: none`, missing); end to end on Docker Compose with Keycloak: through the router with
  `orders-web`'s token an order is created and `createdBy` is `orders-web`'s service account, the order and its
  shipment are read back across both subgraphs (the token reaches `shipping`'s `_entities` too), and a container of
  the platform calling `orders-app` directly gets 401 without a token and with a forged identity header. Not on
  k3d, as D18.
- **Limits:** the tokens of D19 live 300 s; a request is checked once at each hop, not again during it. A service
  of the platform holding a valid token (its own, from its client) can still call any API with it: what it may do
  there is authorization, a later decision (scopes or roles per field). The APIs check their OIDC configuration
  before they touch the database, accept the `Bearer` scheme in any case (RFC 7235), and refuse to start on a
  partial configuration.

---

## D21. `dependencies` in the manifest, and a panel in the admin that shows what a brick needs

- **Status:** accepted and implemented (2026-11-24).
- **Context:** `orders-web` cannot work without `orders`, which cannot work without PostgreSQL. Only the second
  link is in the manifests, as the capability `database`. `orders-web` reaches `orders` through the router, a
  link that is in its code and in no data: `requires` holds only `oidc`, and no capability stands for an API.
  The admin could not show it, and nothing says that removing `orders` breaks `orders-web`.
- **Decision:** an optional `dependencies` array in `plugin.json`, `[{ "plugin": "orders", "description": "..." }]`
  (`plugin` named like `extends.plugin`, `description` at most 200 characters, shown next to the link). The
  manifest refuses a plugin that lists itself (`SELF_DEPENDENCY`) or lists the same plugin twice
  (`DUPLICATE_DEPENDENCY`). `examples/orders-web` declares `orders`.
- **What is enforced:** `remove` (2026-11-24, at the user's request). `remove orders` is refused with
  `DEPENDENCY_IN_USE` while an installed brick, disabled ones included, lists `orders` in its `dependencies`; it
  comes after `CAPABILITY_IN_USE` and `EXTENDS_IN_USE`, which keep their precedence (one category is reported
  at a time). The admin shows the same refusal before a removal (`removeBlockedBy`). A name that matches no
  installed brick blocks nothing, so a misspelled declaration is harmless. The way out is the one the message
  gives: remove the brick that declares it first.
- **`disable` refuses too** (2026-11-24): disabling `orders` is refused with `DEPENDENCY_IN_USE` while an
  **enabled** brick lists it. A disabled brick does not run, so it does not block; `remove` keeps the stricter
  rule (disabled dependers included). The message says "cannot disable …; disable them first".
- **`enable` warns** (2026-11-25): enabling a brick whose declared dependency (not an optional one) is installed
  but disabled succeeds and prints `dependency "orders" is disabled; orders-web will not work until it is
  enabled`, as `add` does for a dependency that is not installed. It does not refuse: the bricks can then be enabled
  in any order, and the dependency is only needed when `up` runs. `disable` refuses because it would break a brick
  that runs now; `enable` only starts one that is not running yet. Scenario `enable-declared-dependency-disabled`.
- **What is not:** `add` warns, but does not refuse: adding a brick whose declared dependency is not installed
  succeeds and prints `dependency "orders" is not installed; orders-web will not work without it` (the panel's
  add action shows the same line, and the dependency graph flags the missing brick). `up` does not wait for a
  declared dependency (only a required capability is waited for).
- **The admin:** a click on a brick of the Bricks page opens a panel under the table with two tabs.
  *Dependencies*: the graph of everything the brick needs, transitively (capabilities, extended entities and
  declared links, the optional ones dashed, an arrow labelled with why), the list of those links in words, "needed
  first, in order" (each brick after its own dependencies), and "required by". A brick that is needed but not
  installed is drawn flagged, with a warning. *Details*: status, restarts, port, `provides`, `requires`, `extends`,
  what it needs, tags, page, and what would refuse its removal. The server sends each brick's direct links
  (`dependsOn`); the graph, the order and "required by" are computed in the browser, from that list.
- **An optional capability** with no enabled provider is not a link: nothing is wired, so nothing is needed.
- **Tests:** the manifest (valid example, two refusals with their codes), the scenarios
  `remove-declared-dependency` (refused, nothing changed, then removed in the right order; it fails when the
  check is turned off), `disable-declared-dependency` (refused while the declaring brick is enabled, allowed
  once it is disabled) and `add-declared-dependency-missing` (succeeds with the warning line, silent once the
  dependency is installed), the server's `dependsOn` and the refusal it shows for each of
  the five example bricks, with and without Keycloak (and a check that it fails when the manifest's links are not
  read), and the graph functions (layers, order, "required by", a missing brick, a cycle).
- **Not done:** editing `platform.json` from the panel; a registry of plugin versions (the mockup this came from
  had "Release", "Stored plugins" and "Add version": plugbricks has one installed copy per brick, no registry).
  The brick integrity hash covers `plugin.json`, so adding the field to an installed brick means `add` again.
- **Addendum (D22, 2026-11-25):** an entry can say `"optional": true`, and then `remove`, `disable` and the `add`
  warning above skip it (the brick works without its target; the admin shows the link as optional), and
  `"operations"` says which GraphQL operation classes the brick uses of its target, which decides the roles it is
  granted. The rules above are unchanged for an entry that says neither.

---

## D22. Authorization in the data plane: roles per operation now, field scopes later

- **Status:** accepted (2026-11-25); **step A is implemented, step B is not.** Proposed on 2026-11-24, accepted
  with the five recommendations of "Questions for the owner" as written. D20 left every valid token able to call
  every field; with an `oidc` provider and an `authorization` block, a valid token now also needs the role of the
  class of its operation. "Implemented" below says what was built and where it differs from the proposal; the
  rest of the entry is the proposal as it was accepted.
- **Context:** D19 gives every brick that requires `oidc` its own confidential Keycloak client, with a service
  account and a token of 300 s (Keycloak's default, observed in D19; `apis/keycloak/realm.json` does not set
  it); D20 makes the router require a JWT when the platform has an `oidc` provider, forward
  `Authorization` to the subgraphs, and each API (`apis/orders`, `apis/shipping`, the same `src/auth.ts` with
  `jose`, 6.2.16 when this was written and 6.2.18 now) verify issuer, audience, expiry, subject and RS256 itself, including on a direct call inside the
  network. `orders` records `createdBy` from that verified token (`preferred_username`, else `sub`), never from a
  header. The admin's `plugbricks-admin` / `plugbricks-viewer` roles are D15, for the admin process only: they are
  a different subject and are not reused here. The remaining hole is exactly D20's limit: a service of the
  platform holding a valid token can call any API and any field, and a field that needs more than "valid token"
  has no way to say so.
- **Verified while writing this** (2026-11-24, on this machine):
  - **Composition** (local, the pinned `@wundergraph/composition` **0.68.2**): two subgraphs with
    `extend schema @link(url: "https://specs.apollo.dev/federation/v2.5", import: ["@key", "@requiresScopes",
    "@authenticated"])`, `@requiresScopes(scopes: [["orders:read"]])` on a query field and `@authenticated` on a
    mutation compose successfully; the federated AST keeps both directives, and the sha256 of the federated schema
    (the rule of `composeSubgraphs`, sorted definitions) **changes** when the directives are added. Without the
    import the composer also parsed the syntax, but what it does with it was not checked; the import is the
    documented form, and the one D22 uses.
    `buildRouterConfigFile` puts the directives in the router configuration (`engineConfig`); it has no separate
    `authorization` key. This is the router config the repository generates, not a run of the router.
  - **Router** (the pinned `ghcr.io/wundergraph/cosmo/router:0.372.0@sha256:bfe6d89a…`, D19): the
    [official Cosmo authorization-directives documentation](https://wundergraph.com/cosmo/security/authorization-directives)
    says `@authenticated` and `@requiresScopes` are evaluated by the router before execution, require Router
    0.60.0+ (0.372.0 is above it) and JWT authentication; the router
    configuration documentation gives `authentication.jwt.scope_claim` (default `scope`) for providers that put
    scopes in another claim, and `authorization.require_authentication`. The pinned image was **not** run with
    these directives: that runtime behaviour is **NON VÉRIFIÉ** here (only the composition and the generated
    configuration were exercised).
  - **Keycloak** (local, disposable container, `quay.io/keycloak/keycloak:26.7.3`, the realm fixture): a
    service-account client `svc` with `client_credentials` got a token with
    `preferred_username: "service-account-svc"`, `azp: "svc"`; a **realm role** `orders:read` assigned with
    `kcadm add-roles --uusername service-account-svc --rolename orders:read` appeared in
    `realm_access.roles`; a **client role** `orders:read` under a client `orders-api` assigned with
    `--cclientid orders-api --rolename orders:read` appeared in `resource_access["orders-api"].roles`; a
    **client scope** `orders:read` assigned with `kcadm update clients/<id>/default-client-scopes/<scope-id>`
    appeared in the `scope` claim (`"orders:read email profile"`). The token was 1342 characters with those
    roles and the scope; the service account also carries Keycloak's `offline_access`, `uma_authorization` and
    `default-roles-plugbricks`. The token audience was `["orders-api", "account"]`; the D19 audience mapper would
    add `plugbricks-router` (not measured with it). The container and its data were removed after the test.
  - **The API check** (read in `apis/orders/src/auth.ts`): `jwtVerify` returns the payload, but `Caller` keeps only
    `subject`, `name` and `client`; no role or scope is read today. The same file is in `apis/shipping`.
- **The seven questions, per option:**

  | Question | A — roles per operation | B — field or operation scopes | C — A now, B later |
  |---|---|---|---|
  | 1. Where applied | In each API, after its token check; the router stays authentication-only. A direct call is covered (D20's test). | In the router (the documented directives) **and** in each API; the router alone loses the direct-call case D20 proved. | A now; B adds the router and keeps the API check. |
  | 2. Where declared, who decides | A new optional `authorization` block in the brick's `plugin.json`: the author declares the roles for its operation classes; the operator assigns those roles in Keycloak. No `platform.json` override now. | Directives in the brick's `schema.graphql` (`@authenticated` / `@requiresScopes`): the author declares; the operator assigns client scopes. | A now; B later in the schema, same author/operator split. |
  | 3. How the role arrives, token size | Client roles under the API's own client (the one D19 already gives it): `kcadm add-roles --uusername service-account-<consumer> --cclientid <api> --rolename <role>`; the token shows `resource_access.<api>.roles`; audience mapper unchanged; a few short strings (the local sample 1342 chars). | Client scopes named like the scopes, assigned to the consumer's client; the token shows them in `scope` (the local sample); the router reads `scope` by default; the token stays small. | A now; the same names can become scopes for B. |
  | 4. Composition, hash, router config, installed bricks | No schema change: no federated hash change, no `FEDERATION_CHANGED`; the router config does not change. The brick integrity changes because `plugin.json` changes: the brick must be `add`ed again; the plan injects the authorization values into its env, so the generated Compose/k8s files change. | The directives compose (verified) but change the federated schema hash: `FEDERATION_CHANGED` until the brick is `add`ed again (D8); `router-config.json` and the goldens change; the router config carries the directives. | A now; B only when it is wanted, with its hash change. |
  | 5. No `oidc`; valid token without the role | Without `oidc`: nothing changes. With `oidc` and the block: the API refuses (new `FORBIDDEN` code; the HTTP status is **NON VÉRIFIÉ**) the operation class whose role the token lacks (the token is valid, so not 401); without the block it keeps D20. | Without `oidc`: nothing changes. With `oidc`: the router refuses the protected field (partial data when nullable, null data when not) and the APIs refuse too; a valid token without the scope is refused; `@authenticated` only asks for a valid token. | A now; B later. |
  | 6. `createdBy`, service-to-service | Unchanged: the callee sees the calling service's `preferred_username` (`service-account-<client>`) and records it; the role is not an identity. A service calling another uses its own service role; the end user is not propagated. | Same; the scope does not change identity. | Same. |
  | 7. Tests | Manifest/`plugin.json` schema, CLI goldens (the injected env, no `FEDERATION_CHANGED`), API unit tests (role present/missing, query vs mutation, direct call, `/health`, `createdBy`), Compose Keycloak e2e (read allowed, write without role refused, direct call refused), k3d (planned). | The same plus composition/hash/router-config goldens, the router e2e for the directives (only once the pinned router is exercised), the API enforcement, the scope claim, the field-level cases; k3d. | A first; B adds the second row. |

- **Decision: C, in two stages. A now; B when a field needs more than the operation class.** Step A is built (see
  "Implemented"); points 6 (B) and the router-side parts are not.
  1. **Now A: one role per operation class.** Each API brick that wants authorization declares an optional
     `authorization` block in its `plugin.json`, for example
     `{ "queries": "orders:read", "mutations": "orders:write" }` for `orders` and
     `{ "queries": "shipping:read" }` for `shipping`. The names are client roles under the API's own Keycloak
     client (D19 already gives every consumer, including the API itself, its own client). A brick without the
     block keeps D20: a valid token is enough. The examples `orders` and `shipping` declare theirs.
  2. **The API is the enforcement point.** After its existing token check, each API reads its own block (the plan
     injects it into the API's service environment, next to the `OIDC_*` variables; the exact variable names are
     an implementation detail) and requires the role for a query or a mutation before the resolver runs; a token
     without it gets a new GraphQL error with the code `FORBIDDEN` and nothing is executed. The APIs use only
     `BAD_USER_INPUT` today (`apis/orders/src/app.ts`, `apis/shipping/src/app.ts`); `FORBIDDEN` exists only in the
     admin's own HTTP API (`packages/plugbricks/src/admin/server.ts`), which is D15. Whether the HTTP status of
     that answer can be set to 403 with the pinned GraphQL server is **NON VÉRIFIÉ** and is settled when it is
     implemented. `/health` stays open. The router
     keeps authentication only in A: it is not given a role rule to enforce, so a direct call inside the network is
     still covered by the API itself, as D20 requires. A partial authorization configuration on an API that has
     `oidc` refuses at start-up rather than silently opening the class.
  3. **The author declares, the operator assigns.** The `plugin.json` block is the brick author's contract: which
     role an operation class needs. The platform operator decides which consumer's service account gets that role
     in Keycloak; no `platform.json` override is built in A. This keeps the policy reviewable with the brick
     (integrity hash) and the actual grants in Keycloak.
  4. **Keycloak carries the roles on the service account.** `create-client.sh` (D19) already creates the
     consumer's confidential client, its service account, its secret and the router audience mapper. It gains a
     role list (computed from the consumer's declared dependencies and the targets' `authorization` blocks, or
     supplied by the operator; the exact wiring is part of the implementation) and calls
     `kcadm add-roles --uusername service-account-<consumer> --cclientid <target-api-client> --rolename <role>`
     for each; the token then has `resource_access.<target-api-client>.roles`. Client roles are preferred over
     realm roles: they are scoped to the API and cannot be confused with another API's role; the local test
     verified both forms. The audience mapper and the lifetime do not change, which also means that a role removed in Keycloak stays in
     every token already issued until it expires (see the Limits). The token grows by the role
     strings only; the local sample was 1342 characters with roles and a client scope, which is not a concern.
  5. **What an installed platform sees.** In A, only `plugin.json` changes: the brick's integrity changes, so it is
     `add`ed again; the federated schema hash does not change, so there is no `FEDERATION_CHANGED`; the router
     configuration does not change; the plan injects the authorization values into the API's env, so the generated
     Compose and Kubernetes files change and the goldens follow. The consumer's role grants are applied by the
     provision task on the next `up` (it is idempotent). In B, the schema changes: the federated hash changes,
     `FEDERATION_CHANGED` appears until the brick is `add`ed again, and `router-config.json` and the goldens
     change.
  6. **Later B: field scopes.** When a field (or a type) needs finer control than "all queries" or "all mutations",
     the brick's `schema.graphql` gains `@authenticated` and/or `@requiresScopes(scopes: [["orders:read"]])`
     (the v2.5 `@link` import; the composer passes them, verified with 0.68.1). The router documents their enforcement
     (Router 0.60.0+, JWT authentication; the pinned 0.372.0 is above it) and the APIs must enforce the same
     declarations too, because a direct call bypasses the router: B is a router **and** API change, not a
     router-only one. Keycloak supplies the scopes as client scopes, so they appear in the `scope` claim (verified
     with the local container); the router's default `scope_claim` is `scope`. The names can be the same strings
     as A's roles. The schema change brings `FEDERATION_CHANGED`, a new `router-config.json`, the field-level
     partial/null semantics, and the goldens. The trigger is a concrete field that A's operation class cannot
     express, not a wish for granularity.
  7. **No `oidc`, and a valid token without the role.** Without an enabled `oidc` provider there is no token, no
     `authorization` block is injected, and every API behaves exactly as today (D19/D20's rule). With `oidc`: a
     token that is valid but lacks the role of the operation class is refused (`FORBIDDEN`) and the resolver does
     not run; a
     query with `orders:read`, a mutation with `orders:write`; the same token can still read the public `/health`.
     A brick that does not declare the block stays at D20 (any valid token), which is the deliberate opt-in; the
     examples declare it so the e2e can prove the refusal.
  8. **`createdBy` and a service calling a service.** `createdBy` keeps recording the verified caller's
     `preferred_username`, else `sub`: in the data plane that is the calling service's account
     (`service-account-orders-web`, verified in the local Keycloak token), never the end user, because the
     platform does not propagate a user token today. The role (or scope) is an authorization attribute of that
     service account, not an identity: a service that calls another in its own name is authorized by its own
     service role, and the callee sees the service's name. Delegating a user and recording the user is a later
     decision, tied to user tokens (D15's admin login is not that).
  9. **What does not change.** The admin's two roles and its OIDC login (D15); the optional `oidc` requirement and
     the no-provider path; the router's authentication (issuer, audience, RS256, JWKS); the token lifetime; the
     `createdBy` field; the direct-call 401 without a token; the health endpoints. Authorization does not turn a
     missing token into a role check: 401 stays 401, and "valid token, not allowed" is the new `FORBIDDEN`.

- **Implemented (step A, 2026-11-25), and where it differs from the proposal:**
  - **Manifest.** `authorization: { "queries": "<role>", "mutations": "<role>" }`, at least one class, roles of
    lowercase words joined by `:` `.` `_` `-` (64 characters at most). It needs a `subgraph` (`DEPENDENT_FIELD`) and
    `requires.oidc` (`AUTHORIZATION_WITHOUT_OIDC`). A class left out stays at D20.
  - **Who gets which role (not specified in the proposal).** The roles a consumer's service account holds come
    from its `dependencies`, and each entry says what it does with its target: `"operations": ["queries"]` by default,
    `["queries", "mutations"]` to write too. A consumer gets exactly the roles of the classes it lists, never all of a
    target's. `orders-web` lists `orders` and `shipping` and holds `orders:read` and `shipping:read` only. A grant
    never comes from a block the consumer did not name; the operator can still add any role in Keycloak.
  - **An optional dependency (new).** `orders-web` shows the shipment when `shipping` is installed and works
    without it, so listing `shipping` as a hard dependency would have been false (`remove shipping` refused, a
    warning at every `add orders-web` without it). A dependency can say `"optional": true`: it is shown as optional by the
    admin, protects nothing (`remove`, `disable`, the `add` warning of D21 skip it), and its operations are still granted
    when the target is installed and has a block.
  - **Plan.** With an enabled `oidc` provider in the plan, a brick with a block gets `AUTHORIZATION_QUERIES_ROLE`
    and `AUTHORIZATION_MUTATIONS_ROLE` in its env (only the classes it names), next to the `OIDC_*` variables. The
    client the roles belong to is the one in `OIDC_CLIENT_ID`, not a new variable. The provision env of the
    provider can use two new templates: `${consumer.roles}` (the roles of the consumer's own block) and
    `${consumer.grants}` (`<brick>/<role>` for each role to grant, sorted); both are empty when there is nothing, so
    every consumer of `examples/keycloak` now has `ROLES` and `GRANTS` in its provision env (the goldens of the
    scenarios with keycloak changed for that reason, and the brick must be added again: its `plugin.json` and
    script changed). A dependency counts only when it is installed, enabled, has a block and is itself wired to an
    `oidc` provider. Without a provider, no variable, no task: unchanged, as D19 and D20 (a scenario proves it).
  - **Keycloak.** `create-client.sh` creates the roles of `ROLES` on the consumer's own client and gives its service
    account each `GRANTS` entry (`kcadm add-roles --uusername service-account-<consumer> --cclientid <brick>
    --rolename <role>`). A target client that does not exist yet is created in the same shape (the consumer's task can
    run before the target's), and the target's own task then finds a client it could have made. Nothing is ever
    removed. The client id of a brick is its name: `OIDC_CLIENT_ID` and the `<brick>/` of a grant rely on it, so
    another `oidc` provider must follow the same rule to use `authorization`. Tried on Keycloak 26.7.3: the token of a
    granted service account carries `resource_access.<brick>.roles`, a second run changes nothing, and `expires_in` is 300.
  - **A race found by the end-to-end test.** The consumer's task (granting itself `orders:read`) and `orders`'s
    own task (creating the role) can create the same role, or the same client, at the same moment: the loser stopped
    the whole `up`. In a parallel trial of 12 runs, 6 failed; with the fix (a failed creation is fine when the object
    exists afterwards), 0 of 12 failed.
  - **APIs.** The shared `auth.ts` (identical in `orders` and `shipping`, a test keeps it so) reads `resource_access`
    into `Caller.roles` (anything that is not a list of strings is ignored; `realm_access` and `scope` do not count)
    and a Yoga plugin refuses an operation before any resolver when the caller lacks the role of its class: GraphQL code
    `FORBIDDEN`, **HTTP 403** (verified with `graphql-yoga` 6.1.0 and `graphql` 17.1.0, the versions of this
    repository; the proposal marked the status NON VÉRIFIÉ). The message names the role, not the token. `_entities` and
    `_service` are queries, so the router's entity calls need the read role too: a consumer that reads shipments through
    `orders` needs `shipping:read`, which is why `orders-web` lists `shipping`. The operation is the one the request
    selects (`operationName`), not the first of the document. A subscription is refused. The roles without the token
    check (`OIDC_ISSUER`) or without `OIDC_CLIENT_ID` stop the API at start-up.
  - **A warning at `add`** (the recommendation of question 3): a GraphQL API that requires `oidc` and has no block
    prints that any valid token can call it. It is added all the same.
  - **Not built, as proposed:** the router does not enforce the roles (APIs only, question 4); no `platform.json`
    override; step B (field scopes, `@authenticated` / `@requiresScopes`); the admin does not show the roles; user
    tokens and delegation.
- **Alternatives:**
  - **A alone, as the end state.** The smallest change, no schema/hash churn, no router configuration change,
    all enforcement in the APIs. It closes the limit at operation granularity. It was not chosen as the end
    state because a field with a different audience (a price, a customer's address) would need a new operation
    or an operation-wide role; B is the escape hatch, and C keeps A's work (the roles can become scopes).
  - **B alone, now.** Field-level scopes from the start. It requires changing the schemas (hash, re-add,
    goldens), relying on the router's directive enforcement (documented for 0.60.0+, not run against the pinned
    0.372.0 here) **and** implementing the same checks in each API, plus the client-scope assignment in Keycloak.
    That is more moving parts than the example needs today, and the router-only shortcut is exactly what D20
    rejected: a direct call would still pass.
  - **Router-only (A or B at the router).** Rejected by D20's direct-call test: any container of the platform can
    call `orders-app` by name, past the router. Identity headers (`X-User-Sub`) were rejected for the same reason.
  - **Identity headers derived from the token.** Rejected in D20; not revived here.
  - **C (chosen).** A now gives a complete, small rule at the API boundary; B is a later, additive refinement
    with the schema and the router, triggered by a real field.

- **In the admin (2026-11-25).** `GET /api/bricks` gives each brick an `authorization` object, and the Details tab shows it
  on two rows. `state` is `roles` (the API enforces what the row lists; a class left out reads "any valid token"), `open`
  (it serves a subgraph and requires oidc but declares no roles: "any valid token may call it", the case the `add`
  warning names) or `none`; `grants` lists the `<brick>/<role>` its service account is given. The values come from the
  manifests, and the grants from the plan (`Plan.authorization`), which also renders the provision task's `ROLES` and
  `GRANTS`, so what the page shows and what Keycloak receives cannot differ. It shows what the platform asks for, not
  what Keycloak holds now: a grant made by hand, or one that was never taken back (see Limits), does not appear.
- **Tests (step A, run 2026-11-25):** manifest schema and cross-checks (six invalid fixtures, the examples), the plan
  (roles in the env and in the provision env, no oidc, grants per operation, a dependency that is missing, open or without
  oidc), CLI scenarios with goldens (`authorization-roles`, `authorization-without-oidc`, `optional-declared-dependency`,
  `add-open-api-warning`), the APIs (`apis/orders` 31 tests, `apis/shipping` 17: roles of a token, 401 and 403, per class,
  `_entities`, the operation chosen by name, nothing reaches the database on a refusal, a mutation of the three of them
  each broken on purpose in the code and caught), the Compose end-to-end with a real Keycloak (6 tests: the token carries `orders:read`
  only, `orders-web` reads and is refused a mutation, 403 on a direct call, then `kcadm add-roles` and a new token
  creates the order with `createdBy`; the earlier token keeps its roles) and the k3d end-to-end of the same flow (1 test,
  on a throwaway cluster, deleted afterwards). **Not run here:** the other eight k3d tests (they have no `oidc`
  provider and the plan does not change for them), and `shipping` in the Keycloak end-to-end (its roles are tested in its unit
  tests and in the plan, not against a real token).
- **Tests planned (the proposal, kept for step B):** For A: the manifest schema and validation of the `authorization` block (a valid example, a
  missing/unknown role, a partial block), CLI scenarios with goldens (the injected env, the generated Compose/k8s,
  no `FEDERATION_CHANGED`, the `add` re-integrity), unit tests in `apis/orders` and `apis/shipping` (a token with
  the role, without it, the wrong role, a query vs a mutation, the direct call, `/health`, `createdBy`), and the
  Compose Keycloak e2e: `orders-web` with `orders:read` and `shipping:read` reads the page, a consumer without
  `orders:write` is refused a mutation, a direct call to the API with the role is 200 and without it refused (`FORBIDDEN`), and the
  no-`oidc` platform is unchanged. The k3d e2e repeats the token and direct-call cases (planned; the 9 k3d tests
  are skipped without a cluster, as today). For B: the composition and `router-config.json` goldens, the schema
  hash/`FEDERATION_CHANGED`, the router e2e for `@authenticated`/`@requiresScopes` (only once the pinned router is
  actually run with them), the API-side enforcement of the same directives, the scope claim from Keycloak, the
  partial/null cases, and the field-level tests; not before A. **Not tested now:** anything in this entry, the
  router's directive enforcement, the B API enforcement, the role/scope assignment in the real provision script,
  the user-token path, and k3d (no cluster).
- **Limits:** **A grant is never taken back.** The provision task only adds: removing a brick from `dependencies`,
  changing `operations`, or renaming a role leaves the old grant and the old role in Keycloak until someone removes
  them in the console, and grants are applied when the task runs (`up`), not when `plugin.json` changes. **A token issued
  before a grant does not have it** (the roles are in the token): the next one does. **Revocation is not immediate.** The API checks the token, not Keycloak: a role removed from a
  service account (or a service account disabled) stays valid in every token already issued until its `exp`, 300
  s with Keycloak's default, and nothing in A or B shortens that window; shorter tokens or introspection would be
  a separate decision. **The block is an opt-in.** A new API that requires `oidc` but forgets the `authorization`
  block stays at D20 (any valid token) without any warning; making the block mandatory when a platform has an
  `oidc` provider, or warning at `add`, is not decided here (question 3: the warning at `add` is built, the refusal is not). A is per operation class, not per field: `orders:read` reads every query field of `orders`, and a
  service that holds it can read more than one field; B exists for the finer case. The data plane has only
  service accounts today: the caller is the service, `createdBy` records the service, and there is no end-user
  identity; user tokens and delegation are later. The router does not enforce A; the APIs do, so a compromised
  API container or its token is still a service-level grant. The roles/scopes live in Keycloak; the operator's
  grants are the real policy switch, the `plugin.json` block is the author's requirement, and a
  `platform.json` override is not built. The audience mapper and the token lifetime are unchanged; the token
  gets a few role strings (the local sample 1342 characters). B depends on the router's documented directive
  behaviour and on each API enforcing the same declarations; the pinned router was not run with them, the
  schema hash changes, and the existing bricks need `add` again. The admin's roles (D15) and the data plane are
  separate. Kafka is unrelated.
- **Questions for the owner:**
  1. Does one role per operation class (`orders:read` / `orders:write`, `shipping:read`) suffice for the
     `orders` / `shipping` / `orders-web` example, or does a field already need its own scope now? Recommendation:
     A now, B only when a real field needs it.
  2. Do the roles and scopes come from Keycloak service accounts only, or should D22 also plan for a generic OIDC
     provider and for user tokens, and should a service calling another decide with its own role or, later, the
     end user's? Recommendation: Keycloak service accounts and the calling service's own role now; user tokens
     and delegation later.
  3. Who owns the policy: the brick author declares the required roles in `plugin.json`, the operator assigns
     them in Keycloak; should the operator also be able to override the requirement in `platform.json`, and
     should the block be mandatory (or at least warned about at `add`) when the platform has an `oidc` provider?
     Recommendation: author declares, operator assigns, no override now; a warning at `add` when an API that
     requires `oidc` has no block, to be decided with the implementation.
  4. Should the router also enforce the roles/scopes as defence in depth, or only the APIs? Recommendation: the
     APIs only in A; the router too in B, once the pinned router is verified with the directives.
  5. Is a revocation window of up to 300 s acceptable, given that the APIs check the token and not Keycloak?
     Recommendation: yes for the examples, stated as a limit; shorter tokens or introspection only if a real
     case needs immediate revocation.

---

## D23. The licence is Apache-2.0

- **Status:** implemented (2026-11-25).
- **Decision:** plugbricks, `create-plugbricks` and the admin are under the Apache License 2.0. The text is the standard,
  unmodified one (`LICENSE` at the root and in each published package, where npm ships it); `NOTICE` carries the
  copyright line and is listed in the `files` of both published packages. Every `package.json` says `Apache-2.0`.
  Nothing else changes: the packages stay `"private": true` until the publication steps of
  `docs/pre-publication-checklist.md` are done.
- **Why Apache-2.0 and not MIT:** an explicit patent licence, which an infrastructure tool that a company installs is
  expected to carry; it is the licence of `@wundergraph/composition` (D8), which the tool depends on, so the project does
  not mix two families; every other dependency of the composer is MIT or 0BSD, which Apache-2.0 accepts.
  A source-available licence (AGPL, BSL, Elastic) was not wanted: it is meant to stop a third party from selling the
  tool as a service, which is not an aim here, and Elastic-2.0 was already ruled out for a dependency (D8).
- **The copyright holder** in `NOTICE` is the GitHub account that owns the repository, `rudney5000`. It is one line, in
  three identical files (the root and the two packages), and can be changed to a person's name.
- **Not done here:** the notices of the third-party code inside the admin bundle (see the checklist), and whether the
  author's employment terms allow the licence: only the author can check that.

---

## D24. How the packages are published: 0.1.0, from a tag, by the CI, under `next` first

- **Status:** prepared (2026-11-25), nothing published yet. The first publication is the owner's step: see "Before the
  first publish" below.
- **Version.** `plugbricks`, `create-plugbricks` and the admin are `0.1.0`: usable, with a CLI, a manifest and a lock
  that may still change in a minor version (0.x). `create-plugbricks` asks for `plugbricks` at exactly the same version,
  and the project it creates does the same, so the two packages are published together, `plugbricks` first.
- **Where from.** `.github/workflows/publish.yml`, on a tag `v<version>`. It refuses a tag that disagrees with the three
  versions, and a commit that is not on `main`. It builds the admin, runs the test that packs the package as npm would
  and runs it from the unpacked archive, then publishes with a **provenance** statement (the package is tied to this
  repository and this commit). A person's machine needs no right and holds no token. `publishConfig.provenance` is meant
  to make a local `npm publish` fail too, since npm only generates provenance in a supported CI; that was not
  tested (a `--dry-run` does not exercise it, and succeeds).
- **Under `next` first.** The workflow always publishes with `--tag next`: `npm install plugbricks@next`. Promoting a
  version is a hand step, `npm dist-tag add plugbricks@<version> latest`, once the real
  `npm create plugbricks@next` has been tried. A published version can be removed within 72 hours only, and its name and
  number are never reused.
- **Notices.** The admin bundle contains React and what it depends on (MIT): `prepack` writes
  `dist/admin/THIRD_PARTY_NOTICES.txt` from the installed packages, and the `dist` test requires it, with `LICENSE` and
  `NOTICE`, in the archive.
- **Before the first publish (the owner):** an npm account with two-factor authentication; a token stored as the
  repository secret `NPM_TOKEN` (a granular token that can publish; while the packages do not exist yet it cannot be
  limited to them, so narrow it after the first publish, or move to npm's trusted publishing once the packages
  exist); an `npm` environment in the repository settings, with the owner as a required reviewer, so that no tag
  publishes without an approval; the names checked again; the employment terms checked (D23).
- **Not decided here:** the example bricks. The archive does not carry them, so a visitor has nothing to `add`
  (checklist). `create-plugbricks` copying them into a new project is the next step: done in D25.

## D25. `add` by name, from the project's `bricks/` folder; a new project gets three bricks there

- **Status:** implemented (2026-11-25). Step 1 of section 2 of `docs/roadmap.md`.
- **Context:** a new project had no brick to add: the published packages carry no example (D24), and the README
  said "point `add` at a brick folder of the plugbricks repository". The roadmap asks for `plugbricks add postgres`,
  with the project's own folder as the catalogue, and no catalogue to host.
- **Decision.**
  - **A name or a path.** An argument of `add` that follows the brick name rule (`^[a-z][a-z0-9-]{0,38}[a-z0-9]$`:
    no `/`, no `.`) is a name; anything else is a path, as before.
  - **Where a name is looked for.** In `bricks/<name>` of the platform (`--dir` when given, not the current folder),
    then in the folder `<name>` where the command was typed. The second is what `add postgres` meant before this
    decision, and what about sixty calls of the end-to-end tests rely on (they copy `examples/postgres` to
    `./postgres`); it stays.
  - **Nothing picked silently.** When both hold a brick (and are not the same folder), `add` refuses with
    `BRICK_NAME_AMBIGUOUS` and asks for `./<name>` or `bricks/<name>`. When neither does, `BRICK_NOT_IN_FOLDER` says
    what `bricks/` holds, or that there is no `bricks/`.
  - **The folder is named after the brick.** A brick taken from `bricks/<name>` must have `"name": "<name>"`
    (`BRICK_NAME_MISMATCH`): otherwise `add postgres` would install another name, and `remove postgres` would fail.
    A path keeps any folder name. The lock records the source as usual, `bricks/postgres`.
  - **Three bricks in a new project.** `create-plugbricks` ships `bricks/postgres`, `bricks/rabbitmq` and
    `bricks/nats`, the example bricks whose images are public on Docker Hub. They are copies of
    `packages/plugbricks/examples/`, kept in `packages/create-plugbricks/template/bricks/`; a test of
    `create-plugbricks` fails when a copy differs from its example, file by file. Their provision scripts are run
    as `/bin/sh <script>`, so the executable bit, which `npm pack` drops, does not matter. `services/orders` stays
    where it was: it is the person's own code, added by path, and its image is a placeholder.
- **Tested.** CLI scenarios `add-by-name` (golden files, the source `bricks/<name>`, adding again unchanged),
  `add-by-name-not-in-folder`, `add-by-name-here`, `add-by-name-ambiguous`, `add-by-name-mismatch` and
  `add-by-name-dir`; `create-plugbricks`: the structure, the copies equal to the examples and valid, the README,
  `add postgres` by name in the new project, and the packed generator.
- **Not done here.** The admin's "add" takes the same argument (it runs the CLI) but does not list `bricks/`; adding
  what a brick needs, with confirmation, is the next step of the roadmap (section 2, step 2).

## D26. `add` proposes what a brick needs from `bricks/`, and adds it only with the person's agreement

- **Status:** implemented (2026-11-25). Step 2 of section 2 of `docs/roadmap.md`; it builds on D25.
- **Context:** `add orders` on a platform without a database was refused (`REQUIRED_CAPABILITY_MISSING`), and the
  person had to find which brick provides `database`. With D25, the project's `bricks/` folder says what can be
  added. D21 records what a brick declares it needs besides its capabilities (`orders-web` needs `orders`).
- **Decision.**
  - **What is proposed** (`src/needs.ts`): for each capability the brick requires (not the optional ones, D19) that
    no installed brick provides, the brick of `bricks/` that provides it; for each plugin it declares in
    `dependencies` (not the optional ones) and that is not installed, `bricks/<plugin>`; and, in turn, what those
    need. Each brick comes after what it needs. Never the other way round: `add orders` never proposes `orders-web`.
    Only the valid bricks of `bricks/` whose folder carries their name are proposed (as `add <name>`, D25).
  - **Required or declared.** A proposed brick is *required* when the brick asked for cannot be added without it:
    it provides what that brick requires, or what such a required brick requires. One reached only through a
    declared dependency is not (D21 made a missing dependency a warning, not a refusal).
  - **Asking.** In a terminal (`bin.ts`: file descriptors 0 and 1 are both terminals) `add` lists the bricks with
    why, then asks `Add … too? [y/N]`; only `y` or `yes` agrees. `--yes` (`-y`, `add` only) agrees in advance and
    asks nothing. Otherwise nothing waits: a CI, a pipe, and the admin's actions, which run the CLI as a child
    process.
  - **Without agreement.** When one of the proposed bricks is required: `ADD_NEEDS_CONFIRMATION` without a
    terminal (the message ends with the command to run again, `plugbricks add <same argument> --yes`, with `--dir`
    when it was given), `ADD_NOT_CONFIRMED` when the person said no; nothing is written. When none is: the brick is
    added alone, with the warning of the missing dependency and the command that adds them too.
  - **Several providers.** When several bricks of `bricks/` provide a capability, the person chooses: in a terminal
    `add` asks which one (three tries; an empty answer cancels), with `--yes` or without a terminal it refuses
    (`CAPABILITY_PROVIDER_CHOICE`, naming the candidates and `plugbricks add <the first>` as an example). Nothing is
    picked silently.
  - **When nothing can be proposed.** A need that no brick of `bricks/` meets, a brick that would be refused, or
    another brick of the same name installed: `add` proposes nothing and says what it said before.
  - **A brick already installed as it is** still gets what it lacks. The warning line says
    `plugbricks add orders-web --yes` adds the dependency too, so that command must work on an installed
    `orders-web`.
- **Writing.** The bricks are added one by one with the same checks as any `add`, in one run under the platform lock
  (D16). If one is refused on the way (a composition error, say), the ones before it stay added, each a valid platform,
  and the output lists them.
- **Tested.** Unit tests of `planNeeds` (`test/needs.test.ts`: order, required or declared, a cycle of declared
  dependencies, optional needs, choices, unmet needs and bricks skipped). CLI scenarios `add-needs-yes` (golden
  files), `add-needs-no-terminal`, `add-needs-dependency-only`, `add-needs-asked`, `add-needs-declined` and
  `add-needs-choice`, with a step field `answers` for what the person types. By hand in a pseudo-terminal (`script`):
  the choice between `nats` and `rabbitmq`, then the confirmation, then the order of the adds.
- **Not done here.** The admin cannot answer: an add from the admin that needs another brick is refused with the
  command to run. The `$schema` of the bricks copied into a new project (D25) was the relative path of the
  repository, which an editor cannot resolve there; since 2026-11-25 the copies carry the published URL
  (`MANIFEST_SCHEMA_ID`), and the test that compares them with the examples ignores that one line.

## D27. The example APIs are named `orders-api` and `shipping-api`, like `orders-web`

- **Status:** implemented (2026-11-25), at the owner's request, before the first publication.
- **Context:** the examples were `orders`, `shipping` and `orders-web`. Next to `orders-web`, `orders` read as "the
  orders brick" rather than "the orders API", and `plugbricks create <name> --kind api|web` (roadmap, section 2, step 3)
  will name new bricks `<name>-api` and `<name>-web`: our own examples should follow the convention they teach.
  Nothing is published yet, so a rename breaks only our tests.
- **Decision.** The bricks `orders` and `shipping` are now `orders-api` and `shipping-api`, on the model of `orders-web`:
  the brick name, its folder in `packages/plugbricks/examples/`, its source in `apis/`, its image
  (`plugbricks-example/orders-api:0.1.0`, `plugbricks-example/shipping-api:0.1.0`) and its npm package name.
  `shipping-api` extends `orders-api`; `orders-web` declares both. The service `services/orders` of the project
  template is `services/orders-api` too. `postgres`, `keycloak`, `rabbitmq`, `nats` (infrastructure) and
  `queue-consumer` (a worker) keep their names.
- **What follows from the brick name, and changes with it:** the runtime names (`orders-api-app`,
  `orders-api-wait-database`, …), the database and role of each API (`orders-api`, quoted as an identifier by the
  provision script), the secrets (`PB_POSTGRES__ORDERS_API__CONSUMER_PASSWORD`), the Keycloak client (`orders-api`)
  and the grants of a caller (`orders-api/orders:read`).
- **What does not change:** what the APIs serve and the roles they declare. The GraphQL fields (`orders`, `Order`), the
  tables and the roles (`orders:read`, `orders:write`, `shipping:read`, `shipping:write`) name the domain, not the brick.
  The unit tests that build their own bricks (`plan`, `needs`, `federation`, the admin's `lib`) keep their own names.
  The decisions above keep the names they had when they were written.
- **For a platform already running the old names:** `remove orders` (and `shipping`) then `add orders-api`; the new API
  gets a new database, so the old orders are not carried over. This only concerns our own test platforms.
- **Not done here:** the screenshots of the README show the old names; they will be taken again with the next change
  of the admin. (The admin's screenshots were taken again on 2026-11-27.)

## D28. `plugbricks create <name> --kind api|web`: the brick in `bricks/`, its code in `services/`

- **Status:** implemented (2026-11-26). Step 3 of section 2 of `docs/roadmap.md`, the first part of chantier 8 (the
  starter and the public images come next).
- **Context:** a person who wants their own API had to write a manifest, a schema, a service and its image recipe by
  hand, after the examples of the repository. D27 named the example APIs `-api` and `-web`, the names this command
  gives.
- **Decision.**
  - **Names.** `create inventory --kind api` creates `inventory-api`; a name that already ends with the suffix keeps it
    (`create shop-web --kind web` creates `shop-web`). The full name follows the brick name rule
    (`BRICK_CREATE_INVALID_NAME` otherwise). The suffixes are this command's convention, not a rule: `add` gives no
    warning for a brick without one, which would warn on `keycloak`.
  - **Two folders.** The brick (`plugin.json`, and `schema.graphql` for an API) goes to `bricks/<name>`, where
    `add <name>` finds it (D25). The code, its lock file and its image recipe go to `services/<name>`, outside the
    brick: `add` copies a brick's whole folder and refuses a symbolic link, and a service's folder holds
    `node_modules` once built on the machine (with links in `.bin`). This is the layout of the repository
    (`examples/` and `apis/`).
  - **One schema.** The schema the platform composes is the brick's. The image of an API carries a copy taken at build
    time: its `Dockerfile` is built from the project folder (`docker build -t <image> -f services/<name>/Dockerfile .`,
    the line `create` prints), and a `Dockerfile.dockerignore` next to it limits the context to the files it needs.
  - **What is written.** For an API: a federation v2 subgraph in TypeScript (GraphQL Yoga, `@apollo/subgraph`, the
    versions of `apis/orders-api`), an entity `<Name>Item @key(fields: "id")` and a field `Query.<name>Items`, both
    named after the brick so that two created APIs compose (a `Query` field in two subgraphs would need
    `@shareable`), `/health`, a non-root image. For a web brick: a Node server with no dependency that asks the
    router `{ __typename }` from the server, through `GRAPHQL_URL`. The image is `<platform>/<name>:0.1.0`, to build;
    no brick requires anything, so with an `oidc` provider the API checks no token (D20) until its author adds it.
  - **Templates.** In `packages/plugbricks/templates/<kind>/{brick,service}`, shipped in the package. A file with
    placeholders ends with `.tmpl` (so that no linter or compiler reads it); `package.json` and `package-lock.json`
    carry none and get the service's name, so that Dependabot keeps the API template's dependencies current (its own
    entry in `.github/dependabot.yml`).
  - **Writing nothing on a refusal.** `create` refuses before writing when the brick is installed
    (`BRICK_NAME_CONFLICT`) or `bricks/<name>` or `services/<name>` exists (`BRICK_CREATE_TARGET_EXISTS`); when the add
    itself is refused (a composition error with an installed subgraph, say), it removes what it wrote, the parent
    folders it created included.
  - **The project template.** `services/orders-api`, a brick with an image that does not exist, is gone from
    `create-plugbricks`: `services/` now holds the code of the created services (`services/README.md` says so), its
    README creates a first API, and `.gitignore` ignores `services/*/dist/`.
- **Tested.** CLI scenarios `create-api` (golden files; the placeholders filled, nothing left in `.tmpl`),
  `create-web`, `create-two-apis` (they compose), `create-dir`, `create-refusals` and `create-add-refused` (nothing
  left after a refused add); the packed package creates a brick from the templates it ships (`dist`); end to end on
  Docker Compose (`e2e-compose`, "bricks written by create"): an API and a web brick created, their images built with
  the printed commands, `{ inventoryItems }` answered through the router and the page reading the router.
- **On Kubernetes (2026-11-26).** The cluster pulls the image itself, so it must be where the cluster can get it.
  The driver sets no `imagePullPolicy`: Kubernetes takes `IfNotPresent` for a pinned tag, so an image imported into a
  local cluster (`k3d image import`, `kind load docker-image`) is used as it is, as the k3d job does for the example
  APIs. `create` prints that step after the build command, and `create --image <ref>` names a registry image in the
  manifest and the build command from the start (`ghcr.io/acme/inventory-api:0.1.0`), with the pinning rule of any
  manifest checked before anything is written (`IMAGE_FLOATING_TAG`, `IMAGE_NOT_PINNED`). Tested by the CLI scenario
  `create-image` and on k3d in CI (`e2e-k8s`, "runs an API written by create"): created, built with the printed
  command, imported with k3d, answered through the router.
- **Not done here.** Pushing the image to a registry for the person, and the starter and the public images of the
  examples (steps 4 and 5).

## D29. The images of the application examples are published to GitHub Container Registry

- **Status:** implemented (2026-11-26); nothing published until it runs on `main`, and each package then made public
  by the owner. Step 5 of section 2 of `docs/roadmap.md`.
- **Context:** the application examples (`orders-api`, `shipping-api`, `orders-web`, `keycloak`, `queue-consumer`)
  named images `plugbricks-example/<name>:0.1.0` that only a clone of this repository could build. A newcomer could
  add them and never `up` them; the starter (step 4) needs them to run.
- **Decision.**
  - **Names.** `ghcr.io/rudney5000/plugbricks/<name>:<version>`, the shape of the Cosmo router's own image
    (`ghcr.io/wundergraph/cosmo/router`). They carry the owner's name, as the roadmap said.
  - **One source.** The example manifests name the images. `packages/plugbricks/scripts/example-images.mjs` lists
    every image of an example under that registry with the folder of `apis/` it is built from (it fails when the
    folder has no `Dockerfile`); the workflow and the tests use that list, so the name and the version are written in
    one place.
  - **A version is never replaced.** On `main`, the workflow skips an image whose tag is already in the registry; a
    fix (a dependency with an advisory, say) ships as a new version, written in the manifest. What a published
    `0.1.0` contains never changes under a project that pinned it.
  - **The workflow** (`.github/workflows/images.yml`): on a push to `main` that touches `apis/`, the examples, the list
    or the workflow, and by hand, it builds and pushes; on a pull request it builds only, without logging in. It uses
    the repository's `GITHUB_TOKEN` with `packages: write`, plain `docker` commands (no third-party action), labels
    the images with their source, revision and licence, writes the digests to the run summary, and warns when an
    image cannot be pulled anonymously.
  - **amd64 only** for now: a Mac with Apple silicon runs them through Docker's emulation. arm64 (native runners, then
    one multi-platform tag) comes with the first person who needs it.
  - **The tests build them locally** under the same names (`test/helpers/images.ts`): Docker Compose and a k3d cluster
    use a local image before pulling one, so the tests need neither the registry nor a published version.
- **The owner's part.** GitHub creates a package private: after the first run on `main`, make each of the five public
  (the package's settings, Change visibility). The workflow's last step warns until it is done.
- **Tested.** `test/example-images.test.ts` (the list, the pinning, no example left on `plugbricks-example/`); the
  build step of the workflow run as it is, in its pull-request mode, on Docker (the five images built, with their
  labels); the end-to-end tests on Docker Compose with the images under their new names. The push itself runs only on
  GitHub.

## D30. A starter: `npm create plugbricks <name> -- --starter demo`

- **Status:** implemented (2026-11-26). Step 4 of section 2 of `docs/roadmap.md`; with D28 and D29, chantier 8 is
  done.
- **Context:** a new project had three bricks to add and nothing that ran until the person wrote or found an API. With
  the images of the examples public (D29), the example shop can run in a new project.
- **Decision.**
  - **The command.** `npm create plugbricks <name> -- --starter <starter>`; the generator also reads
    `--starter=<starter>` and the option before the name. npm 7 and later give the generator only what follows `--`
    (`npm init foo -- --hello` is `npm exec -- create-foo --hello`); without it npm takes `--starter` for one of its own
    options. An unknown starter is a usage error that lists the starters (`CREATE_UNKNOWN_STARTER`, exit 2), and
    nothing is written.
  - **The starters** are in `packages/create-plugbricks/starters.json`: a name, a sentence, and the bricks, in the order
    they are added (each after what it needs). One for now, `demo`: `postgres`, `orders-api`, `shipping-api`,
    `orders-web`, the shop with its page, without Keycloak, so that the first `up` needs no sign-in.
  - **No question.** The person chose the starter: its bricks are added as `add` would add them, without the
    confirmation of D26, and the generator prints what it added, the next commands, and where the router and each web
    page answer once the platform is up.
  - **One catalogue.** The bricks the generator ships are in `packages/create-plugbricks/bricks/`: the base ones every
    project gets in `bricks/` (`postgres`, `rabbitmq`, `nats`, D25) and those of the starters, copied into the project
    only with their starter. A project made with `demo` has its bricks in `bricks/` too, so that `add`, `remove` and
    the admin find them by name. The test that keeps the copies equal to the examples covers the whole catalogue,
    and refuses an image only this repository can build.
- **Tested.** `create-plugbricks`: the options, each starter (its bricks added in its order, `status` and `generate`
  accept the project), `demo` and its addresses, the refusals, and the packed generator with `--starter demo`. By hand
  on Docker Compose: a project made with `demo`, `up` with the images built locally under their published names, an
  order created through the router listed on the page.
- **Not done here.** The images must be public for a newcomer's `up` (D29, the owner's step). A starter with Keycloak,
  when the admin sign-in is part of a first run.

## D31. `plugbricks doctor`: what `up` needs, checked without changing anything

- **Status:** implemented (2026-11-26). Step 6 of section 2 of `docs/roadmap.md`.
- **Context:** when `up` fails, the person reads a Docker or kubectl error: a daemon that does not answer, a port
  already allocated, an image that cannot be pulled, a context that does not exist. On 2026-11-26 a test platform named
  `shop` shared, without a word, the Compose project, the containers and the volume of an older platform of the same
  name in another folder, and a `down` of one stopped the other: nothing said so beforehand.
- **Decision.** `plugbricks doctor [--runtime compose|k8s] [--context <name>] [--kubeconfig <file>] [--dir <path>]`
  prints one line per check, `ok`, `warning` or `problem`, with a fix under each warning and problem, and exits 1 when
  there is a problem (a warning alone exits 0). It is read-only: it writes nothing, takes no platform lock (D16), and
  every call to a tool is a query. Each check has a stable id (`Check.id` in `src/doctor.ts`), for a JSON report later.
  - **Always:** the Node version against the `engines` of the package; `platform.json` and `platform.lock` read as
    every command reads them; `.secrets/` restricted to the user, with the read-only check that `up` relies on (D6).
    Outside a platform it says where to run it, and still checks the tools.
  - **Docker Compose:** Docker answers (the first line of its error otherwise) and runs Linux containers; the Compose
    v2 plugin; **no other platform of the same name** has containers on the machine from another folder (the Compose
    label `com.docker.compose.project.working_dir`); the ports the platform publishes (`router.port` when it serves a
    subgraph, the `webPort` of each enabled web brick) are free on 127.0.0.1, or held by this platform when it is
    already up; the images of the enabled bricks: on the machine, or pulled by `up`, and a warning with the
    `docker build` command for an image of a brick whose code `create` wrote in `services/` (D28) and that is not built.
  - **Kubernetes:** `kubectl`; the context named, allowed (the protected contexts of D5 need `--allow-context`) and
    present in the kubeconfig; the cluster answers `/readyz`; a warning for an image built from `services/`, which the
    cluster must be given (D28).
  - **Not checked:** volumes left by an older platform of the same name without containers (Compose labels a volume
    with its project only, not with a folder); whether an image can be pulled (that needs the network); free disk.
- **Tested.** `test/doctor.test.ts` with a fake docker and kubectl: each answer and its fix, the order of the checks,
  the checks left out after a failed one, and nothing written; the CLI scenario `doctor` (the output, the exit codes,
  `--kind` refused). By hand on this machine: outside a platform, a port held by another program, an image of
  `create` not built (with its build command), and a second platform of the same name running from another folder,
  found from the first and not from itself. Kubernetes only with the fake: kubectl is not installed here.

## D32. `plugbricks logs` and `plugbricks exec`: a brick's service, without its runtime name

- **Status:** implemented (2026-11-26). Item 1 of section 5 of `docs/roadmap.md`.
- **Context:** to see why a service falls, or to run a command in it, a person left plugbricks for `docker` or
  `kubectl` and had to find the names plugbricks gave: `<platform>-<brick>-<service>-1` on Compose, the Deployment
  `<brick>-<service>` of the namespace `<platform>` and its container on Kubernetes.
- **Decision.**
  - **The commands.** `logs <brick> [--service <name>] [--follow|-f] [--tail <n>]` and
    `exec <brick> [--service <name>] [-- <command>...]`, with the runtime options of `up` (`--runtime k8s` needs
    `--context`, with the guards of D5). A brick with one service needs no `--service`; with several, it is required
    (`SERVICE_REQUIRED`, `SERVICE_UNKNOWN`). `router` names the router when no brick has that name
    (`ROUTER_NOT_IN_PLATFORM` when the platform serves no subgraph). Without a command, `exec` opens `sh`. A disabled
    brick runs nothing (`BRICK_DISABLED_NOT_RUNNING`).
  - **Attached.** The output goes straight to the terminal, and the terminal's input to the command, so that
    `--follow` and an interactive shell work; plugbricks exits with the exit code of the command (130 after Ctrl-C).
    `exec` allocates a TTY only for a person at a terminal (both ends are terminals, as for the questions of D26).
  - **Docker Compose:** `docker logs` and `docker exec` on the container found by its Compose labels (project and
    service), not `docker compose logs`: it needs no `.generated/` file and no secrets file, and the logs of a stopped
    container stay readable (`SERVICE_HAS_NO_CONTAINER`, and `SERVICE_NOT_RUNNING` for `exec`).
  - **Kubernetes:** `kubectl logs` and `kubectl exec` on `deployment/<brick>-<service>`, with `--container` set to the
    service: the pod also has the init containers of its waits.
  - **No lock**: neither changes the platform's files (D16).
- **Tested.** CLI scenarios `logs-exec-compose` (the commands run, the exit code passed on), `logs-exec-k8s` (the
  cluster flags on every call; nothing runs without them, checked by the runner for `logs` and `exec` as for `up`)
  and `logs-exec-refusals`. By hand on Docker Compose: the logs of an API and of the router, `--tail`, a command and
  its exit code (7), an interactive shell in a pseudo-terminal, and `--follow` stopped by SIGINT (130). Kubernetes
  only with the fake: kubectl is not installed here.
- **Not done here.** The logs of the provision and wait tasks (they are not services); a development loop that
  rebuilds and restarts one brick (`plugbricks dev`, item 2).

## D33. An external subgraph: a brick without a container, for a GraphQL service that runs elsewhere

- **Status:** accepted (2026-11-26), with the four recommendations put to the owner: the address in the manifest, no
  token unless the brick asks for it, `http` accepted with a warning, and the core first. Steps 1 and 2 are implemented
  (step 2, the comparison of the schema file with the service's, on 2026-11-26). Item 1 of section 4 of `docs/roadmap.md`.
- **Context:** plugbricks federates GraphQL services it starts itself. A team that already runs one (a catalogue, a
  legacy API) wants it behind the same router, composed and checked with the others, without plugbricks running it.
- **Decision.**
  - **The manifest.** `subgraph.url` instead of `subgraph.service`: `{ "url": "https://catalog.example.com/graphql",
    "schema": "schema.graphql" }`, and `services: []`. Composition, `extends` (both ways) and the router
    configuration are the same as for any subgraph; the router calls the URL as it is. A brick is then either
    external or made of services, not both. It provides nothing, requires nothing, has no volume, no web pages and no
    `authorization` block: there is no service to wire, provision, publish or configure, and the roles an external
    service checks are its own business (D22). It may declare `dependencies` (D21) and be one.
  - **The address**, in the manifest: one external brick describes one service. Another address is another brick, or
    a remove and an add; values per environment come with section 6 of the roadmap. A URL with a user or password
    is refused (a secret would sit in the manifest and the lock), and so is a loopback address (`localhost`,
    `127.0.0.1`, `::1`): it would name the router's own container. A service of this machine is reached at
    `host.docker.internal` (the router gets that name on Docker Compose; on Kubernetes the cluster's own name for the
    machine, `host.k3d.internal` on k3d, is the person's to give).
  - **http** is accepted; `add` warns that the requests travel in clear, unless the host is `host.docker.internal`, a
    name under `.internal` or `.local`, or a private address.
  - **The token** (D20): the router passes `Authorization` on to the platform's own subgraphs, and to an external
    one only when its manifest says `"forwardAuthorization": true`. A token of the platform is not handed to a service
    whose configuration is not ours without a decision written in its manifest. With such a subgraph the router gets
    one header rule per subgraph instead of the rule for all.
  - **Running.** `up` starts nothing for it and does not wait for it; the router starts anyway, and a query that
    reaches it while it is down gets the router's error for that subgraph. `down` stops nothing of it. `status`,
    `status --runtime` and the admin say "external, not supervised", with its address; `logs` and `exec` refuse it.
- **Implemented (step 1).** The schema lets `services` be empty and a subgraph have `url` and `forwardAuthorization`
  (`path` is now optional for a service's subgraph too, `/graphql` by default as before); `manifest.ts` gives each
  rule its code: `SUBGRAPH_SERVICE_OR_URL`, `EXTERNAL_WITH_SERVICES`, `EXTERNAL_FIELD_NOT_ALLOWED`,
  `EXTERNAL_SUBGRAPH_PATH`, `EXTERNAL_ONLY`, `EXTERNAL_URL_INVALID`, `EXTERNAL_URL_CREDENTIALS`,
  `EXTERNAL_URL_LOOPBACK`, `SERVICES_EMPTY`; `logs` and `exec` refuse it (`EXTERNAL_NOT_RUN`). The router has no
  `depends_on` for it, and gets `extra_hosts: host.docker.internal:host-gateway` on Compose when an address uses that
  name. `up` now starts a router that has no service of the platform to wait for (it used to run `down` on a platform
  without services). `status`, `status --runtime` (an optional `external` list in the router, additive to version 1
  of the report) and the admin show the address and "not supervised".
- **Verified on this machine.** The pinned router (0.372.0) accepts `headers.subgraphs.<name>` and refuses an unknown
  key of `headers` (`additional properties ... not allowed`), so the per-subgraph token rule is read. On a Linux Docker
  engine, `host.docker.internal` is the gateway of Docker's bridge (172.18.0.1 here): a service published on
  127.0.0.1 only is not reached (the router answers `Failed to fetch from Subgraph`), one published on the gateway's
  address is. Docker Desktop forwards that name to the machine's own loopback; not tried here.
- **Tested.** Nine invalid manifests (one code each); the CLI scenarios `external-subgraph` (golden files: the router's
  address, no service, no `depends_on`), `external-subgraph-extends` (an external subgraph extends `Order` of
  `orders-api`; `remove orders-api` refused; `extra_hosts`), `external-subgraph-in-clear`, `external-subgraph-token`
  and `external-subgraph-token-forwarded`; the admin's hosts; end to end on Docker Compose (`e2e-compose`, "a subgraph
  that runs elsewhere"): a service built from the template of `create`, run outside the platform, answered through a
  router that runs alone, and the router still answering, with its error for that subgraph, once the service is
  stopped. Kubernetes is covered by the same plan and generated files, not run.
- **Step 2, `plugbricks schema check <brick> [--url <address>]`.** Composition reads the file and the service can drift
  from it: the command asks the service for `{ _service { sdl } }` (every federation subgraph answers it) and compares
  it with the installed copy, the one the router composes. Exit 0 when they say the same thing, 1 with the list of
  differences (a type, a field, an argument, an enum value or a directive such as `@key`, on one side only or
  different), so that a CI can run it; read-only. What does not change composition is not a drift: the order of
  definitions and members, the descriptions, an extension against its type, and what a federation library adds to the
  SDL it serves (the definitions of the federation and link directives, `_Service`, `_Any`, `_Entity`, the fields
  `_entities` and `_service`; found on a real service, see below). `host.docker.internal` is asked at the gateway of
  Docker's bridge on Linux and at 127.0.0.1 elsewhere, as the router's container reaches it; `--url` gives another
  address, and is the only way for a subgraph served inside the platform, which this machine does not reach (D9:
  `SCHEMA_CHECK_EXTERNAL_ONLY` otherwise). A service that does not answer, or answers no SDL, is
  `SCHEMA_CHECK_UNREACHABLE`, with the reason (`ECONNREFUSED`, the HTTP status and the GraphQL error).
  - **Tested.** `test/schemacheck.test.ts`, on an SDL recorded from a real subgraph (the template of `create`,
    `@apollo/subgraph` 2.17.0, `test/fixtures/schema/`): nothing found against its file, order and descriptions
    ignored, each kind of difference named; the CLI scenario `schema-check-refusals`; end to end on Docker Compose, in
    "a subgraph that runs elsewhere", against the running service. By hand: a field added and a type changed in the
    file are both reported, a description alone is not, a stopped service is `ECONNREFUSED`.

---

## D34. `plugbricks export <dir>`: the files of the platform, to run without plugbricks

- **Status:** implemented (2026-11-26). Item 1 of section 8 of `docs/roadmap.md`.
- **Context:** the first objection of a team to a tool that writes its runtime files is "and if we want to leave?".
  `generate` already writes the Compose file or the Kubernetes manifests, but into `.generated/`, which ignores itself,
  refers to the project (the provision scripts at `../../.platform/bricks/...`), says "do not edit, run plugbricks
  generate", and keeps the secrets in `.secrets/`. Leaving meant copying and fixing all of that by hand.
- **Decision.**
  - **The command.** `plugbricks export <dir> [--runtime compose|k8s] [--with-secrets]`. Compose by default, like the
    others. `<dir>` is relative to where the command is typed, and it must not exist or be empty: an export never
    overwrites (`EXPORT_DIR_NOT_EMPTY`), and it refuses a folder inside `.generated/`, `.secrets/` or `.platform/`, which
    plugbricks rewrites or keeps private (`EXPORT_DIR_IN_PLATFORM`).
  - **What it writes.** Compose: `compose.yaml`, `router-config.json` (and `router.yaml` with a token check), the
    provision scripts in `scripts/<name>/` with the modes of the installed copy (a script mounted read-only has to stay
    executable), `.env.example` or `.env`, and a `README.md`. Kubernetes: `namespace.yaml`, `resources.yaml` (the
    router's configuration is in its ConfigMap), `secret.example.yaml` or `secret.yaml`, and a `README.md`. The
    `README.md` gives the commands (`docker compose up -d`; the three `kubectl apply`), says what to change before
    exposing the router (it is on 127.0.0.1, or a ClusterIP Service), and lists the images the files name: an image built
    from `services/` has to be pushed to a registry first. The files are the ones `up` applies, with two differences: the
    scripts are read from the folder beside the file, and the header says the copy is the reader's (plugbricks does not
    read it and never rewrites it).
  - **Secrets.** No secret value unless asked. Without `--with-secrets`, `.env.example` lists the variables with nothing
    after the `=` (Compose refuses an empty one: `${VAR:?...}`, with a message that says to fill `.env`), and
    `secret.example.yaml` holds `CHANGE-ME` for each. With `--with-secrets`, the values already in `.secrets/secrets.env`
    go to `.env` or `secret.yaml` (mode 0600), and a `.gitignore` of the folder ignores that file. The values are never in
    `compose.yaml` or `resources.yaml`. A folder one is going to commit is the ordinary case, so the safe form is the
    default.
  - **Read-only for the platform.** No lock (D16) and no secret created: if `--with-secrets` finds one missing it
    refuses and says to run `generate` (`EXPORT_SECRETS_MISSING`), because creating a secret changes the platform.
  - **A one-way copy.** There is no `import`, and no `up` from an exported folder. The labels `plugbricks/...` and
    `app.kubernetes.io/managed-by: plugbricks` stay in the manifests: they are inert, and removing them would make the
    copy differ from what runs.
- **Tested.** CLI scenarios `export-compose`, `export-k8s` and `export-refusals`; `test/export.test.ts` (nothing of the
  project changes and no secret is created; no path out of the folder in the Compose file; scripts byte for byte and with
  their mode; no secret value anywhere without `--with-secrets`, and only in `.env` or `secret.yaml` with it; mode 0600;
  every image listed). Two mutations, each caught: the scripts' path left as `../../`, and the secrets written without
  `--with-secrets`. By hand, on Docker Compose 5: the exported folder of the starter, run with plain `docker compose up -d
  --wait` and no plugbricks (the web port edited, since 8080 was taken: the copy is meant to be edited): every service
  healthy, the router answered `{ __typename }`, the page of `orders-web` answered 200, and `docker compose down --volumes`
  removed everything; without `.env`, `docker compose config` refuses with the message that says to fill it.
- **Not tested here.** The Kubernetes files applied to a cluster (`kubectl` is not installed here): they are the files
  `up` applies, checked by the k3d job, plus the one difference that is the header; the Secret of `secret.yaml` is the one
  `up` applies too.
- **Not done.** `export --out` for `generate`; a `kustomization.yaml` or a Helm chart; the volume size (1Gi, as `up`
  writes it) is the reader's to change; an image built locally is listed, not pushed.

## D35. gRPC services through Cosmo Connect: what was checked, and what plugbricks does

- **Status:** studied, then implemented (2026-11-26), steps 1 to 3 and the example. Steps 4 and 5 are not decided or built
  (last paragraph). Item 2 of section 4 of `docs/roadmap.md`.
- **Context:** a team with a gRPC service wants it behind the same router as its GraphQL subgraphs. Cosmo Connect lets the
  router call a gRPC service as a subgraph: a GraphQL schema is written, `wgc grpc-service generate` produces the Protocol
  Buffers, the service implements them. The roadmap said "not verified at all in plugbricks". This is what was verified.
- **Verified, by running it (router 0.372.0 pinned by digest, as `up` runs it; `wgc` 0.133.13 from `tools/wgc-crosscheck`;
  a gRPC server of about 25 lines with `@grpc/grpc-js` implementing the generated proto).**
  - **The router supports it, with no flag.** A static `router-config.json` with a `grpc` block (`protoSchema` and
    `mapping`) in the subgraph's data source is enough; no environment variable or option to switch on.
  - **How a gRPC subgraph is declared to `wgc router compose`:** in the input file, `name`, `routing_url` and a `grpc` block
    with `schema_file`, `proto_file` and `mapping_file` (read in `wgc`'s own code; the documentation page that shows it was
    not readable).
  - **`routing_url` is a gRPC target, not a URL.** `host:port` works (`host.docker.internal:50051`); `grpc://host:50051` makes
    the router fail every request with `invalid target address ... too many colons in address`.
  - **Plain text by default.** The call to the service ran without TLS. The documentation says TLS is opt-in for gRPC
    subgraphs, under `tls.client_grpc` (and not `tls.client`); not tried.
  - **`wgc grpc-service generate <name> -i schema.graphql -o dir`** wrote `service.proto`, `mapping.json` and
    `service.proto.lock.json` (the documentation says `service.mapping.json`: it is wrong for this version). The service
    is named after the argument (`catalog` gives `service Catalog`), the package is `service.v1`, each root field is a
    method (`QueryProduct`, `MutationRename`) and each `@key` an entity lookup (`LookupProductById`, which takes the keys
    in a list and must answer in the same order).
  - **What worked through the router:** a list, a field with an argument, a mutation, and the federation both ways with an
    HTTP subgraph: a gRPC root field with a field from the HTTP subgraph (`_entities` sent to the HTTP side), and an HTTP
    root field with a field from the gRPC service (one `LookupProductById` call with the key). Nullable single objects came
    back as null.
  - **The token does not reach the service.** With a request carrying `Authorization` and another header, the gRPC service
    saw only `user-agent`. With `headers: all: request: [{op: propagate, named: Authorization}, ...]` in the router's
    `router.yaml` (the file D19 already writes when the router checks tokens), both arrived as gRPC metadata. So a gRPC
    brick would not do the second check of D20 unless the router is told to propagate the header, and nothing in the
    router's own check is lost: it validates the token before any subgraph.
  - **What the composer of plugbricks needs.** `buildRouterConfig` of `@wundergraph/cosmo-shared` 0.50.2, which
    `federation.ts` calls, has a `SubgraphKind.GRPC` (with `protoSchema` and `mapping`) next to the `Standard` it is given
    today; `wgc` composes the SDL of a gRPC subgraph like any other. Not run through plugbricks: the type declarations
    and the `wgc` code were read, and the config written by `wgc` was served by the router.
- **Documented, not tried.** Not supported over gRPC: subscriptions, streaming, nested keys in entity lookups, nullable list
  items (`[String]` is a warning), custom scalars other than fixed mappings (`wgc` takes `--custom-scalar-mapping`). The
  documentation contradicts itself on union types (a table says supported, the linting table says error). The version
  that introduced gRPC services is not stated; request wire encoding is "since 0.357.0".
- **Not verified.** TLS and mTLS to the service; `headers.subgraphs.<name>` (a rule for one gRPC subgraph only); Kubernetes
  (the same files, and a Service name as the target: `<brick>-<service>:<port>`); a federation of several gRPC services;
  what `wgc grpc-service generate --with-operations` produces; the tutorial of the documentation.
- **What plugbricks does.**
  1. **The manifest.** `subgraph: { service, schema, grpc: { proto, mapping } }`: the three files are in the brick, like
     `schema.graphql` is, and the two new ones are what `wgc grpc-service generate` writes (`service.proto` and
     `mapping.json`). The router calls the service at `<service>:<port>`, a gRPC target with no scheme and no path, which
     is what the study found it needs. `grpc` goes with a service of the brick (`GRPC_NEEDS_SERVICE`: a gRPC service that
     runs elsewhere is not supported) and not with `path` (`GRPC_SUBGRAPH_PATH`); the proto and the mapping go together
     (the schema).
  2. **The composition.** `federation.ts` gives `buildRouterConfig` a `SubgraphKind.GRPC` subgraph with its proto and its
     mapping, as `wgc router compose` does; the SDL composes like any other, so a gRPC subgraph and an HTTP one join through
     `@key` and `extends`. Two checks at `add`, which composition cannot make and the router would only report at the first
     call: the mapping must be what `wgc` writes (`GRPC_MAPPING_INVALID`, with the reason) and the proto must declare the
     service the mapping names, outside comments (`GRPC_PROTO_SERVICE_MISSING`).
  3. **The token.** Nothing to add: when the router checks tokens, plugbricks already writes `headers.all.request:
     propagate Authorization` (D20), which is the rule the study found a gRPC service needs; it reaches the service as
     gRPC metadata. (The study's first text said the rule had to be added; it was already there, for every subgraph.) What
     the service does with the token is its business, as for an external subgraph (D33): the example does not check it
     again, the router did. The roles of D22 need `requires.oidc`, which the example does not declare.
  4. **`schema check`** refuses a gRPC brick (`SCHEMA_CHECK_GRPC`): it asks a service for its SDL, and a gRPC service has
     none. The drift to watch is the proto against the schema, which `wgc grpc-service generate` keeps with its
     `service.proto.lock.json` (the field numbers); that stays the author's.
  5. **The example.** `examples/catalog-grpc` and its service `apis/catalog-grpc` (Node, `@grpc/grpc-js`, the products and
     the entity lookup of the study), an image `ghcr.io/rudney5000/plugbricks/catalog-grpc:0.1.0` that the images workflow
     builds and publishes like the others (D29), a health check that calls the service (`node dist/health.js`: the image
     has node and no `grpc_health_probe`). A key that is not in the catalog gets an empty Product, because a repeated field
     cannot hold a null; the example says so. The proto is what `wgc` wrote, but for one space at the end of a comment line,
     which the repository's pre-commit check refuses: running `wgc` again brings it back, and nothing depends on it.
- **Tested.** Manifests: three invalid fixtures, one issue each. Composition: `examples-federation` composes the gRPC example
  with orders and shipping; **`router-crosscheck`: our `router-config.json` with a gRPC service next to the HTTP ones is the
  same as `wgc router compose`'s, field for field** (only the order of the subgraphs is set aside: ours are sorted by brick
  name, wgc keeps the input's). CLI scenarios `grpc-subgraph` (golden lock, the target in the router config, `schema check`
  refused), `grpc-subgraph-token` (the `headers.all` rule with Keycloak; the proto in the router config) and
  `grpc-subgraph-refusals` (a bad mapping, a proto whose service is only in a comment). The service: five tests with a
  gRPC client built from the proto, and one that keeps the brick's copies of the proto, the mapping and the schema byte
  for byte equal to the service's. Three mutations, each caught: the gRPC kind turned off, the proto check inverted, the
  target written as an http URL. By hand, with plugbricks itself: `up` on Docker Compose with `examples/catalog-grpc`
  (image built locally): the health check passed, the router answered a list, a field with an argument and a mutation, and
  `status --runtime` showed the service healthy.
- **Not tested.** The token through plugbricks' own `router.yaml` with a real Keycloak token to a gRPC service (the study
  proved the rule with the router and a service; the scenario proves plugbricks writes it). Kubernetes: the same target
  with the name of the Service, rendered but not applied. TLS to the service. Several gRPC services in one platform. The
  limits of the documentation (subscriptions, nested keys, nullable list items, custom scalars) were not tried.
- **Open.** Whether plugbricks generates the proto itself (a new dependency, `@wundergraph/protographic`, which `wgc` uses;
  today the author runs `wgc grpc-service generate` and gives the files, the smaller step), and `create <name> --kind grpc`,
  a service template that implements a generated proto. Not before someone writes a second gRPC service.

## D36. A REST service behind an adapter subgraph: the `stock-api` example

- **Status:** implemented (2026-11-26). Item 3 of section 4 of `docs/roadmap.md`.
- **Context:** a team's service speaks REST. The router has no OpenAPI to GraphQL converter, so "bring your REST service" had
  no answer but "write a GraphQL subgraph". What was missing is one worked example of that subgraph, and of the decisions
  it has to make.
- **Decision.** No new feature in plugbricks: two example bricks and the code of their services.
  - **`stock-rest`** stands for the service one already runs: a REST API with an OpenAPI contract (`apis/stock-rest`,
    `openapi.json`), no dependency, no GraphQL, nothing published.
  - **`stock-api`** is the adapter, a GraphQL subgraph written by hand from that contract (`apis/stock-api`): one function
    per operation, one entity (`Item @key(fields: "sku")`) so that other subgraphs can refer to it. No generator: it
    would add a dependency or a build step, and three operations do not need one (none was tried).
  - **Two bricks, not one with two services**, because in real use only the adapter is a brick of the platform: its
    `dependencies` (D21) name the stand-in, and one drops that dependency when pointing it at a real service.
  - **The address.** `STOCK_API_URL` in the adapter's manifest. A manifest has no variable for the address of another brick,
    so it names the runtime name plugbricks gives that service, `<brick>-<service>` (D32), the same on Compose and on
    Kubernetes: `http://stock-rest-app:8080`. A real service is named by its own address there.
  - **What the adapter decides**, and its tests hold it to:
    - an id is checked against the contract's pattern before it enters a URL (`..`, `/`, `?` never reach the REST API);
    - the REST API's `404` is `null`, its `400` is `BAD_USER_INPUT` with its message; anything else (unreachable, slower
      than 5 s, another status, an answer off the contract) is `UPSTREAM_UNAVAILABLE`, and the caller learns neither the
      address nor the answer, which go to the log;
    - no redirect is followed;
    - `/health` says the adapter runs, not that the REST API does: restarting the adapter would not bring it back;
    - one REST call per entity reference, with a comment saying where to batch;
    - **no credential is passed on.** The router checks the token (D19); the example does not check it again (it does not
      declare `requires.oidc`) and does not send it to the REST API. A real adapter has to decide both, per service: its own
      credential for the REST API, or the caller's token when that API accepts the platform's issuer.
- **Tested.** `apis/stock-rest`: four tests (`node --test`). `apis/stock-api`: thirteen, the adapter in front of the real
  stand-in (including the six refused ids, the references, the failures and the timeout) and the contract (every call it made
  is an operation of `openapi.json`; the sku pattern is the contract's; the brick's schema is the one served). Three
  mutations, each caught: no id check, redirects followed, the upstream's message passed to the caller. CLI scenario
  `rest-adapter` (the dependency, the address in the Compose file and the Service of that name in the Kubernetes manifests).
  `examples-federation` composes it with the others. By hand with plugbricks on Docker Compose (images built locally):
  `add stock-api --yes` added `stock-rest`, `up`, a list, a restock, both refusals, `null` for an unknown sku, and with
  `stock-rest` stopped `UPSTREAM_UNAVAILABLE` and the reason in `logs`, `status --runtime` showing which one stopped. The
  router wraps a subgraph's error: the code is in `errors[0].extensions.errors[0].extensions.code`.
- **Not tested.** Kubernetes (rendered, not applied). An adapter that checks tokens or calls a REST API that asks for one.

## D37. `plugbricks dev <brick>`: rebuild one brick and restart it alone

- **Status:** implemented (2026-11-26). Item 2 of section 5 of `docs/roadmap.md`.
- **Context:** after a change to a service, its author typed the `docker build` that `create` printed, then went through
  `up` on the whole platform, then asked for the logs. A change of schema was worse: the router composes the installed copy of the brick, and `add`
  refuses a brick that changed (`BRICK_NAME_CONFLICT`), so a new field meant `remove`, then `add`.
- **Decision.**
  - **The command.** `dev <brick> [--service <name>] [--no-follow]`: in a platform that is up, builds
    `docker build -t <image> -f services/<brick>/Dockerfile .` (the command `create` prints, D28), recreates that service
    alone with `docker compose up --no-deps --force-recreate --wait`, and follows its logs (`--no-follow`: the last 20
    lines). One turn per command: run it again after the next change. No watching of files: it would need a long-running
    process, and a rebuild on every save is rarely what is wanted.
  - **The contract follows the code.** When the schema of the brick's subgraph (and, for a gRPC one, the proto and the
    mapping) differs from the installed copy, `dev` takes it: it checks that the new one composes before anything is built,
    updates the installed copy and the lock after the build, and recreates the router with the service.
  - **Only the contract.** Any other difference in the brick's folder, the manifest first, is refused
    (`DEV_BRICK_CHANGED`): a new service, volume or requirement changes what the platform is made of. Updating an installed
    brick in general is chantier 11 and needs its own decision (what happens to volumes, secrets, web ports).
  - **Nothing changes unless the image is built.** Not installed, disabled, external, no code in `services/` (`DEV_NO_SOURCE`),
    an image named by digest (`DEV_IMAGE_BY_DIGEST`), a platform that is not up, a schema that does not parse or compose:
    refused before the build. A failed build (`DEV_BUILD_FAILED`) leaves the installed copy, the lock and the containers as
    they were. A service that does not start (`DEV_RESTART_FAILED`) shows its last 50 lines; the new contract is then
    installed, as the next turn expects.
  - **The lock** (D16) covers the check, the build and the restart, not the following of the logs: another command can run
    meanwhile.
  - **Docker Compose only.** On Kubernetes the image has to reach the cluster (import or push, D28), which differs per
    cluster; `dev` has no `--runtime`.
- **Tested.** CLI scenarios `dev-compose` (the commands run, the router only with a new schema, nothing changed by a failed
  build, the logs of a service that does not start) and `dev-refusals`. Three mutations, each caught: the contract applied
  before the build, the router never restarted, any changed file accepted. By hand on Docker Compose with an API written by
  `create`: a new field in the schema and its resolver answered through the router after about 27 s; a TypeScript error left
  the platform serving as before; a manifest change and a broken schema were refused; a crash at start showed the error;
  while the logs were followed another command ran, and SIGINT stopped the following.
- **Not done.** Kubernetes; a brick whose services use several images built from one folder; `dev` for several bricks at
  once. `up` itself returns before the router listens (it has no health check on Compose, D9).

## D38. `create --kind api --lang python`: a second service template

- **Status:** implemented (2026-11-26). Item 3 of section 5 of `docs/roadmap.md`, its Python half.
- **Context:** the README says plugbricks does not care what is inside an image, and only Node services existed: nothing
  tested the claim.
- **Decision.**
  - **The option.** `--lang node|python`, with `--kind api` only (a web brick has one template). `node` stays the default.
  - **The brick is the same.** One manifest and one schema template for every language: the contract is the schema. Only
    the service folder differs (`templates/api/service-python`).
  - **Ariadne** (1.1.1) with uvicorn (0.54.0) on `python:3.13.18-alpine`: it starts from the SDL, so the schema of the
    brick stays the only one, and it has the federation entities. A library that builds the schema from classes would
    describe it twice.
  - **Requirements** pinned with their hashes (`requirements.in`, `requirements.txt` from `pip-compile --generate-hashes`,
    installed with `--require-hashes`), the equivalent of the Node template's lock file; Dependabot follows them.
  - **What it does like the Node one:** `/graphql` and `/health`, nothing else; no web explorer; a non-root image; an
    entity and its reference resolver; the message of an unexpected exception stays out of the answer (Ariadne passes it
    on by default: the template masks it, and lets a `GraphQLError` through).
  - **The health check** of the API brick now calls `http://127.0.0.1:4000/health`, not `localhost`: in the Python image
    `wget` resolves `localhost` to `::1`, and a server that listens on IPv4 only was reported unhealthy (found by running
    it). Bricks already created keep their manifest.
- **Tested.** CLI scenarios `create-api-python` (the same brick, a Python and a Node API composing) and the refusals; the
  packed package ships the template (`dist`: this check was written with D39, it was missing when D38 first said so); end
  to end on Docker Compose (`e2e-compose`): the Python image built with the printed
  command, `stockItems` through the router, then `dev` added a field. One mutation caught: `--lang` ignored. By hand: a
  Node API referring to an entity of the Python one (`_entities` across languages), an unexpected error masked and a
  `GraphQLError` passed with its code, `_service` answering, `docker stop` in under a second with exit code 0.
- **Not done.** Go (D39, done after); a Python web brick; token checks in
  either template (D28: no brick requires anything); Kubernetes for a Python service.

## D39. `create --kind api --lang go`: a service whose code is generated when the image is built

- **Status:** implemented (2026-11-26). Item 3 of section 5 of `docs/roadmap.md`, its Go half; with D37 and D38, chantier
  9 is done.
- **Context:** the Go library for a federation subgraph, gqlgen, writes Go code from the schema: where that generation
  happens had to be decided.
- **Decision.**
  - **gqlgen** (0.17.98) on `golang:1.27.4-alpine`, the binary copied alone into `alpine:3.24.4` (about 24 MB, against
    about 270 MB for the Node image), non-root, with `go.mod` and `go.sum` (every module verified by its checksum);
    Dependabot follows them.
  - **Generation in the image build,** from the schema of the brick (`go tool gqlgen generate`), so that the schema stays the
    only one and no generated file is committed. No resolver section in `gqlgen.yml`: gqlgen writes no stub, so a field
    without a resolver is a compile error that names the missing method, rather than a service that fails when the field is
    asked. For an editor, the same command runs in the service folder (the comment of `graph/resolver.go` gives it, and
    `.gitignore` of a new project ignores what it writes).
  - **Names.** `graph/resolver.go` names the types and methods that gqlgen will generate, so `create` follows gqlgen's naming
    rule, with its list of initialisms (`UserUrlItem` is `UserURLItem` in Go). The method comes from the field's name, the
    type from the type's: for `x-id`, `XIDItems` returns `[]*model.XIdItem`. A first version named both from the type and
    two names of forty-four did not compile.
  - **Like the other templates:** `/graphql` (POST only) and `/health`, no web explorer, introspection on, an entity and its
    resolver; the message of an unexpected error stays in the log (gqlgen passes it on by default: `graph/errors.go` masks
    it and lets a `*gqlerror.Error` through); a clean stop on SIGTERM.
- **Tested.** `test/create.test.ts` (sixteen names as gqlgen wrote them); CLI scenario `create-api-go`; the packed package
  ships the template; end to end on Docker Compose, a brick named `x-id` built with the printed command and queried through
  the router. Two mutations, each caught: the method named from the type, no initialisms. By hand: the names of 44 brick
  names compared with the code gqlgen generated (no difference); a Go API and a Node one composed; a field without a
  resolver stopped `dev` with the missing method, the platform unchanged; an unexpected error masked and logged, a
  `*gqlerror.Error` passed with its code; a Node API referring to an entity of the Go one; `_service` answering; `docker
  stop` immediate, exit code 0.
- **Limit.** A gqlgen update that changes its naming rule or its initialisms would break the template for some names: the
  end-to-end test builds one awkward name, and the list in `src/create.ts` says which version it comes from.
- **Not done.** A Go web brick; token checks; Kubernetes for a Go service.

## D40. A documentation site from the files of `docs/`, with its guide held to the code

- **Status:** implemented (2026-11-26); not published: enabling GitHub Pages is the owner's step
  (`docs/pre-publication-checklist.md`). Section 3 of `docs/roadmap.md`.
- **Context:** the documentation was `README.md`, 460 lines written along the milestones, and the decision log: nothing led a
  newcomer from nothing to a running platform.
- **Decision.**
  - **VitePress** 1.6.4 in `docs/`, a standalone package with its lock file (not a workspace: its dependencies are not those of
    the packages). The pages are the Markdown files of `docs/`, read in place. Vite is overridden to 6.4.6: VitePress 1 asks
    for Vite 5, whose development server has open advisories (`npm audit`: 3, then 0). Diagrams (`mermaid` 12.3.0) are drawn by
    a component of the theme, without a third-party plugin; links that leave `docs/` go to GitHub; raw HTML is off, so that
    `<name>` in a sentence stays text.
  - **The pages.** Home, a guide (`docs/guide/`: getting started, a project and its bricks, writing a service, writing a
    brick, databases queues and tokens, existing services, running, the admin, known limits), and "How it is built"
    (architecture, Keycloak, decisions, roadmap). The owner's checklist is left out.
  - **One place per fact.** The reference sections of `README.md` moved into the guide; the README keeps what plugbricks is,
    a quick start, the table of the pages, and what a contributor needs (from 463 lines to about 180).
  - **Held to the code** (`packages/create-plugbricks/test/docs.test.js`, in `npm test`): the commands of "Getting started"
    run in order against a project the generator writes, with Docker faked, and its queries are checked against the composed
    schema; every command and option the guide names is in `--help`; every manifest and fragment it shows is valid; every field
    of the manifest and every variable a provider gives is named.
  - **Publication.** The workflow `docs.yml` builds the site on a pull request that touches `docs/`, and on `main` deploys it
    only when the repository variable `PAGES_ENABLED` is `true`: until the owner enables Pages, `main` stays green and nothing
    is public. The actions are pinned by commit SHA.
- **Tested.** The site builds (a dead link between pages fails it); screenshots in headless Chrome of the home page, the guide
  and the architecture, whose six diagrams are drawn. The guide's test found two admin options missing from `--help`
  (`--issuer`, `--client-id`), now there. Three mutations, each caught: a query on a field that does not exist, an option that
  does not exist, an invalid manifest. By hand with Docker, "Getting started" from a clone: the API created, built, queried,
  changed with `dev` and queried again, `postgres` added, `down`; and the example shop (its web port changed, 8080 being taken
  on that machine): queried, its page answered 200.
- **Not tested.** The deployment itself, and whether the repository's token may deploy to Pages (a setting). The pages read on
  a phone. The commands of the other pages are checked for their names, not run.
- **Limit.** The screenshot of the admin's dependencies was from an earlier version when the site was written, and the
  page said so; the admin's screenshots were taken again on 2026-11-27.

## D41. `cache` and `object-storage`: Redis and SeaweedFS, and `args` for a service

- **Status:** implemented (2026-11-27). Two of the bricks of section 7 of `docs/roadmap.md` (chantier 12).
- **Context:** a platform often needs a cache and a place for files. Both servers are configured by their command line, which a
  manifest could not give (D11 and D13 recorded it).
- **Decision.**
  - **`services[].args`**: the arguments of the image's entrypoint, in place of its default command (Compose `command`,
    Kubernetes `args`). The entrypoint is kept, so an image still drops its privileges itself. Nothing is substituted and
    `${...}` is refused (`TEMPLATE_UNKNOWN`): a command line is visible to anyone who lists processes, and a script reads its
    values from `env` as `$NAME`.
  - **`cache` is `redis`** (`redis:8.8.4-alpine`). The server's start script writes the `default` user, with the sha256 of the
    administrator password, into an ACL file on the data volume, so the server never runs without a password and keeps the
    consumers' users across restarts. The provision task creates, per consumer, a user limited to the keys and channels
    `<consumer>:*`, with every command but `@admin`, `@dangerous`, `@search`, `FUNCTION`, `SCRIPT FLUSH` and `SCRIPT KILL`,
    and with `INFO`, which client libraries call. `@search` is removed because an index covers a prefix of keys. It gets
    `REDIS_URL` and `REDIS_PREFIX`.
  - **`object-storage` is `seaweedfs`** (`chrislusf/seaweedfs:4.55`, Apache-2.0), `weed server` with the filer and the S3
    gateway. It was chosen instead of the MinIO the roadmap named, at the owner's request. **Only the S3 port listens on the
    platform network**: master, volume and filer ask for no credentials by default, and are bound to the loopback address of
    the container (`-ip.bind=127.0.0.1`, `-s3.ip.bind=0.0.0.0`). The usage statistics the master sends by default are off
    (`-master.telemetry=false`). The administrator is the pair of keys in the server's environment. The provision task uses the
    S3 port only: it creates the bucket, the user, its policy (objects of that bucket; not the bucket's policy or ACL, not its
    deletion) and the consumer's key, chosen by plugbricks through SeaweedFS's IAM API (AWS gives no such choice), and deletes
    any other key of the user. A user cannot create keys of its own (`-s3.iam.selfServiceRequiresGrant=true`). The consumer
    gets the variable names of the AWS tools, and `S3_BUCKET`.
  - A new project ships both bricks in `bricks/`, next to `postgres`, `rabbitmq` and `nats` (D25).
- **Why Redis and not Valkey:** the roadmap and the owner named Redis. Redis 8 is under RSALv2, SSPLv1 or AGPLv3 (checked in the
  `LICENSE.txt` of 8.8.4); plugbricks does not distribute it, the platform pulls its official image. Valkey (BSD) would be the
  replacement if that licence is a problem; not tried here.
- **Tested.** On Docker Compose (`e2e-compose`, two consumers): own keys and objects read; the other consumer's refused, an
  anonymous request refused, connections to the internal ports refused; the same after a second `up`, after a restart of Redis
  alone, and after every secret was generated again (the old S3 key refused, the data kept). Removing the prefix limit of
  Redis, widening the S3 policy, or binding the internal servers to every address, each made that test fail. On a local k3d
  cluster (k3s v1.37.2, `e2e-k8s`): the same reads and refusals, the internal ports tried on the pod's own address (the
  Service forwards the S3 port only), and the data after `down` then `up`. By hand: boto3 (multipart upload, presigned link),
  the AWS SDK for JavaScript (with `forcePathStyle`; without it the name does not resolve), ioredis and node-redis, with the
  injected variables only. A capture of the traffic of each server for about 150 s from its start showed no name looked up and
  no address outside the machine's private ranges (Redis was started plainly for the capture, without the brick's script).
  Golden scenario `generate-stores`.
- **Not tested.** `arm64`. A large volume of data. An upgrade of either image over existing data. On Kubernetes, a change of
  the secrets and a restart of one server alone.
- **Limits.** A consumer can list the names of other consumers' Redis keys (`SCAN`) and channels, not read them; no memory
  quota. SeaweedFS: one server, no replication; its internal servers trust anything inside its own container; requests can wait
  about 20 s after a restart of the server alone while it is reported healthy (seen: 16 and 23 s); a consumer's name must be a
  bucket name (3 to 63 characters); its image is large. The users and buckets of a removed consumer stay, like a PostgreSQL role.

## D42. Study: a rule per field (D22, step B) with the pinned router

- **Status:** studied (2026-11-27); nothing built, and what to build is not decided.
- **Question:** what `@authenticated` and `@requiresScopes` in a brick's schema do today, and what step B of D22 would need.
- **Method.** Docker Compose, a platform made by plugbricks: `postgres`, `keycloak` (26.7.3), the router 0.372.0, the
  composer 0.68.2 (the latest published that day), two throwaway subgraphs **that check nothing** and log what they are asked,
  and a caller. The scopes were created in Keycloak by hand (`kcadm`, client scopes with `include.in.token.scope`, assigned to
  the caller as optional scopes). Neither the subgraphs nor the platform are kept in the repository.
- **What works, with no change to plugbricks.**
  - `add` accepts the directives, the rules reach `router-config.json` (`authorizationConfiguration` of
    `fieldConfigurations`), and the router applies them to tokens of the platform's provider, reading their `scope` claim.
  - A field, a type (the rule follows to every field that returns it), `@authenticated`, and the two levels of
    `scopes: [[a, b], [c]]` (a and b, or c) behaved as written. Aliases, fragments, and a fragment on an interface applied to
    a field of the protected type did not pass.
  - A refusal is HTTP 200 with the code `UNAUTHORIZED_FIELD_OR_TYPE` and the field's name: `null` where the field allows it,
    and the whole `data` null where it does not. Without a token, with a provider, the answer stays 401 (D19).
  - A refused mutation is not sent to its subgraph. When one operation asks for an allowed and a refused mutation, the allowed
    one **runs** and `data` can still be null.
  - A **protected query field is still fetched** from its subgraph, and removed by the router: a resolver runs for a caller
    who will not see its result.
  - Without an identity provider the router refuses every protected field (`not authenticated`), an unsigned token included.
  - Keycloak refuses a scope that is not assigned to the client (`invalid_scope`).
- **What gets through. Two ways, both observed, and `add` says nothing about either.**
  1. **Through an interface.** `price` protected on `Product`, which implements `Priced { price }`: `{ priced { price } }`
     returned the price to a token without the scope. Declaring the same rule on the interface's field closed it.
  2. **Through a derived field.** Another subgraph's `priceWithTax @requires(fields: "price")`, with no rule, returned the
     price plus tax to a token without the scope. Declaring the rule on `priceWithTax` closed it.
- **What the router does not cover.** A request sent to a subgraph from inside the platform got every protected field: the
  rule exists in the router only, until each API checks it too (as D20 and step A do).
- **What step B would take** (a proposal, for the owner):
  1. **Guard what a person can already write:** `add` refuses, or warns about, a field that reads a protected one without a
     rule of its own: an interface field implemented by a protected field, and a field whose `@requires` names one. Small,
     and useful before anything else, since the directives already take effect.
  2. **The scopes in Keycloak:** a way for a brick to say which scopes of an API it needs (its `dependencies`, as the roles
     of step A), and the provision task creating the client scopes and assigning them.
  3. **The check in the APIs:** the same rules, applied to a direct call, in the example APIs and the `create` templates.
  4. Say in the output of `add` that protected fields are refused to everyone while no provider is installed.
- **Not tested.** Kubernetes. Scopes assigned as default ones (no `scope` asked in the token request). Tokens of people.
  Another provider than Keycloak. Unions, subscriptions, gRPC and external subgraphs. The router configuration compared with
  `wgc` with these directives. Any check in an API.

## D43. Composition refuses a rule per field that can be gone around

- **Status:** implemented (2026-11-27). The first of what D42 proposed.
- **Context:** the router applies the rule of the field it is asked for, (type written in the query, field). D42 saw two ways
  around; trying every shape of protected data against the pinned router, without a token, showed more: **a whole protected
  type came out through a union or an interface** (`{ results { ... on Secret { code } } }`), and a type implementing a
  protected interface was open when asked for by its own name. The composer accepts all of them silently.
- **Decision.** After composing, plugbricks refuses (`AUTHORIZATION_BYPASS`, one issue per place, with the rule to write and
  the file) a schema where:
  1. a field of an interface asks less than that field of a type that implements it, or the interface asks something that
     none of those types asks;
  2. a field returns a protected type, or an interface or a union that can be one, without that rule;
  3. a type implements a protected interface without its rule, unless the implementers carry it between them;
  4. a field with `@requires` asks less than a field it reads, at any depth of its selection.
  "Less" compares the sets of scopes: a rule is enough when every caller it lets through also satisfies the other one. It is a
  refusal and not a warning because the directive already takes effect, and its author expects the data to be closed. It runs
  wherever plugbricks composes: `add`, `enable`, `remove`, `generate`, `up`, `dev`. A schema without these directives is not
  affected.
- **Tested.** `test/authorization.test.ts`, one case per shape; removing any of the checks, or accepting any rule as enough,
  made it fail. Golden scenario `add-authorization-bypass`. On the pinned router, a schema with 14 ways to protected data: 8 of
  them gave it away without a token; the check named those; with the rules it asked for, all 14 were refused. The two schemas
  of D42 are refused for the two fields D42 saw.
- **Limits.** What was tried is what is checked: `@interfaceObject`, subscriptions and gRPC subgraphs with these directives
  were not tried. It says nothing about a request that goes to a subgraph directly. The rule it asks for can be stricter than
  wished: a union of a public and a protected type needs the rule on the field that returns it (split the field otherwise). A
  platform that already holds such a schema is refused at its next `generate`.

## D44. `dependencies[].scopes`: the platform gives a consumer's client the scopes of protected fields

- **Status:** implemented (2026-11-27). The second of what D42 proposed.
- **Context:** the router reads the `scope` claim; the scopes had to be created in Keycloak and assigned by hand.
- **Decision.**
  - A dependency may list `"scopes": ["catalog:price"]`: what the brick's tokens need to read or change the protected fields
    of that dependency. The names follow the pattern of the roles (D22).
  - **A dependency gives only its own scopes.** Each one must be asked by a rule of that dependency's schema, or `add`,
    `enable`, `dev` and the plan refuse it (`DEPENDENCY_SCOPE_UNKNOWN`), whichever of the two bricks comes last. A client
    scope is a name of the whole realm: without this, listing any dependency would give any scope, another API's included.
  - The provider's provision task receives `SCOPES` (the template `${consumer.scopes}`); `create-client.sh` creates a scope the
    realm lacks, with `include.in.token.scope`, and assigns it as a **default** scope of the consumer's client: its tokens carry
    it without the request naming one, so no code changes.
  - Nothing is given without an enabled provider of `oidc`, or while the dependency is not installed.
- **Tested.** Plan tests; golden scenario `add-dependency-scope-unknown`, and the three scenarios with Keycloak show the new
  variable. By hand on Docker Compose (Keycloak 26.7.3, router 0.372.0, two throwaway subgraphs): the consumer that lists
  `catalog:price` and `catalog:cost` read the protected fields with a plain token request, was refused a mutation whose scope
  it did not list; the consumer that lists none was refused every protected field; a second `up` changed nothing.
- **Not tested.** Kubernetes. No automated end-to-end test with Keycloak for the scopes. A scope that already exists in the
  realm without `include.in.token.scope` (its tokens would lack it).
- **Limits.** **A scope is never taken back** (like a grant, D22): remove it in Keycloak. **Two APIs that name the same scope
  share it**: a consumer given it for one holds it for both; name scopes after the API (`catalog:price`). The admin does not
  show the scopes. Tokens of people are not covered. A platform that already runs the `keycloak` brick gets the new script
  by `remove` then `add`.

## D45. The example APIs apply the rules per field themselves

- **Status:** implemented (2026-11-27). The third of what D42 proposed (option A: in the APIs).
- **Context:** the router applies `@authenticated` and `@requiresScopes`, and a call that goes past it did not meet them (D42).
  D20 and D22 already settled that an API checks the token itself.
- **Decision.** `enforceFieldRules` in `auth.ts` (the same file in `apis/orders-api` and `apis/shipping-api`) wraps the resolver
  of every field that a rule concerns, and `createApp` always applies it. A field is resolved only for a caller that
  satisfies **every** rule among: its own, that of the type it returns, that of the type it belongs to (an entity reached
  through `_entities` has no field above it), and that of the same field on an interface its type implements. The caller's
  scopes are the `scope` claim of the verified token. A refused field is a `FORBIDDEN` error at its place: null where the field
  allows it, the nearest nullable parent where it does not, as the router does; a mutation that is refused does not run.
  Without a token check there is no caller, and a protected field is refused (the router does the same without an identity
  provider). A rule that cannot be read refuses.
- **Why per field and not for the whole operation:** behind the router, a request can ask a subgraph for fields the caller will
  not see (D42: it fetches them and removes them); refusing the whole request would turn a null into a lost response.
- **Tested.** `apis/orders-api/test/field-rules.test.ts` (13 cases, no database): scopes as sets, `@authenticated`, a type, an
  entity, an interface, an interface returned, an unreadable rule, a mutation; removing each of the six parts made a test fail.
  The scope claim read from a signed token. The two APIs keep the same `auth.ts` (a test). Their own suites still pass (45 and 17).
- **Not tested.** A real router and Keycloak against an API that declares such a rule: the example schemas declare none, so the
  code is exercised only on schemas of the tests. `execute` is called directly, not through the HTTP server of `createApp`
  (whose context carries the caller, which the `createdBy` test already shows). The published images `0.1.0` do not have it: it
  needs `0.1.1`.
- **Limits.** Only the two Node examples. The `create` templates (Node, Python, Go) check no token at all (D28), so they check no
  rule either; a service in another language has to do the same by itself. The check is per field and does not see a
  `@requires` read by another subgraph: that is D43's refusal. Subscriptions are not covered.

## D46. The services `create` writes check the token (Node, Python, Go)

- **Status:** implemented (2026-11-27). Stage 1 of what D45 left: the roles (D22) and the rules per field (D45) are not in the
  templates.
- **Context:** the example APIs check the token themselves (D20), so that a call past the router gets nothing; a service made
  by `create` did not, and an API written from it was open to any service of the platform.
- **Decision.**
  - The manifest `create` writes asks for `oidc` as an option (`optional`, 300 s, as the examples): without a provider nothing
    changes, with one the platform gives the service `OIDC_ISSUER`, `OIDC_JWKS_URL` and `OIDC_AUDIENCE` and the router
    requires the token.
  - Each template carries the same check in its own file (`src/auth.ts` with `jose`, `auth.py` with PyJWT, `auth.go` with
    `golang-jwt` and `keyfunc`): `Authorization: Bearer <jwt>`, RS256 only, the issuer, the audience (a list holding it is
    fine), `exp` and `sub` required. A request without a valid token gets `401`, `{"errors":[{"message":"unauthorized"}]}` and
    `WWW-Authenticate: Bearer realm="plugbricks"`; `/health` is open. None of the three variables set: no check. Some set and
    not all: the service stops and names what is missing, never a value.
  - A resolver gets the verified caller (subject, name, scopes), the same fields as the example APIs.
  - The new dependencies are pinned: `jose` 6.2.18, PyJWT 2.15.1 with `cryptography` (the lock file with hashes was compiled again
    with pip-tools), `golang-jwt/v5` 5.3.1 and `keyfunc/v3` 3.9.2 (`go.sum`).
- **Tested.** `e2e-compose` ("the services written by create check the token"): the three services built from what `create`
  writes, a JWKS served by a busybox of the network, 15 kinds of token (valid, scheme in capitals, audience as a list, garbage,
  not a bearer, other audience, other issuer, expired, no expiry, no subject, other key, `alg: none`, HS256 with the public key
  as the secret, a key id nobody published): the same answers in all three; no provider: 200; a partial configuration: the
  service stops and names what is missing. Removing the audience, the expiry or the subject check in a language made the test
  fail. Golden scenarios `create-api*` show the new `requires`.
  By hand, on Docker Compose with the `keycloak` brick and the router: a caller's token gave `200` through the router on the
  three services, no token `401`, and a call past the router answered `401` without the token and `200` with it.
- **Not tested.** A key that rotates, and an identity provider that is not up when the service starts. **Go refetches the keys for an unknown key id at most every 5
  minutes** (the default of `keyfunc`): after a rotation, or a start before the provider, a valid token can be refused for up to
  5 minutes; the platform makes a consumer wait for its provider (`requires.oidc`), which avoids the second. Kubernetes.
- **Limits.** Only the token (the roles came with D48): no rule per field (D45): a created service answers every field to
  any valid token. A service created before this change keeps its old code; copy `auth.*` and the lines of `main.*` by hand.
  An image of a created service gets bigger in Python (`cryptography`).

## D47. `up` no longer says "up" for a router that has no port

- **Status:** implemented (2026-11-27). A bug found while testing D43, older than it.
- **Context:** with the router port held by another program or container, the first `up` failed, and the router container stayed
  *created*. The second `up` started it: it ran with **no published port** (`docker inspect`: no port bound), and plugbricks said
  "Platform is up". Seen on Docker 28, which also words the refusal differently ("failed to bind host port 127.0.0.1:4000/tcp:
  address already in use"), so the first `up` printed Docker's raw error instead of `HOST_PORT_BUSY`.
- **Decision.**
  - `HOST_PORT_BUSY` knows the Docker 28 wording.
  - When a refusal names the router's port or a web brick's, plugbricks removes that container (stopped first, its volumes
    kept), so the next `up` creates it again with its port, once the port is free.
  - After a Compose `up` that succeeds, the router and the services of web bricks must run with the port the plan gives them;
    otherwise `HOST_PORT_NOT_PUBLISHED`, and the container is removed in the same way. It is a net for a container left by an
    earlier version or by anything else.
- **Tested.** Golden scenarios `up-compose-router-port-busy-docker28` and `up-compose-router-not-published` (the commands run);
  removing any of the four parts made one fail. On Docker 28 with a host program, then another container, holding port 4000: the
  two `up` gave `HOST_PORT_BUSY`, and once the port was free the next `up` published it and the router answered 200.
- **Not tested.** `HOST_PORT_NOT_PUBLISHED` against a real container in that state (the fix prevents making one). Docker
  Desktop, Podman, a web brick's port. Kubernetes (a port-forward, not a published port).


## D48. The services `create` writes apply the roles of an operation (Node, Python, Go)

- **Status:** implemented (2026-11-27). Stage 2 of what D45 left: the rules per field (D45) are still not in the templates.
- **Context:** D22 gives an API the roles a token needs, per class of operation (`authorization` in the manifest); the example APIs
  apply them (D22), the services `create` writes only checked the token (D46).
- **Decision.**
  - Each template reads `AUTHORIZATION_QUERIES_ROLE`, `AUTHORIZATION_MUTATIONS_ROLE` and `OIDC_CLIENT_ID`, which the platform
    injects when the manifest has an `authorization` block, and the caller gets `client` (`azp`) and `roles`
    (`resource_access.<client>.roles`, by client; anything that is not a list of strings is ignored). Only the roles of the
    service's own client count: not another client's, not a realm role.
  - An operation whose class asks for a role the caller lacks is refused before any resolver runs: `403`, the error code
    `FORBIDDEN` and the message `forbidden: this token does not carry the role "<role>" of client "<client>"`, the same in the
    three languages. The operation that runs decides (`operationName`), not the document; introspection and `__typename` are
    part of the class; a class this service does not know (a subscription) is refused.
  - Node: a Yoga plugin (`onExecute`), as the examples. Python: a middleware of ariadne on the root fields, and the answer's
    status rewritten to 403 once one was refused (ariadne says 400 for a result with no data). Go: `AroundOperations` of gqlgen,
    and a response writer that does the same.
  - Roles set without the token check, or without `OIDC_CLIENT_ID`, stop the service and say so ("incomplete authorization
    configuration"): serving with a rule that cannot be applied would open it.
  - **The manifest `create` writes still has no `authorization` block**: declaring roles by default would lock out every caller
    the moment a provider is installed. The author adds the block when they want it (`docs/guide/capabilities.md`).
- **Tested.** `e2e-compose` ("the services written by create check the token and the roles"): the three services built from what
  `create` writes, a `Mutation` added to each, with roles `read` and `write` on a client: no token 401; no role, one role, the
  other, both, for a query and for a mutation (403 `FORBIDDEN`, no data; 200 with the data); the role of another client, a realm
  role, roles that are a string or numbers, no `resource_access`: 403; two operations in one document with the first or the
  second chosen; a query in the URL without the role is not answered with data; roles without the token check and without the
  client stop the service. The same answers in the three. Taking the mutation role from the query role (Node), accepting the role
  of any client (Python), reading roles under the token's own `azp` (Go) each made the test fail.
- **Not tested.** With the router and Keycloak (the role names come from the manifest, as for the examples, D22); a subscription
  (the templates serve none); Kubernetes.
- **Limits.** The class of operation only; the rules per field came with D49. A service created before this change keeps its old code; copy `auth.*` and the lines of `main.*` by hand.

## D49. The services `create` writes apply the rules of their schema per field (Node, Python, Go)

- **Status:** implemented (2026-11-27). Stage 3, the last of what D45 left for the templates.
- **Context:** the router applies `@authenticated` and `@requiresScopes` (D42), the example APIs apply them for a call that goes
  past it (D45); a service made by `create` answered every field to any valid token.
- **Decision.** The three templates apply the same rules as D45, for every call:
  a field is resolved only for a caller that satisfies the rule of the field, the rule of the type it returns, the rule of the type
  it belongs to (a type reached through `_entities` has no field above it) and the rule of the same field on an interface the type
  implements. A refused field is an error `FORBIDDEN` at its place (`forbidden: this token lacks what <Type>.<field> asks for`),
  null where the field allows it and the nearest nullable parent where it does not; the status stays 200. With no token check
  there is no caller, and a protected field is refused (`not authenticated`), as the router does without a provider.
  - Node: the resolvers of the schema are wrapped (`enforceFieldRules`). Python: a second middleware of ariadne
    (`field_rules_middleware`), with the status of a result with no data brought back from 400 to 200. Go: `AroundFields` of
    gqlgen (`RequireFieldRules`), the rules read from the schema the generated code carries.
  - Nothing is on by default: the schema `create` writes has no rule and imports `@key` only. The author adds
    `"@authenticated", "@requiresScopes"` to the `@link` import and writes the rules (`docs/guide/capabilities.md`).
- **Tested.** `e2e-compose` ("the services written by create check the token and the roles"): the three services built from what
  `create` writes, an item with a rule on its type (`items:read`), and fields asking for `items:secret` or `admin` (OR), for `a`
  and `b` (AND) and for a verified token: six combinations of scopes, each with the data it allows and one error for each refused
  field of each item; a token without the scope of the type (the field that returns it is refused, also for `__typename`);
  the type through `_entities` with and without its scope; no token check: `not authenticated`. The same answers in the three.
  Removing the rule of the type it belongs to (Node), making the rules of a field "any of them" (Python) and removing the rule of
  the type a field returns (Go) each made the test fail.
- **Not tested.** `@authenticated` refused on its own (a caller always held a token in the test); `@interfaceObject`,
  subscriptions. The rule of an interface, the router with Keycloak and Kubernetes: since covered, see D50. The check in
  `plugbricks add` that refuses a schema where a rule can be gone around (D43) applies to a created brick as to any.
- **Limits.** A service created before this change keeps its old code; copy `auth.*` and the lines of `main.*` by hand.
  What a schema that uses a rule without importing its directive does was not tried in the three languages.

## D50. The created services, tried with an interface, behind the router and Keycloak, and on k3d

- **Status:** tests added (2026-11-27). No change to the product.
- **Context:** D46 to D49 were tried on the services alone, with a JWKS and made-up tokens, on Docker Compose.
- **Decision.** Three tests close the gaps:
  - `e2e-compose` (the created services, D46 to D49): the item now implements an interface whose field has a rule of its own
    (`@requiresScopes` on the interface, none on the type's field): refused without that scope, given with it, in the three
    languages. Removing the interface rule in each language made the test fail.
  - `e2e-oidc`: a Node service written by `create`, given roles and rules, behind the router and the `keycloak` brick, with a
    caller brick of its own. The caller's token holds the role of the queries on the service's client and the two scopes its
    dependency lists (D22, D44), and no other; the router gives and redacts the fields; the service applies the same rules
    to a call from its own container; a mutation is refused until the operator grants the role with `kcadm`, then passes with a
    token asked afterwards. Letting every role through, or protecting no field in the service, made the test fail.
  - `e2e-k8s`: the same scenario on k3d, the service's image imported into the cluster, the router and Keycloak reached
    through port-forwards. Letting every role through made it fail.
- **Observed.** The router asks the subgraph for a protected field and then redacts it: with a service that applies the rules,
  the answer carries the router's `UNAUTHORIZED_FIELD_OR_TYPE` errors and, inside its `Failed to fetch from Subgraph` error, the
  service's `FORBIDDEN` ones. The data is the same with or without the second.
- **Not tested.** The Python and Go services behind the router, Keycloak or on k3d (their token check, roles and rules are
  tried alone, on Docker Compose); a rule on an interface behind the router (`plugbricks add` refuses the schema of the first
  test, D43); `@authenticated` refused on its own.
- **Limit.** On the first run of one mutation on k3d, `up` failed for a reason that was not kept; the same run, and the healthy
  one, passed or failed as expected afterwards.

## D51. Private registries: credentials on Kubernetes, a mirror for third-party images, the router's image

- **Status:** accepted and implemented (2026-11-29), with the two recommendations put to the owner: a mirror prefix
  per source registry, and the refusal of unlisted registries as an option, off by default. Proposed on 2026-11-28.
  Phase E1 of section 10 of `docs/roadmap.md`.
- **Context:** a company keeps its images in its own registry (Harbor, GitLab, Artifactory), often as the only one its
  machines and clusters may reach. A manifest could already name any registry (`harbor.example.com/library/postgres:16.4`)
  as long as the image is pinned, and on Docker Compose the pull uses the credentials of the machine (`docker login`).
  Three things stopped it on the way: the Kubernetes driver rendered no `imagePullSecrets`, so a private image could
  not be pulled by a cluster that did not already hold the credentials; the example bricks pull from Docker Hub
  (`postgres`, `busybox`, `curlimages/curl`, `rabbitmq`, `nats`, `redis`, `chrislusf/seaweedfs`), which limits anonymous
  pulls per address and which a closed network does not reach; and the router's image was a constant of the code
  (`ROUTER_IMAGE` in `src/drivers/common.ts`, `ghcr.io/wundergraph/cosmo/router` pinned by digest).
- **Decision.** Three optional fields of `platform.json`; without them, nothing changes in what is rendered.
  - **`registries`**: `{ "harbor.example.com": { "secret": "harbor" } }`, keyed by host (with its port). The
    credentials are never in `platform.json`: they are in `.secrets/registries/<secret>.env`, a `username=` line and a
    `password=` line, the value being everything after the first `=` (a Harbor robot account is named `robot$...`, a
    GitLab token has dashes; `secrets.env` takes letters and digits only, so they have their own file). Kubernetes:
    one `kubernetes.io/dockerconfigjson` Secret per secret name, `plugbricks-registry-<secret>`, in
    `.secrets/k8s-secret.yaml` beside the platform's Secret, and `imagePullSecrets` on every pod with an image on that
    registry (its containers and its init containers), the router's too. One secret may serve several registries (one
    account on a registry and on its mirror): its Secret then holds them all. Compose: nothing rendered; the machine's
    `docker login` pulls. A registry without `secret` is only listed, for `onlyListedRegistries`.
  - **`images.mirror`**: per source registry, the prefix that replaces it at render time:
    `{ "docker.io": "harbor.example.com/dockerhub", "ghcr.io": "harbor.example.com/ghcr" }`. One prefix per source
    registry (the owner's choice) is what a Harbor proxy cache project and a GitLab dependency proxy are: each proxies
    one upstream. An image without a registry is on `docker.io` (and `index.docker.io`, `registry-1.docker.io` are
    read as `docker.io`); an official one gets its `library/` namespace, which Harbor needs in the path ("to pull
    official images, include the library namespace", Harbor's "Configure Proxy Cache"). So `postgres:16.4-alpine`
    becomes `harbor.example.com/dockerhub/library/postgres:16.4-alpine`. The path, the tag and the digest are kept:
    the mirror must serve the same bytes. The mirror applies to every image of the plan: services, wait and provision
    tasks, the router and its wait for oidc; and to the images `doctor` and `export` list. A prefix that names no
    registry host (`dockerhub` alone) is refused, `IMAGE_MIRROR_INVALID`.
  - **`images.onlyListedRegistries`** (`false` by default, the owner's choice): an image whose registry, once
    mirrored, is not a key of `registries` is refused, `IMAGE_REGISTRY_NOT_LISTED`, naming the image, what uses it and
    the fix (a mirror for its registry, or listing it). `add` checks the new brick's images (and writes nothing);
    `generate`, `up` and `export` check the whole plan, the router included.
  - **`router.image`**: the router's image instead of the pinned one, for a mirrored or a company-built router;
    accepted only with a sha256 digest (`ROUTER_IMAGE_NOT_DIGEST`), since D9 checked one version and only a digest
    says it is that one. The mirror applies to it too. `doctor` warns when its tag is not the pinned version.
  - **`doctor`**: on Compose, that the Docker client is logged in to each registry with a `secret` that the images use
    (an `auths` or `credHelpers` entry of its `config.json`, `$DOCKER_CONFIG` honoured; the fix is `docker login
    <host>`); on Kubernetes, that each one's credentials file is there and complete. `generate --runtime k8s` refuses
    without them, `REGISTRY_CREDENTIALS_MISSING`, naming the file to write.
  - **`export`** (D34): the pull Secrets go with the other secrets: in `secret.example.yaml` with `CHANGE-ME`
    placeholders, and with their values only with `--with-secrets`.
- **Tested:** `test/registries.test.ts` (the reading of an image as a registry reads it, the mirror, the rendered
  Compose and Kubernetes files, the pull Secret only on the pods of its registry, the refusals, export, doctor with a
  fake docker and kubectl). On the real Docker, on 2026-11-29: a `registry:2.8.3` run as a pull-through cache of
  Docker Hub on `127.0.0.1:5001`, `images.mirror` `{ "docker.io": "localhost:5001" }`, and `up` of a platform with
  `postgres`: the container ran `localhost:5001/library/postgres:16.4-alpine`, healthy, and the image's digest
  (`sha256:5660c2cb...`) was the one Docker Hub gives for `postgres:16.4-alpine`. Not tried: a real Harbor and a real
  cluster pulling with the Secret (no cluster on this machine); the Secret is the format `kubectl create secret
  docker-registry` writes.
- **Left for later:** the credentials from a vault (D54); the example bricks keep Docker Hub, which a mirror covers.

## D52. Kubernetes with the rights of a namespace, not of the cluster

- **Status:** accepted and implemented (2026-11-29), with the recommendation put to the owner: in a namespace that is
  given, every object carries the platform's name as a prefix. Proposed on 2026-11-28. Phase E1 of section 10 of
  `docs/roadmap.md`.
- **Context:** `up --runtime k8s` applied a Namespace named after the platform, then everything inside it. In a
  company a developer, or a CI account, is usually given one namespace and the rights to use it, not the right to
  create namespaces; the first `kubectl apply` was then refused and nothing ran. And `down` deleted everything with
  plugbricks' label in the namespace, which in a shared one would have taken another platform's objects with it.
- **Decision.**
  - **`kubernetes.namespace`** in `platform.json`, and **`--namespace`** for one run (it wins over the file), with
    `generate`, `up`, `down`, `status`, `admin`, `doctor`, `logs`, `exec` and `export`, and only with
    `--runtime k8s`. A name Kubernetes would refuse is refused (`K8S_NAMESPACE_INVALID`, and the schema's pattern).
    That namespace is used as it is: no `namespace.yaml` is rendered, applied or exported, and plugbricks never
    creates, labels or deletes it. Without one, nothing changes: `up` creates a namespace named after the platform.
  - **The prefix** (the owner's choice): in a namespace that is given, every runtime name starts with
    `<platform>-`: Deployments, Services, PersistentVolumeClaims, ConfigMaps, the router and its ConfigMap, the
    platform's Secret (`<platform>-plugbricks-secrets`) and the pull Secrets of D51. Two platforms never collide in a
    shared namespace, whatever their bricks. The plan carries the prefix (`namespace` and `namePrefix`), so the
    addresses follow the names: `${provider.host}`, the subgraphs the router calls, the oidc keys it fetches, the
    `GRAPHQL_URL` of a web brick. The length limit of a name (63) is checked with the prefix. The brick label
    (`plugbricks/brick`) and the containers inside a pod keep their names, except the router's container, named after
    its Deployment; the `plugbricks/service` label is the prefixed name. Docker
    Compose never gets the prefix: a Compose project is already its own.
  - **Only this platform's objects**: `down`, the cleanups of `up` (a removed brick, the router when the last subgraph
    goes) and `status --runtime` select `app.kubernetes.io/managed-by=plugbricks` and
    `app.kubernetes.io/part-of=<platform>`, in every namespace, given or not. `status --runtime` reports the
    namespace it read (`namespace`, a key added to version 1 of its schema, Kubernetes only).
  - **`doctor`** asks `kubectl auth can-i`, in the namespace, for what `up` and `down` do: `get`, `create`, `patch` and
    `delete` on Deployments, Services, ConfigMaps, Secrets and PersistentVolumeClaims, and `list` on Pods; without a
    namespace that is given, also `create namespaces`, and when only that one is missing the fix is to ask for a
    namespace and name it in `kubernetes.namespace`.
- **Not done:** a check that another folder with the same platform name does not already use the namespace (the same
  name gives the same prefix, as two Compose projects of the same name share their containers; `doctor` checks that
  on Compose, D31). Moving a running platform into a given namespace is a `down`, the change, and an `up`: the
  volumes of the old namespace stay there, under their old names.
- **Tested:** `test/namespace.test.ts` (the rendered names, namespaces and addresses, `--namespace` over the file, the
  refusals, `up`, `down`, `logs`, `exec` and `export` with a fake kubectl), the `doctor` test of the rights, and the
  scenarios whose selectors now name the platform. Against a real cluster, in CI only (no cluster on this machine,
  `test/e2e-k8s.test.ts`): a namespace created beforehand, an account bound to the `edit` role in it only (it may not
  create namespaces), two platforms brought up in it with that account, `doctor` finding every right, and `down` of
  one leaving the other running and the namespace in place.

## D53. Environments: one platform, its values for development, staging and production

- **Status:** accepted and implemented (2026-12-04), stage 1: what platform.json already holds. The values of D54 (the vault,
  `kubernetes.externalSecret`) and of D57 (`kubernetes.router`, `kubernetes.nodeSelector`, `kubernetes.tolerations`, and a
  brick's `kubernetes`) joined the overlay with those decisions (2026-12-05).
  Proposed on 2026-11-28. Phase E2. Item 2 of section 6 of the roadmap.
- **Context:** `platform.json` holds one set of values. A team runs the same platform on a laptop, in a test cluster and
  in production, with other ports, addresses, image registries and identity providers; without this that means three
  platforms kept in step by hand.
- **Decision.** `environments/<name>.json` next to `platform.json`: an overlay of the fields that may differ. `--env <name>`
  (or `PLUGBRICKS_ENV`) reads `platform.json` with that overlay on top, for `generate`, `up`, `down`, `status`, `doctor`,
  `logs`, `exec` and `export`. Without either, nothing changes. The bricks, their versions and the lock stay common: the same
  platform, not three.
  - **What an overlay may hold:** `router` (port, image), `registries`, `images`, `kubernetes` (namespace), `network` (D63),
    and, for a brick that is installed, `enabled` and `webPort`. Objects are merged field by field; anything else (a number,
    a text, a list) is replaced. **What it may not:** the platform's `name`, a brick that is not installed (it would be a
    second platform), a brick's `source`. Each is refused with the name of the file (`ENVIRONMENT_FIELD_NOT_ALLOWED`,
    `ENVIRONMENT_UNKNOWN_BRICK`). What comes out is then validated as a whole, by the same schema and the same checks as
    `platform.json` (a proxy with a password is refused in an environment too).
  - **One lock for every environment** (the owner's question, answered with the recommendation: the same versions
    everywhere; what is tested in staging is what runs in production).
  - **An environment may switch off an installed brick** (`"bricks": { "mail": { "enabled": false } }`, the mail catcher of
    development), not remove one: the brick stays installed and locked, with its volumes, as `disable` leaves it. A brick
    that another one needs cannot be switched off for one environment either: the plan refuses it (`PROVIDER_DISABLED`, as `enable`
    does). Building this found that a platform.json edited by hand with `"enabled": false` on a needed provider failed with a
    TypeError, not a refusal: the plan now says it.
  - **A project read with an environment is never written back.** The commands that change `platform.json` or the lock
    (`add`, `create`, `remove`, `enable`, `disable`) refuse `--env` and ignore `PLUGBRICKS_ENV` (a variable is set for a whole
    shell); the code refuses too (`ENVIRONMENT_READ_ONLY`), since an overlay copied into `platform.json` would silently make an
    environment the platform. The one write that follows `up --env`, the confirmation of a prune, changes the lock only.
  - `status` and `doctor` say which environment they read (`Platform demo (environment staging)`; `environment` in
    `status --json`, absent without one). `admin` does not take `--env`: it serves one project for as long as it runs.
- **Left as it is.** `.generated/` and `.secrets/` are the project's, not an environment's: `generate --env staging` then
  `generate --env production` leaves the files of the last one. Compose names its project after the platform, so two
  environments on one Docker engine are two runs of the same one; the environments that matter are on other clusters or
  namespaces (`kubernetes.namespace` in the overlay). Secrets per environment are D54.
- **Options considered.** One `platform.json` per environment (simple, but the bricks drift apart); Helm-style value files on
  top of `export` (the bricks would no longer be checked per environment).
- **Checked.** `test/environments.test.ts`: the merge, what is refused, that nothing is written back (with the guard removed
  the test fails), the commands, Compose and Kubernetes renderings, the company network of one environment only.

## D54. Secrets from a vault, not only from a file

- **Status:** accepted and implemented (2026-12-04), stage 1: a Secret that the company creates, on Kubernetes. Stage 2, the
  `ExternalSecret` that fills it, and stage 3, the rotation (`plugbricks secrets rotate`), implemented on 2026-12-05. Stage 4
  on 2026-12-09: SOPS, an encrypted secrets file that is committed (see "Stage 4" below). Proposed on 2026-11-28. Phase E2. Item 2 of section 6 of the roadmap.
- **Context:** the passwords plugbricks generates are written to `.secrets/secrets.env` and `.secrets/k8s-secret.yaml`,
  restricted to the user (D6). This is right on a laptop; in production a company keeps secrets in a vault (HashiCorp
  Vault, a cloud secret manager), rotates them, and does not let them sit in a file of a working copy.
- **Decision (owner's answers: the recommendations).** Stage 1 is not the `ExternalSecret` of the proposal but what it needs
  and what every other way of filling a Secret also needs: **the pods read a Secret that the company creates**.
  - **`kubernetes.secret`** in `platform.json` (and so in an environment overlay, D53) names a Secret of the namespace. It is
    used as it is, never prefixed (it is the company's, not plugbricks'). The company creates it with its own tools:
    External Secrets Operator, a CSI driver, Sealed Secrets, or by hand. Without the field, nothing changes.
  - **plugbricks then generates no value and writes no Secret.** `generate --runtime k8s` creates no `.secrets/secrets.env`,
    writes no `.secrets/k8s-secret.yaml` (one left by a platform that generated its own is removed; the pull Secrets of the
    registries, D51, stay in it when there are some), the pods reference the named Secret, and an export (D34) holds none
    of the platform's secrets whatever `--with-secrets` says; its README says which Secret to create. Docker Compose keeps
    its file: the field is Kubernetes'.
  - **`up` checks before it applies.** It reads the names of the keys of the Secret (`kubectl get secret --output
    go-template`, never a value) and refuses, with nothing started, when the Secret does not exist
    (`K8S_SECRET_NOT_FOUND`) or lacks keys (`K8S_SECRET_KEYS_MISSING`, naming them). Without it the pods would sit in
    `CreateContainerConfigError`. A refusal of the cluster (rights) is reported as it is, not taken for a missing Secret.
  - **`plugbricks secrets list [--runtime k8s] [--json]`** names the secrets the platform reads, by variable, with what each
    is (`postgres/superuser_password`): with the field, the keys the Secret must hold. Read-only; no value is read or printed.
  - **Why this first.** The provision tasks and the pods read the same variables whoever filled the Secret, so nothing in a
    brick changes (the open question of the proposal, how a provision task reads a value it no longer generates, has this
    answer: as it always did). It works with any operator and does not depend on a version of a CRD.
- **Left, and why.**
  - ~~**`ExternalSecret`.**~~ Done on 2026-12-05, stage 2 below.
  - ~~**Rotation.**~~ Done on 2026-12-05, stage 3 below.
  - ~~**SOPS for Compose.**~~ Done on 2026-12-09, stage 4 below.
  - ~~**`doctor`** does not check the Secret yet (`up` does).~~ Done on 2026-12-04: `doctor` reads the names of its keys as `up`
    does (the same function), and says that it is missing, which keys it lacks (a `problem`, with `secrets list` as the fix),
    or that it cannot be read (a `warning`: the account may not get secrets). Checked in `test/existing-secret.test.ts`.
- **Stage 2: the `ExternalSecret` (2026-12-05, the recommendations).** On top of stage 1, not instead of it: the pods still read
  the Secret that `kubernetes.secret` names, and `kubernetes.externalSecret` says where its values come from.
  - **`kubernetes.externalSecret: { store, storeKind?, key, refreshInterval? }`**, which the schema refuses without
    `kubernetes.secret`. `generate --runtime k8s` writes `.generated/k8s/external-secret.yaml`: an `ExternalSecret` of
    `external-secrets.io/v1` (v1beta1 is no longer served since 0.17.0), named as the Secret, with the platform's labels,
    `target.creationPolicy: Owner` (the operator creates the Secret and owns it), and **one `data` entry per variable**, read
    from the property of that name of `key`. Not `dataFrom.extract`: a property missing in the vault is then the operator's
    error, named, instead of a key that `up` finds missing after the fact; and no other property of the vault is copied.
    `storeKind` is `SecretStore` (of the namespace) by default or `ClusterSecretStore`; `refreshInterval` is `1h` by default,
    a Go duration. Nothing is rendered when the platform reads no secret.
  - **`up` applies it first, then waits** (`kubectl wait --for=condition=Ready`, 60 s in all) and reads the names of the keys
    of the Secret, as in stage 1. An `ExternalSecret` that was `Ready` before this apply may not have read a new property yet,
    so the keys are looked at again every 2 s until the deadline. A cluster without the operator (`no matches for kind`) is
    `K8S_EXTERNAL_SECRETS_NOT_INSTALLED`; an `ExternalSecret` that the operator cannot fill is `K8S_EXTERNAL_SECRET_NOT_READY`
    with the message of its `Ready` condition. Both refuse with nothing of the platform started.
  - **`down` keeps it**, as it keeps every secret: deleting it would delete the Secret it owns. Removing
    `kubernetes.externalSecret` leaves the last one in the cluster, for the company to delete.
  - **`doctor`** checks that the cluster serves `external-secrets.io/v1` (`kubectl api-versions`, which any account may read),
    reads the `Ready` condition of the `ExternalSecret` once `up` has applied it, and asks `kubectl auth can-i` for get,
    create, patch and watch on `externalsecrets.external-secrets.io`. Before the first `up`, a Secret not there yet is not a
    problem: `up` creates it. `secrets list` names the key and the store; an export holds the file, and its README applies and
    waits for it before `resources.yaml`.
  - **Checked.** `test/external-secret.test.ts` (the rendering, the schema's refusals, the order and the waits of `up`, its two
    refusals, a property copied late, `down`, `secrets list`, the export, `doctor`, with a fake kubectl), and in
    `test/e2e-k8s-secrets.test.ts` on a real k3d cluster with the operator v2.15.0 that CI installs (its release manifest and
    image pinned in `tools.json`, by sha256 and by digest), its fake provider standing for the vault: `up` refuses while the
    store is missing, then the pod reads the vault's value, the Secret is owned by the `ExternalSecret`, and `down` keeps both.
    In the operator's source (v2.15.0), the fake provider reads a `property` from the JSON value, as the cloud providers do.
  - **Not tested.** A real vault (Vault, a cloud secret manager): what differs is the store, which is the company's.
- **Stage 3: the rotation (2026-12-05, the recommendations).** What the bricks already did decided the design: every example
  provider's provision task sets the consumer's password again on each start (`ALTER ROLE ... PASSWORD`, `ACL SETUSER reset`,
  a `PUT` of the user, a key replaced), so a consumer's password changes with a new value and a restart. What only the first
  start applies (`POSTGRES_PASSWORD`, kept in the volume) needs the brick's help.
  - **`rotation` in `plugin.json`**, per secret: `"restart"` (every start applies the current value), or `{ service, exec }`, a
    command run in the brick's running service that reads the current value and the new one on its standard input (D6: never
    on a command line) and exits 0 once the new one works; only for a secret the brick's own services use
    (`ROTATION_INVALID`). A secret that is not listed is refused (`ROTATION_NOT_DECLARED`): plugbricks does not guess.
  - **`plugbricks secrets rotate <secret>`** (the variable or what it is), under the platform lock (D16): a new value; for a
    command, `.secrets/rotation.env` holds both values while it runs, it runs (`docker exec -i`, `kubectl exec -i`), and a
    failure changes nothing (`ROTATION_EXEC_FAILED`); then `secrets.env`, then `up`. Docker Compose recreates every container
    whose values changed and runs their provision tasks again; on Kubernetes no Deployment changes, since the pods read the
    Secret, so the Deployments that read the value (its holders and the consumers whose provision task does) get a `rollout
    restart` and are waited for. A rotation that stopped between the command and the file is refused next time
    (`ROTATION_UNFINISHED`) until the person has kept the value that works.
  - **What the company holds is the company's**: with its Secret (stages 1 and 2) `rotate` refuses to make a value
    (`ROTATION_IN_COMPANY_SECRET`) and `--restart-only` (Kubernetes) restarts what reads it once the company changed it; a value
    given for an external brick (D55) is refused (`ROTATION_GIVEN`).
  - **The examples**: `restart` for every consumer's password and key (postgres, redis, rabbitmq, seaweedfs, keycloak's client
    secret) and the administrators of `redis` (its server writes its ACL from the value on each start) and `seaweedfs`; a
    command for the superuser of `postgres` (`ALTER ROLE` with `\getenv`, then a login with the new value). Not the
    administrators of `rabbitmq` (`RABBITMQ_DEFAULT_PASS`) and `keycloak` (`KC_BOOTSTRAP_ADMIN_PASSWORD`), which only the
    first start applies: each needs its own command, when someone needs it.
  - **Checked.** `test/rotate.test.ts` (the values, stdin only, the order, the refusals, the restarts, the manifest's rules,
    with a fake docker and kubectl); on a real Docker engine (run on 2026-12-05), `e2e-compose-core` (a consumer's password
    and the superuser's rotated: the old ones refused, the new ones work, the platform provisions again) and
    `e2e-compose-capabilities` (the administrators of redis and seaweedfs and a consumer's key rotated while it runs, the data
    kept); on k3d in CI, `e2e-k8s-secrets` (both postgres passwords, the pods restarted, the old values refused).
  - **Not done.** Two values valid at once (a second role or key, then a switch): the restart closes the old connections, and
    the old pods may fail to open new ones for a few seconds.
- **Stage 4: SOPS (2026-12-09, the recommendations).** A team that runs Compose in production keeps its secrets in git, encrypted, and
  plugbricks reads and writes that file. **The real `sops`** (getsops), not an encryption of plugbricks's own: its keys and its rules
  are the company's (`.sops.yaml`: age, a cloud KMS, Vault), its dotenv format encrypts each value and leaves the names readable, so
  a diff of the file says which secret changed. plugbricks has its own age (D59) and did not use it for this: that would be a format
  that no other tool of the company reads.
  - **`secrets.sops.file`** in `platform.json` or, better, in an environment (`environments/production.json`, D53; `secrets` joins
    what an overlay may hold): a path of the project written with `/`, not in `.secrets/` (which is never committed), `.git/`,
    `.platform/` or `.generated/` (`SOPS_FILE_INVALID`). Without it nothing changes, and `sops` is never run. A development
    environment keeps its plain `.secrets/secrets.env`.
  - **The plaintext file stays.** Compose reads `.secrets/secrets.env` (and the Kubernetes Secret is made from the same values), so
    the encrypted file is the source and `.secrets/secrets.env` what it is decrypted into, restricted to the user as before. It is not
    kept off the disk: Compose needs the file for every command (`down` included), and `docker compose --env-file` cannot read a
    pipe on Windows.
  - **Pull and push.** `generate`, `up` and `secrets rotate` decrypt the file into `.secrets/secrets.env` (written only when it changes).
    **The encrypted file wins** when both hold a variable (a colleague rotated and committed). A variable only the plaintext file holds
    (a platform that had its secrets before it chose SOPS, or a value given by hand, D55) is kept and **encrypted into the file**, so
    that nothing is lost and nothing is generated again: a retained volume still needs the password it was created with. A secret
    that `generate` creates, and a rotation, are encrypted into the file too, **before** the platform restarts: `up` decrypts the
    file, so a rotation that stayed in the plaintext file alone would be undone by the next one. `generate` and `up` say when
    they wrote the file: it is a change to commit. Both runtimes use it (Kubernetes with its own Secret of the company, `kubernetes.secret`,
    reads none and ignores it).
  - **`sops` and its keys are the person's.** plugbricks never reads or sets a key (`SOPS_AGE_KEY_FILE`, the KMS credentials of the
    environment are `sops`'s). It runs `sops --decrypt` and `sops --encrypt --filename-override <file>`, so that the creation rules of
    `.sops.yaml` apply to the path, with `--input-type dotenv --output-type dotenv`. A refusal says what `sops` said, from its start
    (never a value: it prints none) and what to give it; a missing `sops`, one older than 3.9.0 and a timeout (60 s: a KMS out of reach) have
    their own messages. The check of the version comes first, before a secret is generated that could not be encrypted.
  - **The file is replaced only by an encrypted file**: `sops` must succeed and print its `sops_mac=` line, and the write is atomic.
  - **`doctor`** checks `sops` (installed, 3.9.0 or later, `--disable-version-check`), that the file decrypts with this machine's key, and says how many
    secrets it holds, never which values; a file that does not exist yet is not a problem. `plugbricks check` runs nothing: it only reads the setting.
  - **Measured on the real `sops` (3.13.3, and 3.9.0 for the minimum).** `sops --version` asks GitHub for the latest version unless
    given `--disable-version-check` (three connections, measured with strace): plugbricks sends nothing anywhere the platform did not name
    (D9), so it always gives it. 3.8.1 has no `--filename-override`. `/dev/stdin` as the input of `--encrypt` fails ("no such device or
    address") when the standard input is a socket, which is what a program gets when it starts `sops` with input, so the plaintext is
    written to a file of `.secrets/` (mode 600, removed at once, also on a failure) for that one call.
  - **Not done.** The Kubernetes Secret as an `ExternalSecret` is stage 2 (a vault); SOPS for it would be a `SopsSecret` operator
    (not asked). A command that makes the file or edits it (`sops <file>` does it). The plaintext file is not removed by `down`.
  - **Checked.** `test/sops.test.ts` (21 tests with a fake `sops`: the setting's refusals, the first generation, a second run that writes
    nothing, a machine with no plaintext file, a platform that had its secrets before, the encrypted file winning, Kubernetes, a
    failure to decrypt, to encrypt or a missing `sops` that change nothing, a rotation, `doctor`; ten mutations, each caught) and
    `test/e2e-sops.test.ts` with the real `sops` and age keys and a real Compose: the file the real `sops` reads gives the generated
    values back, a platform comes up from the encrypted file alone with the passwords its PostgreSQL volume was made with (a login with
    each over the container's own address, where the image does not trust), a rotation changes the file and the old password stops working,
    and a key that is not a recipient is refused with `sops`'s words and changes nothing. Run with 3.13.3 and with 3.9.0.
- **Options considered.** `ExternalSecret` first, as proposed (tied to one operator and to its API version); both modes at once
  (a larger first stage).
- **Checked.** `test/existing-secret.test.ts` (rendering, nothing written, the checks of `up` with a fake kubectl, the listing,
  the export, an environment's Secret; a mutation of the check and of the generation each fail it) and
  `test/e2e-k8s-secrets.test.ts` on a real k3d cluster: `up` refuses without the Secret and with a key missing, starts with
  the company's values (read in the pod), creates no Secret of its own, and `down` keeps the company's.

## D55. External providers: a company's own database, object storage, cache or identity provider

- **Status:** accepted and implemented (2026-12-04), stage 1: the mode where the company gives everything; stage 2 (2026-12-08): the `oidc`
  capability, an identity provider of the company's. Left: the mode where
  plugbricks creates the role and the database on the external server (provision), and a `doctor`
  check that the server answers. Proposed on 2026-11-28. Phase E2.
- **Context:** a brick that provides a capability must run a service (`provides.<cap>.service` is required). A company
  already has its PostgreSQL (a managed database), its S3, its Redis, its Keycloak or another OIDC provider, and wants
  the bricks that require `database` to be wired to it, not to a container. D33 did this for a subgraph.
- **Decision (owner's answers: the recommendations).** It is not a second brick without services, as the proposal had it, but
  a setting of the brick that is already installed, so that an environment (D53) chooses: a container in development, the
  company's system in production, with one brick and one lock.
  - **`bricks.<name>.external: true`** in `platform.json` (or in an environment overlay). The brick's capabilities are
    served elsewhere: **none of its services runs here, no volume, no provision task, and nothing to wait for** (`up` does
    not wait for the server). Its volumes keep their names, as those of a disabled brick do.
  - **Each variable a consumer would receive is given whole.** For every variable that `provides.<cap>.inject` names
    (`DATABASE_URL`, for S3 the endpoint, the bucket and the keys), the consumer reads a secret named
    `PB_<PROVIDER>__<CONSUMER>__<VARIABLE>` (for example `PB_POSTGRES__ORDERS_API__DATABASE_URL`), whose value the company
    writes: a `postgres://` address with the role, the password and the database it made. Nothing assumes its names. The
    consumer's environment is the same variable it always read.
  - **The value is given, never generated.** `generate` refuses (`EXTERNAL_SECRETS_MISSING`) until a line `PB_NAME=value` is in
    `.secrets/secrets.env`, or, with D54, until the company's Secret holds the key (`up` checks it). `secrets list` names them
    apart from those plugbricks generates. A value may now hold `://@:?&=%` and the like in `secrets.env`; one that an env file,
    a shell or YAML would read as something else (a space, a quote, `$`, a backtick, a backslash) is refused
    (`SECRETS_FILE_INVALID`), without printing it. A value that plugbricks generates is still letters and digits.
  - **What may be external.** A brick that provides at least one capability and serves no subgraph (D33 has its own way), no
    web pages and no `oidc`: `EXTERNAL_NOT_SUPPORTED` otherwise, with the reason. A brick that is switched off is not checked.
  - `status` says that nothing of such a brick runs here (`servedElsewhere` in `--json`), and so does `status --runtime`
    (`servedElsewhere` on the brick, a key added to version 1 of its schema, with no service and never degraded). `doctor`
    leaves its images out: nothing of it is pulled. Behind a proxy (D63), the company's server goes in `network.noProxy`:
    its address is in a secret, which plugbricks does not read to build `NO_PROXY`.
- **Stage 2, the `oidc` capability (2026-12-08).** The owner's answers: the recommendations.
  - **Where the router's values go.** `bricks.<name>.external` is `true`, or an object `{ "oidc": { issuer, jwksUrl, audience, tokenUrl } }` (the schema takes both). They are
    addresses and a name, not secrets: the router reads them when its `router.yaml` is written (D19), a step that reads no secret, which is why they could not be given as secrets
    as a database's address is. `issuer` is the `iss` of the tokens, **compared as it is** (a trailing `/` counts, Auth0 writes one, Keycloak does not); `jwksUrl` and `tokenUrl` are fetched
    from containers, so a loopback address is refused as D33's rule says (`host.docker.internal` for a provider on this machine; the router then gets that name too); `issuer` may be
    a loopback address, since nothing fetches it. A brick that provides `oidc` and is external without them is refused (`EXTERNAL_OIDC_MISSING`); settings on a brick that provides none
    too (`EXTERNAL_OIDC_INVALID`); an address with a user or a password never has its value repeated. A brick that provides `oidc` may serve web pages (a console): they are the company's.
  - **What a service gets.** `OIDC_ISSUER`, `OIDC_JWKS_URL`, `OIDC_AUDIENCE` and `OIDC_TOKEN_URL`, as written in `platform.json`; every other variable the capability injects (`OIDC_CLIENT_ID`,
    `OIDC_CLIENT_SECRET`) is **given whole by the company** as any variable of a brick served elsewhere (`PB_KEYCLOAK__ORDERS_API__OIDC_CLIENT_ID`). The client id is therefore the company's
    name for it, and the example API, which reads its roles under `resource_access.<OIDC_CLIENT_ID>` (D22), works with any.
  - **What the router does.** It checks the tokens of that issuer at those keys for that audience, as D19, and passes the token on as D20. **It waits for nothing**: no service of ours, no
    init container, no ready command (`PlanRouterAuth` has no `service` and no `wait` then). It fetches the keys at start and stops if it cannot; Compose and Kubernetes start it again. `doctor` says it before.
  - **Nothing is created in the provider.** Same reason as D55's provision mode: an administrator's account of the company's must not pass through plugbricks, and Keycloak's admin API is
    nothing for Entra or Okta. `generate` prints, from the plan, what the provider must hold for each service that is a client (the roles of its `authorization`, the grants `<brick>/<role>` of
    its account, the scopes of D44); `plan.identity` carries it. With Keycloak the brick's own `provision/create-client.sh` makes it (the test does).
  - **`doctor` (`identity`).** On Docker Compose, from this machine (with `host.docker.internal` as the bridge's gateway): the keys must be readable and hold a key, a problem otherwise; the
    discovery document must say the issuer platform.json gives, **a problem when it does not** (every token would be refused: the most common mistake, a slash, a realm), a warning when the
    document is out of this machine's reach (the issuer is a name; the keys are what a container fetches). On Kubernetes nothing is tried. `plugbricks admin` signs in at the given issuer.
  - **Tested.** `test/external-oidc.test.ts` (16: the validation, the refusals, the router's file line by line, the services' variables, the gateway, Kubernetes, the lines of `generate`, the admin's
    issuer, `secrets list`, `doctor` with a probe) and **`test/e2e-oidc-external.test.ts`, real**: a Keycloak and its PostgreSQL started by hand outside the platform, published on the bridge's
    gateway, its clients made by the brick's own provision script (an API client named `corp-orders-api`, a reader and a writer); a platform whose `keycloak` brick is external, with the example
    API and the real router. Nothing of the brick runs; the services have the addresses and their client; **no token and a token of another realm of the same Keycloak are 401, the reader reads and
    is refused a mutation (403, the role read under the client the company named), the writer creates an order recorded under its account**; `doctor` finds the provider and, with the issuer
    written with a slash, says that every token would be refused. A router audience changed by mutation fails it; 11 mutations of the plan, the checks and `doctor` were caught.
  - **Not done, said.** A provider other than Keycloak was not tried (Entra ID, Okta): the claims `resource_access.<client>.roles` and `scope` are what the example APIs read, and another provider
    writes roles and scopes elsewhere (Entra: `roles`, `scp`); a claims mapping in the provider brings them to these, and reading the others natively is a stage of its own. No account
    of the company is created by plugbricks (a client, a role, a grant). A provider whose keys are behind a certificate that Node does not know needs `network.caCertificates` (D63) for
    the services, not for the router's own fetch of the keys, which was not tried. A provider outside the platform for the **admin's** sign-in is tried by D64's tests with a fake, not a real one.
- **Why the provision mode is left.** Creating a role and a database on a managed server asks an administrator's credentials
  that a company seldom gives a tool, and that would have to reach the machine that runs `up` (or a task in the cluster: the
  open question of the proposal). The mode where the DBA prepares them needs none, so no administrator credential passes
  through plugbricks. One bucket per consumer or a shared one is the DBA's choice here, and only matters if provision comes.
- **Left.** Provision against an external server. (`oidc` is stage 2, below.)
  ~~`doctor` checking that the server answers~~: done on 2026-12-05, below.
- **`doctor` and a server on this machine (2026-12-05).** Writing the check found a gap: on Docker Compose a consumer could not
  reach a server of this machine, since a Linux engine knows `host.docker.internal` only when it is given (checked:
  `getent hosts host.docker.internal` fails in a container without `host-gateway`, and answers the bridge's gateway with it).
  - **The consumers of a brick served elsewhere get `extra_hosts: host.docker.internal:host-gateway`** on Compose
    (`PlanService.hostGateway`), as the router does for a subgraph of this machine (D33). Always, not only for such an
    address: the address is in a secret, which the plan does not read, and the name is harmless where it is not used.
  - **`doctor` reads each given address** from `.secrets/secrets.env` (its host and port, and its scheme's port when it names
    none; never a user or a password in what it prints). `localhost`, `127.x` and `::1` are a problem: they name the
    consumer's own container (D33's rule). On Compose it opens a TCP connection from this machine (3 s, nothing sent), with
    `host.docker.internal` translated to the gateway of Docker's bridge as `schema check` does: refused or silent is a
    problem, a name this machine does not know a warning (the containers may know it). On Kubernetes nothing is tried, the
    cluster's names not being this machine's, and the company's Secret (D54) is not read. A value not given yet is named.
  - **Checked.** `test/external-provider.test.ts` (the rendering, the host and port only, the gateway, the refusals, Kubernetes)
    and, on a real Docker engine (run on 2026-12-05), `e2e-compose-created`: a PostgreSQL of its own published on the bridge's
    gateway with the DBA's role and database; doctor sees it answer, up runs only the consumer, which reads and writes in it
    through `host.docker.internal`, and once the server is stopped doctor says so without the password.
- **Options considered.** `provides.<cap>.external` in the manifest, as proposed (two bricks for one capability, and no
  switch by environment); the host and the port given and the rest by template (the company would have to name its roles and
  databases as plugbricks does).
- **Checked.** `test/external-provider.test.ts` (nothing rendered for the brick, the consumer's variable from the given secret,
  the refusals, Compose and Kubernetes, with and without the company's Secret, by environment; two mutations each fail it) and
  `test/e2e-k8s-secrets.test.ts` on a real k3d cluster: a PostgreSQL that runs in another namespace, with the role and the
  database made by hand; `up` starts only the API and the router, creates no Secret and no volume, and an order created through
  the router is written in that server.

## D56. The router in front of clients: TLS and an entry point

- **Status:** accepted (2026-12-05) and implemented, stage 1: the Gateway API on Kubernetes, TLS on Compose. Stage 2
  implemented on 2026-12-06: an `Ingress` for clusters without the Gateway API (see "Stage 2" below). Left: an end-to-end
  test through a real Gateway controller. Proposed on 2026-11-28. Phase E2.
- **Context:** the router is published on `127.0.0.1` only on Compose and as a `ClusterIP` Service on Kubernetes (D9),
  and nothing is served over TLS; a company puts the platform behind its own proxy by hand.
- **Decision (owner's answers: the recommendations).** Gateway API first; on Compose, another address than loopback, with
  TLS required. Four optional fields of `router` in `platform.json`, usually set by an environment (D53):
  - **`router.gateway {name, namespace?, sectionName?, hostname}`, Kubernetes.** plugbricks renders an `HTTPRoute`
    (`gateway.networking.k8s.io/v1`, `.generated/k8s/route.yaml`) whose parent is that Gateway, for that host name, and
    which sends **`/graphql` only** (an exact match) to the router's Service: its health endpoints stay inside the cluster.
    plugbricks creates no Gateway: it is the company's, shared, with its certificate (cert-manager or a Secret of its
    listener), and it must allow routes from the platform's namespace. `up` applies the route after `resources.yaml`, and
    deletes it when `router.gateway` is gone; `down` deletes it; on a cluster without the Gateway API that deletion is
    skipped, and an apply is refused with `K8S_GATEWAY_API_NOT_INSTALLED`. `up` does not wait for the Gateway to accept the
    route (a controller may take its time, and the platform runs either way); `doctor` reads the route's `Accepted`
    condition per parent and gives the Gateway's reason when it refuses. The host name is an allowed origin (D17): a page
    served on it sends its `Origin` too. `doctor` asks for the rights on `httproutes` (D52).
  - **`router.tls {certificate, key}`, Compose.** The router serves HTTPS only (`TLS_SERVER_ENABLED`, `TLS_SERVER_CERT_FILE`,
    `TLS_SERVER_KEY_FILE`; checked with the router 0.372.0: a plain HTTP request gets 400). Two PEM files of the project
    (`.secrets/tls/` suggested), read and checked by `generate`: a certificate and its chain, an unencrypted key that is
    that certificate's (`ROUTER_TLS_KEY_MISMATCH`). The key is bind-mounted in place, never copied into `.generated/`. **The
    router runs as the key's owner on Linux** (`user: "<uid>:<gid>"`), so the key stays readable by its owner only: as uid
    65532 the router cannot read a key in mode 600 ("permission denied", checked), and the `secrets:` of Compose v5 are bind
    mounts that ignore `uid` and `mode` (checked too). A key that belongs to root is refused (`ROUTER_TLS_KEY_ROOT`): the
    router never runs as root. Elsewhere (Docker Desktop) the router keeps uid 65532. A label with the certificate's sha256
    recreates the router when it is renewed. `doctor` warns 30 days before it expires and when the key is readable by others.
  - **`router.address`, Compose.** The host address the router is published on, `127.0.0.1` by default. **An address other
    than a loopback one is refused without `router.tls`** (`ROUTER_ADDRESS_WITHOUT_TLS`): GraphQL never goes in clear over a
    network.
  - **`router.allowedOrigins`, both.** Origins of pages served elsewhere added to `CORS_ALLOW_ORIGINS` (D17): https, or http on
    this machine only.
  - Each runtime refuses the other's fields (`ROUTER_COMPOSE_ONLY`, `ROUTER_GATEWAY_KUBERNETES_ONLY`) rather than ignoring
    them: an environment per runtime says what it needs. `export` keeps the route (with a step in its README) and refuses
    `router.tls` on Compose (`EXPORT_ROUTER_TLS`): the key stays on this machine, and the user it runs as is this machine's.
  - Inside the platform services still talk in plain text: mutual TLS between services is a service mesh's job, documented,
    not rendered.
- **Verified:** on a real Docker engine, the router serving HTTPS only on `0.0.0.0` as the key's owner, with the key in mode
  600, the origins of `allowedOrigins` accepted and another refused (`e2e-compose-network`). On k3d in CI, with the Gateway
  API's CRDs v1.7.0 pinned in `tools.json` (no controller): the route applied as rendered, then taken away by `up` and by
  `down`, and `doctor` saying no Gateway answered (`e2e-k8s-network`).
- **Stage 2, as built.** `router.ingress {hostname, className?, tlsSecret?, annotations?}`, Kubernetes only, for the many
  clusters whose entry point is an Ingress controller rather than a Gateway:
  - An `Ingress` (`networking.k8s.io/v1`) named after the router, with its labels, in `resources.yaml` (the API is built
    into Kubernetes, so it needs no apply of its own as the HTTPRoute does). One rule for the host name, one path,
    `/graphql` with `pathType: Exact`, to the router's Service: the health endpoints stay inside the cluster, as with the
    route. `ingressClassName` only when `className` is given (otherwise the cluster's default class), `tls` only when
    `tlsSecret` is given (otherwise the controller's certificate, or a load balancer's in front: plugbricks cannot tell, and
    the clients' URL is https either way), `annotations` copied as they are (cert-manager, a controller's options).
  - `router.gateway` and `router.ingress` together are refused (`ROUTER_GATEWAY_AND_INGRESS`): two entry points for one host
    name would be two places to secure. Compose refuses `router.ingress` as it refuses `router.gateway`.
  - `up` deletes the router's Ingress when `router.ingress` is gone (by its labels), and the Ingress is one of the kinds
    `down` and the removal of the router delete. `doctor` lists the cluster's IngressClasses: the one named must exist, or a
    default one when none is named (a problem otherwise); an account that may not list them (they belong to the cluster)
    gets a warning. It asks for the rights on `ingresses` too (33 rights in all).
  - The host name is an allowed origin, as the Gateway's; `status` and `export` say how clients reach the router.
- **Verified (stage 2):** on k3d in CI, through the Traefik that k3s installs: `POST /graphql` with the host name answers the
  federated query, `/health/ready` and another host name get 404, and once `router.ingress` is removed `up` deletes the
  Ingress and Traefik forgets the host name (`e2e-k8s-network`).

## D57. Kubernetes for production: resources, replicas, network rules, storage, scheduling

- **Status:** accepted (2026-12-05), with the NetworkPolicies on request in a first version (the owner's answer: the
  recommendation). Stage 1 implemented on 2026-12-05: resources, replicas and their PodDisruptionBudget, volume sizes and
  storage classes, `nodeSelector` and `tolerations` (see "Stage 1" below). Stage 2 implemented on 2026-12-06: the
  NetworkPolicies on request, for what comes into a pod (see "Stage 2" below). Stage 3 implemented on 2026-12-06: the
  `securityContext` of the services whose brick declares it (see "Stage 3" below). Stage 4 implemented on 2026-12-06: what
  goes out of a pod, on request (see "Stage 4" below; the owner's answer: the plan's paths and address ranges). Proposed on
  2026-11-28. Phase E2.
- **Context:** the Deployments run one replica (`replicas: 1`), set no resource requests or limits, and no
  `NetworkPolicy` exists; every volume claim asks for `1Gi` (`VOLUME_SIZE`) of the default storage class; only the
  router's pod sets a `securityContext` (non-root, read-only root filesystem).
- **Proposal.**
  - `resources` per service in the manifest (the brick's author knows its needs), overridable per environment.
  - `replicas` per service in an environment, refused for a service with a volume (a single-writer database) unless
    the brick says it can scale; a `PodDisruptionBudget` when there are two or more.
  - **NetworkPolicies derived from the plan**: deny by default in the namespace, then allow exactly the links the plan
    knows (a consumer to its provider, the router to its subgraphs, the provision tasks to their provider). This is a
    strength of the model: plugbricks knows the graph a hand-written policy would have to guess.
  - `storage.size` and `storage.class` per volume (manifest default, environment override).
  - The `securityContext` of the router for every service whose brick declares it can run so (non-root, no added
    capabilities, read-only root filesystem when it writes only to its volumes).
  - `nodeSelector` and `tolerations` per environment.
- **Owner's answer.** NetworkPolicies on request first (an environment turns them on), on by default later: the ways out of the
  platform that the plan does not draw (the company's servers of D55, its proxy of D63, its vault of D54) must be tried
  first, since a forgotten one would break the platform where a policy engine runs.
- **Verify before code:** the NetworkPolicy rules on k3d's network plugin in CI, including DNS.
- **Stage 1, as built.** What the brick's author knows is in the manifest; what the operator knows is in `platform.json`,
  usually in an environment (D53). Docker Compose reads none of it.
  - **Manifest:** `services[].resources {requests, limits}` (cpu and memory, as Kubernetes writes them; a request above its
    limit is refused), `services[].scalable` (more than one replica may run; refused with a volume, which has one writer:
    `SCALABLE_WITH_VOLUMES`, rather than "unless the brick says it can scale", since a `ReadWriteOnce` claim cannot be
    shared anyway), and `services[].volumes[].size` (`1Gi` without it).
  - **`bricks.<name>.kubernetes.services.<service>`:** `replicas` (more than one only for a scalable service:
    `KUBERNETES_REPLICAS_NOT_SCALABLE`), `resources` (each of `requests` and `limits` replaces the manifest's whole: a cpu of
    one and a memory of the other were not measured together), and `volumes.<volume> {size, storageClass}` (a size below
    the manifest's is refused: the brick's author knows its least). Names are checked against the installed manifest;
    the settings of a disabled or external brick are kept for when it runs again.
  - **`kubernetes.router {replicas, resources}`**, the router keeping no state, and **`kubernetes.nodeSelector`,
    `kubernetes.tolerations`** on every pod (the services, their tasks, the router).
  - **Two replicas or more get a `PodDisruptionBudget`** (`policy/v1`, `maxUnavailable: 1`), labelled with its service;
    `up` deletes the budgets of the services back to one replica (it would block every drain of their node), and
    `deployment,service,configmap,poddisruptionbudget` are what `up` and `down` delete. `doctor` asks for the rights on
    `poddisruptionbudgets` (D52).
  - A claim keeps its storage class, and its size only grows on a class that allows it: Kubernetes refuses the rest, and
    `up` shows its message. The guide says so.
  - **Verified:** on k3d in CI, two replicas of the example API ready behind the router with their budget, the resources
    and node selector on the pod, a `2Gi` claim; then one replica and no budget (`e2e-k8s-core`).
- **Stage 2, as built.** `kubernetes.networkPolicies: true` renders one `NetworkPolicy` (`networking.k8s.io/v1`) per pod,
  named after its service and labelled with it, in `resources.yaml`.
  - **Per pod, not a namespace-wide deny.** A policy that selects a pod already refuses whatever it does not list, and a
    namespace given by the company (D52) may hold other platforms' pods, which plugbricks must not touch.
  - **A service** takes in the pods of its own brick, the pods of every brick that requires one of its capabilities (their
    provision tasks and waits are init containers of those pods), and the router when it is a subgraph or the identity
    provider whose keys it reads (D19). Every peer is selected with the platform's labels, so another platform in the same
    namespace with a brick of the same name is not let in. Ports are not narrowed: a provider's extra ports (D12) are its
    consumers' too.
  - **The router** takes in everyone, on its container port only: every service calls it (`GRAPHQL_URL`), and so does the
    company's Gateway (D56), from a namespace plugbricks does not know. Its probes use that port.
  - **Ingress only.** What goes out is not restricted: DNS, the company's servers (D55), its proxy (D63) and the internet
    are not in the plan, and a forgotten one would break the platform, which is the owner's reason for "on request first".
    Egress rules wait for a way to declare a brick's ways out.
  - `up` deletes the policies the plan no longer has (all of them once turned off), as it does the budgets;
    `networkpolicy` is one of the kinds `up` and `down` delete; `doctor` asks for the rights on `networkpolicies` (the
    `edit` role has them). Docker Compose reads none of it.
  - **Checked by `e2e-k8s-network`** on k3d in CI, whose network plugin enforces NetworkPolicies (not on the author's
    machine, which holds no cluster): `up` with the policies (the API's provision
    task reaching the database), a federated read through the router; a pod of no brick in the namespace resolves names and
    reaches the router but not the database; turned off, `up` deletes the policies and the database answers it.
- **Stage 3, as built.** `services[].security {user, group?, readOnlyRootFilesystem?}` in the manifest: the brick's author
  says as which user the image runs and whether it writes outside its volumes, since only the author tried it.
  - The container gets the router's restrictions: `runAsNonRoot`, `runAsUser` and `runAsGroup` (the user's number without
    a group), `allowPrivilegeEscalation: false`, every capability dropped, the `RuntimeDefault` seccomp profile, and
    `readOnlyRootFilesystem` when asked. The user is a number and never 0: `runAsNonRoot` cannot check a user name.
  - **Its volumes are given to its group** (`fsGroup`, with `fsGroupChangePolicy: OnRootMismatch` so that a large volume is
    not walked at every start); without volumes, no `fsGroup`.
  - **A read-only root gets an empty `/tmp`** (an `emptyDir`), which most runtimes write to, unless one of its volumes is there.
  - **The init containers are left alone**: the waits and provision tasks of its capabilities run in their providers' images,
    which this brick does not know. The platform therefore does not meet the "restricted" Pod Security Standard as a whole
    yet; a provider's manifest could say the same of its tasks later.
  - Not in platform.json: how an image runs is the brick's, not the operator's. Docker Compose reads none of it (only the
    router runs restricted there, as before).
  - **Checked by `e2e-k8s-core`** on k3d in CI: the example API declared as user 1000 with a read-only root runs as
    1000:1000 with an empty capability set, cannot write to its own home, writes to `/tmp`, and answers through the router.
- **Stage 4, as built (owner's answer: the recommendation).** `kubernetes.egress {to?}`, with `kubernetes.networkPolicies`
  (`KUBERNETES_EGRESS_WITHOUT_POLICIES` otherwise): every policy gets `Egress` too, with these rules, in order:
  - **DNS**, UDP and TCP 53 to any address: the cluster may serve it from CoreDNS, a node-local cache or the node itself,
    and a selector for one of them would break the others.
  - **What the plan draws.** A service reaches the pods of its own brick and the services that provide what its brick
    requires (its provision tasks and waits run in its pod); every service reaches the router on its container port (a web
    brick's `GRAPHQL_URL`, and nothing is lost: the router takes in everyone). The router reaches its subgraphs and the
    identity provider whose keys it reads, and nothing of its own. Peers are selected with the platform's labels, as for
    what comes in.
  - **The ranges of platform.json**: `kubernetes.egress.to` for every pod, `bricks.<name>.kubernetes.egress` for that
    brick's pods, each `{cidr, ports?}` (TCP; all ports without). A NetworkPolicy reads addresses only, so the company's
    servers (D55), its proxy (D63) and an external subgraph (D33) are written as ranges; their host names are in secrets or
    URLs that a policy cannot use. A CIDR that is not one is refused (`KUBERNETES_EGRESS_CIDR_INVALID`). A brick's ranges are
    kept while egress is off, as its other Kubernetes settings are, so that an environment turns them on.
  - **`doctor`** (an `egress` check) warns when something must go outside (the consumers of a brick served elsewhere, an
    external subgraph, the proxy) and not one range is listed; it cannot tell whether a range is the right one.
  - Not drawn: what the cluster's API server or an image pull needs (the kubelet pulls, not the pod), and backups, which go
    through `kubectl exec`.
  - **Checked by `e2e-k8s-network`** on k3d in CI (kube-router, which k3s embeds, enforces egress): with egress on, `up`
    (the API's provision task reaching the database by name) and a federated read through the router; a PostgreSQL of no
    brick in the namespace is out of the database's reach, then reached once its address is in
    `bricks.postgres.kubernetes.egress`.

## D58. Observability: metrics, traces and logs, by a brick

- **Status:** accepted and implemented (2026-12-07), stage 1: the settings that send what the router and the services produce to
  an OpenTelemetry collector that the company runs; stage 2 (2026-12-07): the brick `observability`, a collector and OpenSearch
  with its dashboards for a laptop; stage 3 (2026-12-08): the logs of the router and the services, on Docker Compose. Left: headers or
  credentials for a collector that asks for them.
  Proposed on 2026-11-28. Phase E3. Item 1 of section 6 of the roadmap.
- **Context:** the router starts with its metrics and tracing off and its usage tracking disabled (D9, after a capture
  showed it reaching a third-party host). There is no metric, no trace and no log collection; `logs` reads one
  container at a time (D32).
- **Decision (owner's answers).** Not the brick first, as proposed: a company nearly always has its own system, and a bundled
  Prometheus, Grafana, collector and trace viewer is a lot to ship and keep for a need that many do not have. **Settings
  first, the brick after**, and the stack is the owner's: **an OpenTelemetry collector, with OpenSearch behind it**; no
  Prometheus for now.
  - **`observability`** in `platform.json` (or in an environment overlay, D53): `otlp.endpoint` (an OTLP/HTTP address, such as
    `http://otel-collector:4318`, with no credentials and not the loopback, which inside a container is the container itself),
    `traces` and `metrics` (both true by default, not both false), `samplingRate` (0 to 1, default 1). Without it nothing is
    sent and nothing changes.
  - **The router.** Its exporter's address has **no environment variable**, only a section of `router.yaml` (checked against
    router 0.372.0: `telemetry.tracing` and `telemetry.metrics.otlp`, each with an exporter, an `endpoint` and a `path`). plugbricks
    already writes that file when the router checks tokens (D19): it now holds both, in one file (`router.yaml` is rendered when
    it holds something, and its `telemetry` section is appended to what the token check wrote, whose text and label do not
    move). Traces go to `<endpoint>/v1/traces`, metrics to `<endpoint>/v1/metrics` (a path in the address is kept), the
    router names itself by its runtime name, and the resource carries `service.namespace` (the platform) and, with an
    environment, `deployment.environment.name`. A change of settings recreates the router (a label on Compose, an annotation
    on Kubernetes). Prometheus stays off, and so does the usage tracking of D9.
  - **Every service** gets the variables of the OpenTelemetry SDKs: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL`
    (`http/protobuf`), `OTEL_SERVICE_NAME` (its runtime name, `orders-api-app`) and `OTEL_RESOURCE_ATTRIBUTES`; the sampler
    when the rate is below 1, `OTEL_TRACES_EXPORTER=none` or `OTEL_METRICS_EXPORTER=none` when a signal is off. Nothing to declare
    in a brick, as for the proxy of D63 (the owner's answer: every service). A service whose code has no SDK ignores them. A
    brick's own environment wins.
  - **What leaves the platform.** Only to the address given. The router exports no GraphQL variables and no operation content
    (their options keep their defaults, off). `doctor` says where the telemetry goes; it does not call the collector, which is
    the company's and often reached only from inside the platform.
  - **Metrics are not scraped.** The router exports them over OTLP, so the collector brings them to OpenSearch; the
    `ServiceMonitor` and the annotations of the proposal are not needed (the owner's answer: no Prometheus for now).
- **Stage 2: the brick `observability`** (owner's answers: the address is written by the person; no security, a laptop only; shipped in
  new projects, in `bricks/`). One brick, three services, no capability: **OpenSearch** 3.10.1 (one node, its security plugin
  off, `-Ediscovery.type=single-node` and a 512 MB heap, which bypasses the production bootstrap checks, so no
  `vm.max_map_count` to set; its data in a volume marked for deletion on removal), the **OpenTelemetry collector** (contrib
  0.166.0; OTLP/HTTP on 4318, its whole configuration in one environment variable, `--config=env:OTEL_CONFIG`, and its
  `opensearch` exporter in the `ss4o` mapping for traces, metrics and logs) and **OpenSearch Dashboards** 3.10.0 (the brick's `web`
  service, published on 127.0.0.1 at its `webPort`). Only Dashboards is published; OpenSearch and the collector are reached from
  the platform's network. About 1.5 GB of memory (measured: 1 GB, 43 MB, 430 MB), and 20 to 60 s to be healthy.
  - **Wiring.** Nothing is injected: the person writes `observability.otlp.endpoint` as `http://observability-collector:4318`
    (`<platform>-observability-collector` in a namespace that is given, D52). `add` prints that line: a manifest may now carry a
    `notice`, printed once when the brick is added.
  - **It needed a template.** The collector and Dashboards must reach OpenSearch by a name that changes with the platform's prefix
    (D52), which a manifest cannot write: `${service.<name>.host}` and `${service.<name>.port}` (a service of the same brick, in
    the environment of a service) are now resolved by the plan and refused when the service is not the brick's
    (`TEMPLATE_SERVICE_UNKNOWN`).
  - **What the exporter is.** The OpenSearch exporter of the collector is `alpha` for traces and logs and `development` for metrics
    (one document per data point): usable, and young. A real router sends its traces and metrics through it into OpenSearch (checked).
  - **Not for production.** Security off, one node, no retention policy: a company points `observability.otlp.endpoint` at its own
    collector.
- **Stage 3: the logs** (owner's answers: Docker's fluentd driver; nothing on Kubernetes, the cluster's agent; the router and the services).
  - **`observability.logs`**: `true`, or `{ "address": "host:port" }`; off when absent (on by default once an endpoint is given was
    considered and dropped: the address is not the OTLP endpoint, so there is no value that is right for a company's collector).
  - **Why the address is another one.** The `fluentd` driver is run by the Docker daemon, which dials from the machine and not from the
    container: `otlp.endpoint` (a name on the platform's network) means nothing to it, and the loopback, refused for the endpoint, is what
    it needs. `true` points it at `127.0.0.1:<port>` where the brick that receives the logs publishes it; an address is the company's
    own receiver, and nothing is published for it.
  - **The brick says it receives them** with an extra port named `fluentd` (no new manifest field; the name is the convention). Only
    with `logs: true` does Compose publish that port, on 127.0.0.1 and at the same number (D9: the only other port published is the
    router's and a web brick's). `logs: true` with no such brick is refused (`OBSERVABILITY_LOGS_NO_INTAKE`), saying how to give an address.
    The brick `observability`'s collector gets a `fluentforward` receiver on 24224, in its logs pipeline.
  - **What the containers get**: the router and every service (the brick's own services too, the collector's included) get `logging:
    driver: fluentd`, with `fluentd-async` (a container starts when the collector is not up, which it may be the one of the same
    platform), `fluentd-sub-second-precision`, and the tag `<platform>.<runtime name>`. The provision and wait tasks keep Docker's default.
    Docker keeps its own copy of the lines, so `logs` (D32) and `docker logs` still work. A change of the address recreates the container,
    as it changes its configuration; the router's label (`plugbricks.observability-sha256`) carries it too.
  - **Measured limit**: a line written before the first connection to the collector is lost to it (checked with Docker 29.10: the start of
    the router and of the API, which come up with the collector or before it), and the following ones arrive once it listens. It is
    said in the guide; the lines are still in `logs`.
  - **The port is held** (HOST_PORT_BUSY, and the check of a container that runs without its port, Docker 28) names `observability.logs`
    and says to give an address of one's own.
  - **Kubernetes**: nothing is rendered, and `doctor` says that the cluster's own agent takes the logs. A DaemonSet that reads
    `/var/log/pods` was the other option: a `hostPath`, rights and a security surface for something a cluster already has.
- **Left.**
  - Headers and credentials for a collector that asks for them, and the `grpc` protocol: the address of a service without a
    secret is what is supported.
- **Options considered.** The brick first, with Prometheus, Grafana and a trace viewer (heavy, and useless to those who have
  their own); both at once (a much larger first stage); Prometheus scraping, by annotations or a `ServiceMonitor` (not asked).
- **Checked.**
  - `test/observability.test.ts`: the address, the router's file on both runtimes (with and without the token check), the
    variables of the services, each signal off, a rate, an environment, `doctor`; a mutation of the services' variables fails it.
  - Stage 3: `test/observability-logs.test.ts` (the address, the driver and its options on the router and on every service and on none of the
    tasks, the port of the brick published on the loopback only, the refusal without a brick, the hash, Kubernetes, `doctor`, the busy port;
    seven mutations, each caught) and, with the real images and Docker's daemon, `test/e2e-compose-observability.test.ts`: the router's
    request lines and the API's start are in OpenSearch (`ss4o_logs`), tagged with the platform and the service, and `plugbricks logs`
    still reads the router; only the collector's port 24224 is published, on the loopback.
  - `test/e2e-compose-observability.test.ts` **with the router that plugbricks pins**: a receiver of OTLP/HTTP stands for the
    collector; the router accepts the `telemetry` section, and after a request through it the receiver gets, over protobuf, a
    trace at `/v1/traces` and metrics at `/v1/metrics` that name the router and the platform; a service is given the variables.
    The exporters send their body in gzip and by chunks: a receiver must read both.
  - The same on a real k3d cluster, in `test/e2e-k8s-secrets.test.ts`, with the router's ConfigMap.
  - Stage 2: `test/observability-brick.test.ts` (the templates, the manifest, `add`'s notice, both runtimes, the prefix of a
    namespace that is given) and, with the real images, `test/e2e-compose-observability.test.ts`: the router's trace and metrics are
    found in OpenSearch, Dashboards answers on the port the platform gave, and only Dashboards is published; and the same on k3d.

## D59. Backup and restore of what the bricks store

- **Status:** accepted (2026-12-05), with the owner's answers below. Stage 1 implemented on 2026-12-06: `backup` and
  `restore` into a folder of the machine, with the provider's own commands (see "Stage 1" below). Stage 2 on 2026-12-06:
  age encryption (see "Stage 2" below). Stage 3 on 2026-12-06: the number of backups kept, for a backup run on a schedule
  (see "Stage 3" below). Stage 4 on 2026-12-06: an S3 bucket (see "Stage 4" below). Stage 5 on 2026-12-07: a CronJob in the
  cluster. Stage 6 on 2026-12-08: the buckets of SeaweedFS (see "Stage 6" below). Proposed on 2026-11-28. Phase E2.
- **Context:** the volumes are kept across `down` and `remove` (D3) and deleted only on request, but there is no backup:
  a disk lost, a wrong migration or a deleted volume loses the data of PostgreSQL, RabbitMQ, Redis or SeaweedFS.
- **Proposal.** `provides.<cap>.backup` and `restore` in the manifest, tasks in the model of `provision`: the brick knows
  how to dump itself (`pg_dump` per consumer database, a Redis snapshot, a copy of the buckets). `plugbricks backup
  [<brick>]` writes a dated archive to a folder or to an object storage (the platform's own, or an external one),
  `plugbricks restore <brick> <archive>` puts it back on a stopped consumer. A schedule is an environment's (a
  Kubernetes CronJob rendered from the same task). Each backup is checked by restoring it once into a throwaway volume
  in the tests.
- **Owner's answers (the recommendations).** By default an archive goes to a folder of the machine; to an object storage
  only when an environment says so. Encryption is optional, with an age key that the environment names; an archive sent to
  an object storage without a key is refused.
- **Stage 1, as built.**
  - **A command in the provider's running service, not a task in its image.** `provides.<cap>.backup.exec` writes the
    backup on its standard output, `provides.<cap>.restore.exec` reads it on its standard input; both or neither. They run
    with `docker exec` or `kubectl exec`, once per consumer, like the rotation commands of D54: the provider's own tool
    reaches its data as its administrator inside its container (PostgreSQL's local socket), so no password is passed, no
    volume is mounted twice, and both runtimes do the same. Only `${consumer.name}` is replaced; never a secret. The bytes go
    straight between the program and a file (`Exec` takes a `stdoutFile` and a `stdinFile`), never through memory.
  - **A backup is a folder**, `<platform>-<UTC time>` in `.backups/` (or `--to`, or `backup.folder` of platform.json, which
    an environment may set): `<consumer>.<capability>.backup` per entry, mode 600, and `backup.json` (format 1: platform,
    time, runtime, and per entry the consumer, capability, provider, its version, the file, its size and sha256). The folder
    of backups is restricted to the user as `.secrets/` is, and gets a `.gitignore` inside the project. A failed command, or
    one that wrote nothing while exiting 0, leaves no folder: a partial backup would be restored as if whole.
  - **`restore <brick> <backup>`** checks every file against its sha256 and refuses a backup that names another provider
    for that capability, before anything stops. It then stops the brick's services (`docker stop`; on Kubernetes scale to
    zero and wait until the pods are gone), runs the restore command on each file, and starts them again (`docker start`;
    scale back and wait for the rollout) **even when a command failed**, saying both. The backup may come from another
    platform (production into staging): only the consumer and capability must match.
  - The example `postgres` saves with `pg_dump --format=custom` and restores with `pg_restore --clean --if-exists
    --single-transaction --exit-on-error`: all or nothing.
  - Both commands take the platform lock (D16). `--json` prints the result alone; the commands run go to standard error.
  - **Checked** on a real Docker (`e2e-compose-core`) and on k3d in CI (`e2e-k8s-core`): an order made, a backup, another
    order, a restore: the API answers again with the first order only.
- **Stage 2, as built.** `backup.recipients` in platform.json (an environment's, usually): age public keys (`age1…`, checked
  by the schema; a public key only encrypts, so it may be committed).
  - **The `age` program, not a library.** plugbricks runs as `docker` and `kubectl` are run, so the format and its
    security are age's own, and no cryptography is written here; it is required only when recipients are named (`backup`
    refuses before anything runs without it: `BACKUP_AGE_MISSING`). The end-to-end job installs v1.3.2 from tools.json,
    the archive checked against the sha256 GitHub gives for it (the release has no checksum file; v1.4.0, five days old,
    was not pinned).
  - Each file is written clear by the provider into the backup folder (restricted to the user), encrypted to
    `<file>.age` for every recipient, and the clear copy removed at once; a failure keeps no backup. `backup.json` names
    the recipients and marks each entry `encrypted: "age"`; its sha256 is the encrypted file's, so a backup is checked
    without its key.
  - `restore --identity <file>` decrypts every file into a temporary folder of the user's (`mkdtemp`, removed after,
    whatever happens) **before** the brick stops: a wrong or missing key stops nothing (`RESTORE_IDENTITY_REQUIRED`,
    `RESTORE_DECRYPT_FAILED`). The key is never stored by plugbricks.
  - The owner's rule for an object storage (an archive sent there without a key is refused) waits for that stage.
  - **Checked** by unit tests with a fake age, and in `e2e-compose-core` in CI with the real one: a key from `age-keygen`,
    an encrypted backup that holds no clear `PGDMP`, a restore refused without the key and done with it.
- **Stage 3, as built: a schedule is the machine's.** `backup --keep <n>` (or `backup.keep`, an environment's) deletes,
  after a backup that succeeded, the older backups that hold the same consumers and capabilities, keeping the n newest; the
  one just made always stays, whatever the clock said before (a test met a clock behind the names of older folders).
  Only folders named `<platform>-<time>` whose `backup.json` is of this platform are candidates: another platform's, the
  user's own folders, a backup of fewer bricks are never deleted. The guide shows a crontab line; plugbricks runs no daemon.
  - **What the other example providers keep.** Keycloak keeps its realms in PostgreSQL: the `database` backup of its
    consumer `keycloak` holds them. Redis is a cache, NATS keeps nothing (no JetStream), RabbitMQ's queues hold messages in
    transit whose definitions the provision task recreates: none declares a backup. SeaweedFS holds real data (a bucket
    per consumer) but its image offers no command that writes a bucket on its standard output; it waited for a way that a
    test proves (stage 6, below).
  - **The owner's question: a CronJob in the cluster.** The proposal said "a Kubernetes CronJob rendered from the same
    task". Stage 1 made a backup a command run *in* the provider's pod from outside (`kubectl exec`), which a CronJob cannot
    do without an image holding plugbricks (or kubectl) and the rights to exec into the platform's pods: a powerful
    account inside the cluster. Recommendation: keep the schedule on a machine that holds the context (cron, a CI
    schedule), and render a CronJob only once the object storage exists, as a pod of the provider's image that writes to
    it directly. **Owner's answer (2026-12-06): the recommendation**, later, on top of stage 4.
- **Stage 5, the CronJob (chosen by the owner on 2026-12-07), first step: age with Node.** A pod of the cluster cannot run
  the age program (no official image, and nothing is downloaded at run time), so `src/age.ts` writes and reads the format
  of age v1 itself, for X25519 keys (`age1…`, `AGE-SECRET-KEY-1…`): the header with one stanza per recipient and its HMAC,
  the payload in 64 KiB chunks sealed with ChaCha20-Poly1305, files streamed, Node's own crypto only. Checked by unit tests
  (every size around a chunk, several recipients, another key, a changed header or payload, a payload cut short) and in
  `e2e-compose-core` against the real age, both ways. The CronJob itself, which uses it with `src/s3.ts`, comes next.
- **Stage 5, as built: `backup.schedule`.** Five cron fields in `backup`, Kubernetes only (`BACKUP_SCHEDULE_KUBERNETES_ONLY`
  on Docker Compose), with `objectStorage` (the schema requires it, and so `recipients`).
  - **The dump over the network.** A provider says how in its manifest: `backup.job.env`, the variables that let its own
    backup command reach it from another pod (`${provider.host}`, `${provider.port}`, its secrets; the example `postgres`
    gives `PGHOST`, `PGPORT`, `PGPASSWORD` with the superuser's password). The command is the same `backup.exec`. A data
    capability whose provider has none is refused with the schedule (`BACKUP_SCHEDULE_NOT_POSSIBLE`): it is still backed
    up from a machine.
  - **The CronJob** (`backup`, with the platform's labels and `plugbricks/component=backup`): one init container per
    consumer and capability, in the provider's image (through the mirror), runs `sh -c 'exec "$@" > file'` with the
    command and the variables, its secrets from the platform's Secret, into an `emptyDir`. Then the container `send`, the
    image `node:22.23.5-alpine` pinned by digest in tools.json (listed with the other images, mirrored, refused by
    `images.allowed` like them), runs `backup-runner`, `age` and `s3` of plugbricks, mounted from a ConfigMap
    (`backup-runner`), as user 1000, restricted, read-only root: it encrypts each file and removes the clear one, writes
    `backup.json` (runtime `k8s`), sends the files then `backup.json`, deletes what it sent on a failure, and prunes the
    bucket beyond `keep` with the rules of stage 3. The configuration is one JSON variable; the bucket's keys come from the
    platform's Secret as given secrets (`PB_BACKUP_S3_*`, which `generate` and `up` require, like an external brick's).
  - **No account in the cluster**: `automountServiceAccountToken: false`, nothing execs into a pod. `concurrencyPolicy:
    Forbid`, `backoffLimit: 0` (a failed backup is said, not tried again on half a dump), a deadline of the dumps' timeouts
    plus an hour, three Jobs of each outcome kept.
  - **The network.** With `networkPolicies`, each dumped provider takes in the backup pod, which takes in nothing; with
    `egress`, it goes out to those providers, DNS and the ranges (the bucket's is the user's to list). An `http://`
    endpoint is also taken for a name of the cluster (no dot, or ending in `.svc` or `.svc.cluster.local`).
  - `up` applies it with the rest and deletes `cronjob,configmap` of `plugbricks/component=backup` once the schedule is
    gone; deleting a CronJob deletes its Jobs. `doctor` asks for the rights on `cronjobs.batch`. A backup it made is
    restored from a machine by its name.
  - **Checked** by unit tests (the plan, the rendering, the policies, the refusals, `up`'s deletion, the runner with a
    fake bucket: order, cleanup after a failure, pruning, a file the real age format opens) and in `e2e-k8s-core` in CI: a
    SeaweedFS bucket in the namespace, the CronJob's Job started with `kubectl create job --from`, the data changed, then
    restored from the bucket by the name the Job printed.
- **Stage 5, last step: age with Node on the machine too (chosen by the owner on 2026-12-07).** Once CI had shown that
  `src/age.ts` and the age program read each other both ways, `backup` and `restore` use it instead of running age: the
  "age program, not a library" of stage 2 is reversed, and `BACKUP_AGE_MISSING` is gone. Nothing is installed for an
  encrypted backup. `restore --identity` reads the `AGE-SECRET-KEY-1…` lines of the file, as age-keygen writes it (a
  key behind a passphrase, an SSH key or a plugin's are not read: `RESTORE_DECRYPT_FAILED` says the file holds none).
  `plugbricks backup-key <file>` writes a new key in age-keygen's format, readable by its owner only and never over a
  file that exists (`BACKUP_KEY_EXISTS`), and prints the public key. CI still installs age, in `e2e-compose-core` only,
  to check the format against it; unit tests use real keys.
- **Stage 4, as built: an S3 bucket (owner's answer: S3 spoken natively, with no tool).**
  - **`backup.objectStorage {endpoint, bucket, prefix?, region?}`**, usually in an environment. The schema requires
    `recipients` with it: an archive sent to an object storage without a key is refused (the owner's rule of stage 1). The
    endpoint is https, or http on a loopback address only (`BACKUP_OBJECT_STORAGE_ENDPOINT_INVALID`, as are credentials or a
    path in it). Buckets are addressed path-style, which AWS, MinIO, SeaweedFS and the clouds' S3 all take; the bucket is the
    company's, never created.
  - **The keys are secrets**, `PB_BACKUP_S3_ACCESS_KEY_ID` and `PB_BACKUP_S3_SECRET_ACCESS_KEY`: read from
    `.secrets/secrets.env`, or on Kubernetes from the company's Secret (D54) with `kubectl get secret`
    (`BACKUP_OBJECT_STORAGE_KEYS_MISSING` otherwise). They are not the plan's secrets: no pod receives them.
  - **S3 without a tool.** `src/s3.ts` signs requests with Signature Version 4 (checked against AWS's own published example)
    and streams files with `node:http`/`node:https`, trusting the company's authorities of `network.caCertificates` (D63)
    as well as Node's. plugbricks is synchronous and HTTP is not: the module runs as a child Node process, one operation per
    run (put, get, list, delete), the operation and the keys on its standard input (never on a command line, D6), the
    result as JSON on its standard output. An S3 error is said with its status and code, never with the keys.
  - **`backup`** makes the backup as before in a temporary folder of the user's, sends each file and then `backup.json`, and
    removes the folder. A backup without `backup.json` is not one (never listed, pruned or restored), so a sending that
    stops half-way leaves nothing usable, and what it sent is deleted again. `--to <folder>` still writes to a folder.
  - **`--keep`** lists the bucket's folders of this platform, reads each one's `backup.json`, and deletes the old ones of
    the same bricks, `backup.json` first, with the rules of stage 3.
  - **`restore <brick> <name>`**: when no such folder exists here, the backup of that name is fetched from the bucket into
    a temporary folder of the user's (only the files of its folder), then checked and restored as one from a folder
    (`RESTORE_NOT_FOUND` names the backups the bucket holds).
  - Not done: `network.proxy` (D63) for the bucket (it is reached directly), virtual-hosted addressing, multipart uploads
    (one PUT takes up to 5 GB on AWS).
  - **Checked** by unit tests (a fake bucket behind the child process: the order of sending, nothing left after a failure,
    the keys never on a command line, `--keep` in the bucket, a restore by name), by the module against a real SeaweedFS
    (a 3 MB file sent and fetched back unchanged, a key with a space, a wrong key refused), and in `e2e-compose-core` in CI:
    an encrypted backup sent to a SeaweedFS bucket, the data changed, then restored from the bucket by its name.

- **Stage 6: the buckets of SeaweedFS (2026-12-08, the recommendation).** The image has no command that writes a bucket on its
  standard output (`weed` has `filer.copy`, to put files in, but nothing that takes a directory out, and `fs.meta.save` saves the
  names and the references to the volumes, not the data, which the volumes share between buckets). What it has is its S3 port and
  `curl`, `sh`, `awk` and `sed`: **the brick's backup and restore are shell scripts over the S3 API**, run in the service like the
  commands of the other providers, with nothing added to plugbricks, to the image or to the manifest's schema.
  - **The commands.** `provides.object-storage.backup.exec` and `restore.exec` are `/bin/sh -c <script> bucket-backup
    ${consumer.name}`: the bucket is the consumer's name. The administrator's keys and the address are read from the environment of the
    service (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `127.0.0.1:8333` by default), and `backup.job.env` gives a pod of the
    image the same three variables over the network (`AWS_ENDPOINT_URL_S3` from `${provider.host}` and the two keys from the secrets),
    so the scheduled backup of stage 5 dumps a bucket like a database. The keys reach `curl` in a private file (`-K`), never on a
    command line.
  - **The scripts are files**, `scripts/seaweedfs-backup/{common,backup,restore}.sh`, which `scripts/embed-seaweedfs-backup.mjs`
    puts into the two copies of the manifest (a command is an array of strings); `test/seaweedfs-backup.test.ts` fails when they
    differ, when a script holds `${` (a manifest template) or is not valid shell. A script holds no `${`: the manifest refuses a
    template other than `${consumer.name}` in a command.
  - **The format** of the file `<consumer>.object-storage.backup`: for each object a line `<size> <name> <content type>` (the name
    written as in a URL, `%XX` for every byte but letters, digits and `. _ ~ / -`; the type `-` when there is none), its bytes, a line
    feed; then `end <number of objects>`. It is read with `read` and `dd`, so a person can take an object out with a few lines of
    shell. It is streamed: no object and no listing sits in memory or on the disk of the container. `restore` deletes every object of
    the bucket first, so that the bucket is what the backup holds, then writes each one, and fails when the stream stops before the
    `end` line or when the count is wrong (plugbricks has already checked the file's sha256: a cut file never gets there).
  - **What is carried**: the names, the bytes and the content type of each object. **Not** the metadata of an object (`x-amz-meta-*`),
    its tags, its ACL, its versions, empty "folders", the bucket's own settings and the consumer's key (the provision task makes
    them again). A backup is not a snapshot: an object written while it runs may or may not be in it, and one deleted between the
    listing and its download fails the backup (nothing is kept), so the consumer should be idle, as for any backup of files.
  - **Names.** The listing is XML: the five entities and the numeric references are read (a quote is `&#34;`, a newline `&#xA;`), a name is
    split from its size by a tab (a name never holds one as it is), so a space at either end of a name is kept. A name that
    holds a character beyond 127 written as an entity (what Go writes for an invalid UTF-8 sequence) is refused, and so is a page of
    the listing that ends on a control character (the continuation token would be wrong): the backup fails and says so. SeaweedFS
    itself normalises `a/../b` to `b` and refuses `a//b`: no object has those names.
  - **Bugs the real image found, and the tests that keep them out**: the last line of a page of the listing has no line feed, and
    `read` drops it, so one object per page was missing from a backup (found with 2300 objects; the test makes 1010, which is
    more than a page); `head -c` reads ahead and loses the next object (so `dd`); a header named `Content-Length` makes the signature
    of curl 8.23 wrong for a streamed PUT (the body is sent chunked); `--path-as-is` cannot be used with a signature.
  - **Not done.** Multipart uploads (one object is one PUT, which SeaweedFS takes at any size we measured: 20 MB, but 5 GB is AWS's
    limit); a metadata-complete copy (`filer.sync` to another SeaweedFS, which is a copy and not a backup file); the proxy of D63.
  - **Checked.** `test/seaweedfs-backup.test.ts` (the manifests and the scripts agree, valid shell, the CronJob's init container:
    the image, the arguments, the address, the keys from the Secret); with the real image, on Docker Compose
    (`e2e-compose-capabilities`) and on k3d (`e2e-k8s-core`): 1010 objects and a 3 MB one with a content type, an empty one, names with
    a space, a plus, an ampersand, an accent, quotes and angle brackets, a space at each end; a backup, then a deleted object, a
    stray one, a changed one and a replaced picture, then `restore`: the bucket is as it was (same bytes, same type), the stray one is
    gone and the other consumer's bucket was not touched. **Not run on k3d here**: the local cluster does not start on this machine
    (containerd: "too many open files", `fs.inotify.max_user_instances` is 128 and 100 are taken), so the Kubernetes run is CI's.

## D60. Schema evolution: breaking changes, brick versions, upgrades, and a check for CI

- **Status:** accepted and implemented (2026-12-07), stage 1: `schema diff` and `check`; stage 2 (2026-12-07): `upgrade`. Proposed on
  2026-11-28. Phase E3. Items 3 and 4 of section 6 of the roadmap.
- **Context:** `add` checks that the subgraphs compose today (D8); nothing says whether a new version of a subgraph
  breaks a client of the old one (a field removed, an argument made required, a type narrowed). A change to an installed
  brick needs `remove` then `add`, and a brick has no upgrade path. Teams want this in their pull requests.
- **Decision (owner's answers: the recommendations).**
  - **`plugbricks schema diff --base <dir> [--json]`** compares the schema that **the clients of the router see**, composed from
    the installed copies of the bricks (`.platform/bricks/`), of this project and of the project in `<dir>`, which is the base
    branch checked out by the CI (it holds the lock and the copies, so plugbricks needs no git). It is offline: the same
    composition as `generate`. A field moved from one subgraph to another is no change; a field removed is one. Exit 1 when one
    change breaks, 0 otherwise.
  - **The rules are GraphQL Inspector's** (`@graphql-inspector/core` 8.2.0, MIT, pinned): each change is *breaking* (a field, a
    type or an enum value removed, an argument or a field changed to a type that fits less, an argument made required, ...),
    *dangerous* (it may change what a client gets: an enum value added, a default changed, a deprecation) or *safe* (a field or a
    type added, a description changed). The text of each is the engine's. Its `diff` is asynchronous and the CLI is not, so it
    runs in a child process of Node, as the reading of a served schema does, and only the changes come back.
  - **A project with no GraphQL schema has nothing to compare with.** When the base has none, nothing it had can break (a note
    says so); when the base had one and this project has none, that is one breaking change.
  - **`plugbricks check [--base <dir>] [--allow-breaking] [--json]`** is what a CI needs and nothing that runs: it asks nothing of
    Docker, a cluster or the network, writes nothing, and exits 1 on a problem. It reports, in this order: that the project reads
    (`platform.json` and the lock agree); that every installed brick is as the lock says and the subgraphs compose; that the plan
    builds on Docker Compose and on Kubernetes (every requirement has its provider, every name is free); that every environment
    (D53) reads and plans; what `doctor` knows from the files alone (the company network, the telemetry, how clients reach the
    router); and, with `--base`, the schema changes: a breaking one is a problem (a warning with `--allow-breaking`, for a break
    that is meant), a dangerous one a warning, a safe one nothing. Without `--base` it warns that the schema was not compared.
  - Not what the proposal said: the basis is the composed schema, not each subgraph (a field moved to another subgraph would be
    reported as removed); the base is a folder, not a lock or a git reference; and `schema diff <brick>`, which previews what a
    new version of one brick would change, comes with `upgrade`.
- **Stage 2: `plugbricks upgrade <brick> [<name or path>] [--allow-breaking] [--dry-run]`.** Replaces an installed brick by a newer version in
  one step, where `add` refuses it (`BRICK_NAME_CONFLICT`). The new version is read like `add` reads a brick (by default the brick's own
  folder of `bricks/`, which is what a new version is written over; or a name or a path). It writes the lock, the installed copy and
  the federation, and nothing runs: `up` applies it. The brick's name is its identity, so **its volumes, its secrets and the port of
  its pages stay**: they are named after it, and a service that only changes image restarts on the same data.
  - **Refused**, all at once, when they apply: a **version that does not grow** (semver precedence, pre-releases included:
    `UPGRADE_VERSION_NOT_NEWER`; the same content at the same version is "already installed"); a **capability that another brick
    requires** and that the new version no longer provides (`UPGRADE_CAPABILITY_DROPPED`; an optional requirement may lose its
    provider); a capability that another brick already provides; a mandatory requirement with no provider; a **volume the new version
    drops or renames** (`UPGRADE_VOLUME_DROPPED`: the lock cannot keep a volume of a brick that is still installed in its
    retained list, so its data would be left behind; `remove` keeps it and `add` puts it back), while a new volume or a changed
    retention is allowed; runtime names that collide; subgraphs that do not compose with the new one in place of the old; and a **change
    that breaks the clients of the router** (`UPGRADE_BREAKING`, the same rules as `schema diff`, on the schema composed with the new
    version against the one composed now), unless `--allow-breaking`.
  - `--dry-run` checks all of it and writes nothing, so it also says what a new version would change before it is installed (what
    `schema diff <brick>` of the proposal was for).
  - It takes the platform lock, like `add` and `remove`.
- **Left.** The check of `wgc` (section 6 of the roadmap): its schema check goes through a Cosmo control plane, so nothing here depends
  on it. A change of provider (another brick for the same capability) is `remove` then `add`.
- **Options considered.** Each subgraph compared apart (simpler, wrong for a field that moves); our own rules on graphql-js (no
  dependency, but every rule written, tested and kept); a git reference for the base (shorter to type, needs git and a clone deeper
  than the CI's default).
- **Checked.** `test/schema-diff.test.ts`: the sorting of the changes, a field removed, an argument made required, a field added, no
  change, a schema that appears and one that goes, a comment that is no change, the refusals, and `check` on a project in order, on a
  breaking change with and without `--allow-breaking`, on an edited brick, an environment that cannot be used, and its JSON report;
  nothing is written by `check`. Stage 2: `test/upgrade.test.ts` (the lock, the copy, the secrets and volumes kept, the port of a web brick,
  a path, `--dry-run`, and each refusal; a mutation of the volume rule fails one) and the semver order of `compareVersions`.

## D61. Supply chain: signed images, SBOMs, and checking them before running

- **Status:** accepted and implemented (2026-12-07): stage 1, checking the images before they run; stage 2, the publication of signed images with an SBOM and a
  provenance (below; its first run is on `main`, so its result is written in "Checked"); stage 3 (2026-12-08), checking the attestations. Proposed on 2026-11-28. Phase E4. Item 2 of section 8 of the roadmap.
- **Context:** the npm packages are published with provenance (D24); the images of the examples are published by the
  CI with labels (D29) but neither signed nor described by an SBOM, and nothing checks an image before it runs.
- **Decision (owner's answers: the recommendations).** The consuming side first: it is testable here, and a platform can use it with any signed image, its own or a vendor's.
  - **`images.trust`** in `platform.json` (or in an environment overlay, D53): `rules`, each an image name without tag or digest (exact, or a prefix ending with `*`,
    the first rule that names an image applies) and **who must have signed it**: a keyless `identity` and its `issuer` (a workflow of a repository, GitHub's token
    service), or a `key` (a public key of the project). `trustedRoot` is the Sigstore trust root of the project. `required: true` refuses.
  - **Checked with `cosign`, which the person installs**, as they installed Docker or kubectl: `cosign verify` with the identity and issuer (or `--key`), and
    `--trusted-root` when the project holds one. plugbricks writes no Sigstore client of its own; `doctor` and `verify` say that cosign is missing.
  - **`plugbricks verify [--runtime k8s] [--json]`** checks every image of the plan, as it would be pulled (a mirror's included, D51: the mirror must serve the
    signatures): `verified` (with the digest and who signed), `FAILED` (cosign's reason), `ERROR` (cosign missing or the registry out of reach), or `unlisted` (no
    rule names it: cosign is not asked). Exit 1 when a named image does not verify, or, with `required`, when any image is not verified. Read-only.
  - **`up` warns, and refuses only if asked** (the owner's answer to the question of the proposal): an image that a rule names and that does not verify is a warning
    line and the platform starts; with `required: true` every image must verify, or `up` refuses (`TRUST_IMAGE_REFUSED`) **before anything starts**, naming each
    image and why. Most upstream images (PostgreSQL, Redis, Keycloak) are unsigned: refusing by default would block them. `doctor` has the same check (`trust`): a
    warning, or a problem with `required`.
  - **Closed networks** (the thing to verify before code): with cosign 3.1.6, a keyless signature is verified **with TUF, Rekor and Fulcio unreachable** when it is given
    the trust root as a file (`--trusted-root`; 6.8 KB, written by `cosign initialize`, which a machine with a network runs once and the project keeps). Only the
    registry must answer: the proof of the transparency log is in the signature. Without the file cosign must reach TUF and fails (a test has both). The root is
    rotated by Sigstore from time to time: the file is to be renewed.
  - **A limit, said.** The check is of the tag as the registry gives it when it is made; it is no guard against a registry that serves another image when the image is
    pulled. A digest in the manifest (`image@sha256:...`) is the guard.
- **Stage 2: publication** (owner's answers: the recommendations). The images workflow (`.github/workflows/images.yml`) signs what it publishes, and it can only be run on `main`.
  - **Keyless, by the identity of the workflow**: `cosign sign` with the OIDC token of GitHub Actions (`id-token: write`, given to the job and not to the workflow, and used only when
    publishing), so there is **no key to keep**. The certificate says `https://github.com/rudney5000/plugbricks/.github/workflows/images.yml@refs/heads/main`, issued for
    `https://token.actions.githubusercontent.com`: that pair is what `images.trust` names (stage 1) and what the guide gives for our images. The repository is public, so the signature
    is logged in the public Rekor. A run from another branch or a pull request publishes and signs nothing: it would carry another identity.
  - **By digest, and on every publication.** The step signs `image@sha256:...` (the tag moves, the digest does not), for **every** image of the examples and not only the new ones: an image already
    signed by this identity is left as it is (`cosign verify` first), and a signature is checked right after it is made, so a run that cannot be verified fails. A run that stopped half-way
    is repaired by the next. **The versions published before (0.1.1) are signed by the first run on `main`**; they get no SBOM or provenance, which would be made after the fact (the owner's
    answer: sign only). A published version is still never replaced.
  - **SBOM and provenance by BuildKit**, in one build (`docker buildx build --push --sbom --provenance=mode=max`, with the builder of `docker/setup-buildx-action`): an SPDX document (syft, run by
    BuildKit; its image pinned by digest) and a SLSA provenance, stored in the registry as attestation manifests of the image **index**. The signature is of the digest of that index, so it covers
    them. A pull request runs the same build and keeps the result in a file: what would break the attestations is seen before `main`. The image becomes an index (the image and its attestations); the
    `docker manifest inspect` guard of "never replace a published version" works on it as on an image.
  - **Pinned, as the rest of the workflow**: cosign 3.1.6 (the version the check of stage 1 was made with) through `sigstore/cosign-installer`, `docker/setup-buildx-action`, all by commit SHA.
  - **Left.** Signing the CLI's release (it keeps its npm provenance, D24). Verifying the attestations is stage 3.
- **Stage 3: the attestations** (2026-12-08; owner's answers: the recommendations). A rule of `images.trust` can require `attestations`: `sbom: true` and `provenance: true | { source }`.
  - **What BuildKit writes** (checked on a real build here, with the flags and the scanner of the workflow): the index of an image holds, beside each image, an attestation manifest (an entry
    annotated `vnd.docker.reference.type: attestation-manifest`, and `vnd.docker.reference.digest` with the image it is of) whose layers are in-toto statements, typed by the annotation
    `in-toto.io/predicate-type`: `https://spdx.dev/Document` and `https://slsa.dev/provenance/v1`. The provenance names where the build came from in `vcs:source` and `vcs:revision`
    of its request, taken from the git remote of the build's folder. They are not signed one by one (they are not cosign's attestations): the signature of the **index** covers them, since each
    level names the next by digest.
  - **Read with plugbricks' own client** (the one of D62, `oci.ts`, now with an operation `attestations`; the credentials, the authorities of D63 and the mirror are the ones of the rest), so no
    tool is added to cosign. It is asked **at the digest cosign verified**, never at the tag, and only after the signature verifies. Every manifest and blob is checked against its digest. The
    SBOM is not downloaded (its type is in a descriptor the digest vouches for); the provenance is, up to 16 MiB. The code that talks to a registry (credentials, the child process) moved to
    `registry-client.ts`, used by `brick-oci.ts` and `attestations.ts`.
  - **What is judged**, for **every** image of the index (one per platform, the attestations' own `unknown/unknown` entries aside): an SBOM (SPDX, any version, or CycloneDX); a SLSA **v1**
    provenance **whose subject is that image's digest** (or it could be another image's, copied beside it) and, with `source`, whose `vcs:source` is that repository (case and a `.git` ending
    ignored). A single image has no attestations and fails; so does an index a mirror copied without them; an older provenance form (SLSA v0.2) is not read, and said so.
  - **Failure** is the signature's: `FAILED` (`signed by …, but linux/amd64: built from …, not from …`), a warning for `up`, a refusal with `required`; `ERROR` when the registry cannot be read.
  - **A limit, said.** It is the claim of whoever signed: a workflow that signs what it built, with a provenance that names its repository. It is not a SLSA proof by a builder plugbricks trusts on its
    own (the provenance is written by the build, on the runner). `source` makes it a check of the repository, not of a commit (`vcs:revision` is read, not asked for: a revision is one image's).
  - **Not for the images published so far**: 0.1.1 has the signature only. The next publication of a version has them, so a rule that requires `attestations` of `ghcr.io/rudney5000/plugbricks/*`
    is for what is published from then on.
- **Checked.** `test/trust.test.ts` with a cosign that answers what it is told (the exact commands, the reading of its answers, the policy, `up` before and after, `doctor`,
  an environment) and `test/e2e-trust.test.ts` with the **real cosign 3.1.6** in its official image, on a real signature (the image of cosign itself, signed with no key by
  Sigstore's own identity): verified by its identity, refused for another identity, refused for an unsigned image of ours, and verified with the services of Sigstore out of reach
  when the project holds the trust root, and not without it.
  Stage 3: `test/attestations.test.ts` (the judgement, the validation of the rule, and the child process against the fake registry of D62 holding an index made as BuildKit makes one: both platforms, a
  provenance of another repository or about another image, a single image, other bytes than the digest, a provenance too large to be one, the signature failing before the registry is asked, cosign
  giving no digest) and `test/e2e-attestations.test.ts`, **real**: `docker buildx build --sbom --provenance=mode=max --push` of a folder of a git repository to the CNCF registry in a container, read
  by plugbricks (the repository BuildKit found in the git remote, a wrong one refused, an inner image of the index has none), and `plugbricks verify` through the CLI. The signature there is a
  stand-in (a keyless one needs GitHub's token); it is e2e-trust's. Mutations of the judgement, the digest checks and the policy are caught.
  Stage 2, here: `test/images-workflow.test.ts` reads the workflow (the identity it signs with is the one the guide gives; the right to sign is the job's, once; cosign, the login, the push and
  the signature only when publishing; the digest, not the tag, is signed and each signature is checked; every action pinned by SHA). The flow itself was run with a registry and cosign 3.1.6 in
  throwaway containers: BuildKit's build pushes an index with an SPDX SBOM and a SLSA provenance (`imagetools inspect --format '{{json .SBOM}}'` and `.Provenance`), `cosign sign` by digest
  of that index and `cosign verify` by tag give the same digest. Not run here: the keyless signing itself, which needs GitHub's token.

## D62. Bricks in an OCI registry: a company's catalogue

- **Status:** accepted on 2026-12-08, stages 1 to 4 implemented (below). Accepted with the recommendation put to the
  owner: OCI artifacts only, no Git repository as a catalogue (a team clones one and adds the folder, as today).
  Proposed on 2026-11-28. Phase E4.
- **Context:** a brick comes from a folder: the project's `bricks/` (D25) or a path, copied into `.platform/bricks/`.
  A company wants a platform team to publish validated bricks (a hardened PostgreSQL, the internal S3 of D55, the
  company's identity provider) once, with versions, and every team to add them by name, from the registry it already
  runs (D51).
- **Proposal.** A brick packed as an OCI artifact (its folder, its media type, its version as the tag, its integrity
  as the digest): `plugbricks brick push <dir> oci://harbor.example.com/bricks/postgres:1.2.0`, and
  `plugbricks add oci://…/postgres:1.2.0` (or a name, with `catalogues` in `platform.json`). The lock records the
  reference and the digest, so a pulled brick is the one that was checked; `upgrade` (D60) takes the next tag; D61's
  signatures apply to bricks too. Registries that store OCI artifacts (Harbor, GitLab, GitHub, Artifactory) need
  nothing else.
- **Questions for the owner.** OCI artifacts only, or also a plain Git repository as a catalogue?
- **Verify before code:** the artifact support of Harbor and GitLab for a custom media type, and a library to push and
  pull without the `oras` binary.
- **What was verified (2026-12-08).** GitLab's registry refuses a media type it does not know: each one is added on
  its side (Flux, Falco), so a custom config or layer type would be refused there. The form of OCI 1.1 for an artifact
  (an empty config `application/vnd.oci.empty.v1+json`, the type in `artifactType`, a layer of the standard type) is the
  one of BuildKit's attestations, which GitLab takes since 18.6 according to a third party's table, not GitLab's own
  notes. Harbor classifies an artifact type it does not know as `UNKNOWN`; no setting that refuses or admits one was
  found. Both stay **not verified**; the CNCF registry (Distribution 3.1.3) is tested in CI. No library: the Distribution
  API is small enough to speak with Node alone, as `s3.ts` speaks S3 (D59) and `age.ts` age.
- **Stages.** 1: `brick push` and `add oci://…`, with the digest recorded. 2: `catalogues` in `platform.json`, for
  `add <name>`. 3: `upgrade <brick>` takes the next tag of its repository (D60). 4: the bricks are
  signed and checked like the images (D61).
- **Stages 1 and 2, as built (2026-12-08).**
  - **The artifact.** An OCI 1.1 image manifest with `artifactType: application/vnd.plugbricks.brick.v1`, the empty
    config, and one layer of type `application/vnd.oci.image.layer.v1.tar+gzip`: the files `add` copies and hashes
    (`listBrickFiles`), with the line endings it writes, in sorted order, ustar headers with no owner and no time, a mode
    of 644 or 755, and gzip's operating system byte set to "unknown". The same brick gives the same bytes on Linux and
    Windows, so pushing it again gives the same digest. Annotations: the brick's name and version.
  - **`plugbricks brick push <dir> oci://<registry>/<path>/<name>[:<version>]`.** The folder is checked as `add` checks
    it; the tag is the manifest's `version` and the last segment of the path its `name` (`BRICK_TAG_NOT_VERSION`,
    `BRICK_REPOSITORY_NOT_NAME`), so that a catalogue finds a brick by name and version. A blob the registry has already
    is not sent again. It prints the reference with the digest, and `--json` gives it.
  - **`add oci://…`.** The reference names a version or a digest. The manifest is read, its digest computed from the
    bytes received (a reference with a digest gets those bytes or nothing), its `artifactType` and its single layer
    checked, the layer's digest and size compared before it is unpacked. The archive holds plain files with paths inside
    the brick only: a link, a device, an absolute path, `..`, a file twice or no `plugin.json` is refused
    (`OCI_BRICK_INVALID`). The files are unpacked into a folder of this user's, added as a folder is, and the folder
    removed. `platform.lock` and `platform.json` record `oci://…:<version>@sha256:<digest>` as the brick's `source`; the
    copy in `.platform/bricks/` and its integrity hash are those of a folder, so nothing after `add` needs the network.
    `upgrade <brick> oci://…` takes a reference as well. `dev` refuses a brick of a registry (`DEV_BRICK_FROM_REGISTRY`):
    it refreshes a brick from its folder.
  - **`catalogues`** in `platform.json`: OCI repositories without tag. A name that neither `bricks/` nor the folder
    where the command is typed holds is looked for at `<catalogue>/<name>` in each, through the tags list (every page);
    the highest version that is not a pre-release is taken, or the one of `<name>@<version>`. Two catalogues that hold
    it: refused (`CATALOGUE_AMBIGUOUS`), as D25 never picks one of two folders. None: `CATALOGUE_BRICK_NOT_FOUND`, with
    what each catalogue holds. The local folders come first, so a project without catalogues, or a name that `bricks/`
    holds, never reaches the network. What a brick needs is proposed from `bricks/` only (D26).
  - **The client.** `src/oci.ts`, a child Node process as `s3.ts` (plugbricks runs synchronously): the operation and the
    credentials on its standard input, never on a command line (D6). It answers the registry's challenge, Bearer (a token
    for the scope asked, again when a push asks for more) or Basic; it follows a blob's redirect to the registry's
    storage without the credentials on another host; it trusts the authorities of `network.caCertificates` (D63). https
    everywhere, http on this machine only. A manifest over 4 MiB or a layer over 64 MiB is not downloaded.
  - **The credentials.** Those the platform names in `registries` (D51, `.secrets/registries/<secret>.env`) first, then
    the machine's `docker login`: `config.json`'s `auths`, or the credential helper it names (`credHelpers`,
    `credsStore`), asked with Docker's protocol. An identity token (an OAuth refresh token) is not exchanged: the
    registry is asked without credentials.
  - **Tested.** A registry of the tests (`test/helpers/fake-registry.ts`) asks for a Bearer token with a scope per
    request, sends blobs through a redirect, pages its tags and can send a manifest that is not the one its digest names;
    e2e-compose-core pushes to the CNCF registry with a password and adds the brick by name from it.
- **Stage 3, as built (2026-12-08).** `upgrade <brick>` for a brick added from a registry reads the tags of the
  repository its `source` names, and takes the highest version above the installed one that is not a pre-release; none:
  "the latest version", nothing changed. `upgrade <brick> <version>` takes that tag of the same repository, a
  pre-release included (`CATALOGUE_BRICK_NOT_FOUND` when it is not there). The pulled brick then goes through D60's
  checks (breaking schema changes, a capability or a volume dropped), `--dry-run` and `--allow-breaking` included. A
  brick added from a folder is upgraded from `bricks/<brick>` as before.
- **Stage 4, as built (2026-12-08).** No new policy: the rules of `images.trust` (D61) name a brick's repository as they
  name an image (`harbor.example.com/bricks/*`), by its name without tag. The artifact is checked by the digest pulled
  (`cosign verify … <registry>/<path>@<digest>`), so the signature is of the bytes installed: when `add` or `upgrade`
  pulls it, before anything is installed, and by `plugbricks verify`, which lists the bricks of registries after the
  images, by the digest the lock records. The policy is D61's: a rule that names it and fails is a warning, and with
  `required` a brick that does not verify, or that no rule names, is refused (`TRUST_BRICK_REFUSED`). A brick of a folder
  has no artifact, and nothing is asked of it. Signing is the publisher's: `cosign sign` of the digest `brick push`
  prints. Checked by hand with cosign 3.1.6 and the CNCF registry 3.1.3: cosign signs the artifact and pushes its
  signature next to it, and `cosign verify` of the digest gives back that digest. A signature made with a key and no
  transparency log is accepted by cosign only with `--insecure-ignore-tlog`, which plugbricks does not pass (D61 as it is):
  a key's signature must be in a transparency log. The tests fake cosign; no end-to-end test signs a brick, since the one
  of D61 has no identity to sign with and a key would write to Sigstore's public log at every run.

## D63. Company networks: a proxy and the company's certification authorities

- **Status:** accepted and implemented: stage 1, the platform at run time (2026-12-04); stage 2, the images that `create`
  builds (2026-12-05, below). Accepted with the recommendation put to the owner: every service, with nothing to declare in the
  bricks. Proposed on 2026-11-28. Phase E1 of section 10 of `docs/roadmap.md`.
- **Context:** inside a company the way out goes through an HTTP proxy, and internal services (the registry, the identity
  provider, an external subgraph) present certificates of the company's own authority. A container knows neither: a call to
  the outside fails, and a service calling an internal HTTPS address fails its TLS check.
- **Decision.** One optional field at the top of `platform.json` (D53, the environments, lets an environment give its own),
  `network`; without it nothing changes in what is rendered.
  - **`network.proxy`**: `http`, `https` (http or https addresses) and `noProxy` (hosts, domains and addresses reached
    directly). **`network.caCertificates`**: the path, inside the project, of a PEM file.
  - **Every container of the platform** gets them: the services, the provision and wait tasks, the router (and, on
    Kubernetes, its wait for the oidc provider). A brick's own environment wins over what is given.
  - **The variables.** `HTTPS_PROXY` and `NO_PROXY` in both spellings (some tools read one, some the other), and `HTTP_PROXY`
    **in capitals only** (see Checked). `NO_PROXY` always holds `localhost`, `127.0.0.1`, `::1`, every service of the plan and
    the router, and on Kubernetes `.svc`, `.svc.cluster.local` and `.cluster.local`, then the `noProxy` of `platform.json`: what
    stays inside the platform never goes through the proxy, with nothing to write in a brick.
  - **The bundle.** It must be a regular file inside the project, at most 900 000 bytes, with at least one certificate and every
    certificate readable; what is not a certificate in it is dropped and line ends are made LF, so the same authorities give the
    same bytes on every system; **a file that holds a private key is refused**, since the bundle is copied into `.generated/`, a
    ConfigMap and an export. Compose: a copy at `.generated/compose/network/ca-bundle.pem`, its folder mounted read-only at
    `/etc/plugbricks/ca` in every container, and a label with its sha256 so that a changed bundle recreates the containers.
    Kubernetes: a ConfigMap `plugbricks-network-ca` (prefixed in a namespace that is given, D52) mounted read-only in every
    container, and a pod annotation with the sha256 that restarts the pods. `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and
    `REQUESTS_CA_BUNDLE` name it. **`SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE` replace the system's list, `NODE_EXTRA_CA_CERTS`
    adds to it**: the file must hold every authority that a service has to trust, as that of a company whose proxy re-signs
    everything does.
  - **A proxy address carries no credentials**: `platform.json` is read by everyone who reads the project, so an address with a
    user name or a password is refused (`NETWORK_PROXY_CREDENTIALS`) and never printed. A proxy that asks for credentials is not
    supported yet.
  - `export` keeps it all: the bundle beside the Compose file (it is one of the files `generate` writes), the ConfigMap in the
    Kubernetes manifests. `doctor` has a check `network`: the file readable and valid, a problem when an authority has expired and
    a warning when one expires within 30 days. Codes: `NETWORK_PROXY_INVALID`, `NETWORK_PROXY_CREDENTIALS`,
    `NETWORK_NO_PROXY_INVALID`, `NETWORK_CA_PATH_INVALID`, `NETWORK_CA_MISSING`, `NETWORK_CA_INVALID`, `NETWORK_CA_PRIVATE_KEY`,
    `NETWORK_CA_TOO_LARGE`.
- **Checked** (real containers, before it was written):
  - **The `wget` of BusyBox ignores `NO_PROXY`** and reads only the lower-case `http_proxy` (busybox 1.36 and 1.37, and Alpine's):
    with it set, a request to `127.0.0.1` goes to the proxy. The health checks of the bricks are exactly that, `wget` against
    localhost: with `http_proxy` set, no service would ever be healthy. Hence the capitals only for `HTTP_PROXY`; the lower-case
    spelling is left out although `curl` reads only that one for an `http://` address (it needs the brick's own `http_proxy`).
  - **The Cosmo router 0.372.0 honours `HTTP_PROXY`**: its call to an external subgraph (D33) went through the proxy.
  - **Python 3.13 verifies strictly**: an authority without the `keyUsage` extension (`keyCertSign`) is refused with "CA cert does
    not include key usage extension", whatever the bundle; the company's authority must be a proper one.
- **Tested.**
  - `test/network.test.ts`: the checks of the settings and each refusal; the reading of the bundle (a private key anywhere in the
    file, no certificate, an unreadable one, a link, a folder, too large, a path that leaves the project, line ends and comments);
    the variables and the list of `NO_PROXY` for each runtime; what Compose and Kubernetes render for every service, task and
    router, the bundle's copy and its ConfigMap (prefixed in a given namespace), the label and the annotation, a brick's own
    variable winning, proxy alone and bundle alone, `export`, and `doctor`. Golden scenarios `generate-network` and
    `generate-network-refusals`.
  - `e2e-compose-network` and `e2e-k8s-network`, with a proxy that refuses the loopback of a container as a real proxy does, an
    HTTPS server whose certificate a company authority made here signed, and a subgraph that runs elsewhere: the services stay
    healthy with the proxy set; what leaves the platform goes through the proxy, what stays inside does not; a call over TLS
    to an internal server succeeds with the bundle and is refused without it; the bundle is the same bytes and mounted read-only;
    the router reaches the external subgraph through the proxy.
  - Giving `http_proxy` in lower case made `up` fail on Docker Compose and the rollout never finish on k3d; taking the services
    out of `NO_PROXY`, the bundle out of the provision task, or the annotation out of the pods each made a test fail.
- **Not tested.** An HTTPS request through the proxy (a `CONNECT`: the variables arrive, the test's proxy does not tunnel); a proxy
  that asks for credentials; Java (below).
- **Limits.**
  - The pulls of images are made by the Docker daemon and by the cluster, not by plugbricks: their proxy is theirs to set (the
    daemon's `proxies` in its configuration, the node's), not `network`.
  - A Java image such as Keycloak reads its own trust store, not these variables: the bundle is mounted there but not trusted.
  - ~~Stage 2: the services that `create` writes read none of this at build time.~~ Done, see **Stage 2** below.
  - The proxy variables are in the environment of every container; a service that does not call out never reads them.
- **Stage 2: the images that `create` builds** (2026-12-05). `npm ci`, `pip install` and `go mod download` run while the image is
  built, on the machine that builds it, and need the proxy and the authorities as much as the containers do.
  - **The command.** The `docker build` that `create` and `doctor` print and that `dev` runs carries the proxy as Docker's
    predefined build arguments (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, and their lower-case spellings: the health checks of
    BusyBox do not run during a build). Every `RUN` sees them without an `ARG`, and Docker leaves them out of the image's
    history. `NO_PROXY` holds the loopback and the `noProxy` of `platform.json`. The bundle goes as a build secret,
    `--secret id=plugbricks-ca,src=<the file platform.json names>`, checked as for the containers (a private key is refused).
  - **The Dockerfiles** of `create` (Node, Python, Go; the web brick's downloads nothing) mount that secret only while they
    download (`RUN --mount=type=secret,id=plugbricks-ca,target=/etc/plugbricks/ca/ca-bundle.pem,required=false`) and name it
    to the tool when it is there: `NODE_EXTRA_CA_CERTS` for npm, `PIP_CERT` for pip, `SSL_CERT_FILE` for Go. No `ENV` and no
    `COPY`: the bundle never reaches a layer. Without the secret the mount is skipped and the build is the same as before.
    It needs BuildKit, Docker's builder by default since Docker 23.
  - **A service created before** keeps its Dockerfile: the change is in the templates. Its owner can copy the `RUN` lines.
  - **Checked** on Docker 29.10.0 (BuildKit, buildx 0.39.1), with the three templates:
    - built as before without `network`, and with the bundle; none of the images holds `/etc/plugbricks`, nor a certificate in
      its history;
    - an HTTPS server whose certificate a company authority made here signed, called during a build with the very `RUN` lines
      of the templates: without the bundle npm (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`), pip (`CERTIFICATE_VERIFY_FAILED`) and Go
      (`x509: certificate signed by unknown authority`) refuse it; with it, the three reach it (its 404);
    - with a proxy that refuses every connection, the three builds fail on the proxy (Go: `proxyconnect tcp ... connection
      refused`; pip: `Connection refused`; npm: its `npm ci`), and pass without it: the arguments reach the `RUN`.
    - Found on the way: a bundle with the company's authority only was enough for pip 25 and Go to reach the public
      registries, so for them it adds to the system's list (Go also reads `/etc/ssl/certs`) rather than replacing it.
  - **Tested** in `test/network.test.ts`: the arguments with and without `network`, the refusal of a private key, what `create`
    prints from another folder and what `doctor` prints, and the `RUN` lines of the three templates (the mount, the variable,
    no `ENV` or `COPY` of the bundle).
  - **Not tested:** a build through a proxy that tunnels HTTPS (the test's proxy refuses), and `docker build` without BuildKit.

## D64. Running plugbricks as a product: versions, compatibility, support, and the CLI without Node

- **Status:** accepted on 2026-12-08, stages 1 to 4 implemented (below). Proposed on 2026-11-28. Phase E4.
- **The owner's answers (2026-12-08).** Support: a community project, written down, with no offer: the latest minor gets
  the fixes, the previous one the security fixes for 6 months after the next is published, at a maintainer's best effort
  (`SUPPORT.md`). 1.0: once the phase E4 is built and a 0.x version has been published on npm and tried; the contract is
  followed and tested before, and promised from then. First: the contract and the deprecations.
- **Stages.** 1: the contract written and held by a test, and the deprecations. 2: the compatibility matrix. 3: the CLI
  as a single executable. 4: the admin for a team. A `plugbricks migrate` comes with the first deprecation a program can
  fix: there is none yet.
- **Stage 1, as built (2026-12-08).**
  - **The contract** (`docs/guide/contract.md`): a brick's `plugin.json`, `platform.json` and the environments,
    `platform.lock`, `status --runtime --json` (each with its published schema), the error codes, the commands, their
    options, exit codes and `--json` reports. Within a major version they only grow. Not in it: the text of the messages,
    `.generated/` and the names of what it creates, the programmatic API beyond the schemas.
  - **Held by a test.** `contract.json` records the surface read from the code: every error code, and for each of the
    four schemas the paths it accepts (`/bricks/*/source`, `/services/[]/name`; `$ref`, `allOf`, `anyOf`, `oneOf`,
    `then` and `else` followed), the fields it requires (not those of an `if`, which is a condition) and the values of
    its enums and consts. `test/contract.test.ts` fails on a code, a path or a value removed, or on a field made required
    on an object that existed (one on a new object breaks nothing); an addition must be recorded with the change
    (`PLUGBRICKS_UPDATE_CONTRACT=1`), a removal only on purpose (`=breaking`). What it does not see: a type narrowed, a
    pattern or a range tightened, the meaning of a field; the `--json` reports without a schema, held by their tests.
  - **Deprecations** (`src/deprecations.ts`): an entry names the file (`platform.json`, which covers the environments,
    or `plugin.json`, the installed copies), a JSON pointer where `*` is any key or index, the version that deprecates,
    the major that removes, and what to write instead. Every command of a project warns of each place on standard error
    (`warning DEPRECATED_FIELD at platform.json#/…`), before it runs, and `check` reports them as a warning (id
    `deprecations`), so that a CI sees them. The list is empty: nothing is deprecated.
  - **Support** in `SUPPORT.md`, `SECURITY.md` and the guide.
- **Stage 2, as built (2026-12-08): the compatibility matrix,** in the guide (`docs/guide/contract.md`), where a version
  is supported when the CI tests it.
  - **Node:** the jobs that existed run the exact `.node-version` (22); a job per line runs every unit test on Node 24
    and 26; a job runs the published package (packed, unpacked and run, `test/dist.test.ts`) on 22.12.0, the minimum of
    `engines`: the sources need a newer Node to run as they are (type stripping), what a person runs does not.
  - **Kubernetes:** every end-to-end test on the k3s pinned (1.37); the core one also on `k3s-oldest` (1.35.11), the
    oldest of the three minors upstream maintains, with `kubectl-oldest` of its minor, within kubectl's skew policy.
    Both pinned in `tools.json` like the others (digest; the `.sha256` of dl.k8s.io), and a test keeps the oldest two
    minors below the latest.
  - **Docker:** the Engine and the Compose of GitHub's runner, written in the summary of each end-to-end job: the
    matrix says those and later; older ones and Docker Desktop are not tested.
  - **Held by a test:** `test/compatibility.test.ts` compares the table with the CI workflow, `tools.json`,
    `package.json` and `.node-version`. The jobs of the Node lines gate main through `ubuntu-latest`, the oldest
    Kubernetes through `kubernetes (k3d)`.
  - **Not done, said as it is:** no managed distribution (it needs a cloud account the CI has not), so the proposal's
    "k3d plus one managed distribution" is k3d at two versions; the guide lists the standard objects rendered instead.
- **Stage 3, as built (2026-12-08): the CLI as a single executable.** The owner's answers: Node's single executable applications (and not an
  archive with Node and the package), for Linux x64 and arm64, macOS arm64 and Windows x64, in the GitHub release, with the sums signed with no key.
  - **What it is.** `scripts/build-standalone.mjs` bundles the CLI with esbuild into one CommonJS file (the sources stay ES modules; `sea/entry.cjs` is
    the entry), puts its schemas, templates, `package.json`, the admin's page and the programs of a scheduled backup in as assets, and injects the
    blob into a copy of the Node that runs the script (postject). Node is not cross-built: each platform builds its own, on its own runner. macOS: the
    signature of the copied binary is removed and an ad hoc one made after the injection. About 130 MB, Node being almost all of it; the bundle is 2 MB.
    `THIRD-PARTY-NOTICES.txt` holds the licence of each of the 78 packages inside and Node's own (the build fails if it cannot find Node's licence).
  - **What had to change in the code, and nowhere else.** (1) The files read beside the code (schemas, templates, the version, the admin's page, the
    programs written into a ConfigMap) go through `src/standalone.ts`: from the package they are where they were; from the executable they are assets,
    copied out for the process into a folder of its own that is removed when it ends (also on SIGINT and SIGTERM). (2) The programs that plugbricks starts
    with `process.execPath` (the registry's client, S3, the diff of two schemas, the one-line scripts of `node -e`) would start the CLI again, since the
    executable is plugbricks: it starts itself as `__internal <program>` (`src/internal.ts`), and the code says which with `nodeEval` and
    `nodeProgram`. (3) A package loaded with `require` at run time (the composer, which a platform with no subgraph never loads) goes through
    `src/node-require.ts`; the entry hands the bundled packages over by getter, so they still load when first asked for. (4) `import.meta.url` is a
    name that is no file inside the bundle, so that a module that asks "was I started as a program?" answers no.
  - **Held by tests.** `test/standalone.test.ts` (in every run): the commands in both modes, the internal programs, the packages the entry hands over
    against those the sources ask for, and that no source starts `process.execPath` or reads a file beside the code outside the places that know about
    the executable. `test/standalone-binary.test.ts`, on each platform in CI (`standalone`, and the job `executables` to require; **Apple silicon is built and run on every push to `main` and by the release, not for a pull request** (2026-12-10): GitHub's macOS arm64 runners were short of capacity, a pull request waited fifteen minutes for one and failed without running anything, three times in a row, so the job `standalone (macos-arm64)` has its own job that a pull request skips, and `executables` accepts its "skipped" for a pull request only; the release makes the four before it publishes): the executable is
    started **with no PATH**, and does what the package does: the same files from the same commands (a project, its composition and the router
    configuration, a created service: compared byte for byte with the package's own CLI), the diff of two schemas in its own child (a field taken out
    is breaking), a schema served elsewhere read by its one-line script, `doctor`'s port check, `brick push` and `add oci://` through its own registry
    client (the same digest as the package's), the S3 program, and the admin's page served from its assets, with nothing left in the temporary folder
    when it is stopped. Mutations of each of these were caught. On Linux x64, here, the build is reproducible (the same sha256 twice).
  - **The release** (`publish.yml`, after the packages): a job per platform builds and runs the executable (the same composite action as the CI), then
    `release` makes one archive per platform with the licence and the notices, a `SHA256SUMS`, signs it with no key as the images are (`cosign
    sign-blob`, by the identity of the workflow on the tag), and creates a pre-release. `test/release-workflow.test.ts` reads the files: the identity
    people verify against (the guide's page "The executable") is the one the workflow signs with, the right to sign and to write is the release job's,
    every action is pinned. **Not run here:** the release itself (it needs a tag and GitHub's token), the keyless signature, macOS and Windows, and
    Linux arm64: the CI is what builds and runs them. The first run on each is the first proof.
  - **Left, said.** The executable has no `npm create`: a project is made with `plugbricks init`. A Windows or macOS executable is not signed by a
    publisher (SmartScreen and Gatekeeper will ask); a code-signing certificate is the owner's to buy. macOS Intel and Windows on Arm are not built.
- **Stage 4, as built (2026-12-08): the admin for a team.** The owner's answers: the recommendations.
  - **Roles from groups.** `admin.roles` of `platform.json`: `claim` (a name or a path through objects, `groups`, `roles`, `realm_access.roles`) and the values that give
    `admin` and `viewer`. Values are compared **whole and exactly**: a group is `/platform/admins`, never a prefix. A value gives one role (`ADMIN_ROLES_INVALID`
    otherwise); admin wins when both are held. **Once given, only these values count**: the realm roles `plugbricks-admin` and `plugbricks-viewer` (D15) no longer do;
    without `roles` nothing changes. The token is the **ID token** (the user info is not asked). A claim written as one text counts as a list of one. Entra ID sends no
    `groups` when there are too many and puts `_claim_names` instead: the sign-in is refused with that reason, and the link it carries is neither followed nor repeated.
    A path goes through objects only (`Object.hasOwn`): a list, `constructor` or `__proto__` give nothing. The block is not an environment overlay, and the admin does not take
    `--env`: it reads `platform.json` as it is when it starts, and the later reads of its pages would not see an environment either.
  - **The audit log at the company.** With `observability.otlp.endpoint` (D58), every entry the admin writes to `.admin/audit.log` is also sent, when written, as an OTLP/HTTP
    JSON **log record** to `<endpoint>/v1/logs` (resource `plugbricks-admin` with the platform as `service.namespace`; severity INFO, WARN for a refusal, ERROR for a failure;
    attributes `user.name`, `enduser.id`, `enduser.role`, `plugbricks.grant`, `.action`, `.brick`, `.result`, `.details`, `event.name`). `observability.audit: false` keeps it in the
    file. `traces` and `metrics` false with `audit` left on is valid now: `OBSERVABILITY_NOTHING` is only when all three are off. **Best effort**: sent one after another in order,
    never awaited by an action, a failure said once on the admin's output and the file kept as the copy of record; no queue on disk and no catch-up. The entry carries the
    provider's `sub` and the `grant` (the value of the token that gave the role), two fields of the file as well; older lines stay readable.
  - **Tested.** `test/admin-settings.test.ts` (the validation, and the role a token gives: exact values, paths, the overage, no realm roles once roles are given);
    `test/admin.test.ts` against the fake provider (sign-in by group, admin before viewer, refusals, the audit lines with `sub` and `grant`; the records sent: order, attributes,
    severities, a collector that is down or answers 503, one warning); **`test/e2e-admin-audit.test.ts` with the real collector** (`otel/opentelemetry-collector-contrib:0.166.0`, the
    brick's image, writing what it receives to a file) and the built `plugbricks admin` started as a person does, with the endpoint read from `platform.json`: the two records of an
    action arrive with the attributes above, and match the file. Mutations of the matching, the claim path and the sending were caught.
  - **Not done, said.** A sign-in that is refused, and a viewer's attempt at an action, are not in the audit (the admin answers and writes nothing). A collector that asks for a header or a
    token (D58 left it too). The groups of Entra's overage (a call to Graph). A real Entra, Okta or Authelia: only Keycloak's shape and the claims of the others, written from their
    documentation, were tried, against a provider that is a fake. ~~The admin's own page does not show `sub` and `grant`.~~ Done on 2026-12-09: the Audit page's "Who" column shows the role with `via <group>` and the provider's identifier (long values cut in the middle, the full text in the tooltip); older lines and `--dev` show the role alone (`packages/admin/src/lib.test.ts`).
- **Context:** while plugbricks is 0.x the contract may change in a minor version (D24), one person maintains it, and
  the CLI needs Node 22 even for a team that writes only Go or Python. A company adopting it asks what it may rely on.
- **Proposal.**
  - **A 1.0 contract:** the manifest, `platform.json`, the lock, the error codes and the JSON reports are stable within
    a major version; a deprecation is announced one minor version ahead, with a warning and a codemod when it can be
    automated (`plugbricks migrate`).
  - **A compatibility matrix** tested in CI and published in the guide: Docker Engine and Compose, the Kubernetes
    versions (k3d plus one managed distribution), the pinned router, Node.
  - **A supported version:** the latest minor gets fixes, the previous one security fixes for a stated time.
  - **A standalone CLI:** a single executable per platform (Node's single executable applications) published with the
    release, so that Node is not a prerequisite; npm stays the main channel.
  - **The admin for a team:** its audit log (`.admin/audit.log`) exported to the company's collector, and its roles
    (D15) mapped to the company's identity provider groups.
- **Questions for the owner.** The support terms are a business decision: none (community), or an offer? When to call it
  1.0: after which of the phases of section 10?

## D65. Apollo Router as the platform's router, instead of Cosmo

- **Status:** studied (2026-12-07); **not accepted, and not recommended for now** (see the study). Proposed on 2026-11-28; a
  study first, then code. Phase EA of section 10 of `docs/roadmap.md`.
- **Context:** the router is the Cosmo router, rendered by plugbricks from its own composition (D8, D9). Many companies
  already run Apollo Router, often with GraphOS (Apollo's hosted service), and would keep it. What was checked on
  2026-11-28 in Apollo's documentation (to check again before code, since terms change):
  - Apollo Router Core and the Apollo Federation libraries from v2 are under the **Elastic License v2**. Internal use
    is free; a licence key may not be circumvented, and offering routing as a service to third parties is restricted.
    ELv2 is not an open source licence: plugbricks (Apache-2.0, D23) must not ship that code.
  - The router reads a **supergraph** composed by Apollo's composition, which Rover runs in a plugin under ELv2 (in CI,
    `APOLLO_ELV2_LICENSE=accept`). It does not read Cosmo's execution configuration.
  - **Licensed features** (GraphOS, with a graph API key and a graph ref, or an offline licence that Enterprise
    organisations get): JWT authentication of inbound requests, the `@authenticated`, `@requiresScopes` and `@policy`
    directives, request limits, demand control, safelisting, subscriptions and query batching.
  - It sends anonymous usage data to Apollo unless `APOLLO_TELEMETRY_DISABLED` is set.
- **Proposal.** `router.kind` in `platform.json`, `cosmo` by default and `apollo` on request.
  - **Composition:** plugbricks keeps composing with Cosmo's composition (Apache-2.0) to check every `add` and
    `remove`, as today; for `apollo` it also builds the supergraph with Rover, a tool pinned in `tools.json` and
    downloaded only for that kind, like `wgc` (D9), with the ELv2 accepted explicitly by the person
    (`router.acceptElasticLicense: true`), never by plugbricks on their behalf. A composition that one accepts and the
    other refuses is reported, with both messages.
  - **Configuration:** a `router.yaml` for Apollo Router rendered from the same plan: the allowed origins (D17), the
    token passed on per subgraph (D20, D33), no sandbox or introspection, `APOLLO_TELEMETRY_DISABLED`, its health
    endpoint for Compose and Kubernetes, the router's image pinned by digest.
  - **What needs a licence:** without one, the router cannot require a token (D19) nor apply the rules per field
    (D42 to D45). The APIs still check the token and the roles themselves (D20, D22, D46, D48, D49), so the platform
    stays protected, with one layer less: `add`, `up` and `doctor` say so. With a licence, the person gives its key
    through a secret (D54), and the router gets the same rules as Cosmo's.
  - **Refused with Apollo:** a gRPC subgraph (D35), which needs Cosmo Connect.
- **The study, before code (like D35 and D42):** the Apollo Router version to pin and its image digest; Rover and its
  composition plugin, pinned and run offline; the supergraph of the example platform composed and served; CORS and the
  token passed on, through the real router; a network capture at startup with the telemetry off (as D9 did for Cosmo);
  the exact list of what fails without a licence, on that version; the composition differences between Cosmo and
  Apollo on the examples (`extends`, `@shareable`, the rules of D43).
- **Questions for the owner.** Support `apollo` at all, given ELv2 and the licensed features? If so, with GraphOS (the
  router connected to Apollo's service) or only self-contained (no connection, no licensed feature)?

**The study (2026-12-07).**

**Method.** Docker only, nothing in the repository. The Apollo Router in its image, run unlicensed with its telemetry off, on the
supergraph that Apollo's composition made of the example subgraphs (`orders-api`, `shipping-api`); two throwaway subgraphs that check
nothing and log what they are asked (as D42 did for Cosmo); an isolated network whose DNS answers nothing and prints every name asked, to
see what the router reaches for.

**Not done, said as it is.** **Rover itself was not run:** downloading and running its binary was refused by the safety check of the
environment, and the study did not go round it. The composition was made with `@apollo/composition` 2.14.5, which Rover's plugin is built on
(not checked), in a container. Nothing was tried **connected to GraphOS** (it needs an Apollo account and a graph API key), nor with a licence,
nor on Kubernetes.

**What was found** (Apollo Router v2.19.2, released 2026-12-03; `ghcr.io/apollographql/router@sha256:b5462bcc7984f29c9a9892cbba8ce066319562c53bdfb538e08eea8ea21521b5`):

- **The licence is the Elastic License 2.0**, as the repository's `LICENSE` says and as the router prints at start; `@apollo/composition` is ELv2 too.
  plugbricks (Apache-2.0, D23) cannot ship either; it could only fetch them at the person's request, as it does for `wgc`.
- **Size and user:** 289 MB, against 42 MB for the pinned Cosmo router; user `router`, entrypoint `/dist/router_wrapper.sh`.
- **Composition parity.** Six cases were composed by Apollo's composition (2.14.5) and by Cosmo's (0.68.2): the two example subgraphs, a field that
  two subgraphs define without `@shareable`, a Federation 1 `extend type` of another subgraph's entity (alone, and with its definition), `@authenticated` reached
  through a union, and `@requiresScopes`. **They agree on every verdict**; only the wording of the errors differs. Both accept the union bypass silently, so
  the check of D43 is plugbricks' own and applies with either. Apollo's library composes Federation 1 too, though Rover refuses `federation_version: 1`.
  It runs with no network once installed (`--network none`).
- **It serves.** The supergraph of `orders-api` and `shipping-api` was served by the real router, and a query that reaches an entity of the second subgraph through the
  first returned the joined data. Its health check is on its own listener (`health_check.listen`, port 8088 `/health`), not on the GraphQL port.
- **The configuration changes between versions.** On 2.19 an old file is migrated in memory, with an `ERROR` at every start: CORS became `cors.policies[].origins`,
  the propagation rules `headers.all.request.operations`, the limits `limits.router.*`. plugbricks would have to render the format of the version it pins, and check it
  again at each upgrade (`router config upgrade` helps).
- **CORS and the cross-site attack of D17.** A `text/plain` POST from another origin is **refused by default** with 400 (CSRF protection), and never reaches a subgraph;
  an `application/json` request that names another origin **does run** (200, with no `access-control-allow-origin`: only the browser's CORS stops it reading the answer).
  Cosmo as rendered by plugbricks answers 403 and runs nothing for any origin it was not given (D17). The protection is browser-side either way, but not the same.
- **The token passed on** needs no licence: `headers.all.request.operations: - propagate: named: Authorization` reached both the first fetch and the entity fetch of the
  second subgraph; a header that was not named did not.
- **Telemetry.** With `APOLLO_TELEMETRY_DISABLED=true` the router asked for **no name outside its network in 28 s**; left on, it asked `router.apollo.dev` (A and AAAA).
  So the variable is needed, as for Cosmo (D9).
- **Without a licence the router does not degrade, it does not start.** Each of these ended the container with "Not connected to GraphOS ... license violation":
  `authentication.router.jwt`, the directives **`@authenticated` and `@requiresScopes`** in the supergraph, demand control, federated subscriptions, batching, the
  limits (`limits.router.max_depth`) and persisted queries with a safelist. What ran with no licence: CORS, header propagation, `sandbox` and `homepage` off,
  introspection off, the health check, `include_subgraph_errors`. The message names the way out: a graph connected to GraphOS (`APOLLO_KEY`, `APOLLO_GRAPH_REF`), or an offline licence.

**What it means for plugbricks.**
- With the Apollo router, **the router cannot check the token** (D19) nor apply the rule of a field (D42 to D45), unless the person has a licence. A brick whose schema uses
  `@authenticated` or `@requiresScopes` would make the router refuse to start: plugbricks would have to refuse it before, as it does for gRPC, and say why. The APIs still check
  the token themselves (D20), so the platform stays protected, with a layer less: that is the proposal's own conclusion, now measured.
- **D67 already serves most of the need.** A team that wants Apollo Router keeps its own with `router.kind: "none"` and gets the supergraph with `export rover`: its licence
  and GraphOS are its own, nothing of Apollo's is rendered, pinned or downloaded by plugbricks, and no format of Apollo's configuration has to be kept up to date.
  `kind: "apollo"` would add to that only that plugbricks starts the router, at the price of an ELv2 tool to fetch and accept, a 289 MB image, a configuration that moves with
  every version, and a router that cannot do what plugbricks' own does for tokens.

**Recommendation.** Do not build `kind: "apollo"` now. Keep D67 as the answer, and reopen D65 if a team asks to have Apollo's router run for it, in the one mode that gives it
its features: connected to GraphOS, with the team's own `APOLLO_KEY`, given as a secret (D54). That mode was **not studied** here.

## D66. Coming from Apollo: import a federation, then move it at one's own pace

- **Status:** accepted and implemented (2026-12-07), stage 1: `import` and the migration guide. Proposed on 2026-11-28. Phase EA.
- **Context:** a team that runs Apollo Federation has subgraphs written for it (Federation v2, `@key`, `@shareable`,
  `@external`), a Rover configuration that lists them (`supergraph.yaml`: names, routing URLs, schema files), and a
  router configuration. Its subgraphs are standard GraphQL services, and D33 can already federate a subgraph that runs
  elsewhere without moving it.
- **Decision (owner's answers: the recommendations).**
  - **`plugbricks import <supergraph.yaml>`** writes one brick per subgraph in `bricks/<name>/` (`plugin.json` with no service, the
    address and `schema.graphql`; the version 0.1.0, the tag `imported`) and adds it, with the check that the subgraphs compose
    (Cosmo's composition, D8). Nothing of the team's services moves. It takes the platform lock, like `add`.
  - **Read from a local file only.** `subgraphs.<name>.routing_url`, and the schema from `schema.file` or from `schema.subgraph_url`,
    read once with `_service { sdl }` (D33) from this machine. `${env.NAME}` and `${env.NAME:-default}` are expanded as Rover does; any other
    `${...}` is refused for that subgraph. The `introspection_headers` are used for that one call and **written nowhere** (a test
    looks for the token in every file of the project). A **GraphOS graph ref is not read**: it needs an Apollo API key, which plugbricks
    does not keep (the owner's answer to the question of the proposal); that subgraph is named with the reason and a file is asked for.
    `federation_version` is not used, and the report says so: Apollo's composition does not run here.
  - **What it changes, and says.** An address that names this machine (`localhost`, `127.x`, `0.0.0.0`, `::1`) becomes
    `host.docker.internal`, the only way for the router, in its container, to reach it (D33); each rewrite is printed. A name that is
    not a brick name becomes one (`Product_Catalog` to `product-catalog`) and the report says so; two names that become one, or one
    that cannot, leave the second out. The address is kept as it was written otherwise.
  - **What it refuses, by name, while the others go on** (exit 1 when one was left out, so that a script notices): a graph ref, a schema
    that is missing, empty or too large (5 MB), both or neither of `file` and `subgraph_url`, an address that is not http or https or
    that carries a user name or a password (never written, never printed), a brick that is installed, a folder of `bricks/` that exists (never
    overwritten), and a subgraph that does not compose (the composer's reason; its folder is removed). **A subgraph that extends
    another one's entity is added after it**, whatever the order of the file: the ones that cannot be added are tried again after the others,
    until none more can. Two subgraphs that only compose together are the limit of that (Federation 2 gives a stub with
    `@key(resolvable: false)` for it).
  - **A migration guide** (`docs/guide/from-apollo.md`): the import, a table of what Apollo Router's configuration becomes (CORS to
    D17, JWT authentication to D19, header propagation to D20, `@authenticated` and `@requiresScopes` to D42 to D44, telemetry to D58, TLS
    and listening to D56), and what has **no equivalent**: Rhai scripts, coprocessors and Rust plugins, and GraphOS's services (managed
    federation, contracts, schema checks in Studio, persisted queries).
  - **Then one service at a time:** an imported brick becomes a brick with its container, its database, its token check and its roles;
    `schema check` (D33) and `schema diff` (D60) say nothing broke on the way.
- **Verified before code.** The fields of `supergraph.yaml` from Rover's documentation: `federation_version`, then `subgraphs.<name>` with
  `routing_url` and a `schema` of `file`, `subgraph_url` (with `introspection_headers`) or `graphref` and `subgraph`; Rover refuses Federation 1
  (the documentation says so). **Cosmo's composition accepts Federation 1 style subgraphs** (`extend type`, `@key` without `@link`), alone
  or mixed with Federation 2 ones (tried with the pinned composer, 0.68.2), so the import has nothing to refuse there.
- **Left.** Reading a graph ref from GraphOS; a `schema.file` in the Rover directory layout that uses `${file.path}`; and D65, D67.
- **Checked.** `test/import.test.ts`: two subgraphs written and added with their address and schema, a subgraph added after the one it
  extends (a mutation of the retry fails the test), the rewrites of an address, the names, a schema read from a real service in a process of its
  own with a header that is checked and written nowhere, the expansion of variables, each refusal with the others imported and nothing left behind,
  a folder or a brick that exists, and a file that is not one.

## D67. Keeping one's Apollo Router: plugbricks without its router

- **Status:** accepted and implemented (2026-12-07), stage 1: `router.kind: "none"`, the subgraphs published for it, and `export rover`. Proposed on
  2026-11-28. Phase EA.
- **Context:** a team may keep its Apollo Router and GraphOS in front, and want plugbricks for everything behind them:
  services with their databases, queues and secrets, Keycloak, `create`, `dev`, `doctor`. Until now plugbricks always
  rendered its router when a brick served a subgraph, and published nothing else (D9): the team's router could not reach
  the subgraphs.
- **Decision (owner's answers: the recommendations).** Subgraphs are published **only** with `router.kind: "none"`; with plugbricks' own router the rule
  of D9 stands: nothing but the router is published.
  - **`router.kind: "none"`** (in `platform.json`, or in an environment overlay: plugbricks' router in development, one's own in production,
    D53). No router, no router configuration, no router image; the settings of the router's way in (`tls`, `gateway`, `ingress`) are refused
    with it (`ROUTER_NONE_SETTING`) since they would promise a way in that does not exist. plugbricks still composes the subgraphs with Cosmo, as a
    check (D8): `add`, `status`, `check` and `schema diff` do it as ever. Web bricks get no `GRAPHQL_URL`: the router is not theirs to name; a brick
    sets it in its own `environment`.
  - **Compose: a port per subgraph.** `bricks.<name>.subgraphPort`, **written by `add`** (and kept or written by `upgrade`) like a webPort (D17): the first
    free port from 4001, for a brick whose own service serves a subgraph. Stable: adding a brick moves no other port, so the team's router can
    be configured with it. The subgraph is published on **127.0.0.1** only, like the router and the web pages. A port that is missing (the mode was
    switched on later) is refused with the next free one (`SUBGRAPH_PORT_MISSING`); one taken by another published port is `WEB_PORT_CONFLICT`. The
    port of the router, which there is none of, is no one's. `doctor` checks them, and `status` says which.
  - **Kubernetes: the Service only** (the owner's answer: no Ingress). The Service of the subgraph, which exists already, is what the router of the team
    calls in the cluster (`<service>.<namespace>.svc`). With NetworkPolicies (D57) `router.allowFrom` says which pods may call the published subgraphs: a
    list of a namespace, pod labels, or both (both must match); a platform with NetworkPolicies and no `allowFrom` is refused
    (`ROUTER_NONE_NO_CALLER`), since no pod could. Nothing leaves the cluster.
  - **Every published subgraph checks the token itself** (D20): its brick requires `oidc` and the platform has a provider that wires it. One that would
    answer anyone is refused (`ROUTER_NONE_OPEN_SUBGRAPH`): nothing would stand in front of it. A gRPC subgraph is refused (`ROUTER_NONE_GRPC`): Apollo's router
    does not call one. A subgraph that runs elsewhere (D33) is not published: it is where it was.
  - **`plugbricks export rover <file>`** writes the `supergraph.yaml` that Rover and GraphOS read (`federation_version: 2`, which Rover reads as the latest
    Federation 2), with the address of each subgraph (127.0.0.1 and its port on Compose; its Service in the namespace on Kubernetes; the own
    address of one that runs elsewhere) and a copy of each schema beside it. It never overwrites. **Apollo composes, with its own tools**: plugbricks never
    runs or ships Apollo's composition. What it writes is read back by `import` (D66): the round trip is a test.
- **Left.** An Ingress for the subgraphs; `GRAPHQL_URL` for web bricks from a `router.url`; the address of the team's router for CORS (D17); and D65, the Apollo
  Router as plugbricks' own router.
- **Checked.** `test/router-none.test.ts`: no router rendered and the port published on the loopback, the same project unchanged without the mode, the refusals
  (a subgraph that answers anyone, gRPC, a port missing or taken, the settings of a router that is not there), a subgraph that runs elsewhere, the port written
  by `upgrade`, the NetworkPolicy of a published subgraph with its callers and none for the others, an environment that switches the mode, `export rover` on both runtimes
  and read back by `import`; a mutation of the token rule fails the test. Not tried: an Apollo Router actually calling a published subgraph.

## D68. The CI jobs run side by side

- **Status:** implemented (2026-12-03). Measured on the run of 2026-11-27 (a pull request, 13 minutes), before the change.
- **Context:** a run took 10 to 13 minutes on a pull request and on `main`, and the jobs began within 5 seconds, so what
  took the time was the tests, not a wait for a runner. `ubuntu-latest` ran the whole suite in 9 minutes (`e2e-compose`
  8,5 minutes, `e2e-oidc` 3,5 minutes, side by side); `quality` ran `npm run quality`, which ends in `npm test`, so **the same
  Docker tests a second time**, 10 minutes; `kubernetes (k3d)` ran its 13 tests one after the other, 13 minutes. A runner of
  our own was considered and set aside: the repository is public, and a pull request from a fork would run its code on
  that machine (GitHub advises against it); the runners of GitHub are free for a public repository.
- **Decision.** Nothing changes in what is tested; the same tests run in more jobs at once.
  - `quality` runs the formatting, the lint, the types and the unit tests (`npm run test:unit`, which now includes the admin
    package), the audit and the coverage: not the Docker and Kubernetes tests again. `npm run quality` on a developer machine
    still runs everything.
  - The Docker end-to-end tests are four jobs (`docker (e2e-compose-core)`, `-capabilities`, `-created`, `e2e-oidc`): the
    old `e2e-compose.test.ts` is three files of about the same length, with their helpers in `test/helpers/compose-e2e.ts`.
    The unit tests and the example APIs are a job of their own (`unit tests (ubuntu)`), which is also what the macOS and
    Windows jobs run, with the end-to-end files skipping themselves there.
  - The Kubernetes tests are three jobs (`k3d (core)`, `(identity)`, `(created)`), each on a cluster of its own named after
    its part: the old `e2e-k8s.test.ts` is three files (the platform, the router and the brokers; a web brick and Keycloak;
    what `create` writes and a shared namespace), with their helpers in `test/helpers/k8s-e2e.ts`.
  - **The names that `main` requires are kept** (`quality`, `ubuntu-latest`, `macos-latest`, `windows-latest`,
    `kubernetes (k3d)`, and CodeQL's): `ubuntu-latest` and `kubernetes (k3d)` are now jobs that wait for the parts and pass
    when all of them did (`if: always()`, so a failed or cancelled part fails them and a skipped one never counts as a pass).
    The branch protection needs no change.
  - `test/ci-workflow.test.ts` keeps what must not drift: those names, every `e2e-*.test.ts` file named in a job (a new file
    that no job runs fails the unit tests), and one cluster name per shard.
  - The example APIs' steps are a local action, `.github/actions/example-apis`, used by the Linux job and by macOS and Windows.
  - **One retry, for the Kubernetes tests only** (2026-12-04). The first call from a pod to a Service that has just been
    created can fail on a cluster whose network is not yet programmed: it cost a run of six minutes three times in two days (a
    `curl` timeout in the test of the stores, one in that of the network, a Docker Hub timeout), and a re-run of the job
    cleared each. The step runs vitest with `--retry=1`: a test that fails twice fails the job, and one that passes on its
    second try is named afterwards (`scripts/retried-tests.mjs`, from vitest's JSON report): a `::warning` in the log of the
    job and a table in its summary, with the first failure. So a retry is never silent, and a test that needs one every week
    shows. Each Kubernetes test begins by deleting its namespace, so the second try starts clean. Nothing else retries: a
    Docker or a unit test that needs a second try is a bug to see, and `test/ci-workflow.test.ts` fails when `--retry`
    appears outside the Kubernetes job.
- **Tested.** On this machine, each new file alone: the three Docker files (the third apart from the test of D33, see
  below), the three Kubernetes files on k3d clusters made for the purpose, with the same results as the files they come from;
  the unit tests of every package; the guard test fails when a shard is left out of the list and when a required name changes.
  Local times (a slower machine than the runners): Kubernetes 522 s, 466 s and 410 s for the three files, instead of about 23
  minutes in one.
- **Not tested.** The workflow itself, which only a run of GitHub can try: `actionlint` was not run (the tool was refused when
  I tried to start it from an image), the YAML was parsed and read by hand. What a run takes after the change is not measured
  yet.
- **Limits.** Each job installs the dependencies and builds the example images on its own, about two minutes of the same work
  in every job. `npm test` on a developer machine now starts the end-to-end files side by side, which asks more of the
  machine than one file did. The test of D33 (a subgraph that runs elsewhere) fails on the machine used here, as it did before
  the split: the router does not reach the Docker bridge's gateway from the platform's network (probably a firewall rule of
  the machine); it passes in CI.

## D69. MariaDB and Mailpit: the `mysql` and `mail` capabilities

- **Status:** accepted and implemented (2026-12-08). The two bricks that section 7 of the roadmap left (chantier 12). Owner's answers: the recommendations.
- **Context:** a team that is not on PostgreSQL needs a MySQL-family database, and every service that sends mail needs a place to send it that delivers nothing. Both are small
  bricks on the model of D41, with the same questions to settle: which capability, what a consumer receives, what is published.
- **Decision.**
  - **`mariadb` provides `mysql`, not `database`.** `add orders-api` proposes the providers of `database`, and an API written for PostgreSQL would be offered a server it cannot use; a platform with
    one provider per capability could not also run PostgreSQL. `rabbitmq` and `nats` share `queue` with different variables, which is a choice of broker; PostgreSQL and MariaDB are a choice of
    protocol, which a consumer's code makes. The consumer gets `MYSQL_URL` (`mysql://<name>:<password>@<host>:3306/<name>`).
  - **MariaDB 11.8** (`mariadb:11.8.10`, a long-term support release; GPL-2.0, which the platform pulls and does not distribute), started with `--skip-name-resolve` and `--local-infile=0`. The
    administrator's password comes from the environment on the first start only and is then kept in the volume, as PostgreSQL's: **`rotation` is a command** (`ALTER USER` on every `root`
    account in one session, since the first changed would close the door on the next), and `secrets rotate` runs it. The provision task creates, per consumer and idempotently, the database and a user
    `'<name>'@'%'` with `ALL PRIVILEGES` on that database only, and sets its password to the current secret. A name is refused if it is not lower-case letters, digits and dashes (a `_` or a `%` is a
    pattern in a `GRANT`), the password is quoted for SQL, and nothing is dropped. `backup` and `restore` (D59) are `mariadb-dump --single-transaction --routines --triggers --events` and `mariadb`.
  - **`mailpit` provides `mail`** (`axllent/mailpit:v1.34.1`, MIT): a server that keeps what it receives. A service gets `SMTP_HOST`, `SMTP_PORT` (1025) and `SMTP_URL`, with no sign-in, on the platform's network
    only. The inbox's page is the brick's `web` service (D17), published on `127.0.0.1:<webPort>` like Keycloak's console, and nothing else is. The messages are kept in memory (no volume: a restart
    empties the inbox), all services share one inbox, and `MP_DISABLE_VERSION_CHECK` is on so that the server asks no one for news. The SMTP port is an `extraPorts` of the service whose main port is the
    page's, so that a Service on Kubernetes has both.
  - **Both ship in a new project's `bricks/`** (D25), next to `redis` and `seaweedfs`.
- **Tested.** `test/manifest.test.ts` (the shape of both manifests, and that the provision script refuses a name that is not a brick's before it connects); the golden scenario `generate-mail-mysql`
  (Compose and Kubernetes files); `e2e-compose-capabilities` with two consumers and **real** servers: each one writes and reads its own table; sees only its own database; is refused the other's
  data, `mysql.global_priv`, `CREATE DATABASE`, `CREATE USER`, `GRANT`, `INTO OUTFILE`, `SET GLOBAL`, and root with its own password; a server asks for a password; the same after a second `up`, after a restart of the
  server alone, and after a rotation of the administrator's and of a consumer's password; a `backup`, a row added after it, and the `restore` that brings the first state back. A message is sent with the
  injected variables, and read from the inbox's API on the web port, which is the only thing published. `e2e-k8s-core` (k3s v1.37.2): the same isolation, the mail sent and read inside the cluster, and the data
  after `down` and `up`. By hand, a password with a quote, a backslash and a double quote through the provision script and the rotation. A capture of each server's traffic for 75 s (a DNS lookup made on purpose
  was seen, so the capture sees names) showed nothing leave: no name looked up, only the bridge's own ARP and mDNS.
- **Not tested.** `arm64`. A large volume of data. An upgrade of the MariaDB image over existing data. A client that requires TLS with a verified certificate (the server's own is self-signed). The scheduled
  backup on Kubernetes (D59, stage 5) with this brick.
- **Limits.** The `mariadb` client prints a warning on every connection with a consumer's account, because the server's authentication plugin cannot protect against a server that is not the right one:
  application libraries do not print it. Regenerating every secret over an existing volume does not change the administrator's password in it: use `secrets rotate`, as for PostgreSQL. A consumer's user and
  database stay when it is removed, like a PostgreSQL role. Mailpit has no per-service inbox and no sign-in: anyone on the machine reads the web port; it is for development.

## Already applied (milestone 2)

Points 1 to 3 of experiment D are in the manifest schema:

- `requires.<capability>.timeoutSeconds` (default 120, maximum 900). On expiry the wait
  script exits 124. Compose: `up` finds the wait task that exited 124 and reports
  `WAIT_TIMEOUT`. Kubernetes: the init container exits 124, the pod goes to `Init:Error` /
  `CrashLoopBackOff`, and `up`, which waits for the rollout in 15 s slices, reports `WAIT_TIMEOUT` from
  the init container status after the slice in which it happened (D5).
- `provides.<capability>.ready` (required): an exec array that must target
  `${provider.host}` (`READY_NOT_TARGETING_PROVIDER` otherwise).
- `healthcheck.timeoutSeconds` (default 3) and `healthcheck.startPeriodSeconds` (default 0),
  so one manifest behaves the same on both engines.
