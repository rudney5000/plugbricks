import { existsSync } from "node:fs";
import { dockerBuildArgs, dockerBuildText } from "./network.js";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { issue, type Issue } from "./issues.js";
import { devRebuild } from "./dev.js";
import { exportPlatform } from "./export.js";
import {
  addBrick,
  upgradeBrick,
  brickByName,
  isBrickName,
  initPlatform,
  PlugbricksError,
  platformStatus,
  readProject,
  removeBrick,
  setBrickEnabled,
  type StatusResult,
  type VolumeRef,
} from "./platform.js";
import { isEnvironmentName, withEnvironment } from "./environment.js";
import { listSecrets, secretsListText } from "./secrets-list.js";
import { check } from "./check.js";
import { importSupergraph } from "./import.js";
import { verifyProject } from "./verify.js";
import { planProject } from "./plan.js";
import { GRAPH_FORMATS, platformGraph, toDot, toMermaid } from "./graph.js";
import { exportRover } from "./router-none.js";
import { schemaDiff } from "./schema-diff.js";
import { rotateSecret } from "./rotate.js";
import { backup, restore, writeBackupKey } from "./backup.js";
import { projectDeprecations } from "./deprecations.js";
import {
  checkBrickSignature,
  findInCatalogues,
  isOciReference,
  isVersion,
  nextInRepository,
  pullBrick,
  pushBrick,
  type BrickReference,
  type PulledBrick,
} from "./brick-oci.js";
import { liveStatusText } from "./live.js";
import { startAdmin } from "./admin/server.js";
import { platformOidcIssuer } from "./plan.js";
import { withPlatformLock } from "./lock.js";
import { needsOf, type Choice } from "./needs.js";
import { API_LANGUAGES, BRICK_KINDS, createBrick, type ApiLanguage, type BrickKind } from "./create.js";
import { doctor } from "./doctor.js";
import { execIn, logs } from "./attach.js";
import { schemaCheck } from "./schemacheck.js";
import {
  down,
  generate,
  k8sPlacement,
  RuntimeUnavailableError,
  RUNTIMES,
  STATUS_DEGRADED_EXIT,
  STATUS_UNAVAILABLE_EXIT,
  statusRuntime,
  up,
  type Runtime,
  type RuntimeDeps,
} from "./runtime.js";
import { isStandalone, packageFile, packageText } from "./standalone.js";
import { banner, levelColored, progressColored, showsBanner, type Terminal } from "./terminal.js";
import { externalOidcOf, identityLines } from "./external-oidc.js";

export interface Io {
  cwd: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** How generate/up/down run tools and create secrets; tests inject fakes. */
  runtime?: Omit<RuntimeDeps, "log">;
  /**
   * Asks the person a question and returns the line they typed, or undefined when there is none (end of input).
   * Given only when someone can answer: a terminal on both ends (bin.ts). Without it, nothing waits for an answer.
   */
  ask?: (question: string) => string | undefined;
  /** A person's terminal (bin.ts): the banner of the long commands, and the level of a line in colour. Absent: plain text. */
  terminal?: Terminal;
}

const HELP = `Usage: plugbricks <command> [options]

Commands:
  init [--name <name>]   Create platform.json, platform.lock and .platform/bricks/ here
  add <name>             Install the brick bricks/<name> of this project (or the folder <name> here)
  add <path>             Install the brick at <path> (a directory with a plugin.json)
  add oci://<registry>/<path>:<version>
                         Install a brick of a registry, and record the digest pulled (D62); a <name> that bricks/ does not
                         hold, or <name>@<version>, is looked for in the catalogues of platform.json
                         Either way, what it needs from bricks/ is proposed first (--yes: add it without asking)
  upgrade <brick> [<name, path, oci:// reference or version>] [--allow-breaking] [--dry-run]
                         Replace the installed <brick> by a newer version (bricks/<brick> by default; for a brick added from a
                         registry, the highest version of its repository, or the one given), keeping its volumes and
                         secrets: refused if it breaks the clients of the router, drops a capability or a volume (D60)
  import <supergraph.yaml>
                         Bring the subgraphs of an Apollo federation, without moving them: one brick per subgraph in bricks/, with
                         its address and its schema, then added; the ones that cannot be imported are named, the others go on (D66)
  create <name> --kind api|web [--lang node|python|go] [--image <ref>]
                         Write a new brick <name>-api or <name>-web in bricks/ and its code in services/, and add it
  remove <name>          Uninstall a brick
  brick push <dir> oci://<registry>/<path>/<name>[:<version>] [--json]
                         Publish the brick of <dir> to a registry, as an OCI artifact tagged with its version (D62): the
                         registry's credentials are those of platform.json's registries, or docker login's
  enable <name>          Deploy an installed brick again (it was disabled)
  disable <name>         Stop deploying an installed brick; its volumes and secrets are kept
  status [--json]        Show installed bricks, capabilities and retained volumes
  graph [--format mermaid|dot] [--services] [--json]
                         Draw the platform: its bricks, what they provide and use, the router and the clients, as a
                         Mermaid flowchart (default) or Graphviz DOT; --services also draws each brick's services and volumes
  logs <brick> [--service <name>] [--follow] [--tail <n>]
                         Show the logs of a brick's service (or of the router: logs router)
  exec <brick> [--service <name>] [-- <command>...]
                         Run a command inside a brick's service, a shell (sh) when none is given
  schema diff --base <dir> [--json]
                         What this project changes for the clients of the router, compared with the project in <dir> (the
                         base branch): the changes of the composed schema, breaking, dangerous or safe (exit 1 if one breaks)
  check [--base <dir>] [--allow-breaking] [--json]
                         What a CI needs and nothing that runs: the project, its bricks, its plan, its environments, what
                         doctor knows from the files, and with --base the schema changes (exit 1 on a problem)
  schema check <brick> [--url <address>]
                         Compare the schema file of an external subgraph with what its service serves (exit 1 if not)
  secrets list [--runtime k8s] [--json]
                         The secrets the platform reads, by name (never a value): with kubernetes.secret, the keys of
                         the Secret you create (D54)
  secrets rotate <secret> [--restart-only]
                         Give a secret of the platform a new value, apply it where the brick says, and restart what
                         reads it (<secret>: its variable or what it is, as secrets list prints them)
  backup [<brick>...] [--to <folder>] [--keep <n>]
                         Save what the bricks store, as their providers say, into a dated folder of .backups/
                         (or backup.folder, or the bucket of backup.objectStorage): every consumer's data, or that
                         of the bricks named
  backup-key <file>      Write a new age key for encrypted backups into <file> (readable by you only) and print its
                         public key, the one backup.recipients names; the age program is not needed
  restore <brick> <backup> [--identity <file>]
                         Put a brick's data back from a backup folder, or a backup of the bucket by its name;
                         its services are stopped meanwhile
  verify [--runtime k8s] [--json]
                         Check the images of the platform against images.trust (D61): who must have signed which image, checked
                         with cosign, which you install (exit 1 if one does not verify)
  export rover <file>    With router.kind "none" (D67): the supergraph.yaml that Rover and GraphOS read, with the published
                         addresses of the subgraphs and their schemas beside it; Apollo composes, plugbricks does not
  export <dir> [--with-secrets]
                         Write the Compose file or the Kubernetes manifests into <dir>, to run without plugbricks;
                         no secret value unless --with-secrets; <dir> must not exist yet
  dev <brick> [--service <name>] [--no-follow]
                         Rebuild the image of services/<brick>, take its new schema, restart that service alone in the
                         running platform (Docker Compose) and follow its logs
  doctor                 Check what up needs (Node, Docker or kubectl, ports, images) and say what to fix; read-only
  status --runtime <name> [--json]
                         Also read what the runtime really runs (read-only): state, reason, restarts
  generate               Write the runtime files to .generated/<runtime>/ and create missing secrets
  up [--prune-volumes]   Generate, then start or update the platform
  down                   Stop the platform; volumes and secrets are kept
  admin [--port <port>] [--dev]
                         Serve the read-only admin on 127.0.0.1 (default 4100); OIDC unless --dev

Options:
  --runtime <name>       compose (Docker Compose, default) or k8s (Kubernetes)
  --context <name>       With --runtime k8s (up, down, status, doctor): the kubectl context to use (required;
                         the current context is never used)
  --kubeconfig <file>    With --context: the kubeconfig file that defines it (default: kubectl's own)
  --allow-context <name> Lets --context name a protected cluster ("platform", "k3d-platform")
  --namespace <name>     With --runtime k8s: an existing namespace for this run, instead of kubernetes.namespace of
                         platform.json; it is used as it is, never created (D52)
  --env <name>           Read platform.json with the overlay environments/<name>.json (D53); PLUGBRICKS_ENV does
                         the same. The commands that change platform.json never read an environment
  --issuer <url>         With admin: the OIDC issuer to sign in with (default: the platform's own oidc provider)
  --client-id <id>       With admin: the OIDC client of the admin (required without --dev); a confidential client's
                         secret is read from PLUGBRICKS_OIDC_CLIENT_SECRET
  --prune-volumes        With up: delete the volumes listed in pendingDeletion of platform.lock
  -y, --yes              With add: also add what the brick needs from bricks/, without asking
  --restart-only         With secrets rotate on Kubernetes: restart what reads a secret whose value changed elsewhere
                         (in the Secret your company creates), without generating one
  --to <folder>          With backup: the folder to write the backup into, instead of backup.folder or .backups/
  --keep <n>             With backup: then delete the older backups of the same bricks, keeping the n newest
  --identity <file>      With restore: the age key that decrypts an encrypted backup (made by backup-key or age-keygen)
  --with-secrets         With export: also write the secret values (.env or secret.yaml), ignored by a .gitignore
  --kind api|web         With create: a GraphQL subgraph or a web brick
  --format mermaid|dot   With graph: the language of the picture (default mermaid)
  --services             With graph: also each brick's services and their volumes
  --lang node|python|go  With create --kind api: the language of its service (default node)
  --image <ref>          With create: the image its manifest names (default <platform>/<name>:0.1.0), pinned
  --dir <path>           Run in <path> instead of the current directory
  -h, --help             Show this help
  -v, --version          Show the version

Exit codes: 0 success, 1 refused or inconsistent, 2 usage error.
status --runtime also: 3 an enabled service is starting, unhealthy, stopped or not deployed;
4 the runtime cannot be read (RUNTIME_UNAVAILABLE).`;

