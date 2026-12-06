// Kubernetes for production (D57, stage 1): the resources of a service and whether it may run more than once come from
// its manifest, the replicas, resources, volume sizes and storage classes from platform.json (or an environment), and
// where every pod runs from kubernetes.nodeSelector and kubernetes.tolerations. Two replicas or more get a
// PodDisruptionBudget, which up deletes once the service is back to one. Docker Compose reads none of it.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { quantity } from "../src/kubernetes-settings.js";
import { validateManifest } from "../src/manifest.js";
import type { Exec, ExecResult } from "../src/runtime.js";
import { toYaml, type Yaml } from "../src/yaml.js";

/** What JSON.parse gives: a project file edited in place. */
type Json = ReturnType<typeof JSON.parse>;

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/kubernetes-settings");
const root = join(work, "demo");
const RESOURCES = ".generated/k8s/resources.yaml";

function cli(args: string[], exec?: Exec) {
  let out = "";
  let err = "";
  const code = main(args, {
    cwd: root,
    stdout: (s) => (out += s + "\n"),
    stderr: (s) => (err += s + "\n"),
    runtime: { ...(exec ? { exec } : {}), random: () => "s3cr3t" },
  });
  return { code, out, err };
}
const codes = (err: string) => [...err.matchAll(/^error (\w+)/gm)].map((m) => m[1]);
const edit = (file: string, change: (v: Json) => void) => {
  const v = JSON.parse(readFileSync(file, "utf8"));
  change(v);
  writeFileSync(file, JSON.stringify(v, null, 2) + "\n");
};
const platform = (change: (p: Json) => void) => edit(join(root, "platform.json"), change);
/** The documents of resources.yaml, by kind and name. */
const docs = () => {
  const text = readFileSync(join(root, RESOURCES), "utf8");
  return text.split(/^---$/m).map((d) => d.trim());
};
const doc = (kind: string, name: string) => docs().find((d) => d.includes(`kind: ${kind}\n`) && d.includes(`\n  name: ${name}\n`));

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  // The API keeps no state: its author says it may run more than once, and what it needs.
  edit(join(root, "bricks/orders-api/plugin.json"), (m) => {
    m.services[0].scalable = true;
    m.services[0].resources = { requests: { cpu: "100m", memory: "128Mi" }, limits: { memory: "256Mi" } };
  });
  edit(join(root, "bricks/postgres/plugin.json"), (m) => {
    m.services[0].volumes[0].size = "5Gi";
  });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
});

describe("the manifest", () => {
  const manifest = (service: Record<string, unknown>) => ({
    name: "thing",
    version: "1.0.0",
    services: [{ name: "app", image: "example/app:1.2.3", port: 80, ...service }],
  });
  const issues = (service: Record<string, unknown>) => {
    const r = validateManifest(manifest(service));
    return r.ok ? [] : r.issues.map((i) => [i.code, i.path]);
  };

  it("takes resources, scalable and a volume's size, and refuses a scalable service with a volume or a request above its limit", () => {
    expect(issues({ resources: { requests: { cpu: "0.5", memory: "1Gi" }, limits: { cpu: "1", memory: "1Gi" } }, scalable: true })).toEqual(
      [],
    );
    expect(issues({ volumes: [{ name: "data", mountPath: "/data", size: "20Gi" }] })).toEqual([]);
    expect(issues({ scalable: true, volumes: [{ name: "data", mountPath: "/data" }] })).toEqual([
      ["SCALABLE_WITH_VOLUMES", "/services/0/scalable"],
    ]);
    expect(issues({ resources: { requests: { cpu: "1500m" }, limits: { cpu: "1" } } })).toEqual([
      ["RESOURCES_REQUEST_ABOVE_LIMIT", "/services/0/resources"],
    ]);
    // Quantities as Kubernetes writes them, nothing else.
    expect(issues({ resources: { requests: { memory: "1GB" } } }).map(([code]) => code)).toEqual(["INVALID_FORMAT"]);
    expect(issues({ volumes: [{ name: "data", mountPath: "/data", size: "1.5Gi" }] }).map(([code]) => code)).toEqual(["INVALID_FORMAT"]);
  });

  it("reads quantities as Kubernetes does", () => {
    expect(quantity("500m")).toBe(0.5);
    expect(quantity("2")).toBe(2);
    expect(quantity("1Gi")).toBe(2 ** 30);
    expect(quantity("1G")).toBe(1e9);
    expect(quantity("512Mi")).toBeLessThan(quantity("1Gi"));
  });
});

