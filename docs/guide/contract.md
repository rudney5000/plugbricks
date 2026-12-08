# Versions, compatibility and support

What a project, a brick, a script or a CI may rely on from one version of plugbricks to the next ([D64](../decisions.md)).

## When the contract applies

plugbricks is in **0.x**: a minor version may still change what is below (D24), and the changelog says so. The
contract applies from **1.0**, which comes once the phase E4 of the [roadmap](../roadmap.md) is built and a 0.x version
has been published on npm and tried. Until then, the rules below are already followed, and tested; only their promise
waits for 1.0.

## What is stable within a major version

| Surface | Where it is written | What it may do in a minor version |
| --- | --- | --- |
| A brick's `plugin.json` | [`plugin-manifest.schema.json`](https://github.com/rudney5000/plugbricks/blob/main/packages/plugbricks/schemas/plugin-manifest.schema.json) | accept new optional fields and new values |
| `platform.json` and `environments/<name>.json` | [`platform.schema.json`](https://github.com/rudney5000/plugbricks/blob/main/packages/plugbricks/schemas/platform.schema.json) | the same |
| `platform.lock` | [`platform-lock.schema.json`](https://github.com/rudney5000/plugbricks/blob/main/packages/plugbricks/schemas/platform-lock.schema.json) | record more; read every lock the major wrote |
| `status --runtime --json` | [`status-runtime.schema.json`](https://github.com/rudney5000/plugbricks/blob/main/packages/plugbricks/schemas/status-runtime.schema.json) | add fields |
| The error codes (`error CODE …`, the `code` of the JSON reports) | [`messages.ts`](https://github.com/rudney5000/plugbricks/blob/main/packages/plugbricks/src/messages.ts) | add codes; a code is never renamed nor reused |
| The commands, their options and exit codes, the `--json` reports | `plugbricks --help` and this guide | add commands, options and fields |

A file that a version reads, every later version of the same major reads, with the same meaning. A script that matches a
code or a field of a report keeps working. What is **not** part of the contract: the text of the messages (match the
code, never the words), the files under `.generated/` and the names of what they create (they follow the platform), the
programmatic API of the package beyond the schemas, and what the bricks themselves run.

**How it is held.** `packages/plugbricks/contract.json` records the surface: every error code, and for each schema the
paths it accepts, the fields it requires and the values of its enums. A test compares it with the code at every change:
a path, a code or a value removed, or a field made required on an object that existed, fails it. An addition is recorded
with the change (`PLUGBRICKS_UPDATE_CONTRACT=1`); a removal only on purpose (`PLUGBRICKS_UPDATE_CONTRACT=breaking`), in a
major version. The `--json` reports without a schema are held by their tests only, not yet by this file.

## Deprecations

Something that will be removed is **deprecated one minor version ahead** of the major that removes it. From then on
every command warns of it on standard error, with what to write instead:

```text
warning DEPRECATED_FIELD at platform.json#/router/old: deprecated since 1.3.0, and removed in 2.0.0: write router.new
```

`plugbricks check` reports it as a warning, so that a CI sees it before the major comes. Nothing is deprecated today.
When a deprecation can be fixed by a program, its release brings the command that fixes it.

## Support

plugbricks is maintained by one person, as a community project, with no paid offer:

- the **latest minor version** gets the fixes;
- the **previous minor version** gets the security fixes for **6 months** after the next one is published;
- older versions get nothing: upgrade within the major, which the contract keeps safe.

This is a best effort, with no guaranteed time. How to report a vulnerability:
[`SECURITY.md`](https://github.com/rudney5000/plugbricks/blob/main/SECURITY.md); everything else:
[`SUPPORT.md`](https://github.com/rudney5000/plugbricks/blob/main/SUPPORT.md).
