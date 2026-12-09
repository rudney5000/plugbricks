import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LiveStatus } from "../src/live.js";
import { schemaIssues, statusRuntimeSchema } from "../src/schemas.js";
import { until } from "./helpers/graphql.js";
import { checkDataIsolation, readData, sql, writeData, type DataExec } from "./helpers/data.js";
import { checkBucketBackup, checkIsolation, readStores, writeStores, type Exec } from "./helpers/stores.js";
import {
  buildExampleApis,
  buildQueueConsumer,
  cli,
  containersOf,
  pkg,
  project,
  ready,
  removeProjectsAfterAll,
  routerPort,
  why,
} from "./helpers/compose-e2e.js";

// Runs the Compose driver against the real Docker, second part (status --runtime, the queue, cache and object-storage
// capabilities). See e2e-compose-core.test.ts for why the Docker tests are in three files.

removeProjectsAfterAll();

// ---------- status --runtime against the running stack ----------
// What `status --runtime` reports is the runtime's own health state (D10): this checks it against a real
// stack, then stops one service and starts it again. Its own project and port (14104).

describe("status --runtime against a running platform", () => {
  const name = "pbtest-status";
  const port = 14104;

  /** status --runtime compose --json: the exit code and the parsed report (printed for the record). */
  function liveStatus(work: string, label: string): { code: number; report: LiveStatus; text: string } {
    const json = cli(work, ["status", "--runtime", "compose", "--json"]);
    const text = cli(work, ["status", "--runtime", "compose"]);
    console.log(`${label}: exit ${json.code}\n${text.out}${text.err ? `\n${text.err}` : ""}`);
    expect(json.err, label).not.toMatch(/RUNTIME_UNAVAILABLE/);
    const report = JSON.parse(json.out) as LiveStatus;
    expect(schemaIssues(statusRuntimeSchema.validate, report), label).toEqual([]);
    expect(text.code, label).toBe(json.code);
    return { code: json.code, report, text: `${json.out}\n${text.out}` };
  }
  const service = (r: LiveStatus, n: string) => r.bricks.flatMap((b) => b.services).find((s) => s.name === n)!;

  it.skipIf(!ready)(
    `reports every enabled service healthy, then a stopped service with exit code 3, then healthy again${why}`,
    async () => {
      buildExampleApis();
      const work = project(name, []);
      for (const brick of ["orders-api", "shipping-api"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "postgres"],
        ["add", "orders-api"],
        ["add", "shipping-api"],
      ])
        expect(cli(work, args).code).toBe(0);
      routerPort(work, port);
      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      // 1. Healthy: every service healthy; the router runs (it has no health check in Compose), on 127.0.0.1.
      const healthy = liveStatus(work, "status --runtime, all up");
      expect(healthy.code).toBe(0);
      expect(healthy.report.state).toBe("healthy");
      for (const n of ["orders-api-app", "postgres-db", "shipping-api-app"]) expect(service(healthy.report, n).state, n).toBe("healthy");
      expect(healthy.report.router).toMatchObject({ state: "unknown", address: `127.0.0.1:${port}`, deployed: true });
      expect(healthy.report.router!.digest).toMatch(/^sha256:[a-f0-9]{64}$/);

      // Nothing of the secrets file, and no environment variable, ever reaches the output.
      const secrets = readFileSync(join(work, ".secrets/secrets.env"), "utf8")
        .split("\n")
        .filter((l) => /^PB_\w+=/.test(l))
        .map((l) => l.split("=")[1]);
      expect(secrets.length).toBeGreaterThan(0);
      for (const value of secrets) expect(healthy.text).not.toContain(value);
      for (const forbidden of ["DATABASE_URL", "PB_", "postgres://"]) expect(healthy.text).not.toContain(forbidden);

      // 2. Stop one subgraph: exit 3, stopped with its exit code, and visible under the router too.
      const stop = spawnSync("docker", ["compose", "--project-name", name, "stop", "shipping-api-app"], { encoding: "utf8" });
      expect(stop.status, stop.stderr).toBe(0);
      const stopped = liveStatus(work, "status --runtime, shipping-api-app stopped");
      expect(stopped.code).toBe(3);
      expect(stopped.report.state).toBe("degraded");
      expect(service(stopped.report, "shipping-api-app")).toMatchObject({ state: "stopped", deployed: true, enabled: true });
      expect(service(stopped.report, "shipping-api-app").reason).toMatch(/^exited with code \d+$/);
      expect(stopped.report.router!.subgraphs.find((g) => g.name === "shipping-api-app")!.state).toBe("stopped");
      expect(service(stopped.report, "orders-api-app").state).toBe("healthy");

      // 3. Start it again: healthy once its own health check passes.
      const start = spawnSync("docker", ["compose", "--project-name", name, "start", "shipping-api-app"], { encoding: "utf8" });
      expect(start.status, start.stderr).toBe(0);
      await until(
        "shipping-api-app healthy again",
        async () =>
          service(JSON.parse(cli(work, ["status", "--runtime", "compose", "--json"]).out), "shipping-api-app").state === "healthy",
        120_000,
      );
      const back = liveStatus(work, "status --runtime, shipping-api-app started again");
      expect(back.code).toBe(0);
      expect(service(back.report, "shipping-api-app").state).toBe("healthy");
    },
    900_000,
  );
});

