// The router in front of clients (D56, stage 1): on Docker Compose router.tls makes the router serve HTTPS with a
// certificate of the project and router.address publishes it beyond this machine (never without TLS); on Kubernetes
// router.gateway renders an HTTPRoute to the company's Gateway, for /graphql only; router.allowedOrigins adds origins on
// both. Each runtime refuses the other's fields. With a fake kubectl: the real cluster runs in CI, the real router in
// e2e-compose-network.
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import { checkRouterAccess, readRouterTls } from "../src/router-access.js";
import type { Exec, ExecResult } from "../src/runtime.js";
import { ensureSecretsDir } from "../src/secrets.js";
import { toYaml } from "../src/yaml.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/router-access");
const root = join(work, "demo");
const k8s = ["--runtime", "k8s", "--context", "corp"];
const ROUTE = ".generated/k8s/route.yaml";
const COMPOSE = ".generated/compose/compose.yaml";
const TLS = { certificate: ".secrets/tls/router.crt", key: ".secrets/tls/router.key" };
const GATEWAY = { name: "edge", namespace: "infra", sectionName: "https", hostname: "api.example.test" };
const INGRESS = {
  hostname: "api.example.test",
  className: "nginx",
  tlsSecret: "api-tls",
  annotations: { "cert-manager.io/cluster-issuer": "letsencrypt" },
};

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
const setRouter = (router: Record<string, unknown>) => {
  const p = JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
  p.router = { ...p.router, ...router };
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const environment = (name: string, overlay: Record<string, unknown>) => {
  mkdirSync(join(root, "environments"), { recursive: true });
  writeFileSync(join(root, "environments", `${name}.json`), JSON.stringify(overlay, null, 2) + "\n");
};
const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" }) as ExecResult;
const fail = (stderr: string): ExecResult => ({ status: 1, stdout: "", stderr }) as ExecResult;

interface Cluster {
  /** The cluster has no Gateway API: the kind and the resource are unknown. */
  noGatewayApi?: boolean;
  /** The account may not touch HTTPRoutes, as one bound to the "edit" role. */
  noRouteRights?: boolean;
  /** doctor: what the HTTPRoute's parents say, "status\tmessage" per line; undefined: not applied yet. */
  parents?: string;
  /** doctor: the cluster's IngressClasses, "name\tis-default-class" per line; undefined: they may not be listed. */
  ingressClasses?: string;
}

function fakeKubectl(calls: string[], c: Cluster = {}): Exec {
  return (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const has = (...words: string[]) => words.every((w) => args.includes(w));
    if (has("get-contexts")) return ok("corp\n");
    if (has("can-i")) return ok("yes\n");
    if (has("api-versions")) return ok(`apps/v1\nv1\n${c.noGatewayApi ? "" : "gateway.networking.k8s.io/v1\n"}`);
    if (has("apply", "--filename", ROUTE) && c.noGatewayApi)
      return fail(
        `error: resource mapping not found for name: "router" namespace: "demo" from "${ROUTE}": no matches for kind "HTTPRoute" in version "gateway.networking.k8s.io/v1"\nensure CRDs are installed first`,
      );
    if (has("delete", "httproutes.gateway.networking.k8s.io") && c.noRouteRights)
      return fail(
        'Error from server (Forbidden): httproutes.gateway.networking.k8s.io is forbidden: User "system:serviceaccount:demo:limited" cannot list resource "httproutes" in API group "gateway.networking.k8s.io" in the namespace "demo"',
      );
    if (has("delete", "httproutes.gateway.networking.k8s.io") && c.noGatewayApi)
      return fail('error: the server doesn\'t have a resource type "httproutes"');
    if (has("get", "ingressclasses.networking.k8s.io"))
      return c.ingressClasses === undefined
        ? fail(
            'Error from server (Forbidden): ingressclasses.networking.k8s.io is forbidden: User "limited" cannot list resource "ingressclasses"',
          )
        : ok(c.ingressClasses);
    if (has("get", "httproutes.gateway.networking.k8s.io"))
      return c.parents === undefined
        ? fail('Error from server (NotFound): httproutes.gateway.networking.k8s.io "router" not found')
        : ok(c.parents);
    return ok();
  };
}

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
  expect(cli(["init", "--name", "demo"]).code).toBe(0);
  expect(cli(["add", "postgres"]).code).toBe(0);
  expect(cli(["add", "orders-api"]).code).toBe(0);
  // Restricted as plugbricks does it: chmod 700, or on Windows a DACL for this user only.
  expect(ensureSecretsDir(root).ok).toBe(true);
  mkdirSync(join(root, ".secrets/tls"), { mode: 0o700 });
  for (const f of ["router.crt", "router.key", "other.key"])
    cpSync(join(pkg, "test/fixtures/router-tls", f), join(root, ".secrets/tls", f));
  chmodSync(join(root, TLS.key), 0o600);
});

