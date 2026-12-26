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

export interface PvcManifest {
  apiVersion: "v1";
  kind: "PersistentVolumeClaim";
  metadata: {
    name: string;
    labels: Record<string, string>;
    annotations: Record<string, string>;
    creationTimestamp?: string;
  };
  spec: {
    accessModes: string[];
    storageClassName?: string;
    resources: { requests: { storage: string } };
  };
}

/** One verb on one resource (`pods/exec` is resource `pods`, subresource `exec`) in the agents namespace. */
export interface AccessAttributes {
  verb: string;
  resource: string;
  subresource?: string;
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
  /** Stdout only: callers count these bytes (the offset in the remote log), so stderr is kept apart. */
  onStdout(chunk: Buffer): void;
  /** Diagnostics of the exec itself; dropped when absent. */
  onStderr?(chunk: Buffer): void;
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
  createPvc(pvc: PvcManifest, signal: AbortSignal): Promise<PvcManifest>;
  getPvc(name: string, signal: AbortSignal): Promise<PvcManifest | undefined>;
  /** Merge-patch of the labels; a `null` value removes the label. Never deletes the claim. */
  patchPvcLabels(
    name: string,
    labels: Record<string, string | null>,
    signal: AbortSignal,
  ): Promise<void>;
  /** Deletes the claim and its data; an absent claim is not an error. Only for an archived workspace. */
  deletePvc(name: string, signal: AbortSignal): Promise<void>;
  /** Needs `get`/`list` on resourcequotas (ADR 0012). */
  listResourceQuotas(signal: AbortSignal): Promise<ResourceQuotaManifest[]>;
  exec(request: ExecRequest): Promise<ExecOutcome>;
  /** SelfSubjectAccessReview: may the backend's own identity do this in the agents namespace? */
  reviewAccess(attributes: AccessAttributes, signal: AbortSignal): Promise<boolean>;
  /**
   * Server-side dry-run create (`?dryRun=All`): runs admission (Pod Security, quota) and persists
   * nothing. Rejection is a `KubeError` carrying the API server's message.
   */
  dryRunCreate(
    manifest: PodManifest | SecretManifest | PvcManifest,
    signal: AbortSignal,
  ): Promise<void>;
}
