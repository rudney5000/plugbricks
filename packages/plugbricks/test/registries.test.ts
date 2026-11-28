// Private registries (D51): the mirror per source registry, the router's own image, the pull Secrets of Kubernetes,
// images.onlyListedRegistries, and what doctor says. Rendered files only: the pull through a real Harbor is D51's
// "verify before code", done by hand.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import { ROUTER_IMAGE } from "../src/drivers/common.js";
import { ensureSecretsDir } from "../src/secrets.js";
import { checkImageSettings, dockerConfigJson, dockerLoggedIn, mirrored, registryOf, splitImage } from "../src/registries.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const work = join(pkg, ".test-work/registries");
const root = join(work, "demo");
const DIGEST = "sha256:" + "a".repeat(64);

function cli(args: string[]): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const code = main(args, { cwd: root, stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, out, err };
}
const platform = () => JSON.parse(readFileSync(join(root, "platform.json"), "utf8"));
const setPlatform = (change: (p: Record<string, unknown>) => void) => {
  const p = platform();
  change(p);
  writeFileSync(join(root, "platform.json"), JSON.stringify(p, null, 2) + "\n");
};
const harbor = (p: Record<string, unknown>) => {
  p.registries = { "harbor.example.com": { secret: "harbor" } };
  p.images = { mirror: { "docker.io": "harbor.example.com/dockerhub", "ghcr.io": "harbor.example.com/ghcr" } };
};
const writeCredentials = (secret = "harbor", text = "username=robot$plugbricks\npassword=p@ss=word-1\n") => {
  // .secrets/ is the person's only, or generate refuses it: created by plugbricks itself, which restricts it with
  // chmod 700, or on Windows with an ACL for the current user only (a mode given to mkdir means nothing there).
  const dir = ensureSecretsDir(root);
  expect(dir.ok).toBe(true);
  mkdirSync(join(root, ".secrets/registries"), { recursive: true });
  writeFileSync(join(root, `.secrets/registries/${secret}.env`), text);
};

describe("splitImage and mirrored", () => {
  it("reads an image as a registry reads it: docker.io by default, and library/ for an official image", () => {
    expect(splitImage("postgres:16.4-alpine")).toEqual({ registry: "docker.io", path: "library/postgres", rest: ":16.4-alpine" });
    expect(splitImage("curlimages/curl:8.11.1")).toEqual({ registry: "docker.io", path: "curlimages/curl", rest: ":8.11.1" });
    expect(splitImage(`index.docker.io/redis:8.8.4@${DIGEST}`)).toEqual({
      registry: "docker.io",
      path: "library/redis",
      rest: `:8.8.4@${DIGEST}`,
    });
    expect(splitImage("localhost:5000/shop/api:0.1.0")).toEqual({ registry: "localhost:5000", path: "shop/api", rest: ":0.1.0" });
    expect(registryOf(ROUTER_IMAGE)).toBe("ghcr.io");
  });

  it("replaces the registry by its mirror's prefix, and keeps the path, the tag and the digest", () => {
    const mirror = { "docker.io": "harbor.example.com/dockerhub/", "ghcr.io": "harbor.example.com/ghcr" };
    expect(mirrored("postgres:16.4-alpine", mirror)).toBe("harbor.example.com/dockerhub/library/postgres:16.4-alpine");
    expect(mirrored(ROUTER_IMAGE, mirror)).toBe(ROUTER_IMAGE.replace("ghcr.io", "harbor.example.com/ghcr"));
    expect(mirrored("quay.io/keycloak/keycloak:26.0.0", mirror)).toBe("quay.io/keycloak/keycloak:26.0.0");
    expect(mirrored("postgres:16.4-alpine", undefined)).toBe("postgres:16.4-alpine");
    // Many slashes at the end are trimmed at once, without the backtracking of a regular expression.
    expect(mirrored("postgres:16.4-alpine", { "docker.io": "harbor.example.com/dockerhub" + "/".repeat(100_000) })).toBe(
      "harbor.example.com/dockerhub/library/postgres:16.4-alpine",
    );
  });

  it("refuses a router.image without a digest and a mirror prefix that names no registry", () => {
    expect(checkImageSettings({ router: { image: "harbor.example.com/cosmo/router:0.372.0" } }).map((i) => i.code)).toEqual([
      "ROUTER_IMAGE_NOT_DIGEST",
    ]);
    expect(checkImageSettings({ router: { image: `harbor.example.com/cosmo/router:0.372.0@${DIGEST}` } })).toEqual([]);
    expect(checkImageSettings({ images: { mirror: { "docker.io": "dockerhub" } } }).map((i) => i.code)).toEqual(["IMAGE_MIRROR_INVALID"]);
  });

  it("writes what docker login writes, one entry per registry of the account", () => {
    const json = JSON.parse(dockerConfigJson(["b.example.com", "a.example.com"], { username: "robot$x", password: "p:w" }));
    expect(Object.keys(json.auths)).toEqual(["a.example.com", "b.example.com"]);
    expect(Buffer.from(json.auths["a.example.com"].auth, "base64").toString()).toBe("robot$x:p:w");
  });

  it("finds a docker login in config.json, an auths entry or a credential helper", () => {
    const dir = join(work, "docker-config");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ auths: { "harbor.example.com": {}, "https://index.docker.io/v1/": {} }, credHelpers: { "gcr.io": "gcloud" } }),
    );
    const env = { DOCKER_CONFIG: dir };
    expect(["harbor.example.com", "docker.io", "gcr.io", "ghcr.io"].map((h) => dockerLoggedIn(h, env))).toEqual([true, true, true, false]);
  });
});

