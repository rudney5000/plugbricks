# Support

plugbricks is a community project, maintained by one person, with no paid offer. What may be relied on is written in
[the contract](docs/guide/contract.md) ([D64](docs/decisions.md)).

## Which versions get fixes

- The **latest minor version** gets the fixes.
- The **previous minor version** gets the security fixes for **6 months** after the next one is published.
- Older versions get nothing: upgrade within the major version, which the contract keeps safe.

While plugbricks is 0.x, a minor version may still change the files it reads (the changelog says so), and only the
latest version gets fixes. The terms above apply from 1.0.

This is a best effort, with no guaranteed time.

## Where to ask

- **A question, an idea:** a [discussion](https://github.com/rudney5000/plugbricks/discussions), or an issue if there
  are none.
- **A bug:** an [issue](https://github.com/rudney5000/plugbricks/issues), with the version (`npx plugbricks --version`),
  the runtime, the operating system, the error code and the smallest `platform.json` and manifests that show it. Leave
  out the content of `.secrets/`.
- **A vulnerability:** never in public; see [`SECURITY.md`](SECURITY.md).