describe("the fields of router access", () => {
  it("refuses an address that is not one, an address beyond this machine without TLS, and paths that leave the project", () => {
    const issues = (router: Record<string, unknown>) => checkRouterAccess({ router }).map((i) => [i.code, i.path]);
    expect(issues({ address: "localhost" })).toEqual([["ROUTER_ADDRESS_INVALID", "platform.json#/router/address"]]);
    expect(issues({ address: "0.0.0.0" })).toEqual([["ROUTER_ADDRESS_WITHOUT_TLS", "platform.json#/router/address"]]);
    expect(issues({ address: "127.0.0.2" })).toEqual([]);
    expect(issues({ address: "0.0.0.0", tls: TLS })).toEqual([]);
    expect(issues({ tls: { certificate: "/etc/ssl/router.crt", key: "../router.key" } })).toEqual([
      ["ROUTER_TLS_PATH_INVALID", "platform.json#/router/tls/certificate"],
      ["ROUTER_TLS_PATH_INVALID", "platform.json#/router/tls/key"],
    ]);
  });

  it("refuses a Gateway, a host name and origins that Kubernetes or a browser would not take", () => {
    const issues = (router: Record<string, unknown>) => checkRouterAccess({ router }).map((i) => i.path);
    expect(issues({ gateway: GATEWAY })).toEqual([]);
    expect(issues({ gateway: { name: "Edge", hostname: "*.example.test" } })).toEqual([
      "platform.json#/router/gateway/name",
      "platform.json#/router/gateway/hostname",
    ]);
    expect(issues({ gateway: { name: "edge", hostname: "localhost" } })).toEqual(["platform.json#/router/gateway/hostname"]);
    expect(issues({ allowedOrigins: ["https://app.example.test", "http://127.0.0.1:3000"] })).toEqual([]);
    expect(issues({ allowedOrigins: ["http://app.example.test", "https://app.example.test/", "app.example.test"] })).toEqual([
      "platform.json#/router/allowedOrigins/0",
      "platform.json#/router/allowedOrigins/1",
      "platform.json#/router/allowedOrigins/2",
    ]);
  });

  it("refuses an Ingress with names Kubernetes would not take, and an Ingress next to a Gateway", () => {
    const issues = (router: Record<string, unknown>) => checkRouterAccess({ router }).map((i) => [i.code, i.path]);
    expect(issues({ ingress: INGRESS })).toEqual([]);
    expect(issues({ ingress: { hostname: "api.example.test" } })).toEqual([]);
    expect(issues({ ingress: { hostname: "*.example.test", className: "Nginx", tlsSecret: "api_tls" } })).toEqual([
      ["ROUTER_INGRESS_INVALID", "platform.json#/router/ingress/hostname"],
      ["ROUTER_INGRESS_INVALID", "platform.json#/router/ingress/className"],
      ["ROUTER_INGRESS_INVALID", "platform.json#/router/ingress/tlsSecret"],
    ]);
    expect(issues({ gateway: GATEWAY, ingress: INGRESS })).toEqual([["ROUTER_GATEWAY_AND_INGRESS", "platform.json#/router/ingress"]]);
  });

  it("reads the certificate and its key, and refuses a key that is not the certificate's, a missing file, a key in the certificate", () => {
    // Windows has no uid: its files read as root's, which only Linux refuses.
    const os = process.platform === "win32" ? "win32" : "linux";
    const tls = readRouterTls(root, TLS, os);
    const st = statSync(join(root, TLS.key));
    if (os === "linux") expect(tls).toMatchObject({ ...TLS, user: `${st.uid}:${st.gid}` });
    expect(tls.notAfter.startsWith("2126-")).toBe(true);
    expect(readRouterTls(root, TLS, "darwin").user).toBeUndefined();
    const code = (settings: { certificate: string; key: string }) => {
      try {
        readRouterTls(root, settings, os);
        return "accepted";
      } catch (e) {
        return (e as { issues: { code: string }[] }).issues[0].code;
      }
    };
    expect(code({ ...TLS, key: ".secrets/tls/other.key" })).toBe("ROUTER_TLS_KEY_MISMATCH");
    expect(code({ ...TLS, key: ".secrets/tls/none.key" })).toBe("ROUTER_TLS_FILE_MISSING");
    expect(code({ ...TLS, certificate: TLS.key })).toBe("ROUTER_TLS_INVALID");
    expect(code({ ...TLS, key: TLS.certificate })).toBe("ROUTER_TLS_INVALID");
  });
});

