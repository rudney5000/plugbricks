# The executable

plugbricks is also published as **one file per platform that needs no Node** ([D64](../decisions.md)): a team that writes its
services in Go or Python does not have to install Node to run the platform. npm stays the main channel
(`npm create plugbricks`, `npx plugbricks`); the executable is the same program.

::: warning Not published yet
The first release has not been made. Until then, build it yourself: `npm ci`, then
`npm run build -w plugbricks-admin`, `npm run build -w plugbricks`, `node packages/plugbricks/scripts/copy-admin-ui.mjs`, and
`node packages/plugbricks/scripts/build-standalone.mjs` (it makes the executable for your own machine, in
`packages/plugbricks/dist-standalone/`).
:::

## What you get

A [release](https://github.com/rudney5000/plugbricks/releases) carries one archive per platform, a `SHA256SUMS` file and its
signature:

| Platform              | Archive                                    |
| --------------------- | ------------------------------------------ |
| Linux, x64            | `plugbricks-<version>-linux-x64.tar.gz`    |
| Linux, arm64          | `plugbricks-<version>-linux-arm64.tar.gz`  |
| macOS, Apple silicon  | `plugbricks-<version>-macos-arm64.tar.gz`  |
| Windows, x64          | `plugbricks-<version>-windows-x64.zip`     |

Each holds `plugbricks` (`plugbricks.exe`), the licence, and `THIRD-PARTY-NOTICES.txt`: the licences of what is inside. macOS Intel
and Windows on Arm have no executable (the CI has no free runner for them); use npm there.

## Check it before you run it

The sums are signed by the release workflow itself, with no key, as the images are ([D61](./running.md)): the certificate says
which workflow, of which repository, on which tag, made it.

```bash
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp '^https://github.com/rudney5000/plugbricks/.github/workflows/publish.yml@refs/tags/v[0-9]' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
```

The first command says the file of sums is the workflow's; the second, that your archive is one of those it lists
(`shasum -a 256 --check --ignore-missing SHA256SUMS` on macOS).

## Use it

Unpack it and put `plugbricks` where your `PATH` finds it. It takes the commands of `npx plugbricks`, with the same options:

```bash
plugbricks --version
plugbricks init --name my-shop
```

- **What it does not replace.** Docker (with Compose) or `kubectl`, `cosign` for `images.trust`, `age` when you encrypt a backup
  and the other tools the guide names are the same programs as with npm: the executable carries Node, not them.
- **A new project.** `npm create plugbricks` is a package of its own, so a project is made with `plugbricks init` and the bricks
  are added from a folder or a registry ([D62](../decisions.md)); the ready-made bricks (`postgres`, `redis`...) are in the
  `bricks/` of the [repository](https://github.com/rudney5000/plugbricks/tree/main/packages/create-plugbricks/bricks).
- **The size.** About 130 MB, Node being most of it. Nothing is installed: the admin's page and the templates are copied to a folder
  of the system's temporary files while the command runs, and removed when it ends.
- **Updating** is downloading the next one: it does not update itself, and it asks no server for news.