const vol = (v: VolumeRef) => `${v.brick}/${v.service}/${v.name}`;

/** What SOPS (D54) did with the encrypted file: read it, and say so when it was written, since that is a change to commit. */
function sopsLine(sops: { file: string; updated: boolean }): string {
  return sops.updated
    ? `Secrets: ${sops.file} was updated with the secrets it did not hold: commit it`
    : `Secrets: decrypted from ${sops.file} into .secrets/secrets.env`;
}

function printIssues(io: Io, issues: Issue[], level = "error"): void {
  for (const i of issues) io.stderr(`${level} ${i.code}${i.path ? ` at ${i.path}` : ""}: ${i.message}`);
}

/** The declared state, as `plugbricks status` prints it. */
function printDeclared(io: Io, s: StatusResult): void {
  io.stdout(`Platform ${s.name}${s.environment !== undefined ? ` (environment ${s.environment})` : ""}: ${s.bricks.length} brick(s)`);
  for (const b of s.bricks) {
    const parts = [
      ...(b.enabled ? [] : ["disabled"]),
      ...(b.servedElsewhere ? ["served by a system of your own, nothing runs here"] : []),
      ...(b.webPort !== undefined ? [`pages on 127.0.0.1:${b.webPort}`] : []),
      ...(b.subgraphPort !== undefined ? [`subgraph published on 127.0.0.1:${b.subgraphPort}, for your own router`] : []),
      ...(b.external !== undefined ? [`external subgraph at ${b.external}, not supervised`] : []),
      ...(b.provides.length ? [`provides ${b.provides.join(", ")}`] : []),
      ...Object.entries(b.requires).map(([cap, r]) => {
        if (!r.optional) return `requires ${cap} from ${r.provider} (wait ${r.wait}, ${r.timeoutSeconds}s)`;
        // An optional requirement (D19) is wired to the current provider, when there is one and it is enabled.
        const provider = Object.hasOwn(s.capabilities, cap) ? s.capabilities[cap] : undefined;
        const enabled = provider !== undefined && s.bricks.some((x) => x.name === provider && x.enabled);
        if (provider === undefined) return `optionally requires ${cap} (no provider: not wired)`;
        if (!enabled) return `optionally requires ${cap} (${provider} is disabled: not wired)`;
        return `optionally requires ${cap} from ${provider} (wait ${r.wait}, ${r.timeoutSeconds}s)`;
      }),
    ];
    io.stdout(`  ${b.name} ${b.version}${parts.length ? `  ${parts.join("; ")}` : ""}`);
  }
  if (s.federation) {
    const locked = s.federation.lockedComposer ? ` (platform.lock was written with ${s.federation.lockedComposer})` : "";
    io.stdout(`Federation: ${s.federation.subgraphs.join(", ")}; composed with ${s.federation.composer}${locked}`);
  }
  if (s.router) {
    const r = s.router;
    const compose = r.address !== undefined || r.tls ? `${r.tls ? "https" : "http"} on ${r.address ?? "127.0.0.1"}` : "127.0.0.1 only";
    const k8s = r.gateway
      ? `https://${r.gateway.hostname}/graphql through the Gateway ${r.gateway.namespace ? `${r.gateway.namespace}/` : ""}${r.gateway.name}`
      : r.ingress
        ? `https://${r.ingress.hostname}/graphql through an Ingress${r.ingress.className ? ` (class ${r.ingress.className})` : ""}`
        : "ClusterIP service";
    io.stdout(`Router: port ${r.port} (Compose: ${compose}; Kubernetes: ${k8s}); image ${r.image}`);
  }
  io.stdout(`Retained volumes: ${s.retainedVolumes.length ? s.retainedVolumes.map(vol).join(", ") : "none"}`);
  io.stdout(`Pending deletion: ${s.pendingDeletion.length ? s.pendingDeletion.map(vol).join(", ") : "none"}`);
}

class UsageError extends Error {
  constructor(readonly issueValue: Issue) {
    super(issueValue.message);
  }
}
const usage = (...args: Parameters<typeof issue>) => new UsageError(issue(...args));

function version(): string {
  return JSON.parse(packageText("package.json")).version;
}

/** The commands that write platform.json, platform.lock, .generated/, .secrets/ or the runtime. */
const CHANGING_COMMANDS = new Set(["add", "upgrade", "import", "create", "remove", "enable", "disable", "generate", "up", "down"]);

