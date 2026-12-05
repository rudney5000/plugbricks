// Kubernetes for production (D57, stage 1). What the brick's author knows goes in its manifest: the resources of each
// service, whether a service may run more than once (`scalable`, only without volumes), the size of each volume. What
// the platform's operator knows goes in platform.json, usually in an environment (D53): per brick, the replicas and
// resources of a service and the size and storage class of its volumes (bricks.<name>.kubernetes), the router's replicas
// and resources, and where every pod runs (kubernetes.nodeSelector, kubernetes.tolerations). Two replicas or more get a
// PodDisruptionBudget. Docker Compose reads none of it.
import { issue, type Issue } from "./issues.js";
import type { BrickManifest, Plan } from "./plan.js";
import { PlugbricksError } from "./platform.js";

export interface Amounts {
  cpu?: string;
  memory?: string;
}

export interface Resources {
  requests?: Amounts;
  limits?: Amounts;
}

export interface VolumeSettings {
  size?: string;
  storageClass?: string;
}

export interface ServiceSettings {
  replicas?: number;
  resources?: Resources;
  volumes?: Record<string, VolumeSettings>;
}

export interface BrickKubernetesSettings {
  services?: Record<string, ServiceSettings>;
}

/** How a service runs when its brick says it can run restricted (D57, stage 3). */
export interface Security {
  user: number;
  group?: number;
  readOnlyRootFilesystem?: boolean;
}

export interface Toleration {
  key?: string;
  operator?: "Equal" | "Exists";
  value?: string;
  effect?: "NoSchedule" | "PreferNoSchedule" | "NoExecute";
  tolerationSeconds?: number;
}

/** Where every pod of the platform runs (D57). */
export interface PlanScheduling {
  nodeSelector?: Record<string, string>;
  tolerations?: Toleration[];
}

/** What a volume claim asks for when neither the manifest nor platform.json says. */
export const DEFAULT_VOLUME_SIZE = "1Gi";

const SUFFIX: Record<string, number> = {
  "": 1,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
};

/** A quantity of the schema's forms, as a number: cores for cpu (500m is 0.5), bytes for memory and sizes. */
export function quantity(value: string): number {
  if (value.endsWith("m") && !value.endsWith("Mi")) return Number(value.slice(0, -1)) / 1000;
  const m = /^([0-9.]+)([A-Za-z]*)$/.exec(value);
  return m ? Number(m[1]) * (SUFFIX[m[2]] ?? NaN) : NaN;
}

/** A request above its limit, which Kubernetes would refuse at apply time: said here, with where it is written. */
export function resourcesIssues(r: Resources | undefined, where: string): Issue[] {
  if (!r?.requests || !r.limits) return [];
  return (["cpu", "memory"] as const).flatMap((kind) => {
    const request = r.requests![kind];
    const limit = r.limits![kind];
    if (request === undefined || limit === undefined || quantity(request) <= quantity(limit)) return [];
    return [issue("RESOURCES_REQUEST_ABOVE_LIMIT", where, { kind, request, limit })];
  });
}

/** What a manifest gets wrong about Kubernetes: a scalable service with a volume, a request above its limit. */
export function checkManifestKubernetes(m: {
  services: { name: string; scalable?: boolean; volumes?: unknown[]; resources?: Resources }[];
}): Issue[] {
  return m.services.flatMap((s, i) => [
    ...(s.scalable && (s.volumes ?? []).length > 0 ? [issue("SCALABLE_WITH_VOLUMES", `/services/${i}/scalable`, { service: s.name })] : []),
    ...resourcesIssues(s.resources, `/services/${i}/resources`),
  ]);
}

/** Each of requests and limits of `over` replaces the manifest's whole: a cpu of one and a memory of the other would not be measured together. */
const merged = (base: Resources | undefined, over: Resources | undefined): Resources | undefined => {
  const r = { ...base, ...over };
  return r.requests || r.limits ? r : undefined;
};

/**
 * Puts the Kubernetes settings of platform.json in the plan, checked against the installed manifests: a service or a volume
 * that the brick does not have, more than one replica of a service that is not scalable, a volume smaller than its brick
 * asks for, a request above its limit. A brick that is not rendered (disabled, or served elsewhere) keeps its settings for
 * when it is.
 */
