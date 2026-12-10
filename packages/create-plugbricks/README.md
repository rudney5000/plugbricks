# create-plugbricks

Creates a [plugbricks](https://github.com/rudney5000/plugbricks) project: a federated GraphQL platform, assembled from
bricks, that runs on Docker Compose or Kubernetes from one `platform.json`.

```bash
npm create plugbricks@next my-shop                     # an empty project, with the ready-made bricks in bricks/
npm create plugbricks@next my-shop -- --starter demo   # the example shop: PostgreSQL, two subgraphs and a web page
cd my-shop
npm install
npx plugbricks up      # the router answers at http://127.0.0.1:4000/graphql
```

You need Node 22.12 or newer, and Docker with Compose v2. The new folder has a `README.md` that explains each of its
files.

Next: [Getting started](https://github.com/rudney5000/plugbricks/blob/main/docs/guide/getting-started.md).

## License

Apache License 2.0.
