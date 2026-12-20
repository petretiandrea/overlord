import type { PodManifest } from "./manifest.js";

export class KubeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "KubeError";
  }
}

export interface SecretManifest {
  apiVersion: "v1";
  kind: "Secret";
  metadata: {
    name: string;
    labels: Record<string, string>;
    ownerReferences?: unknown[];
    creationTimestamp?: string;
  };
  type: "Opaque";
  stringData?: Record<string, string>;
  data?: Record<string, string>;
}

/** The `hard` limits of a ResourceQuota of the agents namespace, as Kubernetes quantities. */
export interface ResourceQuotaManifest {
  metadata: { name: string };
  spec?: { hard?: Record<string, string> };
}

export type ExecOutcome =
  /** The remote command ended; `code` is its exit code. */
  | { kind: "exit"; code: number }
  /** The connection ended without a status: the command may still be running. */
  | { kind: "lost" };

export interface ExecRequest {
  pod: string;
  /** Full argv of the exec; it ends in the API server audit log, so no secrets here. */
  argv: string[];
  /** Written to stdin, then EOF is signalled. */
  stdin?: string;
  signal: AbortSignal;
  /** Combined stdout and stderr, in arrival order. */
  onStdout(chunk: Buffer): void;
}

/** The slice of the Kubernetes API the backend uses, within the agents namespace. */
export interface KubeApi {
  createPod(pod: PodManifest, signal: AbortSignal): Promise<PodManifest>;
  getPod(name: string, signal: AbortSignal): Promise<PodManifest | undefined>;
  deletePod(name: string, signal: AbortSignal): Promise<void>;
  listPods(labelSelector: string, signal: AbortSignal): Promise<PodManifest[]>;
  createSecret(secret: SecretManifest, signal: AbortSignal): Promise<SecretManifest>;
  getSecret(name: string, signal: AbortSignal): Promise<SecretManifest | undefined>;
  patchSecret(
    name: string,
    patch: { ownerReferences: unknown[] },
    signal: AbortSignal,
  ): Promise<void>;
  listSecrets(labelSelector: string, signal: AbortSignal): Promise<SecretManifest[]>;
  deleteSecret(name: string, signal: AbortSignal): Promise<void>;
  /** Needs `get`/`list` on resourcequotas (ADR 0012). */
  listResourceQuotas(signal: AbortSignal): Promise<ResourceQuotaManifest[]>;
  exec(request: ExecRequest): Promise<ExecOutcome>;
}