describe("generate for Kubernetes", () => {
  it("renders the manifest's resources and size, and one replica without a PodDisruptionBudget by default", () => {
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const app = doc("Deployment", "orders-api-app")!;
    expect(app).toContain("  replicas: 1\n");
    expect(app).toContain(
      '          resources:\n            requests:\n              cpu: "100m"\n              memory: "128Mi"\n            limits:\n              memory: "256Mi"\n',
    );
    expect(doc("PersistentVolumeClaim", "postgres-db-data")).toContain('      storage: "5Gi"');
    expect(doc("PersistentVolumeClaim", "postgres-db-data")).not.toContain("storageClassName");
    expect(docs().some((d) => d.includes("kind: PodDisruptionBudget"))).toBe(false);
    expect(doc("Deployment", "postgres-db")).not.toContain("nodeSelector");
  });

  it("takes platform.json's replicas, resources, volumes and scheduling, with a PodDisruptionBudget from two replicas", () => {
    platform((p) => {
      p.bricks["orders-api"].kubernetes = {
        services: { app: { replicas: 3, resources: { limits: { cpu: "1", memory: "512Mi" } } } },
      };
      p.bricks.postgres.kubernetes = { services: { db: { volumes: { data: { size: "20Gi", storageClass: "fast-ssd" } } } } };
      p.kubernetes = {
        router: { replicas: 2, resources: { requests: { cpu: "200m" } } },
        nodeSelector: { pool: "apps" },
        tolerations: [{ key: "dedicated", operator: "Equal", value: "apps", effect: "NoSchedule" }],
      };
    });
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    const app = doc("Deployment", "orders-api-app")!;
    expect(app).toContain("  replicas: 3\n");
    // platform.json's limits replace the manifest's whole; the manifest's requests stay.
    expect(app).toContain(
      '            requests:\n              cpu: "100m"\n              memory: "128Mi"\n            limits:\n              cpu: "1"\n              memory: "512Mi"\n',
    );
    const claim = doc("PersistentVolumeClaim", "postgres-db-data")!;
    expect(claim).toContain("  storageClassName: fast-ssd\n");
    expect(claim).toContain('      storage: "20Gi"');
    for (const name of ["orders-api-app", "postgres-db", "router"]) {
      const d = doc("Deployment", name)!;
      expect(d, name).toContain("      nodeSelector:\n        pool: apps\n");
      expect(d, name).toContain(
        "      tolerations:\n        - key: dedicated\n          operator: Equal\n          value: apps\n          effect: NoSchedule\n",
      );
    }
    expect(doc("Deployment", "router")).toContain("  replicas: 2\n");
    expect(doc("PodDisruptionBudget", "orders-api-app")).toContain(
      "spec:\n  maxUnavailable: 1\n  selector:\n    matchLabels:\n      plugbricks/service: orders-api-app",
    );
    expect(doc("PodDisruptionBudget", "router")).toContain("plugbricks/component: router");
    expect(doc("PodDisruptionBudget", "postgres-db")).toBeUndefined();

    // Docker Compose reads none of it.
    expect(cli(["generate"]).code).toBe(0);
    const compose = readFileSync(join(root, ".generated/compose/compose.yaml"), "utf8");
    for (const word of ["replicas", "fast-ssd", "pool", "512Mi"]) expect(compose, word).not.toContain(word);
  });

  it("refuses a service or a volume the brick does not have, replicas of a service that is not scalable, a smaller volume, a request above its limit", () => {
    platform((p) => {
      p.bricks.postgres.kubernetes = {
        services: { db: { replicas: 2, volumes: { data: { size: "2Gi" }, logs: { size: "1Gi" } } }, cache: { replicas: 1 } },
      };
      p.bricks["orders-api"].kubernetes = { services: { app: { resources: { limits: { memory: "64Mi" } } } } };
    });
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(codes(r.err).sort()).toEqual(
      [
        "KUBERNETES_REPLICAS_NOT_SCALABLE",
        "KUBERNETES_UNKNOWN_SERVICE",
        "KUBERNETES_UNKNOWN_VOLUME",
        "KUBERNETES_VOLUME_TOO_SMALL",
        "RESOURCES_REQUEST_ABOVE_LIMIT",
      ].sort(),
    );
    expect(r.err).toContain('the volume "data" of "postgres/db" cannot ask for 2Gi: its brick asks for 5Gi at least');
  });

  it("an environment gives production its replicas, and development keeps one", () => {
    mkdirSync(join(root, "environments"));
    writeFileSync(
      join(root, "environments/production.json"),
      JSON.stringify({ bricks: { "orders-api": { kubernetes: { services: { app: { replicas: 4 } } } } } }),
    );
    expect(cli(["generate", "--runtime", "k8s", "--env", "production"]).code).toBe(0);
    expect(doc("Deployment", "orders-api-app")).toContain("  replicas: 4\n");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(doc("Deployment", "orders-api-app")).toContain("  replicas: 1\n");
  });
});