/** Runs one CLI invocation and returns the exit code. Never calls process.exit, so tests can run it in-process. */
export function main(argv: string[], plain: Io): number {
  // In a terminal, the level of a line in colour; the words are the same, so what reads them reads the same text.
  const io: Io = plain.terminal?.stderr ? { ...plain, stderr: (line) => plain.stderr(levelColored(line)) } : plain;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        strict: true,
        options: {
          dir: { type: "string" },
          name: { type: "string" },
          json: { type: "boolean" },
          format: { type: "string" },
          services: { type: "boolean" },
          runtime: { type: "string" },
          context: { type: "string" },
          kubeconfig: { type: "string" },
          "allow-context": { type: "string" },
          namespace: { type: "string" },
          env: { type: "string" },
          base: { type: "string" },
          "allow-breaking": { type: "boolean" },
          "dry-run": { type: "boolean" },
          "prune-volumes": { type: "boolean" },
          yes: { type: "boolean", short: "y" },
          kind: { type: "string" },
          service: { type: "string" },
          follow: { type: "boolean", short: "f" },
          tail: { type: "string" },
          url: { type: "string" },
          image: { type: "string" },
          lang: { type: "string" },
          "with-secrets": { type: "boolean" },
          to: { type: "string" },
          identity: { type: "string" },
          keep: { type: "string" },
          "restart-only": { type: "boolean" },
          "no-follow": { type: "boolean" },
          port: { type: "string" },
          dev: { type: "boolean" },
          issuer: { type: "string" },
          "client-id": { type: "string" },
          "ui-dir": { type: "string" },
          help: { type: "boolean", short: "h" },
          version: { type: "boolean", short: "v" },
        },
      });
    } catch (e) {
      throw usage("USAGE_INVALID_OPTION", "", { detail: (e as Error).message });
    }
    const { values, positionals } = parsed;
    if (values.version) {
      io.stdout(version());
      return 0;
    }
    const [command, ...args] = positionals;
    // The banner, in a terminal, for the commands that run until they are stopped and for the help.
    if (io.terminal?.banner && showsBanner(command, { help: values.help, follow: values.follow, json: values.json })) {
      for (const line of banner(version(), io.terminal.stdout)) io.stdout(line);
    }
    if (values.help || !command) {
      io.stdout(HELP);
      return values.help ? 0 : 2;
    }
    const root = resolve(io.cwd, values.dir ?? ".");
    const only = (n: number, argument: string) => {
      if (args.length < n) throw usage("USAGE_MISSING_ARGUMENT", "", { command, argument });
      if (args.length > n) throw usage("USAGE_UNEXPECTED_ARGUMENT", "", { command, argument: args[n] });
    };
    const optionFor = (opt: string, ...allowed: string[]) => {
      if (!allowed.includes(command)) {
        const list = allowed.map((a) => `"plugbricks ${a}"`).join(", ");
        throw usage("USAGE_INVALID_OPTION", "", { detail: `--${opt} only applies to ${list}` });
      }
    };
    if (values.name !== undefined) optionFor("name", "init");
    if (values.json !== undefined)
      optionFor("json", "status", "secrets", "backup", "restore", "check", "schema", "verify", "brick", "graph");
    if (values.format !== undefined) optionFor("format", "graph");
    if (values.services !== undefined) optionFor("services", "graph");
    if (values.runtime !== undefined)
      optionFor(
        "runtime",
        "generate",
        "up",
        "down",
        "status",
        "admin",
        "doctor",
        "logs",
        "exec",
        "export",
        "secrets",
        "backup",
        "restore",
        "verify",
      );
    for (const opt of ["port", "dev", "issuer", "client-id", "ui-dir"] as const) {
      if (values[opt] !== undefined) optionFor(opt, "admin");
    }
    if (values.base !== undefined) optionFor("base", "schema", "check");
    if (values["allow-breaking"] !== undefined) optionFor("allow-breaking", "check", "upgrade");
    if (values["dry-run"] !== undefined) optionFor("dry-run", "upgrade");
    if (values["prune-volumes"] !== undefined) optionFor("prune-volumes", "up");
    if (values.yes !== undefined) optionFor("yes", "add");
    if (values.kind !== undefined) optionFor("kind", "create");
    if (values.service !== undefined) optionFor("service", "logs", "exec", "dev");
    if (values.follow !== undefined) optionFor("follow", "logs");
    if (values.tail !== undefined) optionFor("tail", "logs");
    if (values.url !== undefined) optionFor("url", "schema");
    if (values.image !== undefined) optionFor("image", "create");
    if (values.lang !== undefined) optionFor("lang", "create");
    if (values["with-secrets"] !== undefined) optionFor("with-secrets", "export");
    if (values.to !== undefined) optionFor("to", "backup");
    if (values.keep !== undefined) optionFor("keep", "backup");
    if (values.identity !== undefined) optionFor("identity", "restore");
    if (values["restart-only"] !== undefined) optionFor("restart-only", "secrets");
    if (values["no-follow"] !== undefined) optionFor("no-follow", "dev");
    const runtime = (values.runtime ?? "compose") as Runtime;
    if (!RUNTIMES.includes(runtime)) {
      throw usage("USAGE_INVALID_OPTION", "", { detail: `--runtime must be one of: ${RUNTIMES.join(", ")} (got "${values.runtime}")` });
    }
    for (const opt of ["context", "kubeconfig", "allow-context"] as const) {
      if (values[opt] === undefined) continue;
      optionFor(opt, "up", "down", "status", "admin", "doctor", "logs", "exec", "secrets", "backup", "restore");
      if (runtime !== "k8s") throw usage("USAGE_INVALID_OPTION", "", { detail: `--${opt} only applies with --runtime k8s` });
    }
    // The environment (D53): --env, or PLUGBRICKS_ENV for the commands that read one. The commands that change
    // platform.json ignore the variable (it is set for a whole shell) and refuse the option.
    const ENVIRONMENT_COMMANDS = [
      "generate",
      "up",
      "down",
      "status",
      "graph",
      "doctor",
      "logs",
      "exec",
      "export",
      "secrets",
      "backup",
      "restore",
      "verify",
    ];
    if (values.env !== undefined) optionFor("env", ...ENVIRONMENT_COMMANDS);
    const fromVariable = process.env.PLUGBRICKS_ENV?.trim();
    const environment = values.env ?? (ENVIRONMENT_COMMANDS.includes(command) && fromVariable ? fromVariable : undefined);
    if (environment !== undefined && !isEnvironmentName(environment)) {
      throw new PlugbricksError([issue("ENVIRONMENT_NAME_INVALID", "", { name: environment })]);
    }
    if (values.namespace !== undefined) {
      optionFor(
        "namespace",
        "generate",
        "up",
        "down",
        "status",
        "admin",
        "doctor",
        "logs",
        "exec",
        "export",
        "secrets",
        "backup",
        "restore",
        "verify",
      );
      if (runtime !== "k8s") throw usage("USAGE_INVALID_OPTION", "", { detail: "--namespace only applies with --runtime k8s" });
    }
    if (values["allow-context"] !== undefined && values["allow-context"] !== values.context) {
      throw usage("USAGE_INVALID_OPTION", "", { detail: "--allow-context must name the same context as --context" });
    }
    const k8s = {
      context: values.context,
      // Like a brick path, relative to where the user typed the command, not to --dir.
      kubeconfig: values.kubeconfig === undefined ? undefined : resolve(io.cwd, values.kubeconfig),
      allowContext: values["allow-context"],
      namespace: values.namespace,
    };
    // With --json, standard output holds the JSON alone: the commands run are said on standard error.
    const shown = (l: string, color: boolean | undefined) => (color ? progressColored(l) : l);
    const deps: RuntimeDeps = {
      ...io.runtime,
      k8s,
      log: (l) => (values.json ? plain.stderr(shown(l, io.terminal?.stderr)) : io.stdout(shown(l, io.terminal?.stdout))),
    };
    // What the contract will drop (D64): said on standard error by every command of a project, before it runs.
    printIssues(io, projectDeprecations(root), "warning");

    // Commands that change the platform run one at a time, from a terminal or from the admin (D16).
    const inEnvironment = <T>(fn: () => T): T => withEnvironment(environment, fn);
    if (CHANGING_COMMANDS.has(command)) {
      return withPlatformLock(root, [command, ...args].join(" "), () => inEnvironment(() => run(command)));
    }
    return inEnvironment(() => run(command));

    /**
     * Adds first what the brick at `dir` needs from bricks/ (D26), once the person agreed: in a terminal they are
     * asked, --yes agrees in advance, and otherwise nothing waits. A brick it cannot do without and that was not agreed
     * refuses the whole add; one it only declares in "dependencies" is left out, with the usual warning.
     */
    function addNeeds(arg: string, dir: string): void {
      const ask = values.yes ? undefined : io.ask;
      const choose = ask
        ? (c: Choice) => {
            for (let tries = 0; tries < 3; tries++) {
              const a = ask(
                `Several bricks of bricks/ provide "${c.capability}", which ${c.consumer} requires: ${c.candidates.join(", ")}. Which one? (empty to cancel)`,
              )?.trim();
              if (!a) return undefined;
              if (c.candidates.includes(a)) return a;
            }
            return undefined;
          }
        : undefined;
      const plan = needsOf(readProject(root), dir, choose);
      if (!plan) return;
      const again = (brick: string, ...extra: string[]) =>
        ["plugbricks", "add", brick, ...(values.dir !== undefined ? ["--dir", values.dir] : []), ...extra].join(" ");
      if (plan.open.length) {
        throw new PlugbricksError(
          plan.open.map((c) =>
            issue("CAPABILITY_PROVIDER_CHOICE", "", {
              capability: c.capability,
              brick: c.consumer,
              folder: "bricks/",
              candidates: c.candidates.join(", "),
              command: again(c.candidates[0]),
            }),
          ),
        );
      }
      io.stdout(`${plan.brick} needs:`);
      for (const p of plan.add) io.stdout(`  ${p.name} (bricks/${p.name}): ${p.reason}`);
      const required = plan.add.filter((p) => p.required).map((p) => p.name);
      const names = plan.add.map((p) => p.name).join(", ");
      let agreed = values.yes === true;
      if (!agreed && ask) agreed = /^(y|yes)$/i.test(ask(`Add ${names} too? [y/N]`)?.trim() ?? "");
      if (!agreed) {
        if (required.length) {
          throw new PlugbricksError([
            ask
              ? issue("ADD_NOT_CONFIRMED", "", { brick: plan.brick, bricks: required.join(", ") })
              : issue("ADD_NEEDS_CONFIRMATION", "", {
                  brick: plan.brick,
                  bricks: required.join(", "),
                  folder: "bricks/",
                  command: again(arg, "--yes"),
                }),
          ]);
        }
        io.stdout(`  not added; "${again(arg, "--yes")}" adds them too`);
        return;
      }
      for (const p of plan.add) {
        const r = addBrick(root, p.dir, { byName: p.name });
        io.stdout(`Added ${r.name} ${r.version} (${p.reason})`);
        for (const v of r.reattachedVolumes) io.stdout(`  re-attached retained volume ${vol(v)}`);
        for (const v of r.cancelledDeletions) io.stdout(`  cancelled the pending deletion of volume ${vol(v)}`);
      }
    }

    /** What add prints of a brick it installed; `source` when it came from a registry (D62). */
    function added(r: ReturnType<typeof addBrick>, source?: string) {
      if (r.status === "unchanged") io.stdout(`${r.name} ${r.version} is already installed; nothing changed`);
      else io.stdout(`Added ${r.name} ${r.version}${source ? ` from ${source}` : ""}`);
      for (const v of r.reattachedVolumes) io.stdout(`  re-attached retained volume ${vol(v)}`);
      for (const v of r.cancelledDeletions) io.stdout(`  cancelled the pending deletion of volume ${vol(v)}`);
      for (const dep of r.missingDependencies) {
        io.stdout(`  dependency "${dep}" is not installed; ${r.name} will not work without it`);
      }
      if (r.inClear) {
        io.stdout(`  ${r.name} is called over http at ${r.inClear}: its requests and answers travel in clear (D33)`);
      }
      if (r.openApi) {
        io.stdout(
          `  ${r.name} serves GraphQL and requires oidc but has no "authorization" block: with an oidc provider, any valid token can call it`,
        );
      }
      if (r.notice) io.stdout(`  ${r.notice}`);
    }

    /**
     * The brick an argument names in a registry (D62), pulled: an oci:// reference, a name@version of a catalogue, or a
     * name that neither bricks/ nor this folder holds and a catalogue does. Undefined for a folder: bricks/ first, offline.
     */
    /** The signature of a brick just pulled, against images.trust (D62, stage 4): refused with required, said otherwise. */
    function signed(brick: PulledBrick): void {
      try {
        const r = checkBrickSignature(root, brick.source, { exec: io.runtime?.exec });
        if (r?.status === "verified") io.stdout(`  signature verified: ${r.detail}`);
        else if (r) io.stdout(`  warning: the signature of ${brick.source} is not verified (${r.status}): ${r.detail}`);
      } catch (e) {
        brick.remove();
        throw e;
      }
    }

    function fromRegistry(arg: string): { brick: PulledBrick; name?: string } | undefined {
      const ociDeps = { exec: io.runtime?.exec };
      if (isOciReference(arg)) return { brick: pullBrick(root, arg, ociDeps) };
      const at = /^(.+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(arg);
      const name = at ? at[1] : arg;
      if (!isBrickName(name)) return undefined;
      if (!at) {
        if (!(readProject(root).platform.catalogues ?? []).length) return undefined;
        try {
          brickByName(root, name, io.cwd);
          return undefined;
        } catch (e) {
          if (!(e instanceof PlugbricksError) || e.code !== "BRICK_NOT_IN_FOLDER") throw e;
        }
      }
      const ref = findInCatalogues(root, name, at?.[2], ociDeps);
      return { brick: pullBrick(root, ref, ociDeps), name };
    }

    function run(command: string): number {
      switch (command) {
        case "init": {
          only(0, "");
          const r = initPlatform(root, values.name);
          io.stdout(`Initialised platform "${r.name}": ${r.created.join(", ")}`);
          return 0;
        }
        case "add": {
          only(1, "a brick name or path");
          // A name is a brick of the project's bricks/ folder, or a folder of that name here (D25); a path is relative
          // to where the user typed the command, not to --dir.
          // A reference oci://… is a brick of a registry, and so is a name that bricks/ does not hold but a catalogue of
          // platform.json does, or a name@version (D62): pulled into a folder of this user's, then added like a folder.
          const arg = args[0];
          const pulled = fromRegistry(arg);
          if (pulled) signed(pulled.brick);
          try {
            const byName = pulled ? undefined : isBrickName(arg) ? brickByName(root, arg, io.cwd) : undefined;
            const dir = pulled ? pulled.brick.dir : byName ? byName.dir : resolve(io.cwd, arg);
            addNeeds(arg, dir);
            const r = addBrick(root, dir, pulled ? { byName: pulled.name, source: pulled.brick.source } : { byName: byName?.byName });
            added(r, pulled?.brick.source);
          } finally {
            pulled?.brick.remove();
          }
          return 0;
        }
        case "brick": {
          // Publishing a brick to a registry (D62): the platform team's command, outside any platform.
          if (args[0] !== "push")
            throw usage("USAGE_INVALID_OPTION", "", {
              detail: 'the brick command has one subcommand: "plugbricks brick push <dir> oci://<registry>/<path>/<name>[:<version>]"',
            });
          if (args.length < 3)
            throw usage("USAGE_MISSING_ARGUMENT", "", { command: "brick push", argument: "a brick folder and a reference" });
          if (args.length > 3) throw usage("USAGE_UNEXPECTED_ARGUMENT", "", { command: "brick push", argument: args[3] });
          const r = pushBrick(root, resolve(io.cwd, args[1]), args[2], { exec: io.runtime?.exec });
          if (values.json) io.stdout(JSON.stringify(r, null, 2));
          else {
            io.stdout(`Pushed ${r.name} ${r.version} (${r.bytes} bytes)`);
            io.stdout(`  ${r.reference}`);
            io.stdout(`  plugbricks add ${r.reference.replace(/@sha256:.*$/, "")} installs it, and records its digest`);
          }
          return 0;
        }
        case "upgrade": {
          if (args.length < 1) throw usage("USAGE_MISSING_ARGUMENT", "", { command, argument: "a brick name" });
          if (args.length > 2) throw usage("USAGE_UNEXPECTED_ARGUMENT", "", { command, argument: args[2] });
          const brick = args[0];
          // Where the new version is: a folder name of bricks/ or here, or a path relative to where the command was typed. By
          // default the brick's own folder in bricks/, which is what a new version is written over.
          const arg = args[1] ?? brick;
          // Or a brick of a registry (D62): by its reference; and for a brick added from one, its repository's next
          // version by default, or the version given (stage 3).
          const ociDeps = { exec: io.runtime?.exec };
          const installed = readProject(root).lock.bricks[brick];
          const fromRepository =
            installed !== undefined && isOciReference(installed.source) && (args[1] === undefined || isVersion(args[1]));
          let target: string | BrickReference | undefined = isOciReference(arg) ? arg : undefined;
          if (fromRepository) {
            target = nextInRepository(root, installed.source, installed.version, args[1], ociDeps);
            if (target === undefined) {
              io.stdout(
                `${brick} ${installed.version} is the latest version of ${installed.source.replace(/:[^:/@]*(@sha256:.*)?$/, "")}; nothing changed`,
              );
              return 0;
            }
          }
          const pulled = target !== undefined ? pullBrick(root, target, ociDeps) : undefined;
          if (pulled) signed(pulled);
          let r: ReturnType<typeof upgradeBrick>;
          try {
            const byName = pulled ? undefined : isBrickName(arg) ? brickByName(root, arg, io.cwd) : undefined;
            const dir = pulled ? pulled.dir : byName ? byName.dir : resolve(io.cwd, arg);
            r = upgradeBrick(root, brick, dir, {
              allowBreaking: values["allow-breaking"],
              dryRun: values["dry-run"],
              ...(pulled ? { source: pulled.source } : {}),
            });
          } finally {
            pulled?.remove();
          }
          if (r.status === "unchanged") {
            io.stdout(`${r.name} ${r.to} is already installed; nothing changed`);
            return 0;
          }
          io.stdout(`${r.dryRun ? "Would upgrade" : "Upgraded"} ${r.name} from ${r.from} to ${r.to}`);
          if (r.schema.note) io.stdout(`  ${r.schema.note}`);
          for (const c of r.schema.changes) io.stdout(`  ${c.criticality.toUpperCase().padEnd(9)} ${c.message}`);
          if (r.schema.changes.length) io.stdout(`  ${r.schema.breaking} breaking, ${r.schema.dangerous} dangerous, ${r.schema.safe} safe`);
          for (const cap of r.providesAdded) io.stdout(`  now provides ${cap}`);
          for (const v of r.volumesAdded) io.stdout(`  new volume ${v}`);
          io.stdout(r.dryRun ? "  nothing was written" : '  its volumes and secrets are kept; "plugbricks up" applies it');
          return 0;
        }
        case "import": {
          only(1, "a supergraph.yaml");
          // The file is relative to where the command was typed, like a brick path.
          const file = resolve(io.cwd, args[0]);
          const r = importSupergraph(root, file);
          for (const note of r.notes) io.stdout(`note: ${note}`);
          if (r.imported.length) io.stdout(`Imported ${r.imported.length} subgraph(s) of ${args[0]}:`);
          for (const i of r.imported) {
            io.stdout(
              `  ${i.subgraph}${i.brick !== i.subgraph ? ` -> brick ${i.brick}` : ""}  ${i.url}  (schema from ${i.schema === "file" ? "a file" : "the service"})`,
            );
            for (const n of i.notes) io.stdout(`      ${n}`);
          }
          if (r.skipped.length) io.stdout("Not imported:");
          for (const k of r.skipped) io.stdout(`  ${k.subgraph}: ${k.reason}`);
          if (r.imported.length) {
            io.stdout(
              'Nothing of your services moved: each runs where it did, and the router that "plugbricks up" starts calls them there.',
            );
          }
          // A partial import is an exit 1 so that a script notices, with the others in place.
          return r.skipped.length || !r.imported.length ? 1 : 0;
        }
        case "create": {
          only(1, "a name");
          const kind = values.kind as BrickKind | undefined;
          if (kind === undefined || !BRICK_KINDS.includes(kind)) {
            throw usage("USAGE_INVALID_OPTION", "", {
              detail: `create needs --kind ${BRICK_KINDS.join(" or ")}${values.kind === undefined ? "" : ` (got "${values.kind}")`}`,
            });
          }
          const lang = values.lang as ApiLanguage | undefined;
          if (lang !== undefined && (kind !== "api" || !API_LANGUAGES.includes(lang))) {
            throw usage("USAGE_INVALID_OPTION", "", {
              detail: kind === "api" ? `--lang must be node, python or go (got "${lang}")` : "--lang only applies with --kind api",
            });
          }
          const r = createBrick(root, args[0], kind, { image: values.image, lang });
          io.stdout(`Created ${r.name}: ${r.brickDir} (the brick) and ${r.serviceDir} (its code and image recipe)`);
          io.stdout(`Added ${r.added.name} ${r.added.version}`);
          // The build context is the project folder: the image of an API carries the schema of its brick.
          const here = relative(io.cwd, root).split("\\").join("/");
          const at = (p: string) => (here ? `${here}/${p}` : p);
          io.stdout("Next, build its image, then start the platform:");
          // Behind a company network, with its proxy and its authorities (D63, stage 2); every path from where the person is.
          const build = dockerBuildArgs(root, readProject(root).platform, r.image, at(`${r.serviceDir}/Dockerfile`), here || ".", at);
          io.stdout(`  ${dockerBuildText(build)}`);
          io.stdout(`  plugbricks up${values.dir !== undefined ? ` --dir ${values.dir}` : ""}`);
          io.stdout(
            `After a change to its code or its schema: plugbricks dev ${r.name}${values.dir !== undefined ? ` --dir ${values.dir}` : ""}`,
          );
          // On Kubernetes the image must be where the cluster pulls it: imported into a local cluster (kept, since a
          // pinned tag is pulled only when missing), or pushed to a registry it reads.
          io.stdout(`On Kubernetes, the cluster needs the image: import it (k3d image import ${r.image} --cluster <name>,`);
          io.stdout(`  kind load docker-image ${r.image}), or push it to a registry the cluster reads.`);
          if (values.image === undefined)
            io.stdout("  To name a registry image from the start, create with --image <registry>/<name>:<version>.");
          return 0;
        }
        case "logs": {
          only(1, "a brick name");
          let tail: number | undefined;
          if (values.tail !== undefined) {
            if (!/^\d+$/.test(values.tail))
              throw usage("USAGE_INVALID_OPTION", "", { detail: `--tail takes a number of lines (got "${values.tail}")` });
            tail = Number(values.tail);
          }
          return logs(root, runtime, args[0], { service: values.service, follow: values.follow, tail }, { ...io.runtime, k8s });
        }
        case "exec": {
          if (args.length < 1) throw usage("USAGE_MISSING_ARGUMENT", "", { command, argument: "a brick name" });
          // A TTY only for a person at a terminal: the same test as the questions of add (bin.ts gives ask then).
          return execIn(
            root,
            runtime,
            args[0],
            { service: values.service, command: args.slice(1), tty: io.ask !== undefined },
            { ...io.runtime, k8s },
          );
        }
        case "schema": {
          // Two subcommands: diff (D60) and check (D33, step 2).
          if (args[0] === "diff") {
            if (args.length > 1) throw usage("USAGE_UNEXPECTED_ARGUMENT", "", { command: "schema diff", argument: args[1] });
            if (values.base === undefined) throw usage("USAGE_MISSING_ARGUMENT", "", { command: "schema diff", argument: "--base <dir>" });
            // The base is relative to where the command was typed, like a brick path.
            const base = resolve(io.cwd, values.base);
            const d = schemaDiff(root, base);
            if (values.json) io.stdout(JSON.stringify({ base, ...d }, null, 2));
            else {
              io.stdout(`Changes to the schema the clients of the router see, since ${base}:`);
              if (d.note) io.stdout(`  ${d.note}`);
              for (const c of d.changes) io.stdout(`  ${c.criticality.toUpperCase().padEnd(9)} ${c.message}`);
              io.stdout(`${d.breaking} breaking, ${d.dangerous} dangerous, ${d.safe} safe`);
            }
            return d.breaking > 0 ? 1 : 0;
          }
          if (args[0] !== "check")
            throw usage("USAGE_INVALID_OPTION", "", {
              detail: 'the schema command has two subcommands: "plugbricks schema diff --base <dir>" and "plugbricks schema check <brick>"',
            });
          if (values.json !== undefined || values.base !== undefined)
            throw usage("USAGE_INVALID_OPTION", "", { detail: "--json and --base only apply to schema diff" });
          if (args.length < 2) throw usage("USAGE_MISSING_ARGUMENT", "", { command: "schema check", argument: "a brick name" });
          if (args.length > 2) throw usage("USAGE_UNEXPECTED_ARGUMENT", "", { command: "schema check", argument: args[2] });
          const r = schemaCheck(root, args[1], { url: values.url, exec: io.runtime?.exec });
          if (r.differences.length === 0) {
            io.stdout(`${r.brick}: the schema served at ${r.url} says what ${r.file} says`);
            return 0;
          }
          io.stdout(`${r.brick}: the schema served at ${r.url} differs from ${r.file}, which the router composes:`);
          for (const d of r.differences) io.stdout(`  ${d}`);
          io.stdout(
            `To follow the service: update bricks/${r.brick}/${r.file.split("/").pop()}, then "plugbricks remove ${r.brick}" and "plugbricks add ${r.brick}".`,
          );
          return 1;
        }
        case "check": {
          only(0, "");
          // Read-only (D60): nothing runs, nothing is written, nothing is asked of Docker, a cluster or the network.
          const report = check(root, {
            base: values.base === undefined ? undefined : resolve(io.cwd, values.base),
            allowBreaking: values["allow-breaking"],
          });
          if (values.json) io.stdout(JSON.stringify(report, null, 2));
          else {
            io.stdout("plugbricks check");
            for (const c of report.checks) {
              io.stdout(`  ${c.state.padEnd(8)} ${c.detail}`);
              if (c.fix) io.stdout(`           fix: ${c.fix}`);
            }
            const problems = report.checks.filter((c) => c.state === "problem").length;
            const warnings = report.checks.filter((c) => c.state === "warning").length;
            const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
            io.stdout(
              problems
                ? `${count(problems, "problem")}, ${count(warnings, "warning")}: do not merge as it is`
                : `no problem${warnings ? `, ${count(warnings, "warning")}` : ""}`,
            );
          }
          return report.ok ? 0 : 1;
        }
        case "dev": {
          only(1, "a brick name");
          const brick = args[0];
          const attachDeps = { exec: io.runtime?.exec, attach: io.runtime?.attach };
          // The lock covers the change only: following the logs must not keep the platform locked (D16).
          const r = withPlatformLock(root, `dev ${brick}`, () =>
            devRebuild(root, brick, { service: values.service }, { ...deps, ...attachDeps }),
          );
          io.stdout(`${r.service} runs the new ${r.image}`);
          if (r.changed.length) io.stdout(`Took ${r.changed.join(", ")} from the brick; the router restarted with it`);
          const follow = !values["no-follow"];
          if (follow) io.stdout("Its logs follow (Ctrl-C to stop; run dev again after your next change):");
          return logs(root, "compose", brick, { service: values.service, follow, tail: 20 }, attachDeps);
        }
        case "export": {
          // `export rover <file>` (D67): the supergraph.yaml for Rover and GraphOS, when the router is the team's own. One argument
          // named "rover" is still a folder, exported to as before.
          if (args[0] === "rover" && args.length === 2) {
            const project = readProject(root);
            const plan = planProject(project, runtime === "k8s" ? k8sPlacement(project, { namespace: values.namespace }) : {});
            const r = exportRover(root, runtime, resolve(io.cwd, args[1]), plan);
            io.stdout(`Wrote ${r.files.length} file(s) for Rover and GraphOS:`);
            for (const f of r.files) io.stdout(`  ${f}`);
            for (const g of r.subgraphs) io.stdout(`  ${g.name}: ${g.url}${g.where === "elsewhere" ? " (runs elsewhere)" : ""}`);
            io.stdout("Apollo composes with its own tools: rover supergraph compose --config <the file>.");
            return 0;
          }
          only(1, "a folder");
          // Changes nothing of the platform (D34): no lock, no secret created. The folder is relative to where the
          // command was typed, like a brick path.
          const r = exportPlatform(root, runtime, resolve(io.cwd, args[0]), {
            withSecrets: values["with-secrets"],
            namespace: values.namespace,
          });
          io.stdout(`Exported ${runtime} files for ${r.plan.platform} to ${r.dir}:`);
          for (const f of r.files) io.stdout(`  ${f}`);
          if (r.withSecrets) io.stdout("The secret values are in this folder: a .gitignore keeps them out of git; do not share it.");
          else if (r.plan.secrets.length && !(runtime === "k8s" && r.plan.existingSecret !== undefined))
            io.stdout(
              `No secret value was written: give the ${r.plan.secrets.length} secret(s) of ${runtime === "k8s" ? "secret.example.yaml" : ".env.example"} a value before you run it.`,
            );
          io.stdout("README.md there says how to run it; the images it names must be reachable by your runtime.");
          return 0;
        }
        case "backup": {
          // Read-only for the platform, but one command at a time (D16): a backup during an up would save half of it.
          let keep: number | undefined;
          if (values.keep !== undefined) {
            keep = Number(values.keep);
            if (!Number.isInteger(keep) || keep < 1)
              throw usage("USAGE_INVALID_OPTION", "", {
                detail: `--keep must be a whole number of backups, 1 or more (got "${values.keep}")`,
              });
          }
          const r = withPlatformLock(root, "backup", () => backup(root, runtime, args, { to: values.to, keep }, deps));
          if (values.json) io.stdout(JSON.stringify(r, null, 2));
          else {
            for (const e of r.entries) io.stdout(`${e.consumer} (${e.capability} of ${e.provider}): ${e.bytes} bytes`);
            io.stdout(`Backup in ${r.folder}`);
            if (r.removed.length) io.stdout(`Older backups deleted: ${r.removed.join(", ")}`);
          }
          return 0;
        }
        case "backup-key": {
          // A key pair as age-keygen writes it (D59): the secret in a file of yours, the public key on standard output.
          only(1, "a file for the key");
          const r = writeBackupKey(resolve(io.cwd, args[0]));
          io.stdout(`Public key: ${r.recipient}`);
          io.stdout(`The key is in ${r.file}: keep it apart from the backups, and name the public key in backup.recipients.`);
          return 0;
        }
        case "restore": {
          only(2, "a brick and a backup folder");
          const identity = values.identity === undefined ? undefined : resolve(io.cwd, values.identity);
          const r = withPlatformLock(root, `restore ${args[0]}`, () =>
            restore(root, runtime, args[0], resolve(io.cwd, args[1]), { identity }, deps),
          );
          if (values.json) io.stdout(JSON.stringify(r, null, 2));
          else {
            io.stdout(`${r.consumer}: ${r.restored.map((x) => `${x.capability} (${x.provider})`).join(", ")} put back`);
            if (r.restarted.length) io.stdout(`Started again: ${r.restarted.join(", ")}`);
          }
          return 0;
        }
        case "secrets": {
          if (args[0] === "rotate") {
            // A new value, applied, and what reads it restarted (D54): one change at a time, like up (D16).
            if (args.length < 2) throw usage("USAGE_MISSING_ARGUMENT", "", { command: "secrets rotate", argument: "a secret" });
            if (args.length > 2) throw usage("USAGE_UNEXPECTED_ARGUMENT", "", { command: "secrets rotate", argument: args[2] });
            const r = withPlatformLock(root, `secrets rotate ${args[1]}`, () =>
              rotateSecret(root, runtime, args[1], { restartOnly: values["restart-only"] }, deps),
            );
            if (values.json) io.stdout(JSON.stringify(r, null, 2));
            else {
              io.stdout(
                r.how === "restart-only"
                  ? `${r.secret.key} (${r.secret.env}): its new value is read`
                  : `${r.secret.key} (${r.secret.env}) has a new value${r.how === "exec" ? ", changed in its service first" : ""}`,
              );
              if (r.restarted.length) io.stdout(`Restarted: ${r.restarted.join(", ")}`);
            }
            return 0;
          }
          if (values["restart-only"] !== undefined)
            throw usage("USAGE_INVALID_OPTION", "", { detail: '--restart-only only applies to "plugbricks secrets rotate"' });
          // Read-only (D54): the secrets the platform reads, by name; never a value.
          if (args[0] !== "list") throw usage("USAGE_MISSING_ARGUMENT", "", { command, argument: "list or rotate" });
          if (args.length > 1) throw usage("USAGE_UNEXPECTED_ARGUMENT", "", { command, argument: args[1] });
          const list = listSecrets(root, runtime, k8s);
          if (values.json) io.stdout(JSON.stringify(list, null, 2));
          else for (const line of secretsListText(list)) io.stdout(line);
          return 0;
        }
        case "verify": {
          only(0, "");
          // Read-only (D61): cosign asks the registry for each image a rule names; nothing is written or started.
          const report = verifyProject(root, runtime, { exec: io.runtime?.exec, k8s });
          if (values.json) {
            io.stdout(JSON.stringify(report, null, 2));
            return report.ok ? 0 : 1;
          }
          if (!report.trust) {
            io.stdout("platform.json has no images.trust: nothing says who must have signed which image");
            return 0;
          }
          io.stdout(`plugbricks verify (${runtime === "k8s" ? "Kubernetes" : "Docker Compose"})`);
          const word = { verified: "verified", failed: "FAILED", unlisted: "unlisted", error: "ERROR" } as const;
          for (const r of report.results) {
            const what = r.brick ? `brick ${r.brick} ${r.image}` : `${r.image}${r.digest ? ` (${r.digest})` : ""}`;
            io.stdout(`  ${word[r.status].padEnd(9)} ${what}: ${r.detail}`);
          }
          const count = (s: string) => report.results.filter((r) => r.status === s).length;
          io.stdout(
            `${count("verified")} verified, ${count("failed") + count("error")} failed, ${count("unlisted")} unlisted${report.trust.required ? " (required: an unlisted image fails)" : ""}`,
          );
          return report.ok ? 0 : 1;
        }
        case "doctor": {
          only(0, "");
          // Read-only (D31): no lock, nothing written, every external call a query.
          const checks = doctor(root, runtime, { exec: io.runtime?.exec, k8s });
          io.stdout(`plugbricks doctor (${runtime === "k8s" ? "Kubernetes" : "Docker Compose"})`);
          for (const c of checks) {
            io.stdout(`  ${c.state.padEnd(8)} ${c.detail}`);
            if (c.fix) io.stdout(`           fix: ${c.fix}`);
          }
          const problems = checks.filter((c) => c.state === "problem").length;
          const warnings = checks.filter((c) => c.state === "warning").length;
          const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
          io.stdout(
            problems
              ? `${count(problems, "problem")}, ${count(warnings, "warning")}: up would fail; fix the problems above`
              : `no problem${warnings ? `, ${count(warnings, "warning")}` : ""}: up has what it needs`,
          );
          return problems ? 1 : 0;
        }
        case "remove": {
          only(1, "a brick name");
          const r = removeBrick(root, args[0]);
          io.stdout(`Removed ${r.name}`);
          for (const v of r.retainedVolumes) io.stdout(`  volume ${vol(v)} kept (retention: retain)`);
          for (const v of r.pendingDeletion) {
            io.stdout(`  volume ${vol(v)} marked for deletion (retention: delete); only "up --prune-volumes" deletes it`);
          }
          return 0;
        }
        case "enable":
        case "disable": {
          only(1, "a brick name");
          const enabled = command === "enable";
          const r = setBrickEnabled(root, args[0], enabled);
          io.stdout(`${enabled ? "Enabled" : "Disabled"} ${r.name}`);
          for (const dep of r.disabledDependencies) {
            io.stdout(`  dependency "${dep}" is disabled; ${r.name} will not work until it is enabled`);
          }
          return 0;
        }
        case "admin": {
          only(0, "");
          const port = values.port === undefined ? 4100 : Number(values.port);
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw usage("USAGE_INVALID_OPTION", "", { detail: `--port must be an integer between 1 and 65535 (got "${values.port}")` });
          }
          const dev = values.dev === true;
          const clientSecret = process.env.PLUGBRICKS_OIDC_CLIENT_SECRET;
          // The issuer: --issuer, else the platform's own oidc provider (D19). A public client (PKCE, no secret) is
          // enough; a confidential client adds the env secret.
          const found = dev || values.issuer ? undefined : platformOidcIssuer(readProject(root));
          const issuer = values.issuer ?? found?.issuer;
          if (!dev && (!issuer || !values["client-id"])) {
            throw new PlugbricksError([issue("ADMIN_OIDC_NOT_CONFIGURED", "")]);
          }
          if (found) io.stdout(`admin: OIDC issuer ${found.issuer} (from the ${found.brick} brick; --issuer overrides it)`);
          const cliDir = isStandalone() ? "" : dirname(fileURLToPath(import.meta.url));
          // In the single executable (D64, stage 3) the page is an asset, copied out for this process.
          const packagedUi = isStandalone() ? packageFile("admin-ui") : join(cliDir, "admin", "ui");
          const uiDir =
            values["ui-dir"] === undefined
              ? existsSync(join(packagedUi, "index.html"))
                ? packagedUi
                : join(cliDir, "../../admin/dist")
              : resolve(io.cwd, values["ui-dir"]);
          if (!existsSync(join(uiDir, "index.html"))) throw new PlugbricksError([issue("ADMIN_UI_MISSING", "", { dir: uiDir })]);
          // Read-only: statusRuntime is bounded and never mutates; the server only serves the project.
          const project = readProject(root);
          // Who may do what (D64, stage 4), and where the audit log goes besides its file: both are platform.json's.
          const roles = project.platform.admin?.roles;
          const collector = project.platform.observability;
          const endpoint = collector?.otlp?.endpoint;
          const auditExport =
            endpoint !== undefined && collector?.audit !== false
              ? { target: { endpoint, platform: project.platform.name }, version: version() }
              : undefined;
          if (roles && !dev) io.stdout(`admin: roles from the "${roles.claim}" claim of the ID token (platform.json admin.roles)`);
          if (auditExport)
            io.stdout(`admin: the audit log is also sent to ${endpoint?.replace(/\/+$/, "")}/v1/logs (platform.json observability)`);
          const s = startAdmin({
            root,
            runtime,
            port,
            dev,
            uiDir,
            k8s,
            runtimeDeps: io.runtime,
            issuer,
            clientId: values["client-id"],
            clientSecret,
            ...(roles ? { roles } : {}),
            ...(auditExport ? { auditExport } : {}),
            log: (line) => io.stdout(line),
          });
          s.ready.catch((e: unknown) => {
            io.stderr(`error ADMIN_START_FAILED: ${(e as Error).message}`);
            process.exitCode = 1;
            s.close();
          });
          return 0;
        }
        case "status": {
          only(0, "");
          const s = platformStatus(root);
          if (values.runtime !== undefined) {
            // Read-only: what the runtime runs, next to what is declared (D10). Its own deps: no progress lines.
            const live = statusRuntime(root, runtime, s.problems, { ...io.runtime, k8s });
            if (values.json) io.stdout(JSON.stringify(live, null, 2));
            else {
              printDeclared(io, s);
              for (const line of liveStatusText(live)) io.stdout(line);
            }
            printIssues(io, s.problems);
            if (s.problems.length) return 1;
            return live.state === "degraded" ? STATUS_DEGRADED_EXIT : 0;
          }
          if (values.json) {
            io.stdout(JSON.stringify(s, null, 2));
          } else printDeclared(io, s);
          printIssues(io, s.problems);
          return s.problems.length ? 1 : 0;
        }
        case "graph": {
          only(0, "");
          const format = values.format ?? "mermaid";
          if (!(GRAPH_FORMATS as readonly string[]).includes(format)) {
            throw usage("USAGE_INVALID_OPTION", "", { detail: `--format must be one of: ${GRAPH_FORMATS.join(", ")} (got "${format}")` });
          }
          if (values.json && values.format !== undefined) {
            throw usage("USAGE_INVALID_OPTION", "", { detail: "--format and --json are two outputs: give one" });
          }
          const g = platformGraph(readProject(root), { services: values.services === true, environment });
          io.stdout(values.json ? JSON.stringify(g, null, 2) : format === "dot" ? toDot(g) : toMermaid(g));
          return 0;
        }
        case "generate": {
          only(0, "");
          const g = generate(root, runtime, deps);
          io.stdout(`Generated ${runtime} files for ${g.plan.platform}:`);
          for (const f of g.files) io.stdout(`  ${f}`);
          if (g.secretsCreated.length)
            io.stdout(`Created ${g.secretsCreated.length} secret(s) in .secrets/: ${g.secretsCreated.join(", ")}`);
          if (g.sops) io.stdout(sopsLine(g.sops));
          // An identity provider of the company's (D55): what it must hold, since plugbricks creates nothing in it.
          if (g.plan.identity) {
            const project = readProject(root);
            for (const [brick, entry] of Object.entries(project.platform.bricks)) {
              const given = externalOidcOf(entry.external);
              if (given) for (const line of identityLines(brick, given, g.plan.identity)) io.stdout(line);
            }
          }
          return 0;
        }
        case "up": {
          only(0, "");
          const r = up(root, runtime, { pruneVolumes: values["prune-volumes"] }, deps);
          if (r.generated.secretsCreated.length) io.stdout(`Created ${r.generated.secretsCreated.length} secret(s) in .secrets/`);
          if (r.generated.sops) io.stdout(sopsLine(r.generated.sops));
          const plan = r.generated.plan;
          io.stdout(
            `Platform ${plan.platform} is up (${runtime}): ${plan.services.length} service(s)${plan.router ? " and the router" : ""}`,
          );
          for (const v of r.pruned) io.stdout(`  deleted volume ${vol(v)}`);
          if (r.pending.length && !values["prune-volumes"]) {
            io.stdout(`Pending deletion, kept until "plugbricks up --prune-volumes": ${r.pending.map(vol).join(", ")}`);
          }
          printIssues(io, r.problems);
          return r.problems.length ? 1 : 0;
        }
        case "down": {
          only(0, "");
          down(root, runtime, deps);
          io.stdout(`Platform stopped (${runtime}); volumes and secrets are kept`);
          return 0;
        }
        default:
          throw usage("USAGE_UNKNOWN_COMMAND", "", { command });
      }
    }
  } catch (e) {
    if (e instanceof UsageError) {
      printIssues(io, [e.issueValue]);
      return 2;
    }
    if (e instanceof RuntimeUnavailableError) {
      printIssues(io, e.issues);
      return STATUS_UNAVAILABLE_EXIT;
    }
    if (e instanceof PlugbricksError) {
      printIssues(io, e.issues);
      return 1;
    }
    throw e;
  }
}