describe("Docker Compose", () => {
  it("serves HTTPS with the project's certificate and key, mounted in place and read as their owner", () => {
    setRouter({ tls: TLS });
    const r = cli(["generate"]);
    expect(r.code, r.err).toBe(0);
    const yaml = readFileSync(join(root, COMPOSE), "utf8");
    const st = statSync(join(root, TLS.key));
    const user = process.platform === "linux" ? `${st.uid}:${st.gid}` : "65532:65532";
    expect(yaml).toContain(`    user: "${user}"\n`);
    expect(yaml).toContain('      TLS_SERVER_ENABLED: "true"\n');
    expect(yaml).toContain("      TLS_SERVER_CERT_FILE: /config/tls/certificate.pem\n");
    expect(yaml).toContain("      TLS_SERVER_KEY_FILE: /config/tls/key.pem\n");
    expect(yaml).toContain(`        source: "../../.secrets/tls/router.key"\n        target: /config/tls/key.pem\n`);
    expect(yaml).toMatch(/plugbricks\.router-tls-sha256: "[0-9a-f]{64}"/);
    // Still on this machine only: the address is the default one.
    expect(yaml).toContain(`        host_ip: "127.0.0.1"\n`);
    // The key is never copied into .generated/.
    const generated = readFileSync(join(root, COMPOSE), "utf8") + readFileSync(join(root, ".generated/compose/router-config.json"), "utf8");
    expect(generated).not.toContain("PRIVATE KEY");
    // The pages of a web brick would call the router in https.
    expect(cli(["status"]).out).toContain("Router: port 4000 (Compose: https on 127.0.0.1; Kubernetes: ClusterIP service)");
  });

  it("publishes it on another address only with TLS, and takes more origins", () => {
    setRouter({ address: "0.0.0.0" });
    const refused = cli(["generate"]);
    expect(refused.code).not.toBe(0);
    expect(codes(refused.err)).toEqual(["ROUTER_ADDRESS_WITHOUT_TLS"]);
    setRouter({ address: "0.0.0.0", tls: TLS, allowedOrigins: ["https://app.example.test"] });
    expect(cli(["generate"]).code).toBe(0);
    const yaml = readFileSync(join(root, COMPOSE), "utf8");
    expect(yaml).toContain(`        host_ip: "0.0.0.0"\n`);
    expect(yaml).toContain('      CORS_ALLOW_ORIGINS: "http://127.0.0.1:4000,https://app.example.test"\n');
  });

  it("refuses router.gateway, which only Kubernetes knows, and an export that would carry the key", () => {
    setRouter({ gateway: GATEWAY });
    const r = cli(["generate"]);
    expect(codes(r.err)).toEqual(["ROUTER_GATEWAY_KUBERNETES_ONLY"]);
    setRouter({ gateway: undefined, ingress: INGRESS });
    const i = cli(["generate"]);
    expect(codes(i.err)).toEqual(["ROUTER_GATEWAY_KUBERNETES_ONLY"]);
    expect(i.err).toContain("router.ingress: Kubernetes only");
    setRouter({ ingress: undefined, tls: TLS });
    const e = cli(["export", join(work, "out")]);
    expect(codes(e.err)).toEqual(["EXPORT_ROUTER_TLS"]);
    expect(existsSync(join(work, "out"))).toBe(false);
  });

  it("doctor reads the certificate: its expiry, its key, and a key other users may read", () => {
    setRouter({ tls: TLS });
    const check = (now: Date) => doctor(root, "compose", { exec: () => ok(), now: () => now }).find((c) => c.id === "router-access")!;
    expect(check(new Date("2027-01-01"))).toMatchObject({ state: "ok" });
    expect(check(new Date("2127-01-01"))).toMatchObject({ state: "problem" });
    expect(check(new Date("2126-10-20")).state).toBe("warning");
    if (process.platform !== "win32") {
      chmodSync(join(root, TLS.key), 0o644);
      expect(check(new Date("2027-01-01"))).toMatchObject({ state: "warning", fix: `restrict it to its owner: chmod 600 ${TLS.key}` });
    }
    setRouter({ tls: { ...TLS, key: ".secrets/tls/other.key" } });
    expect(check(new Date("2027-01-01")).detail).toContain("is not the private key of the certificate");
  });
});

