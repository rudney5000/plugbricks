# plugbricks

Assemble a federated GraphQL platform from bricks, and run it on Docker Compose or Kubernetes from one `platform.json`.

A **brick** is an API, a database, a message queue, an identity provider… described by a manifest (`plugin.json`).
plugbricks checks that the bricks fit together, wires them (connection strings, credentials, tokens), composes the
GraphQL schemas of the APIs, and starts them behind one [Cosmo](https://cosmo-docs.wundergraph.com/) router.

## Use it

You need Node 22.12 or newer, and Docker with Compose v2.

```bash
npm create plugbricks@next my-shop -- --starter demo   # the example shop; without --starter, an empty project
cd my-shop
npm install
npx plugbricks up      # the router answers at http://127.0.0.1:4000/graphql
npx plugbricks down
```

`npx plugbricks --help` lists the commands: `add`, `remove`, `create`, `up`, `down`, `status`, `doctor`, `export`,
`import`, `admin`, and more.

This package is the command line and a small programmatic API (manifest validation, composition, planning). Your code
never imports it: a brick is a container image and a manifest.

## Documentation

- [Getting started](https://github.com/rudney5000/plugbricks/blob/main/docs/guide/getting-started.md)
- [The guide](https://github.com/rudney5000/plugbricks/tree/main/docs/guide)
- [Changelog](https://github.com/rudney5000/plugbricks/blob/main/CHANGELOG.md)

## Status

0.x: until 1.0, a minor version may still change the files plugbricks reads; the changelog says so.

## Support and security

[SUPPORT.md](https://github.com/rudney5000/plugbricks/blob/main/SUPPORT.md) ·
[SECURITY.md](https://github.com/rudney5000/plugbricks/blob/main/SECURITY.md) (report a vulnerability privately).

## License

Apache License 2.0.