// ---------- the queue capability, on a real Docker engine ----------
// One RabbitMQ brick provides `queue`; two consumer bricks share the same broker, each with its own
// AMQP_URL and QUEUE_NAME. The broker is never published, and the password is never printed.

describe("the queue capability with RabbitMQ", () => {
  const name = "pbtest-queue";

  it.skipIf(!ready)(
    `one broker serves two consumers, each with its own AMQP_URL and QUEUE_NAME${why}`,
    () => {
      const work = project(name, ["queue-a", "queue-b"]);
      cpSync(join(pkg, "examples/rabbitmq"), join(work, "rabbitmq"), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "rabbitmq"],
        ["add", "queue-a"],
        ["add", "queue-b"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);
      const running = containersOf(name, "--filter", "status=running", "--format", "{{.Names}}").trim().split("\n").sort();
      expect(running).toEqual([`${name}-queue-a-app-1`, `${name}-queue-b-app-1`, `${name}-rabbitmq-broker-1`]);

      // Each consumer got its own vhost and user in AMQP_URL, and its own queue name. The shell prints
      // only "ok": AMQP_URL holds the generated password, so it is never printed (D6, D11, D12).
      const env = (service: string, queue: string) =>
        spawnSync(
          "docker",
          [
            "compose",
            "--project-name",
            name,
            "exec",
            "-T",
            service,
            "sh",
            "-c",
            `case "$AMQP_URL" in amqp://${queue}:*) ;; *) echo "AMQP_URL does not use the ${queue} user"; exit 1;; esac;` +
              `case "$AMQP_URL" in */${queue}) ;; *) echo "AMQP_URL does not use the ${queue} vhost"; exit 1;; esac;` +
              `[ "$QUEUE_NAME" = "${queue}" ] && echo ok`,
          ],
          { encoding: "utf8" },
        );
      for (const [service, queue] of [
        ["queue-a-app", "queue-a"],
        ["queue-b-app", "queue-b"],
      ] as const) {
        const r = env(service, queue);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout.trim()).toBe("ok");
      }

      // The provision task created one vhost, one user and its permissions per consumer.
      const rabbit = (...args: string[]) =>
        spawnSync("docker", ["compose", "--project-name", name, "exec", "-T", "rabbitmq-broker", ...args], { encoding: "utf8" });
      const vhosts = rabbit("rabbitmqctl", "list_vhosts", "name");
      expect(vhosts.status, vhosts.stderr).toBe(0);
      expect(vhosts.stdout).toContain("queue-a");
      expect(vhosts.stdout).toContain("queue-b");
      const users = rabbit("rabbitmqctl", "list_users");
      expect(users.status, users.stderr).toBe(0);
      expect(users.stdout).toContain("queue-a");
      expect(users.stdout).toContain("queue-b");
      const permissions = rabbit("rabbitmqctl", "list_permissions", "-p", "queue-a");
      expect(permissions.status, permissions.stderr).toBe(0);
      expect(permissions.stdout).toContain("queue-a");

      // The broker answers and listens on AMQP; the management port is inside the platform network only.
      const ping = rabbit("rabbitmq-diagnostics", "-q", "ping");
      expect(ping.status, ping.stderr).toBe(0);
      const listeners = rabbit("rabbitmq-diagnostics", "-q", "listeners");
      expect(listeners.status, listeners.stderr).toBe(0);
      expect(listeners.stdout).toContain("5672");
      expect(containersOf(name, "--format", "{{.Ports}}")).not.toContain("->");

      // The generated file references the secret variables, never their values (the admin's and each consumer's).
      const compose = readFileSync(join(work, ".generated/compose/compose.yaml"), "utf8");
      const secrets = readFileSync(join(work, ".secrets/secrets.env"), "utf8")
        .split("\n")
        .filter((l) => /^PB_\w+=/.test(l))
        .map((l) => l.split("=")[1]);
      expect(secrets).toHaveLength(3);
      for (const secret of secrets) expect(compose).not.toContain(secret);

      // down keeps the broker's data volume (retention: retain).
      expect(cli(work, ["down"]).code).toBe(0);
      const vols = spawnSync("docker", ["volume", "ls", "--quiet", "--filter", `name=${name}_`], { encoding: "utf8" });
      expect(vols.stdout.trim().split("\n")).toEqual([`${name}_rabbitmq-broker-data`]);
    },
    300_000,
  );
});