describe("services that run restricted (stage 3)", () => {
  it("the manifest says as which user, never root, and nothing else", () => {
    const issues = (security: unknown) => {
      const r = validateManifest({
        name: "thing",
        version: "1.0.0",
        services: [{ name: "app", image: "example/app:1.2.3", port: 80, security }],
      });
      return r.ok ? [] : r.issues.map((i) => i.path);
    };
    expect(issues({ user: 1000 })).toEqual([]);
    expect(issues({ user: 1000, group: 0, readOnlyRootFilesystem: true })).toEqual([]);
    expect(issues({ user: 0 })).toEqual(["/services/0/security/user"]);
    expect(issues({ readOnlyRootFilesystem: true }).length).toBeGreaterThan(0);
    expect(issues({ user: 1000, privileged: true }).length).toBeGreaterThan(0);
  });

  it("renders the router's restrictions as the brick's user, an empty /tmp with a read-only root, and its volumes to its group", () => {
    edit(join(root, "bricks/orders-api/plugin.json"), (m) => {
      m.services[0].security = { user: 1000, readOnlyRootFilesystem: true };
    });
    edit(join(root, "bricks/postgres/plugin.json"), (m) => {
      m.services[0].security = { user: 70, group: 71 };
    });
    // The manifests changed: installed again.
    expect(cli(["remove", "orders-api"]).code).toBe(0);
    expect(cli(["remove", "postgres"]).code).toBe(0);
    expect(cli(["add", "postgres"]).code).toBe(0);
    expect(cli(["add", "orders-api"]).code).toBe(0);
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    const app = doc("Deployment", "orders-api-app")!;
    expect(app).toContain(
      toYaml({
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          readOnlyRootFilesystem: true,
          allowPrivilegeEscalation: false,
          capabilities: { drop: ["ALL"] },
          seccompProfile: { type: "RuntimeDefault" },
        },
      })
        .trim()
        .replace(/^/gm, "          "),
    );
    expect(app).toContain("            - name: plugbricks-tmp\n              mountPath: /tmp\n");
    expect(app).toContain("        - name: plugbricks-tmp\n          emptyDir: {}\n");
    // No volume: no fsGroup.
    expect(app).not.toContain("fsGroup");
    const db = doc("Deployment", "postgres-db")!;
    expect(db).toContain("      securityContext:\n        fsGroup: 71\n        fsGroupChangePolicy: OnRootMismatch\n");
    expect(db).toContain("            runAsUser: 70\n            runAsGroup: 71\n");
    expect(db).not.toContain("readOnlyRootFilesystem");
    expect(db).not.toContain("plugbricks-tmp");
    // The init containers (the API's wait and provision, in the database's image) are not the API's to restrict.
    const init = app.slice(app.indexOf("initContainers:"), app.indexOf("      containers:"));
    expect(init).not.toContain("securityContext");
    // Docker Compose reads none of it.
    expect(cli(["generate"]).code).toBe(0);
    // Only the router runs as a user of its own there, as before.
    const compose = readFileSync(join(root, ".generated/compose/compose.yaml"), "utf8");
    expect(compose.match(/^ {4}user: /gm)).toEqual(["    user: "]);
    expect(compose.match(/^ {4}cap_drop:/gm)).toEqual(["    cap_drop:"]);
  });
});

