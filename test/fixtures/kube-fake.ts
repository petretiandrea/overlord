import {
  finishScript,
  killScript,
  startScript,
  streamScript,
  KubeError,
  type ExecOutcome,
  type ExecRequest,
  type AccessAttributes,
  type KubeApi,
  type PodManifest,
  type PvcManifest,
  type ResourceQuotaManifest,
  type SecretManifest,
} from "@overlord/kubernetes";

export interface FakeExecution {
  args: string[];
  stdin: string;
  /** What the command prints, and how it ends. */
  output: string;
  exitCode: number;
  /** Never finishes on its own (used for cancel). */
  hang: boolean;
}

/**
 * In-memory Kubernetes API. `exec` does not run anything: it recognises the wrapper script by
 * identity and plays a scripted execution, optionally cutting the stream (connection loss).
 */
export class FakeKube implements KubeApi {
  readonly pods = new Map<string, PodManifest>();
  readonly secrets = new Map<string, SecretManifest>();
  readonly pvcs = new Map<string, PvcManifest>();
  readonly executions = new Map<string, FakeExecution>();
  readonly calls: string[] = [];
  readonly argvLog: string[][] = [];
  /** Next execution's script; the test sets it before calling backend.exec. */
  next: Partial<FakeExecution> = {};
  /** Byte counts after which successive stream connections are cut. */
  cuts: number[] = [];
  streamOffsets: number[] = [];
  killFails = false;
  quotas: ResourceQuotaManifest[] = [];
  /** Verbs the identity lacks, as "verb resource[/subresource]". */
  readonly denied = new Set<string>();
  /** Kinds of the manifests that went through a dry-run, in order. */
  readonly dryRuns: string[] = [];
  readonly rejectDryRun = new Map<string, { status: number; message: string }>();
  rejectPods?: { status: number; message: string };
  /** Applied to a Pod right after creation. */
  podStatus: PodManifest["status"] = {
    phase: "Running",
    conditions: [{ type: "Ready", status: "True" }],
  };
  private uid = 0;

  async createPod(pod: PodManifest) {
    this.calls.push("createPod");
    if (this.rejectPods) throw new KubeError(this.rejectPods.status, this.rejectPods.message);
    if (this.pods.has(pod.metadata.name)) throw new KubeError(409, "AlreadyExists");
    const stored = {
      ...pod,
      metadata: {
        ...pod.metadata,
        uid: `uid-${++this.uid}`,
        creationTimestamp: new Date().toISOString(),
      },
      status: this.podStatus,
    };
    this.pods.set(pod.metadata.name, stored);
    return stored;
  }
  async getPod(name: string) {
    return this.pods.get(name);
  }
  async deletePod(name: string) {
    this.calls.push("deletePod");
    this.pods.delete(name);
  }
  async listPods(selector: string) {
    return [...this.pods.values()].filter((pod) => matches(pod.metadata.labels, selector));
  }
  async createSecret(secret: SecretManifest) {
    this.calls.push("createSecret");
    if (this.secrets.has(secret.metadata.name)) throw new KubeError(409, "AlreadyExists");
    const stored = {
      ...secret,
      metadata: { ...secret.metadata, creationTimestamp: new Date().toISOString() },
    };
    this.secrets.set(secret.metadata.name, stored);
    return stored;
  }
  async getSecret(name: string) {
    return this.secrets.get(name);
  }
  async patchSecret(name: string, patch: { ownerReferences: unknown[] }) {
    this.calls.push("patchSecret");
    const secret = this.secrets.get(name);
    if (secret) secret.metadata.ownerReferences = patch.ownerReferences;
  }
  async listSecrets(selector: string) {
    return [...this.secrets.values()].filter((secret) => matches(secret.metadata.labels, selector));
  }
  async deleteSecret(name: string) {
    this.calls.push("deleteSecret");
    this.secrets.delete(name);
  }

  async createPvc(pvc: PvcManifest) {
    this.calls.push("createPvc");
    if (this.pvcs.has(pvc.metadata.name)) throw new KubeError(409, "AlreadyExists");
    const stored = {
      ...pvc,
      metadata: { ...pvc.metadata, creationTimestamp: new Date().toISOString() },
    };
    this.pvcs.set(pvc.metadata.name, stored);
    return stored;
  }
  async getPvc(name: string) {
    return this.pvcs.get(name);
  }
  async patchPvcLabels(name: string, labels: Record<string, string | null>) {
    this.calls.push("patchPvcLabels");
    const pvc = this.pvcs.get(name);
    if (!pvc) throw new KubeError(404, "NotFound");
    for (const [key, value] of Object.entries(labels))
      if (value === null) delete pvc.metadata.labels[key];
      else pvc.metadata.labels[key] = value;
  }
  async deletePvc(name: string) {
    this.calls.push("deletePvc");
    this.pvcs.delete(name);
  }
  async listResourceQuotas() {
    return this.quotas;
  }

  async reviewAccess({ verb, resource, subresource }: AccessAttributes) {
    return !this.denied.has(`${verb} ${resource}${subresource ? `/${subresource}` : ""}`);
  }
  async dryRunCreate(manifest: PodManifest | SecretManifest | PvcManifest) {
    this.dryRuns.push(manifest.kind);
    const rejected = this.rejectDryRun.get(manifest.kind);
    if (rejected) throw new KubeError(rejected.status, rejected.message);
  }

  async exec(request: ExecRequest): Promise<ExecOutcome> {
    const [, , script, , ...args] = request.argv;
    this.argvLog.push(request.argv);
    if (script === startScript) {
      const [id] = args;
      this.executions.set(id, {
        args,
        stdin: request.stdin ?? "",
        output: "",
        exitCode: 0,
        hang: false,
        ...this.next,
      });
      return { kind: "exit", code: 0 };
    }
    if (script === streamScript) {
      const [id, offset] = args;
      const execution = this.executions.get(id)!;
      this.streamOffsets.push(Number(offset));
      const bytes = Buffer.from(execution.output).subarray(Number(offset));
      const cut = this.cuts.shift();
      request.onStdout(cut === undefined ? bytes : bytes.subarray(0, cut));
      if (cut !== undefined && cut < bytes.length) return { kind: "lost" };
      request.signal.throwIfAborted();
      if (execution.hang)
        await new Promise((_, reject) =>
          request.signal.addEventListener("abort", () => reject(request.signal.reason), {
            once: true,
          }),
        );
      return { kind: "exit", code: 0 };
    }
    if (script === finishScript) {
      request.onStdout(Buffer.from(String(this.executions.get(args[0])!.exitCode)));
      return { kind: "exit", code: 0 };
    }
    if (script === killScript) {
      this.calls.push("kill");
      if (this.killFails) return { kind: "lost" };
      return { kind: "exit", code: 0 };
    }
    throw new Error("unexpected exec script");
  }
}

function matches(labels: Record<string, string>, selector: string) {
  return selector.split(",").every((term) => {
    const [key, value] = term.split("=");
    return labels[key] === value;
  });
}
