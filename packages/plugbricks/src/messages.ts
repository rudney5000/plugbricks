/**
 * Stable error codes and their message templates.
 *
 * Codes are part of the public contract: tools and tests match on `code`, never on
 * the message text. Never rename or reuse a code; add a new one instead.
 * Templates use {param} placeholders filled from the issue's params.
 */
export const MESSAGES = {
  // JSON Schema violations (one code per Ajv keyword we expect to hit).
  MISSING_FIELD: 'missing required field "{field}"',
  UNKNOWN_FIELD: 'unknown field "{field}"',
  INVALID_TYPE: "must be of type {type}",
  INVALID_FORMAT: "does not match the expected format {pattern}",
  INVALID_VALUE: "must be one of: {allowed}",
  OUT_OF_RANGE: "{detail}",
  DEPENDENT_FIELD: 'field "{field}" requires field "{required}"',
  SCHEMA_VIOLATION: "{detail}",

  // Cross-field rules the schema cannot express.
  DUPLICATE_SERVICE: 'duplicate service name "{name}"',
  UNKNOWN_SERVICE: 'unknown service "{name}"',
  ROTATION_INVALID: 'the rotation of the secret "{secret}" cannot be: {reason}',
  IMAGE_INVALID: 'image reference "{image}" is not valid: {reason}',
  IMAGE_NOT_PINNED: 'image "{image}" must be pinned to a version or a digest',
  IMAGE_FLOATING_TAG: 'image "{image}" uses floating tag "{tag}"; pin an exact version such as 1.2.3 or a sha256 digest',
  ROUTER_IMAGE_NOT_DIGEST:
    'router.image "{image}" must be pinned by a sha256 digest (name:version@sha256:...): plugbricks checked one router version, and only a digest says it is that one',
  SCALABLE_WITH_VOLUMES:
    'service "{service}" cannot be scalable: it has a volume, and a volume has one writer. Keep one replica, or keep its data in a capability (a database) instead (D57)',
  RESOURCES_REQUEST_ABOVE_LIMIT: "the {kind} request {request} is above its limit {limit}: Kubernetes would refuse it",
  KUBERNETES_UNKNOWN_SERVICE: 'the brick "{brick}" has no service "{service}" (its services: {known})',
  KUBERNETES_UNKNOWN_VOLUME: 'the service "{service}" of "{brick}" has no volume "{volume}" (its volumes: {known})',
  KUBERNETES_REPLICAS_NOT_SCALABLE:
    'the service "{service}" of "{brick}" cannot run {replicas} replicas: its manifest does not say it is scalable (D57)',
  KUBERNETES_EGRESS_WITHOUT_POLICIES:
    "kubernetes.egress restricts what goes out of the pods, on top of the NetworkPolicies: set kubernetes.networkPolicies to true too (D57)",
  KUBERNETES_EGRESS_CIDR_INVALID: '"{cidr}" is not an address range: write it as a CIDR, such as 10.20.0.0/16 or 192.0.2.10/32 (D57)',
  KUBERNETES_VOLUME_TOO_SMALL: 'the volume "{volume}" of "{brick}/{service}" cannot ask for {size}: its brick asks for {least} at least',
  ROUTER_ADDRESS_INVALID:
    'router.address "{address}" is not an IP address: write the address of this machine to publish the router on, such as 0.0.0.0 (every interface) or 10.0.0.5',
  ROUTER_ADDRESS_WITHOUT_TLS:
    'router.address "{address}" publishes the router beyond this machine: give it router.tls (a certificate and its key) too, plugbricks never serves GraphQL in clear over a network (D56)',
  ROUTER_TLS_PATH_INVALID: 'router.tls.{field}: "{path}" must be a path inside the project, such as .secrets/tls/router.{field}.pem',
  ROUTER_TLS_FILE_MISSING: 'router.tls.{field}: the file "{path}" does not exist: put the PEM file there',
  ROUTER_TLS_INVALID: 'router.tls.{field}: "{path}" cannot be used: {reason}',
  ROUTER_TLS_KEY_MISMATCH: 'router.tls: the key "{key}" is not the private key of the certificate "{certificate}"',
  ROUTER_TLS_KEY_ROOT:
    'router.tls.key: "{path}" belongs to root. The router runs as the owner of its key, never as root: give the file to your user (chown) and keep it readable by its owner only (chmod 600)',
  ROUTER_COMPOSE_ONLY:
    "{fields}: Docker Compose only. On Kubernetes the router's Service is not published, and the Gateway holds the certificate: give router.gateway (or router.ingress) instead, in the environment that runs on Kubernetes (D53)",
  ROUTER_GATEWAY_KUBERNETES_ONLY:
    "{field}: Kubernetes only. On Docker Compose the router serves TLS itself: give router.tls (and router.address) instead, in the environment that runs on Compose (D53)",
  ROUTER_GATEWAY_INVALID: 'router.gateway.{field} "{value}" is not valid: {reason}',
  ROUTER_INGRESS_INVALID: 'router.ingress.{field} "{value}" is not valid: {reason}',
  ROUTER_GATEWAY_AND_INGRESS:
    "router.gateway and router.ingress: one entry point only. Give the Gateway where the cluster serves the Gateway API, the Ingress elsewhere",
  ROUTER_ORIGIN_INVALID: 'router.allowedOrigins: "{origin}" is not an origin: {reason}',
  IMAGE_MIRROR_INVALID:
    'the mirror of {registry} is "{prefix}", which names no registry: write the host of the mirror first, such as harbor.example.com/dockerhub',
  IMAGE_REGISTRY_NOT_LISTED:
    'image "{image}" ({where}) is on {registry}, and images.onlyListedRegistries allows only the registries of platform.json ({listed}): add a mirror for {registry} in images.mirror, or list it in registries',
  NETWORK_PROXY_INVALID: 'network.proxy: "{field}" is not usable: {reason}',
  NETWORK_PROXY_CREDENTIALS:
    "network.proxy.{field} carries a user name or a password: platform.json is read by everyone who reads the project, so it must not; a proxy that asks for credentials is not supported yet",
  NETWORK_NO_PROXY_INVALID: 'network.proxy.noProxy: "{entry}" is not a host, a domain or an address: no spaces or commas, one entry each',
  NETWORK_CA_PATH_INVALID:
    'network.caCertificates "{path}" must be a path inside the project, written with "/" and with no ".." (for example certs/company-ca.pem)',
  NETWORK_CA_MISSING: 'network.caCertificates: the file "{path}" does not exist: put the PEM file of your certification authorities there',
  NETWORK_CA_INVALID: 'network.caCertificates "{path}" cannot be used: {reason}',
  NETWORK_CA_PRIVATE_KEY:
    'network.caCertificates "{path}" holds a private key: the file is copied into .generated/, a ConfigMap and exports, which must hold only certificates; remove the key from it',
  NETWORK_CA_TOO_LARGE:
    'network.caCertificates "{path}" is {size} bytes, more than the {max} that a ConfigMap can hold: keep only the authorities that are needed',
  ENVIRONMENT_NAME_INVALID:
    'environment "{name}" is not a name: lowercase letters, digits and dashes, 2 to 40 characters, as for a platform',
  ENVIRONMENT_NOT_FOUND: 'no environment "{name}": there is no environments/{name}.json (environments: {available})',
  ENVIRONMENT_FILE_INVALID: "environments/{name}.json cannot be used: {reason}",
  ENVIRONMENT_FIELD_NOT_ALLOWED:
    'environments/{name}.json: "{field}" cannot differ between environments: an environment changes where and how the platform runs (router, registries, images, kubernetes, network, and the enabled, external, webPort and subgraphPort of a brick), not what it is made of',
  ENVIRONMENT_UNKNOWN_BRICK:
    'environments/{name}.json: "{brick}" is not an installed brick: an environment can switch an installed brick off or move its port, never add one (add it to the platform for every environment)',
  ENVIRONMENT_READ_ONLY:
    'this command changes platform.json or platform.lock, and "{name}" is selected: platform.json is the same for every environment, so run it without --env (and without PLUGBRICKS_ENV)',
  OBSERVABILITY_ENDPOINT_INVALID: "observability.otlp.endpoint is not usable: {reason}",
  OBSERVABILITY_ENDPOINT_CREDENTIALS:
    "observability.otlp.endpoint carries a user name or a password: platform.json is read by everyone who reads the project, so it must not; a collector that asks for credentials is not supported yet",
  OBSERVABILITY_ENDPOINT_LOOPBACK:
    "observability.otlp.endpoint names {host}, which inside a container is the container itself and no collector: name the address your collector has on the platform's network (a service name, a host name), or host.docker.internal for one on this machine",
  OBSERVABILITY_NOTHING:
    "observability: traces, metrics and audit are all false, so nothing would be sent; remove the field, or leave one of them on",
  OBSERVABILITY_LOGS_INVALID: "observability.logs.address is not usable: {reason}",
  OBSERVABILITY_LOGS_NO_INTAKE:
    'observability.logs is true, but no brick receives the logs: add the brick "observability" (its collector does), or give the address of a fluentforward receiver that the Docker daemon on this machine reaches: "logs": { "address": "127.0.0.1:24224" }',
  SOPS_FILE_INVALID: "secrets.sops.file is not usable: {reason}",
  SOPS_NOT_FOUND:
    "secrets.sops names an encrypted file, and the sops program is not installed (or does not answer): install sops {min} or later from https://github.com/getsops/sops/releases, and give it your key as you do for sops itself (SOPS_AGE_KEY_FILE, or the credentials of your KMS)",
  SOPS_TOO_OLD:
    "sops {found} is installed, and plugbricks needs {min} or later (--filename-override): install a newer one from https://github.com/getsops/sops/releases",
  SOPS_TIMEOUT: 'sops did not answer in 60 seconds: a key server or a KMS that cannot be reached? Try "sops --decrypt" on the file by hand',
  SOPS_DECRYPT_FAILED:
    "sops could not decrypt {file}: {detail}\nGive sops a key that is one of the file's recipients (SOPS_AGE_KEY_FILE for age, the credentials of your KMS otherwise); nothing was changed",
  SOPS_ENCRYPT_FAILED:
    "sops could not encrypt the secrets into {file}: {detail}\nA rule of the .sops.yaml at the root of the project (or above it) must match the path {file}, with the recipients' keys; the file was not changed",
  ADMIN_ROLES_INVALID: "admin.roles: {reason}",
  EXTERNAL_OIDC_INVALID: "bricks.{brick}.external.oidc: {reason}",
  EXTERNAL_OIDC_MISSING:
    'the brick "{brick}" provides "oidc" and is served elsewhere (D55): give where its tokens come from in bricks.{brick}.external.oidc (issuer, jwksUrl, audience, tokenUrl) in platform.json',
  UPGRADE_VERSION_NOT_NEWER:
    'the brick "{name}" at {version} is not newer than the installed {installed}: an upgrade raises "version" (semver) in its plugin.json',
  UPGRADE_CAPABILITY_DROPPED:
    'the new "{brick}" no longer provides "{capability}", which {consumers} require: keep providing it, or remove those bricks first',
  UPGRADE_VOLUME_DROPPED:
    'the new "{brick}" no longer has the volume {volume}: an upgrade keeps every volume, and its data would be left behind; keep it, or run "plugbricks remove {brick}" (the volume is retained) and "plugbricks add" the new version',
  UPGRADE_BREAKING:
    'upgrading "{brick}" breaks {count} thing(s) for the clients of the router: {changes}; keep them, or pass --allow-breaking when the break is meant',
  IMPORT_FILE_UNREADABLE: "{file} cannot be imported: {detail}",
  ROUTER_NONE_ONLY:
    'router.{field} is for router.kind "none" (D67): without it plugbricks has its own router and nothing calls from outside',
  ROUTER_NONE_SETTING:
    'router.{field} describes the way in to plugbricks\' own router, and router.kind is "none": there is none to reach; remove it (an environment may keep it for the others)',
  ROUTER_NONE_CALLER_EMPTY: "router.allowFrom entry {index} names neither a namespace nor labels: it would let every pod in",
  ROUTER_NONE_GRPC:
    'the subgraph of "{brick}" is gRPC, which the router of Apollo does not call: with router.kind "none" it cannot be published (D67)',
  ROUTER_NONE_OPEN_SUBGRAPH:
    'the subgraph of "{brick}" checks no token: with router.kind "none" it is published and nothing would stand in front of it; make its brick require oidc (D20), and add a provider such as keycloak',
  SUBGRAPH_PORT_MISSING:
    'the subgraph of "{brick}" has no port to be published on (router.kind is "none"): set bricks.{brick}.subgraphPort in platform.json, {port} is free',
  ROUTER_NONE_NO_CALLER:
    "kubernetes.networkPolicies is on and the subgraphs are published for a router of your own: say which pods may call them, router.allowFrom (a namespace and labels), or no pod can",
  EXPORT_ROVER_NEEDS_NONE:
    'export rover lists the subgraphs published for a router of your own: set router.kind to "none" (D67); with plugbricks\' own router the subgraphs are not published',
  EXPORT_ROVER_NOTHING: "no subgraph is published or federated here: there is nothing to put in a supergraph.yaml",
  EXPORT_FILE_EXISTS: "{files} exist already: an export never overwrites; name a file that does not exist yet",
  TRUST_PATH_INVALID: 'images.trust.{field} "{path}" must be a path inside the project, written with "/" and with no ".."',
  TRUST_REQUIRED_WITHOUT_RULES: "images.trust.required is on and no rule says who must have signed what: every image would be refused",
  TRUST_RULE_INVALID: "images.trust rule {index}: {reason}",
  TRUST_BRICK_REFUSED:
    "the brick {reference} is not verified ({status}): {detail}; images.trust.required is on, so it was not installed (D62)",
  TRUST_IMAGE_REFUSED: "the image {image} is not verified ({status}): {detail}; images.trust.required is on, so nothing was started",
  SCHEMA_DIFF_FAILED: "the comparison of the two schemas failed: {detail}",
  SCHEMA_DIFF_PROJECT_UNUSABLE: "{which} ({dir}) cannot give its schema: {detail}",
  REGISTRY_CREDENTIALS_MISSING:
    'the credentials of the registry {registry} ("secret": "{secret}") are not in {file}: write a username= line and a password= line there (a robot account or a token that can pull)',
  READY_NOT_TARGETING_PROVIDER:
    'ready command of capability "{capability}" must target ${provider.host}, otherwise it probes the waiting container itself',
  TEMPLATE_SERVICE_UNKNOWN:
    'the template names the service "{service}", which is not a service of this brick: use the name of one of "services"',
  TEMPLATE_UNKNOWN: '"{template}" is not a template this field accepts; allowed here: {allowed}',
  PORT_CONFLICT: 'the ports of service "{service}" conflict: {detail}',
  SELF_DEPENDENCY: 'plugin "{name}" lists itself in "dependencies"',
  DUPLICATE_DEPENDENCY: 'plugin "{name}" appears twice in "dependencies"',
  AUTHORIZATION_WITHOUT_OIDC:
    'the "authorization" block is checked against the tokens of the "oidc" capability, but this brick does not require it; add "oidc" to "requires" (optional is fine)',
  OIDC_NOT_PROVIDED: 'the "oidc" block describes tokens for the router, but this brick does not provide the "oidc" capability',
  WEB_ENV_RESERVED:
    'service "{service}" serves the pages of this brick and sets {name} in its env; plugbricks sets it (the router\'s address), so remove it from the manifest',

  // Runtime (generate, up, down).
  HOST_PORT_BUSY:
    "port {port} on 127.0.0.1, where this platform publishes {what}, is already used by another program or platform; change {field} in platform.json, then run up again",
  HOST_PORT_NOT_PUBLISHED:
    "{what} runs, but port {port} on 127.0.0.1 is not published: another program or platform holds it, or held it when the container started. The container was removed; free the port or change {field} in platform.json, then run up again",
  WAIT_TIMEOUT: '"{consumer}" gave up waiting for capability "{capability}" from "{provider}" after {timeoutSeconds}s',
  RUNTIME_NAME_CONFLICT:
    'the {first} and the {second} would both be named "{name}" in the runtime; rename one of the bricks, services, volumes or capabilities',
  RUNTIME_NAME_INVALID: '"{name}" ({what}) cannot be used as a runtime name: {detail}',
  ROUTER_CONFIG_TOO_LARGE:
    "the router configuration takes {size} bytes; a Kubernetes ConfigMap holds at most {max}; remove a subgraph or use the Compose runtime",
  PROVISION_SCRIPTS_TOO_LARGE:
    'the provision scripts of "{brick}" for "{capability}" take {size} bytes; a Kubernetes ConfigMap holds at most {max}',
  SECRETS_FILE_INVALID:
    "{file} line {line} is not PB_NAME=value, with a value that holds no space, quote, dollar sign, backtick or backslash; fix that line (never delete a secret still in use)",
  EXTERNAL_NOT_SUPPORTED: 'brick "{brick}" cannot be served by a system of your own (external): {reason}',
  EXTERNAL_SECRETS_MISSING:
    '{count} secret(s) are given by you, not generated (the values of a brick that is external, or the keys of the backup bucket), and are not in {where}: {names}; write one PB_NAME=value line each (for an external brick, the value is what the consumer receives, such as a postgres:// address); "plugbricks secrets list" names them',
  RUNTIME_TOOL_MISSING: '"{tool}" was not found; {hint}',
  RUNTIME_COMMAND_FAILED: '"{command}" exited with {status}{detail}',
  VOLUME_PRUNE_FAILED: "could not delete volume {volume} ({detail}); it stays in pendingDeletion",
  K8S_CONTEXT_REQUIRED:
    "the Kubernetes runtime needs a cluster you name: pass --context <name> (and --kubeconfig <file> when it is not in the default kubeconfig); plugbricks never uses the current kubectl context, so it cannot act on a cluster you did not choose",
  K8S_NAMESPACE_INVALID:
    'namespace "{namespace}" is not a Kubernetes namespace name: lowercase letters, digits and dashes, at most 63, starting and ending with a letter or a digit',
  K8S_SECRET_NOT_FOUND:
    'the Secret "{secret}" (kubernetes.secret in platform.json) does not exist in the namespace {namespace}: create it with your own tools (External Secrets, a CSI driver, kubectl), with the keys that "plugbricks secrets list --runtime k8s" names; nothing was started',
  K8S_SECRET_KEYS_MISSING:
    'the Secret "{secret}" in the namespace {namespace} lacks {count} key(s): {names}; "plugbricks secrets list --runtime k8s" names every key the platform reads; nothing was started',
  K8S_GATEWAY_API_NOT_INSTALLED:
    "router.gateway: the cluster does not know the HTTPRoute of the Gateway API ({api}). Install a Gateway API implementation in the cluster (its CRDs and a controller), or remove router.gateway",
  K8S_EXTERNAL_SECRETS_NOT_INSTALLED:
    'the cluster does not know the kind ExternalSecret of {api} (kubernetes.externalSecret in platform.json): install the External Secrets Operator, 0.17 or later, or create the Secret "{secret}" with your own tools and remove kubernetes.externalSecret; nothing was started',
  K8S_EXTERNAL_SECRET_NOT_READY:
    'the ExternalSecret "{secret}" in the namespace {namespace} did not fill its Secret within {seconds} s{detail}; check the {storeKind} "{store}" and that "{key}" in the vault holds every property that "plugbricks secrets list --runtime k8s" names; nothing was started',
  SECRET_UNKNOWN:
    'no secret "{name}" in this platform: name it by its variable (PB_...) or by what it is, as "plugbricks secrets list" prints them ({names})',
  ROTATION_NOT_DECLARED:
    'the secret {key} ({env}) cannot be rotated by plugbricks: the manifest of "{brick}" does not say how its new value is applied ("rotation" in plugin.json); nothing was changed',
  ROTATION_IN_COMPANY_SECRET:
    'the value of {env} is in the Secret "{secret}" that your company creates (kubernetes.secret): change it there (in the vault, and in the system that uses it), then run "plugbricks secrets rotate {env} --restart-only"; nothing was changed',
  ROTATION_GIVEN:
    'the value of {env} is one that you give (the brick that provides it is external, D55): change it in your system and in {file}, then run "plugbricks up"; nothing was changed',
  ROTATION_RESTART_ONLY_COMPOSE:
    '--restart-only applies to Kubernetes, where the pods read the values from a Secret: on Docker Compose, "plugbricks up" recreates every container whose values changed',
  ROTATION_UNFINISHED:
    "a rotation did not finish: {file} holds the value before it and the new one; put the one that works in .secrets/secrets.env, delete {file}, then rotate again",
  ROTATION_NOT_STARTED:
    "the secret {env} has no value yet, so no service holds one to change: start the platform first (a value generated by up needs no rotation)",
  BACKUP_UNKNOWN_BRICK: 'there is no brick "{brick}" running in this platform (bricks: {known})',
  BACKUP_NOTHING:
    "nothing to back up for {bricks}: no capability they use or provide says how to save it (provides.<capability>.backup in the provider's plugin.json)",
  BACKUP_FOLDER_NOT_RESTRICTED:
    "the backup folder {folder} could not be restricted to you ({detail}); a backup holds the platform's data: restrict it (chmod 700 on Linux and macOS) or choose another with --to",
  BACKUP_EXISTS: "{folder} exists already; wait a second and back up again",
  BACKUP_FAILED: "the backup of {consumer}'s {capability} failed in {provider}{detail}; no backup was kept",
  BACKUP_EMPTY:
    "the backup command of {provider} wrote nothing for {consumer}'s {capability}, though it exited 0; no backup was kept: check the command of provides.{capability}.backup",
  BACKUP_ENCRYPT_FAILED: "could not encrypt the backup of {consumer}'s {capability} with age{detail}; no backup was kept",
  RESTORE_IDENTITY_REQUIRED:
    "this backup is encrypted: give the file of one of its recipients' keys with --identity <file> (made by plugbricks backup-key or age-keygen)",
  BACKUP_KEY_EXISTS:
    "{file} exists already: a key is never written over (it may be the only one that opens older backups); name another file",
  BACKUP_KEY_WRITE_FAILED: "could not write the key to {file} ({detail})",
  RESTORE_IDENTITY_MISSING: "the key file {file} does not exist",
  RESTORE_DECRYPT_FAILED: "could not decrypt {file} with the keys of {identity}{detail}; nothing was stopped or changed",
  BACKUP_OBJECT_STORAGE_ENDPOINT_INVALID: 'backup.objectStorage.endpoint "{endpoint}" cannot be used: {reason} (D59)',
  BACKUP_OBJECT_STORAGE_KEYS_MISSING:
    "backup.objectStorage needs its keys, the secrets {keys}: write them in .secrets/secrets.env as PB_NAME=value{where} (D59)",
  BACKUP_OBJECT_STORAGE_FAILED: "the object storage {location} refused or did not answer while {action}: {detail}",
  BACKUP_SCHEDULE_KUBERNETES_ONLY:
    "backup.schedule renders a CronJob, which only Kubernetes runs: on Docker Compose, run plugbricks backup from the machine's own scheduler (cron, a timer), and give each runtime its own environment (D59)",
  BACKUP_SCHEDULE_NOT_POSSIBLE:
    "backup.schedule cannot back up {consumer}'s {capability}: its provider {provider} says how to back up from its own container only (no backup.job in its manifest) (D59)",
  RESTORE_NOT_FOUND: 'there is no backup "{name}" in this folder or in {location} (it holds: {names})',
  BACKUP_INVALID: "{folder} is not a backup plugbricks can restore: {detail}",
  RESTORE_NOTHING: 'the backup {folder} holds nothing for "{brick}" (it holds: {consumers})',
  RESTORE_NOT_POSSIBLE:
    'the provider of {capability} for "{brick}" does not say how to put back its data (provides.{capability}.restore); nothing was changed',
  RESTORE_PROVIDER_CHANGED:
    'the {capability} of "{brick}" was saved from {then}, and is now given by {now}: one cannot read the other\'s backup; nothing was changed',
  RESTORE_FAILED:
    "the restore of {consumer}'s {capability} failed in {provider}{detail}; its services were started again: check its data before using it",
  ROTATION_EXEC_FAILED: "the rotation command of {env} failed in {service}{detail}; the value was not changed",
  K8S_CONTEXT_REFUSED:
    'context "{context}" is refused: it is the name of the protected cluster "platform" (k3d calls its context "k3d-platform"), which plugbricks must not modify by accident; if you really mean it, add --allow-context {context}',
  K8S_KUBECONFIG_NOT_FOUND: "kubeconfig file {path} does not exist or is not a file",
  RUNTIME_UNAVAILABLE: "cannot read the state of the {runtime} runtime: {detail}",

  // CLI usage (exit code 2).
  USAGE_UNKNOWN_COMMAND: 'unknown command "{command}"; run "plugbricks --help"',
  USAGE_MISSING_ARGUMENT: '"plugbricks {command}" needs {argument}',
  USAGE_UNEXPECTED_ARGUMENT: 'unexpected argument "{argument}" for "plugbricks {command}"',
  USAGE_INVALID_OPTION: "{detail}",

  // Platform files (platform.json, platform.lock, .platform/bricks).
  INVALID_JSON: "{file} is not valid JSON: {detail}",
  PLATFORM_NOT_INITIALIZED: 'no platform.json in {dir}; run "plugbricks init" first',
  PLATFORM_ALREADY_INITIALIZED: "platform.json already exists in {dir}; nothing was changed",
  PLATFORM_INVALID_NAME: '"{name}" is not a valid platform name (lowercase letters, digits and dashes, 2 to 40 characters); pass --name',
  PLATFORM_FILE_INVALID: "{file} does not match its schema; see the issues below",
  LOCK_MISSING: 'platform.lock is missing in {dir}; it is written by "plugbricks init"',
  LOCK_OUT_OF_SYNC: 'platform.json and platform.lock disagree on brick "{brick}"; {detail}',
  WEB_PORT_MISSING: 'brick "{brick}" has no webPort in platform.json, but {use}; {fix}',
  WEB_PORT_CONFLICT: 'webPort {port} of brick "{brick}" is already used by {other}; give it another port in platform.json',
  LOCK_INCONSISTENT: "platform.lock lists volume {volume} {detail}; fix the lock before going further",

  // Federation: the subgraphs of the installed bricks (add, remove, status)
  COMPOSITION_FAILED: "the subgraphs of the installed bricks do not compose: {detail}",
  DEPENDENCY_SCOPE_UNKNOWN:
    '"{brick}" asks for the scope "{scope}" on "{target}", and no rule of the schema of "{target}" asks for it (its rules ask for: {known}) (D44)',
  AUTHORIZATION_BYPASS:
    '"{exposed}" gives what {protected} protects, without its rule, and the router would not refuse it: put {rule} on "{exposed}" in {files} (D43)',
  SUBGRAPH_SCHEMA_INVALID: 'the subgraph schema {file} of brick "{brick}" is not valid GraphQL (line {line}, column {column}): {detail}',
  EXTENDS_OWNER_MISSING: 'brick "{brick}" extends entity "{entity}" of brick "{owner}", which is not installed; add "{owner}" first',
  EXTENDS_ENTITY_MISSING:
    'brick "{brick}" extends entity "{entity}" of brick "{owner}", but the subgraph of "{owner}" ({file}) does not define it: an entity is an object type with @key',
  EXTENDS_ENTITY_NOT_DECLARED:
    'brick "{brick}" lists entity "{entity}" in extends, but its own subgraph schema {file} does not declare it: an entity is an object type with @key',
  DEPENDENCY_IN_USE: 'cannot {action} "{brick}": {consumers} declare it in "dependencies"; {action} them first',
  EXTENDS_IN_USE: 'cannot remove "{brick}": its entities are still extended by {consumers}',
  FEDERATION_CHANGED:
    "the federated schema of the installed subgraphs (sha256 {actual}) does not match platform.lock ({locked}); a subgraph changed since it was added",

  // add
  BRICK_NOT_FOUND: "no plugin.json found at {path}",
  BRICK_NOT_IN_FOLDER: 'no brick named "{name}" in {folder}: {detail}',
  DEPRECATED_FIELD: "deprecated since {since}, and removed in {removedIn}: {instead}",
  OCI_REFERENCE_INVALID: '"{reference}" is not a brick reference: {detail}; write oci://<registry>/<path>[:<version>][@sha256:<digest>]',
  OCI_FAILED: "could not {action} {reference}: {detail}",
  OCI_BRICK_INVALID: "{reference} holds no brick plugbricks can install: {detail}",
  BRICK_REPOSITORY_NOT_NAME:
    '{reference} ends with "{last}", and the brick is {brick}: a brick is pushed under its own name, so that a catalogue finds it by that name',
  BRICK_TAG_NOT_VERSION:
    "the tag {tag} is not the version of {brick} ({version}): a brick's tag is its version, so that a catalogue finds its versions; leave the tag out, or change the version in plugin.json",
  CATALOGUE_BRICK_NOT_FOUND: 'no catalogue holds the brick "{name}": {detail}',
  CATALOGUE_AMBIGUOUS:
    'the brick "{name}" is in more than one catalogue ({found}): add it by its reference to say which one, such as plugbricks add {example}',
  DEV_BRICK_FROM_REGISTRY:
    "{brick} was added from a registry ({source}): dev refreshes a brick from its folder; add it from the folder where it is written to develop it",
  BRICK_NAME_AMBIGUOUS: 'both {folder}{name} and the folder "{name}" here hold a brick; write ./{name} or {folder}{name} to say which one',
  BRICK_CREATE_INVALID_NAME:
    '"{name}" cannot name a brick created with --kind {kind}: use lowercase letters, digits and "-", starting with a letter, 40 characters at most with the suffix',
  BRICK_CREATE_TARGET_EXISTS: "cannot create {name}: {path} already exists; nothing was written",
  ADD_NEEDS_CONFIRMATION:
    "{brick} cannot be added without {bricks}, which add would take from {folder}; nothing was added. To add them too: {command}",
  ADD_NOT_CONFIRMED: "{brick} cannot be added without {bricks}; nothing was added",
  CAPABILITY_PROVIDER_CHOICE:
    'several bricks of {folder} provide "{capability}", which {brick} requires: {candidates}; add the one you want first, for example: {command}',
  BRICK_NAME_MISMATCH: '{path} is the brick "{actual}", not "{name}"; name its folder after the brick, or add it by its path',
  BRICK_PATH_NOT_PORTABLE: 'brick "{brick}" cannot be used on every OS: {detail}',
  MANIFEST_INVALID: "{path} is not a valid plugin manifest; see the issues below",
  BRICK_FILE_MISSING: 'brick "{brick}" references {file}, which does not exist in the brick',
  BRICK_SYMLINK: 'brick "{brick}" contains a symbolic link ({file}); a brick must contain regular files only',
  BRICK_NAME_CONFLICT: 'a different brick named "{name}" is already installed (from {source}); remove it before adding this one',
  CAPABILITY_ALREADY_PROVIDED: 'brick "{brick}" provides "{capability}", which "{provider}" already provides',
  PROVIDER_DISABLED: 'capability "{capability}" is provided by "{provider}", which is disabled; enable it first',
  PLATFORM_BUSY:
    'another plugbricks command is changing this platform: "{command}" (process {pid}, since {since}); wait for it to end ({file} is removed then)',
  ADMIN_UI_MISSING: 'the admin UI is not built at "{dir}"; run "npm run build -w plugbricks-admin"',
  ADMIN_OIDC_ISSUER_INVALID: 'the OIDC issuer "{issuer}" must be an https URL (http is accepted only on 127.0.0.1, localhost or [::1])',
  ADMIN_OIDC_NOT_CONFIGURED:
    "the admin needs --client-id and an issuer: --issuer, or an enabled brick that provides oidc (and PLUGBRICKS_OIDC_CLIENT_SECRET for a confidential client), or --dev for local use",
  REQUIRED_CAPABILITY_MISSING:
    'brick "{brick}" requires capability "{capability}", which no installed brick provides; add a provider first',

  // remove
  BRICK_NOT_INSTALLED: 'no brick named "{name}" is installed',
  SERVICES_EMPTY: "a brick needs at least one service, unless its subgraph runs elsewhere (subgraph.url)",
  SUBGRAPH_SERVICE_OR_URL:
    "a subgraph names either the service of this brick that serves it (service) or the address of a service that runs elsewhere (url), not both",
  EXTERNAL_ONLY: '"{field}" applies only to an external subgraph (subgraph.url)',
  EXTERNAL_SUBGRAPH_PATH: "an external subgraph has no path: write it in the url",
  EXTERNAL_WITH_SERVICES: "a brick whose subgraph runs elsewhere (subgraph.url) has no services of its own",
  EXTERNAL_FIELD_NOT_ALLOWED: 'a brick whose subgraph runs elsewhere cannot have "{field}": plugbricks runs nothing of it',
  GRPC_NEEDS_SERVICE:
    'a "grpc" subgraph is served by a service of the brick ("service"): plugbricks does not call a gRPC service that runs elsewhere',
  GRPC_SUBGRAPH_PATH: 'a gRPC service has no path: remove "path" from a subgraph that has "grpc"',
  GRPC_MAPPING_INVALID: 'the mapping file {file} of brick "{brick}" is not what `wgc grpc-service generate` writes: {detail}',
  GRPC_PROTO_SERVICE_MISSING: 'the proto file {file} of brick "{brick}" does not declare the service "{service}" its mapping names',
  SCHEMA_CHECK_GRPC:
    'brick "{brick}" is a gRPC service: it serves no SDL to compare; keep its proto and mapping with `wgc grpc-service generate` (its proto lock file keeps the field numbers)',
  EXTERNAL_URL_INVALID: '"{url}" is not a valid address',
  EXTERNAL_URL_CREDENTIALS:
    "the address of an external subgraph cannot hold a user or a password: it would sit in the manifest and the lock",
  EXTERNAL_URL_LOOPBACK: '"{host}" names the router\'s own container; a service of this machine is reached at host.docker.internal',
  SCHEMA_CHECK_NO_SUBGRAPH: 'brick "{brick}" serves no subgraph: it has no schema to check',
  SCHEMA_CHECK_EXTERNAL_ONLY:
    'brick "{brick}" serves its subgraph from a service of the platform, which this machine does not reach (D9); schema check compares an external subgraph, or give the address with --url',
  SCHEMA_CHECK_UNREACHABLE: 'could not read the schema of "{brick}" at {url}: {detail}',
  EXTERNAL_NOT_RUN: 'brick "{brick}" is an external subgraph ({url}): plugbricks does not run it',
  BRICK_DISABLED_NOT_RUNNING: 'brick "{brick}" is disabled, so nothing of it runs; "plugbricks enable {brick}", then up',
  ROUTER_NOT_IN_PLATFORM: "this platform has no router: no installed brick serves a subgraph",
  DEV_NO_SOURCE: 'brick "{brick}" has no code to build here: dev builds services/{brick}/Dockerfile, which "plugbricks create" writes',
  DEV_BRICK_CHANGED:
    'dev only takes a new schema (and proto) from {source}, and {files} changed too; "plugbricks remove {brick}" then "plugbricks add {brick}" to take the whole brick',
  DEV_IMAGE_BY_DIGEST: 'brick "{brick}" names its image by digest ({image}), which a build cannot produce; name a tag in its manifest',
  DEV_BUILD_FAILED: "the image {image} was not built (docker build exited with {status}); nothing changed",
  DEV_RESTART_FAILED:
    '"{name}" did not start with the new image (docker compose exited with {status}); its last lines are above, "plugbricks logs {brick}" shows more',
  SERVICE_REQUIRED: 'brick "{brick}" has several services ({services}); name one with --service',
  SERVICE_UNKNOWN: 'brick "{brick}" has no service "{service}"; its services: {services}',
  SERVICE_NOT_RUNNING:
    '"{name}" of platform "{platform}" is not running; start the platform with "plugbricks up", or see "plugbricks status --runtime"',
  SERVICE_HAS_NO_CONTAINER: '"{name}" of platform "{platform}" has no container yet; start the platform with "plugbricks up"',
  EXPORT_DIR_NOT_EMPTY: '"{dir}" exists and is not empty: an export never overwrites; name a folder that does not exist yet',
  EXPORT_DIR_IN_PLATFORM: '"{dir}" is inside "{folder}", which plugbricks rewrites or keeps private; name a folder outside it',
  EXPORT_ROUTER_TLS:
    "router.tls cannot be exported for Docker Compose: the key stays on this machine, and the router runs as its owner here. Export with an environment without router.tls and router.address (D53), and give the copy its own TLS",
  EXPORT_SECRETS_MISSING:
    'cannot copy the secrets: {names} are not in .secrets/secrets.env; run "plugbricks generate" first, or export without --with-secrets',
  CAPABILITY_IN_USE: 'cannot remove "{brick}": capability "{capability}" is still required by {consumers}',

  // status
  BRICK_MISSING: 'the installed copy of "{brick}" is missing from .platform/bricks/{brick}',
  BRICK_MODIFIED: 'the installed copy of "{brick}" was modified after it was added (integrity mismatch)',
  BRICK_UNREADABLE: 'the installed copy of "{brick}" cannot be read: {detail}',

  // npm create plugbricks
  CREATE_MISSING_NAME: "usage: npm create plugbricks <project-name> [-- --starter <starter>]",
  CREATE_UNKNOWN_STARTER: 'no starter named "{starter}"; the starters are: {starters}',
  CREATE_TARGET_NOT_EMPTY: "{dir} already exists and is not empty; choose another name or remove it first",
  SECRETS_NOT_RESTRICTED:
    "could not restrict {dir} to your user only ({detail}); other accounts on this machine may be able to read it. Restrict it before storing any secret",
} as const;

export type IssueCode = keyof typeof MESSAGES;
export type IssueParams = Record<string, string>;

export function formatMessage(code: IssueCode, params: IssueParams = {}): string {
  return MESSAGES[code].replace(/\{(\w+)\}/g, (_, k: string) => params[k] ?? `{${k}}`);
}