describe("NetworkPolicies (stage 2)", () => {
  const platformLabels = { "app.kubernetes.io/managed-by": "plugbricks", "app.kubernetes.io/part-of": "demo" };
  const brick = (name: string) => ({ podSelector: { matchLabels: { ...platformLabels, "plugbricks/brick": name } } });
  const router = { podSelector: { matchLabels: { ...platformLabels, "plugbricks/component": "router" } } };
  const policy = (name: string, owner: Record<string, string>, ingress: Yaml[]) =>
    toYaml({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name, namespace: "demo", labels: { ...platformLabels, ...owner, "plugbricks/service": name } },
      spec: { podSelector: { matchLabels: { "plugbricks/service": name } }, policyTypes: ["Ingress"], ingress },
    }).trim();

  it("none unless asked for", () => {
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(docs().some((d) => d.includes("kind: NetworkPolicy"))).toBe(false);
  });

  it("one per pod: a provider takes in its brick and its consumers, a subgraph the router too, the router everyone on its port", () => {
    platform((p) => (p.kubernetes = { networkPolicies: true }));
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    expect(doc("NetworkPolicy", "postgres-db")).toBe(
      policy("postgres-db", { "plugbricks/brick": "postgres" }, [{ from: [brick("postgres"), brick("orders-api")] }]),
    );
    expect(doc("NetworkPolicy", "orders-api-app")).toBe(
      policy("orders-api-app", { "plugbricks/brick": "orders-api" }, [{ from: [brick("orders-api"), router] }]),
    );
    expect(doc("NetworkPolicy", "router")).toBe(
      policy("router", { "plugbricks/component": "router" }, [{ ports: [{ protocol: "TCP", port: 3002 }] }]),
    );
    // Docker Compose reads none of it.
    expect(cli(["generate"]).code).toBe(0);
    expect(readFileSync(join(root, ".generated/compose/compose.yaml"), "utf8")).not.toContain("NetworkPolicy");
  });

  it("the identity provider takes in its consumers and the router, which reads its keys", () => {
    cpSync(join(pkg, "examples", "keycloak"), join(root, "bricks", "keycloak"), { recursive: true });
    expect(cli(["add", "keycloak"]).code).toBe(0);
    platform((p) => (p.kubernetes = { networkPolicies: true }));
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    // The API requires oidc too: it reads the provider's keys itself.
    expect(doc("NetworkPolicy", "keycloak-app")).toBe(
      policy("keycloak-app", { "plugbricks/brick": "keycloak" }, [{ from: [brick("keycloak"), brick("orders-api"), router] }]),
    );
  });
});