// ---------- the queue capability, with a real consumer ----------
// `examples/queue-consumer` declares its queue, publishes one message and consumes it; its /health is
// 200 only after that round-trip, with the consumer's own vhost and user.

describe("the queue capability with a real consumer", () => {
  const name = "pbtest-queue-flow";

  it.skipIf(!ready)(
    `publishes and consumes a message through the broker${why}`,
    () => {
      buildQueueConsumer();
      const work = project(name, []);
      for (const brick of ["rabbitmq", "queue-consumer"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "rabbitmq"],
        ["add", "queue-consumer"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      // The healthcheck of the brick is this endpoint: `up` only returns once it answers 200, i.e. once a
      // message went through the broker and came back.
      const health = spawnSync(
        "docker",
        ["compose", "--project-name", name, "exec", "-T", "queue-consumer-app", "wget", "-qO-", "http://localhost:4000/health"],
        { encoding: "utf8" },
      );
      expect(health.status, health.stderr).toBe(0);
      expect(JSON.parse(health.stdout)).toMatchObject({ ok: true, connected: true, delivered: true, queue: "queue-consumer" });

      // Its own user and vhost (the shell prints only "ok": the URL holds the generated password).
      const env = spawnSync(
        "docker",
        [
          "compose",
          "--project-name",
          name,
          "exec",
          "-T",
          "queue-consumer-app",
          "sh",
          "-c",
          'case "$AMQP_URL" in amqp://queue-consumer:*) ;; *) echo "wrong user"; exit 1;; esac;' +
            'case "$AMQP_URL" in */queue-consumer) ;; *) echo "wrong vhost"; exit 1;; esac; echo ok',
        ],
        { encoding: "utf8" },
      );
      expect(env.status, env.stderr).toBe(0);
      expect(env.stdout.trim()).toBe("ok");

      // The queue exists on the broker, in the consumer's vhost.
      const queues = spawnSync(
        "docker",
        ["compose", "--project-name", name, "exec", "-T", "rabbitmq-broker", "rabbitmqctl", "list_queues", "-p", "queue-consumer", "name"],
        { encoding: "utf8" },
      );
      expect(queues.status, queues.stderr).toBe(0);
      expect(queues.stdout).toContain("queue-consumer");

      expect(cli(work, ["down"]).code).toBe(0);
    },
    300_000,
  );
});

// ---------- the queue capability with NATS ----------
// Core NATS: a NATS_URL and a SUBJECT for the consumer, and a real publish/subscribe through a pinned
// nats-box client (no application to maintain for the test).

describe("the queue capability with NATS", () => {
  const name = "pbtest-nats";

  it.skipIf(!ready)(
    `publishes and receives a message through the broker${why}`,
    () => {
      const work = project(name, ["queue-a"]);
      cpSync(join(pkg, "examples/nats"), join(work, "nats"), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "nats"],
        ["add", "queue-a"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);

      const up = cli(work, ["up"]);
      expect(up.code, `${up.out}\n${up.err}`).toBe(0);

      // The consumer got the broker URL and its subject (no secret is involved in NATS core).
      const env = spawnSync(
        "docker",
        [
          "compose",
          "--project-name",
          name,
          "exec",
          "-T",
          "queue-a-app",
          "sh",
          "-c",
          '[ "$NATS_URL" = "nats://nats-broker:4222" ] && [ "$SUBJECT" = "queue-a" ] && echo ok',
        ],
        { encoding: "utf8" },
      );
      expect(env.status, env.stderr).toBe(0);
      expect(env.stdout.trim()).toBe("ok");

      // A pinned nats-box subscribes, another publishes; the subscriber's log shows the message.
      const network = `${name}_default`;
      const subscriber = `${name}-sub`;
      spawnSync("docker", ["rm", "-f", subscriber], { encoding: "utf8" });
      const sub = spawnSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          subscriber,
          "--network",
          network,
          "natsio/nats-box:0.19.2",
          "nats",
          "--server",
          "nats://nats-broker:4222",
          "sub",
          "hello",
          "--count",
          "1",
        ],
        { encoding: "utf8" },
      );
      expect(sub.status, sub.stderr).toBe(0);
      try {
        spawnSync("sleep", ["2"]);
        const pub = spawnSync(
          "docker",
          [
            "run",
            "--rm",
            "--network",
            network,
            "natsio/nats-box:0.19.2",
            "nats",
            "--server",
            "nats://nats-broker:4222",
            "pub",
            "hello",
            "world",
          ],
          { encoding: "utf8" },
        );
        expect(pub.status, pub.stderr).toBe(0);
        const waited = spawnSync("docker", ["wait", subscriber], { encoding: "utf8" });
        expect(waited.status, waited.stderr).toBe(0);
        expect(waited.stdout.trim()).toBe("0");
        const logs = spawnSync("docker", ["logs", subscriber], { encoding: "utf8" });
        expect(logs.status, logs.stderr).toBe(0);
        expect(`${logs.stdout}${logs.stderr}`).toContain("Received on");
        expect(`${logs.stdout}${logs.stderr}`).toContain("world");
      } finally {
        spawnSync("docker", ["rm", "-f", subscriber], { encoding: "utf8" });
      }

      // Nothing is published on the host.
      expect(containersOf(name, "--format", "{{.Ports}}")).not.toContain("->");

      expect(cli(work, ["down"]).code).toBe(0);
    },
    300_000,
  );
});

