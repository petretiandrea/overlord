import { createHash } from "node:crypto";
import type { EnvironmentInstance } from "@overlord/core/domain";

export const ownerLabel = "overlord.io/owner";
export const instanceLabel = "overlord.io/instance";
export const instanceAnnotation = "overlord.io/instance";
export const ownerAnnotation = "overlord.io/owner";
/** Network mode of the Pod; the chart's NetworkPolicies select on it (ADR 0011). */
export const networkLabel = "overlord.io/network";
export const containerName = "environment";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const ownerHash = (owner: string) => hash(owner).slice(0, 16);
export const instanceHash = (instanceId: string) => hash(instanceId).slice(0, 20);

/** Deterministic from owner and instance, so `create` is idempotent (ADR 0008). */
export function podName(owner: string, instanceId: string): string {
  return `overlord-${hash(owner).slice(0, 10)}-${instanceHash(instanceId)}`;
}

export interface PodManifest {
  apiVersion: "v1";
  kind: "Pod";
  metadata: {
    name: string;
    namespace?: string;
    labels: Record<string, string>;
    annotations: Record<string, string>;
    ownerReferences?: unknown[];
    deletionTimestamp?: string;
    creationTimestamp?: string;
    uid?: string;
  };
  spec: {
    restartPolicy: "Never";
    activeDeadlineSeconds: number;
    serviceAccountName: string;
    automountServiceAccountToken: false;
    imagePullSecrets?: { name: string }[];
    enableServiceLinks: false;
    securityContext: {
      runAsNonRoot: true;
      seccompProfile: { type: "RuntimeDefault" };
      fsGroup?: number;
      fsGroupChangePolicy?: "OnRootMismatch";
    };
    containers: {
      name: string;
      image: string;
      imagePullPolicy: "IfNotPresent";
      command: string[];
      workingDir: string;
      env: { name: string; value: string }[];
      envFrom?: { secretRef: { name: string } }[];
      resources: { requests: Record<string, string>; limits: Record<string, string> };
      securityContext: {
        allowPrivilegeEscalation: false;
        capabilities: { drop: string[] };
      };
      volumeMounts: { name: string; mountPath: string }[];
    }[];
    volumes: {
      name: string;
      emptyDir?: { sizeLimit?: string };
      persistentVolumeClaim?: { claimName: string };
    }[];
  };
  status?: {
    phase?: string;
    /** Set by the kubelet on Failed Pods, e.g. Evicted or DeadlineExceeded. */
    reason?: string;
    message?: string;
    conditions?: { type: string; status: string; reason?: string; message?: string }[];
    containerStatuses?: {
      state?: {
        waiting?: { reason?: string; message?: string };
        terminated?: { reason?: string; exitCode?: number };
      };
      lastState?: { terminated?: { reason?: string } };
    }[];
  };
}

export interface PodSpecInput {
  owner: string;
  instance: EnvironmentInstance;
  image: string;
  serviceAccount: string;
  /** PVC mounted at /workspace; the controller never creates or mounts it itself. */
  workspaceClaim: string;
  env: Readonly<Record<string, string>>;
  cache: boolean;
  /** Group that owns the workspace volume; the agent needs no fixed UID. Omitted: the platform picks. */
  fsGroup?: number;
  network: "isolated" | "egress";
  secretName?: string;
  imagePullSecrets?: readonly string[];
  cpus?: string;
  /** Burst ceiling: when above `cpus` the Pod may use up to it while the node has idle CPU. */
  cpuLimit?: string;
  memory?: string;
  /** Sizes of the emptyDir volumes and the log margin; they add up to the ephemeral storage. */
  storage?: Partial<EphemeralStorage>;
  now?: number;
}

export interface EphemeralStorage {
  tmpMi: number;
  cacheMi: number;
  /** Room for container logs, on top of the volumes (ADR 0012, punto 2). */
  marginMi: number;
}

/** Same defaults as the Docker backend (ADR 0012, punto 1). */
export const defaultCpus = "2";
export const defaultMemory = "4g";
export const defaultStorage: EphemeralStorage = { tmpMi: 1024, cacheMi: 4096, marginMi: 512 };

/** Package-manager caches pointed at the per-environment /cache volume (ADR 0008). */
const cacheEnvironment: Record<string, string> = {
  NPM_CONFIG_CACHE: "/cache/npm",
  npm_config_store_dir: "/cache/pnpm",
  YARN_CACHE_FOLDER: "/cache/yarn",
  PIP_CACHE_DIR: "/cache/pip",
  UV_CACHE_DIR: "/cache/uv",
  GOMODCACHE: "/cache/go-mod",
  GOCACHE: "/cache/go-build",
  CARGO_HOME: "/cache/cargo",
  GRADLE_USER_HOME: "/cache/gradle",
  MAVEN_OPTS: "-Dmaven.repo.local=/cache/maven",
};