describe("what goes out of the pods (stage 4)", () => {
  const platformLabels = { "app.kubernetes.io/managed-by": "plugbricks", "app.kubernetes.io/part-of": "demo" };
  const brick = (name: string) => ({ podSelector: { matchLabels: { ...platformLabels, "plugbricks/brick": name } } });
  const service = (name: string) => ({ podSelector: { matchLabels: { ...platformLabels, "plugbricks/service": name } } });
  const router = { podSelector: { matchLabels: { ...platformLabels, "plugbricks/component": "router" } } };
  const dns = {
    ports: [
      { protocol: "UDP", port: 53 },
      { protocol: "TCP", port: 53 },
    ],
  };
  const toRouter = { to: [router], ports: [{ protocol: "TCP", port: 3002 }] };
  const range = (cidr: string, ports?: number[]) => ({
    to: [{ ipBlock: { cidr } }],
    ...(ports ? { ports: ports.map((port) => ({ protocol: "TCP", port })) } : {}),
  });
  const spec = (name: string) => {
    const d = doc("NetworkPolicy", name)!;
    return d.slice(d.indexOf("spec:"));
  };
  const egressOf = (name: string, egress: Yaml[]) => {
    expect(spec(name)).toContain(
      toYaml({ policyTypes: ["Ingress", "Egress"] })
        .trim()
        .replace(/^/gm, "  "),
    );
    expect(spec(name)).toContain(
      toYaml({ egress })
        .trim()
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n"),
    );
  };

  it("left alone without kubernetes.egress", () => {
    platform((p) => (p.kubernetes = { networkPolicies: true }));
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(spec("postgres-db")).not.toContain("Egress");
    expect(spec("router")).not.toContain("egress");
  });

  it("DNS, what the plan connects a pod to, then every pod's ranges and its brick's own", () => {
    platform((p) => {
      p.kubernetes = { networkPolicies: true, egress: { to: [{ cidr: "10.20.0.0/16", ports: [3128] }] } };
      p.bricks["orders-api"].kubernetes = { egress: [{ cidr: "192.0.2.10/32" }] };
    });
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    // The API: its brick, its database, the router, the proxy's range and its own server.
    egressOf("orders-api-app", [
      dns,
      { to: [brick("orders-api"), service("postgres-db")] },
      toRouter,
      range("10.20.0.0/16", [3128]),
      range("192.0.2.10/32"),
    ]);
    // The database requires nothing: its brick, the router, and every pod's range only.
    egressOf("postgres-db", [dns, { to: [brick("postgres")] }, toRouter, range("10.20.0.0/16", [3128])]);
    // The router: its subgraphs, never itself.
    egressOf("router", [dns, { to: [service("orders-api-app")] }, range("10.20.0.0/16", [3128])]);
  });

  it("the router reads the identity provider's keys", () => {
    cpSync(join(pkg, "examples", "keycloak"), join(root, "bricks", "keycloak"), { recursive: true });
    expect(cli(["add", "keycloak"]).code).toBe(0);
    platform((p) => (p.kubernetes = { networkPolicies: true, egress: {} }));
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    egressOf("router", [dns, { to: [service("keycloak-app"), service("orders-api-app")] }]);
    expect(spec("orders-api-app")).toContain("plugbricks/service: keycloak-app");
  });

  it("refuses it without the policies, and a range that is not one", () => {
    platform((p) => (p.kubernetes = { egress: { to: [{ cidr: "10.20.0.0/33" }] } }));
    platform((p) => (p.bricks.postgres.kubernetes = { egress: [{ cidr: "db.example.test" }, { cidr: "2001:db8::/32" }] }));
    expect(codes(cli(["generate", "--runtime", "k8s"]).err)).toEqual([
      "KUBERNETES_EGRESS_WITHOUT_POLICIES",
      "KUBERNETES_EGRESS_CIDR_INVALID",
      "KUBERNETES_EGRESS_CIDR_INVALID",
    ]);
  });

  it("doctor warns when something must go outside and no range lets it out", () => {
    const kubectl: Exec = (cmd, args) =>
      ({ status: 0, stdout: args.includes("get-contexts") ? "corp\n" : args.includes("can-i") ? "yes\n" : "", stderr: "" }) as ExecResult;
    const check = () => {
      const r = cli(["doctor", "--runtime", "k8s", "--context", "corp"], kubectl);
      return r.out.split("\n").find((l) => l.includes("the pods")) ?? "";
    };
    platform((p) => (p.kubernetes = { networkPolicies: true, egress: {} }));
    expect(check()).toContain("the pods reach DNS, what the plan connects them to, and nothing else");
    platform((p) => (p.network = { proxy: { https: "http://proxy.corp.test:3128" } }));
    expect(check()).toContain("every pod (the proxy, D63)");
    platform((p) => (p.kubernetes.egress = { to: [{ cidr: "10.20.0.0/16" }] }));
    expect(check()).toContain("and 1 address range(s) of platform.json");
  });
});

describe("up on Kubernetes", () => {
  const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" }) as ExecResult;
  const fake =
    (calls: string[]): Exec =>
    (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return args.includes("get-contexts") ? ok("corp\n") : ok();
    };
  const budgets = (calls: string[]) => calls.filter((c) => c.includes("delete poddisruptionbudget"));
  const policies = (calls: string[]) => calls.filter((c) => c.includes("delete networkpolicy"));

  it("deletes the PodDisruptionBudgets of the services back to one replica and the NetworkPolicies once off, and only those", () => {
    platform((p) => {
      p.bricks["orders-api"].kubernetes = { services: { app: { replicas: 2 } } };
      p.kubernetes = { router: { replicas: 2 }, networkPolicies: true };
    });
    const calls: string[] = [];
    expect(cli(["up", "--runtime", "k8s", "--context", "corp"], fake(calls)).code).toBe(0);
    expect(policies(calls)).toEqual([
      "kubectl --context corp --namespace demo delete networkpolicy --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo,plugbricks/service,plugbricks/service notin (orders-api-app,postgres-db,router) --ignore-not-found",
    ]);
    expect(budgets(calls)).toEqual([
      "kubectl --context corp --namespace demo delete poddisruptionbudget --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo,plugbricks/service,plugbricks/service notin (orders-api-app,router) --ignore-not-found",
    ]);
    platform((p) => {
      delete p.bricks["orders-api"].kubernetes;
      delete p.kubernetes;
    });
    const again: string[] = [];
    expect(cli(["up", "--runtime", "k8s", "--context", "corp"], fake(again)).code).toBe(0);
    expect(policies(again)).toEqual([
      "kubectl --context corp --namespace demo delete networkpolicy --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo,plugbricks/service --ignore-not-found",
    ]);
    expect(budgets(again)).toEqual([
      "kubectl --context corp --namespace demo delete poddisruptionbudget --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo,plugbricks/service --ignore-not-found",
    ]);
  });
});