describe("Kubernetes", () => {
  it("renders an HTTPRoute to the Gateway for the host name, /graphql only, and accepts that origin", () => {
    setRouter({ gateway: GATEWAY });
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(root, ROUTE), "utf8")).toContain(
      toYaml({
        apiVersion: "gateway.networking.k8s.io/v1",
        kind: "HTTPRoute",
        metadata: {
          name: "router",
          namespace: "demo",
          labels: { "app.kubernetes.io/managed-by": "plugbricks", "app.kubernetes.io/part-of": "demo", "plugbricks/component": "router" },
        },
        spec: {
          parentRefs: [{ name: "edge", namespace: "infra", sectionName: "https" }],
          hostnames: ["api.example.test"],
          rules: [{ matches: [{ path: { type: "Exact", value: "/graphql" } }], backendRefs: [{ name: "router", port: 4000 }] }],
        },
      }),
    );
    expect(readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8")).toContain(
      '              value: "http://127.0.0.1:4000,https://api.example.test"\n',
    );
    expect(cli(["status"]).out).toContain("Kubernetes: https://api.example.test/graphql through the Gateway infra/edge");
  });

  it("refuses router.tls and router.address, which only Compose knows, and an environment gives each runtime its own", () => {
    setRouter({ tls: TLS });
    expect(codes(cli(["generate", "--runtime", "k8s"]).err)).toEqual(["ROUTER_COMPOSE_ONLY"]);
    setRouter({ tls: undefined });
    environment("production", { router: { gateway: GATEWAY } });
    environment("laptop", { router: { tls: TLS } });
    expect(cli(["generate", "--runtime", "k8s", "--env", "production"]).code).toBe(0);
    expect(existsSync(join(root, ROUTE))).toBe(true);
    expect(cli(["generate", "--env", "laptop"]).code).toBe(0);
    // Without the environment, nothing of either.
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(existsSync(join(root, ROUTE))).toBe(false);
  });

  it("up applies the HTTPRoute after the router, and deletes it once router.gateway is gone; down deletes it", () => {
    setRouter({ gateway: GATEWAY });
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls));
    expect(r.code, r.err).toBe(0);
    const apply = calls.indexOf(`kubectl --context corp apply --filename ${ROUTE}`);
    expect(apply).toBeGreaterThan(calls.indexOf("kubectl --context corp apply --filename .generated/k8s/resources.yaml"));
    expect(calls.some((c) => c.includes("delete httproutes"))).toBe(false);

    setRouter({ gateway: undefined });
    const again: string[] = [];
    expect(cli(["up", ...k8s], fakeKubectl(again)).code).toBe(0);
    const remove =
      "kubectl --context corp --namespace demo delete httproutes.gateway.networking.k8s.io --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo,plugbricks/component=router --ignore-not-found";
    expect(again).toContain(remove);
    const down: string[] = [];
    expect(cli(["down", ...k8s], fakeKubectl(down)).code).toBe(0);
    expect(down).toContain(remove);
  });

  it("a cluster without the Gateway API: up says so with router.gateway, and up and down go on without it", () => {
    setRouter({ gateway: GATEWAY });
    const r = cli(["up", ...k8s], fakeKubectl([], { noGatewayApi: true }));
    expect(codes(r.err)).toEqual(["K8S_GATEWAY_API_NOT_INSTALLED"]);
    setRouter({ gateway: undefined });
    expect(cli(["up", ...k8s], fakeKubectl([], { noGatewayApi: true })).code).toBe(0);
    expect(cli(["down", ...k8s], fakeKubectl([], { noGatewayApi: true })).code).toBe(0);
  });

  it('an account that may not touch HTTPRoutes (the "edit" role) runs up and down of a platform without router.gateway', () => {
    expect(cli(["up", ...k8s], fakeKubectl([], { noRouteRights: true })).code).toBe(0);
    expect(cli(["down", ...k8s], fakeKubectl([], { noRouteRights: true })).code).toBe(0);
  });

  it("doctor: the Gateway API, the route accepted or not by the Gateway, and the rights on HTTPRoutes", () => {
    setRouter({ gateway: GATEWAY });
    const check = (c: Cluster, calls: string[] = []) =>
      doctor(root, "k8s", { exec: fakeKubectl(calls, c), k8s: { context: "corp" } }).find((x) => x.id === "router-access")!;
    expect(check({ noGatewayApi: true })).toMatchObject({ state: "problem" });
    expect(check({}).detail).toContain("up attaches the router to infra/edge, for api.example.test");
    expect(check({ parents: "True\t\n" })).toMatchObject({
      state: "ok",
      detail: "infra/edge accepts the router: clients call https://api.example.test/graphql",
    });
    const refused = check({ parents: "False\tnamespace demo is not allowed by the listener\n" });
    expect(refused.state).toBe("problem");
    expect(refused.detail).toContain("namespace demo is not allowed by the listener");
    expect(check({ parents: "" }).state).toBe("warning");
    const calls: string[] = [];
    check({}, calls);
    for (const verb of ["get", "create", "patch", "delete"])
      expect(calls).toContain(`kubectl --context corp auth can-i ${verb} httproutes.gateway.networking.k8s.io --namespace demo`);
  });

  it("an export holds the HTTPRoute and says how clients reach the router", () => {
    setRouter({ gateway: GATEWAY });
    const r = cli(["export", join(work, "out"), "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(work, "out/route.yaml"))).toBe(true);
    const readme = readFileSync(join(work, "out/README.md"), "utf8");
    expect(readme).toContain("kubectl apply -f route.yaml");
    expect(readme).toContain("Clients call `https://api.example.test/graphql`");
  });
});

