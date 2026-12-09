# Known limits

What plugbricks does not do today. The reasons are in the [decisions](../decisions.md).

## Publication

- The packages are not published on npm yet.
- The images of the application examples are built for `amd64` only.
- While the version is 0.x, a minor version may change the manifest, the command line or the lock.

## Running

- The router is opened to clients by TLS on Compose and by an `HTTPRoute` to your Gateway or an `Ingress` on Kubernetes
  ([running](./running.md#clients-outside-this-machine-tls-and-an-entry-point)). The Ingress is tested through a real
  controller (k3s's Traefik); the traffic through a real Gateway controller is not tested yet (only the route that
  plugbricks applies). The `/graphql` path is exact: a client that calls `/graphql/` is not routed.
- Inside the platform, services talk in plain text.
- On Docker Compose the router has no health check: `up` can return a moment before it answers.
- On Kubernetes the cluster pulls the images: an image you build has to be imported into it or pushed to a registry.
- On Kubernetes the NetworkPolicies are on request (`kubernetes.networkPolicies`), and what goes out of a pod is restricted
  only with `kubernetes.egress`, by address ranges, not host names. DNS is let out to any address on port 53. A cluster
  whose network plugin does not enforce NetworkPolicies ignores them.
- `backup` writes to a folder of this machine, or to an S3 bucket (encrypted only), and only for the providers that say how
  (the example `postgres` and `seaweedfs`); the schedule is the machine's (cron, a timer), or on Kubernetes a CronJob that sends to the
  bucket, for the providers whose manifest has `backup.job`. Restoring is always done from a machine. The bucket is
  addressed path-style (`<endpoint>/<bucket>`), and reached directly: `network.proxy` is not used for it. RabbitMQ, Redis, NATS and Keycloak have no backup (Keycloak's realms are in the PostgreSQL that `database` backs up). A bucket's backup carries the objects' names, bytes and content types, not their metadata, tags, ACLs or versions ([D59](../decisions.md)).
- On Kubernetes a service runs restricted only when its brick declares `security`; the waits and provision tasks of its
  capabilities run as their images say.
  Replicas are fixed: there is no autoscaling. There are no metrics and no tracing.

## Bricks

- One provider per capability. No Kafka.
- Redis and SeaweedFS run as one server each, without replication or quotas ([their limits](./capabilities.md#cache)).
- NATS: core publish and subscribe only, no accounts, no JetStream.
- A change to the manifest of an installed brick needs `remove` then `add`.
- A subgraph over gRPC: no subscriptions and no nested keys (per the documentation of Cosmo, not tried here); a gRPC
  service that runs outside the platform is not supported.
- A subgraph that runs elsewhere is neither started nor supervised.

## Tokens

- Roles are asked per class of operation (queries, mutations), not per field, and the API enforces them, not the router.
- A role taken away stays in the tokens already given until they expire (300 s).
- Removing a dependency does not take back the roles it had given.

## The development loop and the export

- `dev` works on Docker Compose only.
- `export` is one way: there is no import, and its Kubernetes files have not been applied to a cluster in the tests.
