# The admin

`plugbricks admin` is a local web interface over a platform: its bricks, what each needs, the router and an audit log.
`plugbricks admin --dev` serves it on
`http://127.0.0.1:4100` (Bricks, Graph, Router, Audit). Without `--dev`, pass `--issuer` and `--client-id`
and set `PLUGBRICKS_OIDC_CLIENT_SECRET` only for a confidential client (a public client uses PKCE
alone); the account needs `plugbricks-viewer` (read) or `plugbricks-admin` (read and act), or the groups that
[`admin.roles`](#for-a-team) names. A real
Keycloak walkthrough is in [Keycloak with the admin](../keycloak.md). From the Bricks page an administrator can add a brick (a path
relative to the platform), enable or disable it, remove it, or deploy (`up`); each action runs the
CLI as a child process, one at a time, and is written twice to `.admin/audit.log` (accepted, then its
outcome). There is no `--prune-volumes` in the admin: deleting data stays a terminal decision. A
viewer sees the same pages and cannot change anything. The Router page shows the configuration hash,
size, source, composition and composed schema.

## Its pages

The screenshots below were taken on a real platform (`postgres`, `orders-api`, `shipping-api`, `orders-web` and
the router on Docker Compose, admin in `--dev`). On Compose the router has no healthcheck (its image has no shell), so its state is shown as `Unknown` while it runs.

**Bricks**: what `platform.json` asks for next to what the runtime reports; a subgraph brick is reached
through the router, a web brick's page on its own loopback port.

![The Bricks page: four healthy bricks, their tags, ports, subgraphs and router endpoint](../screenshots/admin-bricks.png)

**What a brick needs**: a click on a brick opens a panel under the table. *Dependencies* draws everything the brick
needs, transitively: the capabilities it requires, the entities it extends, and the plugins its manifest lists in
`dependencies`. Here `orders-web` needs `orders-api`, which needs `postgres`, and can use `shipping-api` (the dashed
arrow); the label on an arrow says why. Below it, the bricks needed first, in order, and who
requires this one. A brick that is needed but not installed is flagged. *Details*
gathers status, restarts, port, `provides`, `requires`, `extends` and what would refuse its removal. A declared
dependency protects its target from `remove` (`DEPENDENCY_IN_USE`), here `orders-api` while `orders-web` is installed,
and from `disable` while the declaring brick is enabled; `add` warns when the declared brick is not installed, and `enable` when it is disabled;
`up` waits only for the capabilities a brick requires. A dependency marked `optional` (here `shipping-api`, which
`orders-web` can run without) is shown as optional and protects nothing.

![The Dependencies panel of orders-web: it needs orders-api, which needs postgres, and optionally shipping-api](../screenshots/admin-dependencies.png)

**Removing a brick**: the dialog shows the CLI's refusal before anything runs, here `orders-api`, whose
`Order` entity `shipping-api` extends.

![The removal dialog for orders-api, blocked with EXTENDS_IN_USE](../screenshots/admin-remove-blocked.png)

**Graph**: the whole platform, as [`plugbricks graph`](./graph.md) draws it: the clients, the router, each brick and
what joins them (the GraphQL calls, the pages, the capabilities, the token check, what a subgraph extends and what a
brick calls). The dot on a brick is its state, the same as on the Bricks page; a dashed box runs nothing here (served
elsewhere, or disabled). *Services and volumes* adds what each brick runs, and stays in the address
(`/graph?services=1`) so a link opens the same picture. *Copy Mermaid* copies the same graph as text, to paste in a
README or an issue. This picture is of the guide's example, installed and not deployed yet, so every dot is grey.

![The Graph page: clients, router, orders-web, shipping-api, orders-api, keycloak and postgres, with the arrows between them](../screenshots/admin-graph.png)

**Router**: the configuration, the subgraphs it calls and the composed schema, read-only.

![The Router page: state, configuration hash, subgraphs and composed schema](../screenshots/admin-router.png)

**Audit log**: two lines per action, accepted then its outcome, refusals included. With a team's sign-in ([below](#for-a-team)) the *Who* column also says which group of the token gave the role (`admin via /platform/admins`) and shows the provider's identifier of the person, which stays when a name or an address changes.

![The Audit log page: who acted, through which group of the sign-in token, the provider's identifier, and what happened](../screenshots/admin-audit.png)

## For a team

A company has its own identity provider (Keycloak, Entra ID, Okta, Authelia...) and its own collector. Two fields of `platform.json`
tell the admin about them:

```json
{
  "admin": {
    "roles": {
      "claim": "groups",
      "admin": ["/platform/admins"],
      "viewer": ["/platform/readers", "/platform/auditors"]
    }
  },
  "observability": { "otlp": { "endpoint": "http://otel-collector:4318" } }
}
```

**Who may do what.** `admin.roles` names the claim of the **ID token** that holds the person's groups (or roles, or a path such as
`resource_access.plugbricks.roles`), and the values that give each role. A value is compared whole and exactly: `/platform/admins` gives the
role of admin, and neither `/platform`, `/platform/admins/interns` nor `/PLATFORM/ADMINS` does. A person who holds a value of both roles is an
admin. Once `roles` is there, **only these values count**: the `plugbricks-admin` and `plugbricks-viewer` roles of a Keycloak realm
(above) no longer give a role. Without `roles`, nothing changes.

- **Keycloak**: add the *Group Membership* mapper to the client, with *Add to ID token* on; the values are the groups' full paths
  (`/platform/admins`), or turn *Full group path* off and use their names.
- **Entra ID**: *Token configuration*, *Add groups claim*: the claim is `groups` and the values are the groups' **object ids**; or give the
  application roles and use `roles`. Entra sends no groups when a person is in too many (200 in a JWT): the sign-in is refused and says so, and the
  answer is a group filter on the application, or roles.
- **Okta**: a *groups claim* on the authorization server, with a filter; the claim is the one you named, `groups` by default.
- The groups are read from the ID token only: the user info endpoint is not asked, and a change of a person's groups counts from their next
  sign-in (a session lasts 8 hours).

**The audit log, at the company.** With `observability.otlp.endpoint`, every entry of `.admin/audit.log` is also sent, when it is written, as an
OpenTelemetry **log record** (OTLP/HTTP, JSON) to `<endpoint>/v1/logs`, from the machine that runs the admin:

| Where                            | What                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Resource                         | `service.name` = `plugbricks-admin`, `service.namespace` = the platform, `service.version`              |
| Severity                         | `INFO` for accepted and successful, `WARN` for a refusal, `ERROR` for a failure                         |
| Body                             | `Success: enable postgres by Ada (user-1)`                                                               |
| `user.name`, `enduser.id`        | the name the provider gives, and its stable identifier (`sub`)                                          |
| `enduser.role`, `plugbricks.grant` | `admin` or `viewer`, and the value of the token that gave it (the group)                              |
| `plugbricks.action`, `.brick`, `.result`, `.details` | what was asked, of which brick, how it ended, and the identifier of the action     |

- The file stays the copy of record, and the export is **best effort**: a collector that does not answer is said once on the admin's output, the
  entry stays in the file, and no action waits for it. An entry is sent once, when it is written; there is no catch-up afterwards.
- `"observability": { "audit": false }` keeps the log in its file. The collector's address is the one of the traces (and refuses the same things:
  a loopback address, credentials in the address); a collector that asks for a header or a token is not supported yet.
- The admin reads `platform.json` as it is when it starts: `--env` does not apply to it, and a change needs a restart.
- Not recorded: a sign-in that is refused, or a viewer's request for an action (the admin answers 403 and writes nothing).

## Signing in with the Keycloak brick

With the [`keycloak` brick](./capabilities.md#tokens) installed:

Sign into the console as `admin` with the password `PB_KEYCLOAK__ADMIN_PASSWORD` from
`.secrets/secrets.env`, create the users and give them `plugbricks-admin` or `plugbricks-viewer`, then:

```bash
npx plugbricks admin --client-id plugbricks-admin   # the issuer is the keycloak brick's, found in the platform
```

`--issuer` still overrides it (an external issuer, [Keycloak with the admin](../keycloak.md)).

The brick uses `${web.origin}`, the address the browser uses (`http://127.0.0.1:<webPort>`), a template
allowed only in the env of a web brick's own service. The realm is imported on the first start only, and
the admin must run on port 4100, the redirect URI of the realm's client.
