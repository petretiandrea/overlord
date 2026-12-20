import type { ResourceQuotaManifest } from "./api.js";
import type { PodManifest } from "./manifest.js";

const decimal: Record<string, number> = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  "": 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
};
const binary: Record<string, number> = {
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  Ei: 1024 ** 6,
};

/** Kubernetes quantity ("500m", "4Gi", "2") to a number; NaN when it is not one. */
export function parseQuantity(quantity: string): number {
  const match = /^(\d+(?:\.\d+)?)(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/.exec(quantity.trim());
  if (!match) return Number.NaN;
  const unit = match[2] ?? "";
  return Number(match[1]) * (binary[unit] ?? decimal[unit]);
}

const quotaKeys: Record<string, string[]> = {
  cpu: ["requests.cpu", "cpu", "limits.cpu"],
  memory: ["requests.memory", "memory", "limits.memory"],
  "ephemeral-storage": [
    "requests.ephemeral-storage",
    "ephemeral-storage",
    "limits.ephemeral-storage",
  ],
};

/**
 * "Never fits": the Pod's requests exceed what a ResourceQuota can ever grant, however empty the
 * namespace is (ADR 0012, punto 4). Usage is not considered: a full quota is a "now" problem.
 */
export function quotaViolation(
  pod: PodManifest,
  quotas: readonly ResourceQuotaManifest[],
): string | undefined {
  const requests = pod.spec.containers[0].resources.requests;
  for (const quota of quotas)
    for (const [resource, keys] of Object.entries(quotaKeys)) {
      const wanted = parseQuantity(requests[resource] ?? "");
      for (const key of keys) {
        const hard = quota.spec?.hard?.[key];
        if (hard !== undefined && wanted > parseQuantity(hard))
          return `Pod requests ${resource}=${requests[resource]} but ResourceQuota ${quota.metadata.name} allows at most ${key}=${hard}`;
      }
    }
  return undefined;
}

/** Why Kubernetes stopped a Pod, in terms the operator can act on; undefined if it did not. */
export function podFailure(pod: PodManifest): string | undefined {
  for (const status of pod.status?.containerStatuses ?? []) {
    const terminated = status.state?.terminated ?? status.lastState?.terminated;
    if (terminated?.reason === "OOMKilled")
      return "Kubernetes environment ran out of memory (OOMKilled): raise blueprint.memory";
  }
  const reason = pod.status?.reason;
  if (reason === "Evicted")
    return `Kubernetes evicted the Pod (Evicted): ${pod.status?.message ?? "node under pressure"}`;
  if (reason === "DeadlineExceeded") return "Kubernetes environment expired (DeadlineExceeded)";
  return undefined;
}