describe("a platform behind Harbor", () => {
  beforeEach(() => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    for (const b of ["postgres", "orders-api"]) cpSync(join(pkg, "examples", b), join(root, "bricks", b), { recursive: true });
    expect(cli(["init", "--name", "demo"]).code).toBe(0);
    expect(cli(["add", "postgres"]).code).toBe(0);
    expect(cli(["add", "orders-api"]).code).toBe(0);
  });

  it("renders every image through its mirror, the router's too, on Compose and on Kubernetes", () => {
    setPlatform(harbor);
    expect(cli(["generate"]).code).toBe(0);
    const compose = readFileSync(join(root, ".generated/compose/compose.yaml"), "utf8");
    expect(compose).toContain("image: harbor.example.com/dockerhub/library/postgres:16.4-alpine");
    expect(compose).toContain("image: harbor.example.com/ghcr/rudney5000/plugbricks/orders-api:");
    expect(compose).toContain(`image: ${ROUTER_IMAGE.replace("ghcr.io", "harbor.example.com/ghcr")}`);
    expect(compose).not.toMatch(/image: (postgres|ghcr\.io)/);

    writeCredentials();
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const resources = readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8");
    expect(resources).not.toMatch(/image: (postgres|ghcr\.io)/);
    // Every pod pulls from Harbor: each gets the pull Secret.
    expect(resources.match(/imagePullSecrets:\n\s+- name: plugbricks-registry-harbor/g)).toHaveLength(3);
    const secret = readFileSync(join(root, ".secrets/k8s-secret.yaml"), "utf8");
    expect(secret).toContain("type: kubernetes.io/dockerconfigjson");
    expect(secret).toContain("name: plugbricks-registry-harbor");
    const config = JSON.parse(JSON.parse(/\.dockerconfigjson": (".*")/.exec(secret)![1]));
    expect(config.auths["harbor.example.com"]).toMatchObject({ username: "robot$plugbricks", password: "p@ss=word-1" });
  });

  it("changes nothing without the fields: no pull Secret, the images as the manifests name them", () => {
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8")).not.toContain("imagePullSecrets");
    expect(readFileSync(join(root, ".secrets/k8s-secret.yaml"), "utf8")).not.toContain("dockerconfigjson");
  });

  it("puts the pull Secret only on the pods whose images are on that registry", () => {
    setPlatform((p) => (p.registries = { "ghcr.io": { secret: "github" } }));
    writeCredentials("github");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    const resources = readFileSync(join(root, ".generated/k8s/resources.yaml"), "utf8");
    // orders-api and the router are on ghcr.io; postgres is on Docker Hub.
    expect(resources.match(/- name: plugbricks-registry-github/g)).toHaveLength(2);
  });

  it("refuses to generate for Kubernetes without the credentials, and says where to write them", () => {
    setPlatform(harbor);
    const r = cli(["generate", "--runtime", "k8s"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("REGISTRY_CREDENTIALS_MISSING");
    expect(r.err).toContain(".secrets/registries/harbor.env");
    writeCredentials("harbor", "username=robot\n");
    expect(cli(["generate", "--runtime", "k8s"]).err).toContain("REGISTRY_CREDENTIALS_MISSING");
  });

  it("exports the pull Secret with placeholders, and its values only with --with-secrets", () => {
    setPlatform(harbor);
    writeCredentials();
    expect(cli(["export", join(work, "out"), "--runtime", "k8s"]).code).toBe(0);
    const example = readFileSync(join(work, "out/secret.example.yaml"), "utf8");
    expect(example).toContain("plugbricks-registry-harbor");
    expect(example).not.toContain("robot$plugbricks");
    expect(cli(["generate", "--runtime", "k8s"]).code).toBe(0);
    expect(cli(["export", join(work, "out2"), "--runtime", "k8s", "--with-secrets"]).code).toBe(0);
    expect(readFileSync(join(work, "out2/secret.yaml"), "utf8")).toContain("robot$plugbricks");
  });

  it("uses router.image with a digest, and refuses one without", () => {
    const own = `harbor.example.com/platform/cosmo-router:0.372.0@${DIGEST}`;
    setPlatform((p) => (p.router = { port: 4000, image: own }));
    expect(cli(["generate"]).code).toBe(0);
    expect(readFileSync(join(root, ".generated/compose/compose.yaml"), "utf8")).toContain(`image: ${own}`);
    setPlatform((p) => (p.router = { port: 4000, image: "harbor.example.com/platform/cosmo-router:0.372.0" }));
    const r = cli(["generate"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("ROUTER_IMAGE_NOT_DIGEST");
  });

  it("with onlyListedRegistries, refuses an image of another registry, at add and at generate", () => {
    setPlatform((p) => {
      harbor(p);
      (p.images as Record<string, unknown>).onlyListedRegistries = true;
    });
    expect(cli(["generate"]).code).toBe(0);
    // Without its mirror, Docker Hub is not allowed.
    setPlatform((p) => {
      p.images = { mirror: { "ghcr.io": "harbor.example.com/ghcr" }, onlyListedRegistries: true };
    });
    const g = cli(["generate"]);
    expect(g.code).not.toBe(0);
    expect(g.err).toContain("IMAGE_REGISTRY_NOT_LISTED");
    expect(g.err).toContain("postgres:16.4-alpine");
    cpSync(join(pkg, "examples/redis"), join(root, "bricks/redis"), { recursive: true });
    const a = cli(["add", "redis"]);
    expect(a.code).not.toBe(0);
    expect(a.err).toContain("IMAGE_REGISTRY_NOT_LISTED");
    expect(platform().bricks.redis).toBeUndefined();
  });

  it("doctor: the docker login of Compose, the credentials of Kubernetes, the router's version", () => {
    setPlatform((p) => {
      harbor(p);
      p.router = { port: 4000, image: `harbor.example.com/platform/cosmo-router:0.371.0@${DIGEST}` };
    });
    const exec = () => ({ status: 0, stdout: "29.8.0 linux\n", stderr: "" });
    const compose = doctor(root, "compose", { exec, nodeVersion: "22.23.5", portFree: () => true, loggedIn: () => false });
    expect(compose.find((c) => c.id === "registries")).toMatchObject({ state: "problem", fix: "docker login harbor.example.com" });
    expect(compose.find((c) => c.id === "router-image")).toMatchObject({ state: "warning" });
    const logged = doctor(root, "compose", { exec, nodeVersion: "22.23.5", portFree: () => true, loggedIn: () => true });
    expect(logged.find((c) => c.id === "registries")?.state).toBe("ok");

    const k8sExec = (cmd: string, args: string[]) => ({
      status: 0,
      stdout: args.includes("get-contexts") ? "corp\n" : "",
      stderr: "",
    });
    const k8s = doctor(root, "k8s", { exec: k8sExec, nodeVersion: "22.23.5", k8s: { context: "corp" } });
    expect(k8s.find((c) => c.id === "registries")).toMatchObject({ state: "problem" });
    writeCredentials();
    expect(
      doctor(root, "k8s", { exec: k8sExec, nodeVersion: "22.23.5", k8s: { context: "corp" } }).find((c) => c.id === "registries")?.state,
    ).toBe("ok");
    expect(existsSync(join(root, ".generated"))).toBe(false);
  });
});