export function applyKubernetesSettings(
  plan: Plan,
  platform: {
    bricks: Record<string, { kubernetes?: BrickKubernetesSettings }>;
    kubernetes?: {
      router?: { replicas?: number; resources?: Resources };
      nodeSelector?: Record<string, string>;
      tolerations?: Toleration[];
      networkPolicies?: boolean;
    };
  },
  manifests: Map<string, BrickManifest>,
): Plan {
  const issues: Issue[] = [];
  const services = [...plan.services];
  const volumes = [...plan.volumes];
  for (const [brick, b] of Object.entries(platform.bricks)) {
    const m = manifests.get(brick);
    if (!b.kubernetes?.services || !m) continue;
    for (const [service, settings] of Object.entries(b.kubernetes.services)) {
      const where = `platform.json#/bricks/${brick}/kubernetes/services/${service}`;
      const declared = m.services.find((s) => s.name === service);
      if (!declared) {
        issues.push(
          issue("KUBERNETES_UNKNOWN_SERVICE", where, { brick, service, known: m.services.map((s) => s.name).join(", ") || "none" }),
        );
        continue;
      }
      if ((settings.replicas ?? 1) > 1 && !declared.scalable)
        issues.push(
          issue("KUBERNETES_REPLICAS_NOT_SCALABLE", `${where}/replicas`, { brick, service, replicas: String(settings.replicas) }),
        );
      for (const [volume, v] of Object.entries(settings.volumes ?? {})) {
        const own = (declared.volumes ?? []).find((x) => x.name === volume);
        if (!own) {
          issues.push(
            issue("KUBERNETES_UNKNOWN_VOLUME", `${where}/volumes/${volume}`, {
              brick,
              service,
              volume,
              known: (declared.volumes ?? []).map((x) => x.name).join(", ") || "none",
            }),
          );
          continue;
        }
        const least = own.size ?? DEFAULT_VOLUME_SIZE;
        if (v.size !== undefined && quantity(v.size) < quantity(least))
          issues.push(
            issue("KUBERNETES_VOLUME_TOO_SMALL", `${where}/volumes/${volume}/size`, { brick, service, volume, size: v.size, least }),
          );
        const i = volumes.findIndex((x) => x.brick === brick && x.service === service && x.volume === volume);
        if (i >= 0)
          volumes[i] = {
            ...volumes[i],
            ...(v.size !== undefined ? { size: v.size } : {}),
            ...(v.storageClass !== undefined ? { storageClass: v.storageClass } : {}),
          };
      }
      const resources = merged(declared.resources, settings.resources);
      issues.push(...resourcesIssues(resources, `${where}/resources`));
      const i = services.findIndex((x) => x.brick === brick && x.service === service);
      if (i < 0) continue;
      const { resources: _, ...rest } = services[i];
      services[i] = {
        ...rest,
        ...(resources ? { resources } : {}),
        ...((settings.replicas ?? 1) > 1 ? { replicas: settings.replicas } : {}),
      };
    }
  }
  const k = platform.kubernetes;
  if (k?.router?.resources) issues.push(...resourcesIssues(k.router.resources, "platform.json#/kubernetes/router/resources"));
  if (issues.length) throw new PlugbricksError(issues);
  const scheduling: PlanScheduling = {
    ...(k?.nodeSelector && Object.keys(k.nodeSelector).length ? { nodeSelector: { ...k.nodeSelector } } : {}),
    ...(k?.tolerations?.length ? { tolerations: k.tolerations.map((t) => ({ ...t })) } : {}),
  };
  return {
    ...plan,
    services,
    volumes,
    ...(plan.router && k?.router
      ? {
          router: {
            ...plan.router,
            ...((k.router.replicas ?? 1) > 1 ? { replicas: k.router.replicas } : {}),
            ...(k.router.resources ? { resources: k.router.resources } : {}),
          },
        }
      : {}),
    ...(Object.keys(scheduling).length ? { scheduling } : {}),
    ...(k?.networkPolicies ? { networkPolicies: true as const } : {}),
  };
}