// Redis and SeaweedFS (D41): each consumer its own user, key prefix, bucket and key, which survive a second up, a
// restart of a server alone and a change of every secret.
describe("the cache and object-storage capabilities (D41)", () => {
  const name = "pbtest-stores";

  it.skipIf(!ready)(
    `gives each consumer its own keys and bucket, and keeps its data when the secrets change${why}`,
    () => {
      const work = project(name, ["store-a", "store-b"]);
      for (const brick of ["redis", "seaweedfs"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "redis"],
        ["add", "seaweedfs"],
        ["add", "store-a"],
        ["add", "store-b"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      const up = () => {
        const r = cli(work, ["up"]);
        expect(r.code, `${r.out}\n${r.err}`).toBe(0);
      };
      const compose = (...args: string[]) =>
        spawnSync("docker", ["compose", "--project-name", name, ...args], { encoding: "utf8", cwd: work });
      const exec: Exec = (consumer, service, script) => {
        const r = compose("exec", "-T", `${consumer}-${service}`, "sh", "-c", script);
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };

      up();
      writeStores(exec);
      readStores(exec);
      checkIsolation(exec, "seaweedfs-s3");
      expect(containersOf(name, "--format", "{{.Ports}}")).not.toContain("->");

      // A second up runs the provision tasks again.
      up();
      readStores(exec);

      // A backup of the buckets and a restore (D59, stage 6).
      checkBucketBackup(exec, {
        backup: () => {
          const saved = cli(work, ["backup"]);
          expect(saved.code, `${saved.out}\n${saved.err}`).toBe(0);
          return join(work, /Backup in (.+)$/m.exec(saved.out)![1]);
        },
        restore: (folder) => {
          const restored = cli(work, ["restore", "store-a", folder]);
          expect(restored.code, `${restored.out}\n${restored.err}`).toBe(0);
        },
      });
      readStores(exec);

      // The users are written on Redis's volume: they are there after a restart of the server alone, without any
      // provision task running again.
      const restart = compose("restart", "redis-server");
      expect(restart.status, restart.stderr).toBe(0);
      for (const c of ["store-a", "store-b"] as const) {
        exec(
          c,
          "cli",
          'i=0; until redis-cli -u "$REDIS_URL" --no-auth-warning -e ping >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 30 ] || exit 1; sleep 1; done',
        );
      }
      readStores(exec);

      // A rotation while it runs (D54): the administrators' and a consumer's, each applied by a restart; the same data.
      for (const secret of ["redis/admin_password", "seaweedfs/admin_secret_key", "seaweedfs/store-a/consumer_secret_key"]) {
        const r = cli(work, ["secrets", "rotate", secret]);
        expect(r.code, `${secret}: ${r.out}\n${r.err}`).toBe(0);
      }
      readStores(exec);

      // Every secret generated again, the administrators' included: the same data, the old key refused.
      const secrets = join(work, ".secrets/secrets.env");
      const value = (key: string) => new RegExp(`^${key}=(.+)$`, "m").exec(readFileSync(secrets, "utf8"))![1];
      const oldKey = `${value("PB_SEAWEEDFS__STORE_A__CONSUMER_ACCESS_KEY")}:${value("PB_SEAWEEDFS__STORE_A__CONSUMER_SECRET_KEY")}`;
      expect(cli(work, ["down"]).code).toBe(0);
      writeFileSync(secrets, readFileSync(secrets, "utf8").replace(/^PB_.*\n/gm, ""), { mode: 0o600 });
      up();
      readStores(exec);
      expect(
        exec(
          "store-a",
          "curl",
          `curl -sS -o /dev/null -w '%{http_code}' --aws-sigv4 aws:amz:us-east-1:s3 --user '${oldKey}' ` +
            `-H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' "$AWS_ENDPOINT_URL_S3/store-a/hello.txt"`,
        ),
      ).toBe("403");

      expect(cli(work, ["down"]).code).toBe(0);
    },
    600_000,
  );
});

// MariaDB and Mailpit (D69): the "mysql" capability gives each consumer its own database and a user that reaches only it, kept across
// a second up, a restart of the server alone, a rotation of the administrator's password and a backup; the "mail" capability keeps what
// a service sends in an inbox that is read on the web port, and nothing else is published.
describe("the mysql and mail capabilities (D69)", () => {
  const name = "pbtest-mailsql";

  it.skipIf(!ready)(
    `gives each consumer its own database, keeps it, and receives the mail a service sends${why}`,
    async () => {
      const work = project(name, ["data-a", "data-b"]);
      for (const brick of ["mariadb", "mailpit"]) cpSync(join(pkg, "examples", brick), join(work, brick), { recursive: true });
      for (const args of [
        ["init", "--name", name],
        ["add", "mariadb"],
        ["add", "mailpit"],
        ["add", "data-a"],
        ["add", "data-b"],
      ])
        expect(cli(work, args).code, args.join(" ")).toBe(0);
      // Its own port: 8080, which add gives a web brick first, may be in use on a machine that runs other things.
      const platform = JSON.parse(readFileSync(join(work, "platform.json"), "utf8"));
      platform.bricks.mailpit.webPort = 14150;
      writeFileSync(join(work, "platform.json"), JSON.stringify(platform, null, 2) + "\n");
      const up = () => {
        const r = cli(work, ["up"]);
        expect(r.code, `${r.out}\n${r.err}`).toBe(0);
      };
      const compose = (...args: string[]) =>
        spawnSync("docker", ["compose", "--project-name", name, ...args], { encoding: "utf8", cwd: work });
      const exec: DataExec = (consumer, service, script) => {
        const r = compose("exec", "-T", `${consumer}-${service}`, "sh", "-c", script);
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };

      up();
      writeData(exec);
      readData(exec);
      checkDataIsolation(exec, "mariadb-db");

      // The mail: a service sends with the variables it was given, and the inbox answers on the web port, on this machine only.
      const webPort = 14150 as number;
      expect(exec("data-a", "curl", 'echo "$SMTP_HOST:$SMTP_PORT $SMTP_URL"')).toBe("mailpit-server:1025 smtp://mailpit-server:1025");
      exec(
        "data-a",
        "curl",
        'printf "From: a@example.test\\r\\nTo: b@example.test\\r\\nSubject: hello from data-a\\r\\n\\r\\nthe body\\r\\n" > /tmp/mail.txt; ' +
          'curl -sS --url "$SMTP_URL" --mail-from a@example.test --mail-rcpt b@example.test -T /tmp/mail.txt && echo sent',
      );
      await until("the message in the inbox", async () => {
        const r = await fetch(`http://127.0.0.1:${webPort}/api/v1/messages`).catch(() => undefined);
        return !!r && ((await r.json()) as { total: number }).total === 1;
      });
      const inbox = (await (await fetch(`http://127.0.0.1:${webPort}/api/v1/messages`)).json()) as { messages: { Subject: string }[] };
      expect(inbox.messages[0].Subject).toBe("hello from data-a");
      // Nothing is published on the host but the inbox's page, on the loopback address (the image's other ports are only declared).
      const mappings = [...containersOf(name, "--format", "{{.Ports}}").matchAll(/(\S+)->(\S+?)(?:,|$|\s)/gm)].map(
        (m) => `${m[1]}->${m[2]}`,
      );
      expect(mappings).toEqual([`127.0.0.1:${webPort}->8025/tcp`]);

      // A second up runs the provision tasks again; a restart of the server alone keeps the users, which live in its volume.
      up();
      readData(exec);
      const restart = compose("restart", "mariadb-db");
      expect(restart.status, restart.stderr).toBe(0);
      for (const c of ["data-a", "data-b"] as const) {
        exec(
          c,
          "cli",
          `i=0; until ${sql("SELECT 1", { keepStatus: true })} >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || exit 1; sleep 1; done`,
        );
      }
      readData(exec);

      // A rotation while it runs (D54): the administrator's password, changed in the server, and a consumer's.
      for (const secret of ["mariadb/root_password", "mariadb/data-a/consumer_password"]) {
        const r = cli(work, ["secrets", "rotate", secret]);
        expect(r.code, `${secret}: ${r.out}\n${r.err}`).toBe(0);
      }
      readData(exec);
      checkDataIsolation(exec, "mariadb-db");

      // A backup, a change after it, and the restore: the data of the backup is back, and only data-a's.
      const saved = cli(work, ["backup"]);
      expect(saved.code, `${saved.out}\n${saved.err}`).toBe(0);
      const folder = join(work, /Backup in (.+)$/m.exec(saved.out)![1]);
      expect(readFileSync(join(folder, "data-a.mysql.backup"), "utf8")).toContain("CREATE DATABASE");
      exec("data-a", "cli", sql('INSERT INTO greeting VALUES ("after the backup")'));
      const restored = cli(work, ["restore", "data-a", folder]);
      expect(restored.code, `${restored.out}\n${restored.err}`).toBe(0);
      expect(exec("data-a", "cli", sql("SELECT v FROM greeting")), "the later row is gone").toBe("hello from data-a");
      readData(exec);

      expect(cli(work, ["down"]).code).toBe(0);
    },
    600_000,
  );
});

// "plugbricks create" (D28): what it writes builds and runs as it is. An API, a Python API (D38), a Go API (D39) and a web
// brick are created, their images built from the project folder with the command create prints, and the platform answers
// through the router. Then "plugbricks dev" (D37) gives the Python API a new field.
