import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BACKUP_RUNNER_IMAGE, ROUTER_IMAGE } from "../src/drivers/common.js";
import { GATEWAY_API } from "../src/router-access.js";
import { EXTERNAL_SECRETS_API } from "../src/drivers/k8s.js";

// tools.json pins the external tools of the Kubernetes end-to-end tests. Nothing is downloaded here: this checks
// that the file is complete and coherent, so a later install step can trust it.
const file = JSON.parse(readFileSync(new URL("../../../tools.json", import.meta.url), "utf8"));
const tools = file.tools;
const images = file.images;

interface PlatformEntry {
  version: string;
  available?: boolean;
  reason?: string;
  url?: string;
  sha256?: string;
  binary: string;
}
const PLATFORMS = ["linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64", "windows-amd64", "windows-arm64"];
const names = Object.keys(tools);

describe("tools.json", () => {
  it("pins k3d, kubectl, the kubectl of the oldest Kubernetes tested (D64), age (backups, D59) and sops (D54); Score is no longer used (decision D5)", () => {
    expect([...names].sort()).toEqual(["age", "k3d", "kubectl", "kubectl-oldest", "sops"]);
  });

  it.each(names)("%s: one entry per OS and architecture, each with version and sha256 (or an explicit reason)", (name) => {
    const t = tools[name];
    expect(t.version).toMatch(/^v?\d+\.\d+\.\d+$/);
    expect(t.checksums).toMatch(/^https:\/\//);
    expect(Object.keys(t.platforms).sort()).toEqual([...PLATFORMS].sort());
    for (const [platform, p] of Object.entries<PlatformEntry>(t.platforms)) {
      expect(p.version, `${name} ${platform}`).toBe(t.version);
      if (p.available === false) {
        expect(p.reason, `${name} ${platform}`).toMatch(/\S/);
        expect(p.sha256).toBeUndefined();
        continue;
      }
      expect(p.sha256, `${name} ${platform}`).toMatch(/^[a-f0-9]{64}$/);
      expect(p.url, `${name} ${platform}`).toMatch(/^https:\/\//);
      expect(p.url, `${name} ${platform} url names the version`).toContain(t.version);
      const [os, arch] = platform.split("-");
      // sops names its Windows assets by architecture only (sops-v3.13.3.amd64.exe), and separates the parts with dots.
      expect(p.url, `${name} ${platform} url names the platform`).toMatch(new RegExp(`(${os}[._/-])?${arch}`));
      expect(p.binary.endsWith(".exe"), `${name} ${platform} binary`).toBe(os === "windows");
    }
  });

  it("sops: the linux-amd64 hash is the one of the binary downloaded and run on 2026-12-09", () => {
    expect(tools["sops"].platforms["linux-amd64"].sha256).toBe("e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b");
  });

  it("no two entries share a sha256", () => {
    const all = names.flatMap((n) =>
      Object.values<PlatformEntry>(tools[n].platforms)
        .map((p) => p.sha256)
        .filter(Boolean),
    );
    expect(new Set(all).size).toBe(all.length);
  });

  it("linux-amd64 hashes match the binaries downloaded and verified on 2026-11-17", () => {
    expect(tools["k3d"].platforms["linux-amd64"].sha256).toBe("06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0");
    expect(tools["kubectl"].platforms["linux-amd64"].sha256).toBe("c04487523e7aa7d1493f7808174c899db93d7a9cf57531420cd76b9bd415f8f4");
    // age: the digest GitHub gives for the release asset, read on 2026-12-06.
    expect(tools["age"].platforms["linux-amd64"].sha256).toBe("cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10");
  });

  it("k3s image: pinned by digest, reference spells tag and digest, Kubernetes minor within one of kubectl", () => {
    const k3s = images.k3s;
    expect(k3s.repository).toBe("rancher/k3s");
    expect(k3s.tag).toMatch(/^v\d+\.\d+\.\d+-k3s\d+$/);
    expect(k3s.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(k3s.reference).toBe(`${k3s.repository}:${k3s.tag}@${k3s.digest}`);
    const minor = (v: string) => Number(/^v\d+\.(\d+)\./.exec(v)![1]);
    // kubectl supports a server one minor version older or newer than itself.
    expect(Math.abs(minor(k3s.tag) - minor(tools["kubectl"].version))).toBeLessThanOrEqual(1);
  });

  it("k3s-oldest (D64, stage 2): the oldest of the three minors upstream maintains, pinned by digest, with a kubectl of its minor", () => {
    const old = images["k3s-oldest"];
    expect(old.reference).toBe(`${old.repository}:${old.tag}@${old.digest}`);
    expect(old.repository).toBe("rancher/k3s");
    const minor = (v: string) => Number(/^v\d+\.(\d+)\./.exec(v)![1]);
    expect(minor(images.k3s.tag) - minor(old.tag)).toBe(2);
    expect(minor(tools["kubectl-oldest"].version)).toBe(minor(old.tag));
    expect(old.digest).toBe("sha256:3bbeca94f0c61095d6426f42985d54f0d287bdacb24234041df12533a2ce133e");
    // The .sha256 file dl.k8s.io publishes beside the binary, read on 2026-12-08.
    expect(tools["kubectl-oldest"].platforms["linux-amd64"].sha256).toBe(
      "eeddea383a302f9a633a292af1d886054c7cf152fb407f827f12bfe286dc46d6",
    );
  });

  it("k3s digest is the one the registry returned on 2026-11-17", () => {
    expect(images.k3s.digest).toBe("sha256:21ea6e0fac4e3930c2ce8aa40ddd41a8b18cb3e9a0222c030dc005e7e88c4332");
  });

  it("router image: pinned by digest, the reference spells repository, tag and digest, and it is the one the drivers render", () => {
    const router = images.router;
    expect(router.repository).toBe("ghcr.io/wundergraph/cosmo/router");
    expect(router.tag).toMatch(/^\d+\.\d+\.\d+$/);
    expect(router.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(router.reference).toBe(`${router.repository}:${router.tag}@${router.digest}`);
    expect(router.reference).toBe(ROUTER_IMAGE);
  });

  it("router digest is the multi-architecture index the registry returned on 2026-11-17", () => {
    expect(images.router.digest).toBe("sha256:bfe6d89a89ab70975bc874dc234600fe5a6ba6d9498485465a31be4c5b9d0205");
  });

  it("backup runner (D59, stage 5): node pinned by digest, the version of the create templates, and the one the drivers render", () => {
    const node = images["backup-runner"];
    expect(node.reference).toBe(`${node.repository}:${node.tag}@${node.digest}`);
    expect(node.reference).toBe(BACKUP_RUNNER_IMAGE);
    expect(readFileSync(new URL("../templates/api/service/Dockerfile.tmpl", import.meta.url), "utf8")).toContain(`FROM node:${node.tag}`);
  });

  it("registry (D62): the CNCF registry bricks are pushed to and pulled from in e2e-compose-core, pinned by digest", () => {
    const r = images.registry;
    expect(r.reference).toBe(`${r.repository}:${r.tag}@${r.digest}`);
    expect(r.tag).toMatch(/^3\.\d+\.\d+$/);
    expect(r.digest).toBe("sha256:29172d09b5bc18e830ee72cb587f969766f6305b479daacab52575e1bbc27469");
  });

  it("External Secrets Operator (D54): a release manifest pinned by sha256, its image by digest, a version that serves the API rendered", () => {
    const m = file.manifests["external-secrets"];
    expect(m.url).toBe(`https://github.com/external-secrets/external-secrets/releases/download/${m.version}/external-secrets.yaml`);
    expect(m.sha256).toBe("34cf25e951da2aeefe465e6767036272a1db1f713b9be6a1b7bc811ae9a739c2");
    const image = images["external-secrets"];
    expect(image.tag).toBe(m.version);
    expect(m.image).toBe(`${image.repository}:${image.tag}`);
    expect(image.digest).toBe("sha256:6888f243e5f8f7592c6d7fae2a5547c9e33531441b47b53807b9093b25a00e31");
    expect(image.reference).toBe(`${image.repository}:${image.tag}@${image.digest}`);
    // external-secrets.io/v1 is served from 0.16 on; plugbricks says 0.17 or later.
    expect(EXTERNAL_SECRETS_API).toBe("external-secrets.io/v1");
    const [major, minor] = m.version.slice(1).split(".").map(Number);
    expect(major > 0 || minor >= 17).toBe(true);
  });

  it("Gateway API (D56): its standard CRDs pinned by sha256, a release that serves the HTTPRoute API rendered", () => {
    const m = file.manifests["gateway-api"];
    expect(m.url).toBe(`https://github.com/kubernetes-sigs/gateway-api/releases/download/${m.version}/standard-install.yaml`);
    expect(m.sha256).toBe("4e2602c4cbe1afbc394d86f4ac6522e1a5263b01133bba1e40a6d1a549e753a1");
    expect(m.image).toBeUndefined();
    expect(GATEWAY_API).toBe("gateway.networking.k8s.io/v1");
  });
});