/** Docker-style "4g" / "512m" to a Kubernetes quantity. */
function memoryQuantity(memory: string): string {
  const match = /^(\d+)([mg])$/i.exec(memory);
  if (!match) return memory;
  return `${match[1]}${match[2].toLowerCase() === "g" ? "Gi" : "Mi"}`;
}

/** Millicores of a CPU quantity such as "2", "0.5" or "500m". */
export function milliCpu(quantity: string): number {
  return quantity.endsWith("m") ? Number.parseFloat(quantity) : Number.parseFloat(quantity) * 1000;
}

export function buildPod(input: PodSpecInput): PodManifest {
  const { instance } = input;
  const expires = Date.parse(instance.expiresAt);
  const deadline = Math.max(1, Math.ceil((expires - (input.now ?? Date.now())) / 1000));
  const env = { ...(input.cache ? cacheEnvironment : {}), ...input.env, HOME: "/home/overlord" };
  const storage = { ...defaultStorage, ...input.storage };
  // Requests equal limits (Guaranteed QoS, ADR 0012), except for an optional CPU burst ceiling: the Pod is
  // scheduled and counted against the quota with `cpus` and may use up to `cpuLimit` while the node is idle.
  // Memory and ephemeral storage stay equal, so filling the disk evicts only this Pod.
  const cpu = input.cpus || defaultCpus;
  const limits: Record<string, string> = {
    cpu: input.cpuLimit && milliCpu(input.cpuLimit) > milliCpu(cpu) ? input.cpuLimit : cpu,
    memory: memoryQuantity(input.memory || defaultMemory),
    "ephemeral-storage": `${storage.tmpMi + (input.cache ? storage.cacheMi : 0) + storage.marginMi}Mi`,
  };
  const mounts = [
    { name: "workspace", mountPath: "/workspace" },
    { name: "tmp", mountPath: "/tmp" },
    { name: "home", mountPath: "/home/overlord" },
    ...(input.cache ? [{ name: "cache", mountPath: "/cache" }] : []),
  ];
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName(input.owner, instance.id),
      labels: {
        [ownerLabel]: ownerHash(input.owner),
        [instanceLabel]: instanceHash(instance.id),
        [networkLabel]: input.network,
      },
      annotations: {
        [ownerAnnotation]: input.owner,
        [instanceAnnotation]: JSON.stringify(instance),
      },
    },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: deadline,
      serviceAccountName: input.serviceAccount,
      automountServiceAccountToken: false,
      ...(input.imagePullSecrets?.length
        ? { imagePullSecrets: input.imagePullSecrets.map((name) => ({ name })) }
        : {}),
      enableServiceLinks: false,
      // `restricted` without a fixed UID: OpenShift assigns one, other clusters use the image's.
      securityContext: {
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
        ...(input.fsGroup === undefined
          ? {}
          : { fsGroup: input.fsGroup, fsGroupChangePolicy: "OnRootMismatch" as const }),
      },
      containers: [
        {
          name: containerName,
          image: input.image,
          imagePullPolicy: "IfNotPresent",
          // Same expiry guard as the Docker backend: the Pod ends when the instance expires.
          command: [
            "/bin/sh",
            "-c",
            'remaining=$(($1 - $(date +%s))); [ "$remaining" -gt 0 ] && exec sleep "$remaining"',
            "overlord",
            String(Math.ceil(expires / 1000)), // integer: dash arithmetic rejects fractions
          ],
          workingDir: "/workspace",
          env: Object.entries(env).map(([name, value]) => ({ name, value })),
          ...(input.secretName ? { envFrom: [{ secretRef: { name: input.secretName } }] } : {}),
          resources: { requests: { ...limits, cpu }, limits },
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
          volumeMounts: mounts,
        },
      ],
      volumes: [
        { name: "workspace", persistentVolumeClaim: { claimName: input.workspaceClaim } },
        { name: "tmp", emptyDir: { sizeLimit: `${storage.tmpMi}Mi` } },
        { name: "home", emptyDir: {} },
        ...(input.cache
          ? [{ name: "cache", emptyDir: { sizeLimit: `${storage.cacheMi}Mi` } }]
          : []),
      ],
    },
  };
}

/** Pod observed state to environment state (ADR 0008, punto 4). Absent Pod = terminated. */
export function podState(pod: PodManifest | undefined): EnvironmentInstance["state"] {
  if (!pod) return "terminated";
  if (pod.metadata.deletionTimestamp) return "terminating";
  const ready = pod.status?.conditions?.some(
    (condition) => condition.type === "Ready" && condition.status === "True",
  );
  return pod.status?.phase === "Running" && ready ? "ready" : "unhealthy";
}