describe("Kubernetes, with an Ingress (D56, stage 2)", () => {
  const RESOURCES = ".generated/k8s/resources.yaml";

  it("renders an Ingress for the host name, /graphql only, with the class, the certificate and the annotations", () => {
    setRouter({ ingress: INGRESS });
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    const resources = readFileSync(join(root, RESOURCES), "utf8");
    expect(resources).toContain(
      toYaml({
        apiVersion: "networking.k8s.io/v1",
        kind: "Ingress",
        metadata: {
          name: "router",
          namespace: "demo",
          labels: { "app.kubernetes.io/managed-by": "plugbricks", "app.kubernetes.io/part-of": "demo", "plugbricks/component": "router" },
          annotations: { "cert-manager.io/cluster-issuer": "letsencrypt" },
        },
        spec: {
          ingressClassName: "nginx",
          tls: [{ hosts: ["api.example.test"], secretName: "api-tls" }],
          rules: [
            {
              host: "api.example.test",
              http: { paths: [{ path: "/graphql", pathType: "Exact", backend: { service: { name: "router", port: { number: 4000 } } } }] },
            },
          ],
        },
      }),
    );
    expect(resources).toContain('              value: "http://127.0.0.1:4000,https://api.example.test"\n');
    expect(existsSync(join(root, ROUTE))).toBe(false);
    expect(cli(["status"]).out).toContain("Kubernetes: https://api.example.test/graphql through an Ingress (class nginx)");
  });

  it("with the host name only: the cluster's default class and the controller's certificate", () => {
    setRouter({ ingress: { hostname: "api.example.test" } });
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const resources = readFileSync(join(root, RESOURCES), "utf8");
    const ingress = resources.slice(resources.indexOf("kind: Ingress"));
    expect(ingress).not.toContain("ingressClassName");
    expect(ingress).not.toContain("tls:");
    expect(ingress.slice(0, ingress.indexOf("spec:"))).not.toContain("annotations");
    expect(cli(["status"]).out).toContain("Kubernetes: https://api.example.test/graphql through an Ingress)");
  });

  it("refuses an Ingress next to a Gateway", () => {
    setRouter({ gateway: GATEWAY, ingress: INGRESS });
    expect(codes(cli(["generate", "--runtime", "k8s"]).err)).toEqual(["ROUTER_GATEWAY_AND_INGRESS"]);
  });

  it("up applies it with the other resources, and deletes it once router.ingress is gone; down deletes it", () => {
    const remove =
      "kubectl --context corp --namespace demo delete ingress --selector app.kubernetes.io/managed-by=plugbricks,app.kubernetes.io/part-of=demo,plugbricks/component=router --ignore-not-found";
    setRouter({ ingress: INGRESS });
    const calls: string[] = [];
    const r = cli(["up", ...k8s], fakeKubectl(calls));
    expect(r.code, r.err).toBe(0);
    expect(calls).not.toContain(remove);

    setRouter({ ingress: undefined });
    const again: string[] = [];
    expect(cli(["up", ...k8s], fakeKubectl(again)).code).toBe(0);
    expect(again).toContain(remove);
    const down: string[] = [];
    expect(cli(["down", ...k8s], fakeKubectl(down)).code).toBe(0);
    expect(down.some((c) => c.includes("delete deployment,service,configmap,poddisruptionbudget,networkpolicy,ingress,cronjob "))).toBe(
      true,
    );
  });

  it("doctor: the IngressClass named or the cluster's default, and the rights on Ingresses", () => {
    const check = (c: Cluster, calls: string[] = []) =>
      doctor(root, "k8s", { exec: fakeKubectl(calls, c), k8s: { context: "corp" } }).find((x) => x.id === "router-access")!;
    setRouter({ ingress: INGRESS });
    expect(check({ ingressClasses: "nginx\t\ntraefik\ttrue\n" })).toMatchObject({
      state: "ok",
      detail: 'the cluster has the IngressClass "nginx": clients call https://api.example.test/graphql',
    });
    const missing = check({ ingressClasses: "traefik\ttrue\n" });
    expect(missing.state).toBe("problem");
    expect(missing.detail).toContain('no IngressClass "nginx" (it has traefik)');
    expect(check({}).state).toBe("warning");
    setRouter({ ingress: { hostname: "api.example.test" } });
    expect(check({ ingressClasses: "traefik\ttrue\n" }).detail).toContain('default IngressClass "traefik"');
    expect(check({ ingressClasses: "nginx\t\n" }).state).toBe("problem");
    const calls: string[] = [];
    check({ ingressClasses: "" }, calls);
    for (const verb of ["get", "create", "patch", "delete"])
      expect(calls).toContain(`kubectl --context corp auth can-i ${verb} ingresses.networking.k8s.io --namespace demo`);
  });

  it("an export says how clients reach the router", () => {
    setRouter({ ingress: INGRESS });
    const r = cli(["export", join(work, "out"), "--runtime", "k8s"]);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(work, "out/route.yaml"))).toBe(false);
    const readme = readFileSync(join(work, "out/README.md"), "utf8");
    expect(readme).toContain("Clients call `https://api.example.test/graphql`: `resources.yaml` holds an Ingress for it");
    expect(readme).toContain("the IngressClass `nginx`, with the certificate of the Secret `api-tls`");
  });
});
