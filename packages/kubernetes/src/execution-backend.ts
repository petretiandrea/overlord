import { environmentPayload } from "@overlord/core";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  CapacityUnavailable,
  EnvironmentError,
  InvalidEnvironmentDefinition,
  type EnvironmentBlueprint,
  type EnvironmentDefinition,
  type EnvironmentInstance,
  type ReadinessCheck,
} from "@overlord/core/domain";
import type {
  StageReporter,
  Command,
  EnvironmentSpec,
  ExecutionBackend,
} from "@overlord/core/application";
import {
  KubeError,
  type AccessAttributes,
  type KubeApi,
  type PvcManifest,
  type SecretManifest,
} from "./api.js";
import { finishScript, killScript, startScript, streamScript } from "./exec.js";
import { podFailure, quotaViolation } from "./resources.js";
import {
  buildPod,
  instanceAnnotation,
  instanceHash,
  instanceLabel,
  ownerAnnotation,
  ownerHash,
  ownerLabel,
  podName,
  podState,
  type EphemeralStorage,
  type PodManifest,
} from "./manifest.js";
import { followAgentImage } from "./agent-image.js";

export interface KubernetesBackendOptions {
  api: KubeApi;
  /** ServiceAccount of the agents (no token mounted). */
  serviceAccount: string;
  backendKey?: string;
  /** Group owning the workspace PVC (see `PodSpecInput.fsGroup`). */
  fsGroup?: number;
  /** Secrets (dockerconfigjson) of the agents namespace used to pull images (ADR 0007, 0008). */
  imagePullSecrets?: string[];
  /** Stable credentials of the Work (ADR 0010): become the Secret mounted with envFrom. */
  workSecret?: (spec: EnvironmentSpec) => Record<string, string>;
  /** Resources of a Pod whose blueprint does not say (chart `agents.resources`, ADR 0012). */
  defaults?: {
    cpus?: string;
    cpuLimit?: string;
    memory?: string;
    storage?: Partial<EphemeralStorage>;
  };
  /**
   * The chart generates NetworkPolicies (`networkPolicy.enabled`, ADR 0011). Without them
   * `isolated` cannot be enforced and is refused. Default false.
   */
  networkPolicies?: boolean;
  /**
   * The agent image of this release: an environment on another tag of it runs this one
   * instead (see `followAgentImage`).
   */
  agentImage?: string;
  /** How long a Pending Pod may stay Unschedulable inside `provision`. */
  readyTimeoutMs?: number;
  pollMs?: number;
  retryDelayMs?: number;
  /** Consecutive failed re-attachments of a stream before the execution fails. */
  maxReattach?: number;
  /** A Secret without owner and without Pod is swept only once it is this old. */
  orphanGraceMs?: number;
}

/** Everything the backend does in the agents namespace; mirrors the chart's agents Role. */
export const requiredAccess: AccessAttributes[] = [
  ...["create", "get", "list", "delete"].map((verb) => ({ verb, resource: "pods" })),
  ...["create", "get"].map((verb) => ({ verb, resource: "pods", subresource: "exec" })),
  ...["create", "get", "list", "patch", "delete"].map((verb) => ({ verb, resource: "secrets" })),
  // Workspace PVCs: created, relabelled and, once archived, deleted; never listed (ADR 0012, 0024).
  ...["create", "get", "patch", "delete"].map((verb) => ({
    verb,
    resource: "persistentvolumeclaims",
  })),
  // Read-only: tells a Pod that never fits the quota from one that has to wait.
  ...["get", "list"].map((verb) => ({ verb, resource: "resourcequotas" })),
];
export const accessName = ({ verb, resource, subresource }: AccessAttributes) =>
  `${verb} ${resource}${subresource ? `/${subresource}` : ""}`;

const waitingFailures = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
  "InvalidImageName",
  "ErrImageNeverPull",
  "CreateContainerConfigError",
  "CreateContainerError",
]);
const secretKeysAnnotation = "overlord.io/secret-keys";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** Compute only, like the Docker backend: a bare Pod per environment (ADR 0008). */
export class KubernetesExecutionBackend implements ExecutionBackend {
  private readonly api: KubeApi;
  private readonly key: string;
  constructor(
    private readonly owner: string,
    private readonly options: KubernetesBackendOptions,
  ) {
    if (!owner || /[\r\n\0]/.test(owner))
      throw new EnvironmentError("policy_denied", "Backend owner required");
    this.api = options.api;
    this.key = options.backendKey ?? "kubernetes";
  }

  capabilities() {
    return {
      exec: true,
      blueprint: "required" as const,
      persistentVolume: true,
      cancellation: true,
      concurrentExec: true,
      browser: true,
    };
  }

  validateDefinition(definition: EnvironmentDefinition): string[] {
    const problems: string[] = [];
    const extra = Object.keys(definition.configuration ?? {});
    if (extra.length)
      problems.push(`Settings not supported by the Kubernetes backend: ${extra.join(", ")}.`);
    const blueprint = definition.blueprint;
    // Kubernetes never builds: the image is ready-made, so build-time settings have no meaning.
    if (blueprint?.initialize.length)
      problems.push(
        "`initialize` is not supported by the Kubernetes backend, which does not build images: set `base` to your own image that already contains those steps.",
      );
    if (blueprint?.maxAgeHours !== undefined)
      problems.push(
        "`maxAgeHours` is not supported by the Kubernetes backend, which does not rebuild images: use your own image in `base` and update the tag.",
      );
    if ((definition.network ?? "isolated") === "isolated" && !this.options.networkPolicies)
      problems.push(
        "The 'isolated' network requires the chart's NetworkPolicies (networkPolicy.enabled=true): without them, Kubernetes cannot isolate the agent. Use 'egress' or enable them.",
      );
    return problems;
  }

  configurationKey(definition: EnvironmentDefinition): string {
    return JSON.stringify({ enforcementVersion: 1, ...this.definitionOptions(definition) });
  }

  private definitionOptions(definition: EnvironmentDefinition) {
    if (definition.backend !== this.key)
      throw new EnvironmentError("unsupported_capability", "Environment backend is not Kubernetes");
    const blueprint = definition.blueprint;
    if (!blueprint)
      throw new InvalidEnvironmentDefinition(
        "policy_denied",
        "Kubernetes environment requires a blueprint",
      );
    return {
      image: followAgentImage(blueprint.base, this.options.agentImage),
      env: blueprint.env,
      cache: blueprint.cache,
      cpus: blueprint.cpus,
      memory: blueprint.memory,
      network: definition.network ?? "isolated",
    };
  }

  /** Startup and on-demand: which verbs of the Role are missing (ADR 0007, punto 5). */
  async preflight(signal: AbortSignal): Promise<ReadinessCheck[]> {
    const missing: string[] = [];
    for (const access of requiredAccess)
      if (!(await this.api.reviewAccess(access, signal))) missing.push(accessName(access));
    return [
      missing.length
        ? {
            id: "kubernetes-access",
            label: "Cluster permissions",
            status: "problem",
            detail: `The Overlord ServiceAccount lacks these permissions in the agents namespace: ${missing.join(", ")}.`,
            fix: "Apply the chart's Role (agents-role) and check the RoleBinding.",
          }
        : {
            id: "kubernetes-access",
            label: "Cluster permissions",
            status: "ok",
            detail: "The agents namespace Role covers every verb used.",
          },
    ];
  }

  /**
   * Before a spawn: a server-side dry-run of Pod, PVC and Secret finds admission errors (Pod
   * Security, quota) that would otherwise surface only at the first Work. Nothing is persisted.
   */
  async preflightEnvironment(
    blueprint: EnvironmentBlueprint,
    signal: AbortSignal,
  ): Promise<ReadinessCheck[]> {
    const id = `preflight-${randomUUID()}`;
    const instance: EnvironmentInstance = {
      id,
      backend: this.key,
      providerResourceId: podName(this.owner, id),
      definitionId: "preflight",
      definitionVersion: 1,
      fingerprint: "preflight",
      scope: { kind: "work", key: "preflight", tenantId: "preflight" },
      state: "ready",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const name = instance.providerResourceId;
    const labels = { [ownerLabel]: ownerHash(this.owner) };
    // The chart's Role grants it, but a hand-written Role may not: the PVC is then not probed
    // (preflight() already reports the missing verb) instead of reporting a false admission problem.
    const probePvc = await this.api.reviewAccess(
      { verb: "create", resource: "persistentvolumeclaims" },
      signal,
    );
    const manifests = [
      buildPod({
        owner: this.owner,
        instance,
        image: followAgentImage(blueprint.base, this.options.agentImage),
        serviceAccount: this.options.serviceAccount,
        workspaceClaim: name,
        env: blueprint.env,
        cache: blueprint.cache,
        cpus: blueprint.cpus,
        memory: blueprint.memory,
        secretName: name,
        network: "egress",
      }),
      ...(probePvc
        ? [
            {
              apiVersion: "v1",
              kind: "PersistentVolumeClaim",
              metadata: { name, labels, annotations: {} },
              spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } },
            } satisfies PvcManifest,
          ]
        : []),
      {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name, labels },
        type: "Opaque",
        stringData: { OVERLORD_PREFLIGHT: "1" },
      } satisfies SecretManifest,
    ];
    const problems: string[] = [];
    const warnings: string[] = [];
    for (const manifest of manifests) {
      try {
        await this.api.dryRunCreate(manifest, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        const text = `${manifest.kind}: ${error instanceof Error ? error.message : String(error)}`;
        const full = error instanceof KubeError && /exceeded quota/i.test(error.message);
        (full ? warnings : problems).push(text);
      }
    }
    const label = "Cluster admission";
    if (problems.length)
      return [
        {
          id: "kubernetes-admission",
          label,
          status: "problem",
          detail: `The cluster rejects the environment's resources: ${problems.join(" | ")}`,
          fix: "Fix the agents namespace policy (Pod Security, quota) or the environment.",
        },
      ];
    if (warnings.length)
      return [
        {
          id: "kubernetes-admission",
          label,
          status: "warning",
          detail: `The namespace quota is full right now: ${warnings.join(" | ")}`,
          fix: "Free up resources or raise the ResourceQuota; the Work will retry on its own.",
        },
      ];
    return [
      {
        id: "kubernetes-admission",
        label,
        status: "ok",
        detail: "The cluster accepts the environment's Pods, PVCs and Secrets.",
      },
    ];
  }

  async provision(
    spec: EnvironmentSpec,
    signal: AbortSignal,
    stage?: StageReporter,
  ): Promise<EnvironmentInstance> {
    signal.throwIfAborted();
    if (
      !spec.instanceId ||
      !spec.fingerprint ||
      !spec.scope.key ||
      !spec.scope.tenantId ||
      !Number.isFinite(Date.parse(spec.expiresAt)) ||
      Date.parse(spec.expiresAt) <= Date.now()
    )
      throw new EnvironmentError(
        "policy_denied",
        "Valid unexpired environment identity and scope required",
      );
    const definition = this.definitionOptions(spec.definition);
    // validateDefinition only guards the HTTP save: a seeded or older definition reaches here too,
    // and without the policy the "isolated" Pod would run with open egress (ADR 0011).
    if (definition.network === "isolated" && !this.options.networkPolicies)
      throw new EnvironmentError(
        "policy_denied",
        "Network 'isolated' needs the chart's NetworkPolicies (networkPolicy.enabled=true): refusing to start the Pod without them",
      );
    const expected: EnvironmentInstance = {
      id: spec.instanceId,
      backend: this.key,
      providerResourceId: podName(this.owner, spec.instanceId),
      definitionId: spec.definition.id,
      definitionVersion: spec.definition.version,
      fingerprint: spec.fingerprint,
      scope: spec.scope,
      state: "ready",
      createdAt: new Date().toISOString(),
      expiresAt: spec.expiresAt,
    };
    const name = expected.providerResourceId;
    const secretData = this.options.workSecret?.(spec) ?? {};
    const hasSecret = Object.keys(secretData).length > 0;
    stage?.("Create Pod");
    let pod = await this.api.getPod(name, signal);
    if (!pod) {
      const manifest = buildPod({
        owner: this.owner,
        instance: expected,
        image: definition.image,
        serviceAccount: this.options.serviceAccount,
        workspaceClaim: spec.workspace.location,
        env: definition.env,
        cache: definition.cache,
        fsGroup: this.options.fsGroup,
        network: definition.network,
        cpus: definition.cpus ?? this.options.defaults?.cpus,
        cpuLimit: this.options.defaults?.cpuLimit,
        memory: definition.memory ?? this.options.defaults?.memory,
        storage: this.options.defaults?.storage,
        secretName: hasSecret ? name : undefined,
        imagePullSecrets: this.options.imagePullSecrets,
      });
      if (hasSecret)
        manifest.metadata.annotations[secretKeysAnnotation] = JSON.stringify(
          Object.keys(secretData),
        );
      // Requests above any ResourceQuota would stay Pending forever: refuse, do not retry.
      const never = quotaViolation(
        manifest,
        await this.api.listResourceQuotas(signal).catch((error: unknown) => {
          throw this.mapError(error, signal);
        }),
      );
      if (never) throw new EnvironmentError("policy_denied", never);
      if (hasSecret) await this.createSecret(name, secretData, signal);
      try {
        pod = await this.api.createPod(manifest, signal);
      } catch (error) {
        if (error instanceof KubeError && error.status === 409) {
          pod = await this.api.getPod(name, signal); // concurrent idempotent create
        } else {
          if (hasSecret)
            await this.api.deleteSecret(name, AbortSignal.timeout(30_000)).catch(() => {});
          throw this.mapError(error, signal);
        }
      }
    }
    if (!pod)
      throw new EnvironmentError(
        "infrastructure",
        "Kubernetes Pod disappeared during provisioning",
      );
    this.owned(pod, expected);
    if (hasSecret) await this.adoptSecret(pod, signal);
    pod = await this.waitReady(name, signal, stage);
    return this.instanceOf(pod, expected);
  }

  private async createSecret(name: string, data: Record<string, string>, signal: AbortSignal) {
    const secret: SecretManifest = {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, labels: { [ownerLabel]: ownerHash(this.owner) } },
      type: "Opaque",
      stringData: data,
    };
    try {
      await this.api.createSecret(secret, signal);
    } catch (error) {
      if (!(error instanceof KubeError && error.status === 409)) throw this.mapError(error, signal);
    }
  }

  /** The Secret lives and dies with the Pod once it has an ownerReference to it. */
  private async adoptSecret(pod: PodManifest, signal: AbortSignal) {
    const secret = await this.api.getSecret(pod.metadata.name, signal);
    if (!secret || secret.metadata.ownerReferences?.length) return;
    await this.api.patchSecret(
      pod.metadata.name,
      {
        ownerReferences: [
          { apiVersion: "v1", kind: "Pod", name: pod.metadata.name, uid: pod.metadata.uid },
        ],
      },
      signal,
    );
  }

  private async waitReady(
    name: string,
    signal: AbortSignal,
    stage?: StageReporter,
  ): Promise<PodManifest> {
    let scheduled = false;
    stage?.("Wait for a node");
    const deadline = Date.now() + (this.options.readyTimeoutMs ?? 300_000);
    for (;;) {
      const pod = await this.api.getPod(name, signal);
      if (!pod)
        throw new EnvironmentError(
          "infrastructure",
          "Kubernetes Pod disappeared during provisioning",
        );
      if (
        !scheduled &&
        pod.status?.conditions?.some((c) => c.type === "PodScheduled" && c.status === "True")
      ) {
        scheduled = true;
        stage?.("Pull image and start container");
      }
      if (podState(pod) === "ready") return pod;
      const failure = podFailure(pod);
      if (failure) throw new EnvironmentError("infrastructure", failure);
      for (const status of pod.status?.containerStatuses ?? []) {
        const reason = status.state?.waiting?.reason;
        if (reason && waitingFailures.has(reason))
          throw new EnvironmentError(
            "infrastructure",
            `Kubernetes Pod cannot start: ${reason} ${status.state?.waiting?.message ?? ""}`.trim(),
          );
      }
      if (
        pod.status?.phase === "Failed" ||
        pod.status?.phase === "Succeeded" ||
        pod.metadata.deletionTimestamp
      )
        throw new EnvironmentError("infrastructure", "Kubernetes environment is unhealthy");
      if (Date.now() >= deadline)
        throw new EnvironmentError(
          "infrastructure",
          `Kubernetes Pod not ready in time (${this.notReadyReason(pod)})`,
        );
      await sleep(this.options.pollMs ?? 1000, signal);
    }
  }

  /** The scheduler's own words when there is any: they say which resource is missing. */
  private notReadyReason(pod: PodManifest): string {
    const condition = pod.status?.conditions?.find((c) => c.status === "False");
    return (
      [condition?.reason, condition?.message].filter(Boolean).join(": ") ||
      pod.status?.phase ||
      "unknown"
    );
  }

  /** The failure Kubernetes reports for a stopped environment, if it reports one. */
  private async stoppedBecause(instance: EnvironmentInstance, signal: AbortSignal) {
    const pod = await this.api.getPod(instance.providerResourceId, signal).catch(() => undefined);
    return pod ? podFailure(pod) : undefined;
  }

  async inspect(instance: EnvironmentInstance, signal: AbortSignal): Promise<EnvironmentInstance> {
    const pod = await this.api
      .getPod(instance.providerResourceId || podName(this.owner, instance.id), signal)
      .catch((error: unknown) => {
        throw this.mapError(error, signal);
      });
    return pod ? this.instanceOf(this.owned(pod, instance)) : { ...instance, state: "terminated" };
  }

  async destroy(instance: EnvironmentInstance, signal: AbortSignal): Promise<void> {
    const name = instance.providerResourceId || podName(this.owner, instance.id);
    const pod = await this.api.getPod(name, signal);
    if (pod) {
      this.owned(pod, instance);
      await this.api.deletePod(name, signal);
    }
    // The Secret has an ownerReference, but one created just before a failed Pod is ours to drop.
    await this.api.deleteSecret(name, signal);
    const deadline = Date.now() + 60_000;
    while (pod && (await this.api.getPod(name, signal))) {
      if (Date.now() > deadline)
        throw new EnvironmentError("infrastructure", "Kubernetes environment removal timed out");
      await sleep(this.options.pollMs ?? 1000, signal);
    }
  }

  async listManaged(signal: AbortSignal): Promise<EnvironmentInstance[]> {
    const selector = `${ownerLabel}=${ownerHash(this.owner)}`;
    const pods = await this.api.listPods(selector, signal);
    const names = new Set(pods.map((pod) => pod.metadata.name));
    const instances = pods.map((pod) => this.instanceOf(this.owned(pod)));
    // Orphan Secrets only: no ownerReference and no Pod. PVCs are never listed, never touched.
    const grace = this.options.orphanGraceMs ?? 300_000;
    for (const secret of await this.api.listSecrets(selector, signal)) {
      const age = Date.now() - Date.parse(secret.metadata.creationTimestamp ?? "");
      if (
        !secret.metadata.ownerReferences?.length &&
        !names.has(secret.metadata.name) &&
        (!Number.isFinite(age) || age >= grace)
      )
        await this.api.deleteSecret(secret.metadata.name, signal);
    }
    return instances;
  }

  async exec(instance: EnvironmentInstance, command: Command, signal: AbortSignal) {
    signal.throwIfAborted();
    const observed = await this.inspect(instance, signal);
    if (observed.state !== "ready") {
      const failure = await this.stoppedBecause(observed, signal);
      if (failure) throw new EnvironmentError("infrastructure", failure);
      throw new EnvironmentError("not_found", "Kubernetes environment is not running");
    }
    const cwd = posix.normalize(command.cwd);
    if (cwd !== "/workspace" && !cwd.startsWith("/workspace/"))
      throw new EnvironmentError("policy_denied", "Command cwd must stay inside workspace");
    if (
      !command.executable ||
      command.executable.startsWith("-") ||
      /[\0\r\n]/.test(command.executable)
    )
      throw new EnvironmentError("policy_denied", "Invalid executable");
    const pod = observed.providerResourceId;
    const inSecret = new Set<string>(
      JSON.parse(
        (await this.api.getPod(pod, signal))?.metadata.annotations[secretKeysAnnotation] ?? "[]",
      ) as string[],
    );
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(command.environment)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0"))
        throw new EnvironmentError("policy_denied", "Invalid command environment");
      if (!inSecret.has(key)) environment[key] = value;
    }
    const execId = randomUUID().replaceAll("-", "");
    const sentinel = `__OVERLORD_END_${randomUUID().replaceAll("-", "")}__`;
    const sh = (script: string, ...args: string[]) => [
      "/bin/sh",
      "-c",
      script,
      "overlord",
      ...args,
    ];

    const started = await this.api
      .exec({
        pod,
        argv: sh(startScript, execId, sentinel, cwd, command.executable, ...command.args),
        stdin: environmentPayload(environment, sentinel, command.input ?? ""),
        signal,
        onStdout: () => {},
      })
      .catch((error: unknown) => {
        throw this.mapError(error, signal);
      });
    if (started.kind !== "exit" || started.code !== 0)
      throw new EnvironmentError("infrastructure", "Kubernetes exec could not start the command");

    const chunks: Buffer[] = [];
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let received = 0;
    const take = (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (!command.onLine) return;
      pending += decoder.write(chunk);
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) command.onLine(line);
    };
    try {
      let failures = 0;
      for (;;) {
        const before = received;
        const outcome = await this.api
          .exec({
            pod,
            argv: sh(streamScript, execId, String(received)),
            signal,
            onStdout: take,
          })
          .catch((error: unknown) => {
            if (signal.aborted) throw error;
            return { kind: "lost" } as const;
          });
        if (outcome.kind === "exit" && outcome.code === 0) break;
        failures = received > before ? 0 : failures + 1;
        if (failures > (this.options.maxReattach ?? 20))
          throw new EnvironmentError(
            "infrastructure",
            "Kubernetes exec stream lost and could not be re-attached (outcome uncertain)",
          );
        if (outcome.kind === "exit") await sleep(this.options.retryDelayMs ?? 500, signal);
        else
          await sleep(Math.min((this.options.retryDelayMs ?? 500) * (failures + 1), 5000), signal);
        const observed = await this.inspect(instance, signal);
        if (observed.state !== "ready")
          throw new EnvironmentError(
            "infrastructure",
            `${(await this.stoppedBecause(observed, signal)) ?? "Kubernetes environment vanished during exec"} (outcome uncertain)`,
          );
      }
      if (pending) command.onLine?.(pending + decoder.end());
      const codeText: Buffer[] = [];
      const finished = await this.api.exec({
        pod,
        argv: sh(finishScript, execId),
        signal,
        onStdout: (chunk) => codeText.push(chunk),
      });
      const exitCode = Number(Buffer.concat(codeText).toString().trim());
      if (finished.kind !== "exit" || finished.code !== 0 || !Number.isInteger(exitCode))
        throw new EnvironmentError("infrastructure", "Kubernetes exec result could not be read");
      return { exitCode, output: Buffer.concat(chunks).toString("utf8") };
    } catch (error) {
      if (signal.aborted) await this.cancel(instance, pod, execId);
      throw error instanceof Error && !(error instanceof EnvironmentError) && !signal.aborted
        ? this.mapError(error, signal)
        : error;
    }
  }

  /** Cancel = kill the process group; the Pod is destroyed only if even that fails (ADR 0008). */
  private async cancel(instance: EnvironmentInstance, pod: string, execId: string) {
    const stop = AbortSignal.timeout(30_000);
    let killed = false;
    try {
      const outcome = await this.api.exec({
        pod,
        argv: ["/bin/sh", "-c", killScript, "overlord", execId],
        signal: stop,
        onStdout: () => {},
      });
      killed = outcome.kind === "exit" && outcome.code === 0;
    } catch {
      killed = false;
    }
    if (!killed) await this.destroy(instance, AbortSignal.timeout(60_000)).catch(() => {});
  }

  private owned(pod: PodManifest, expected?: EnvironmentInstance): PodManifest {
    if (pod.metadata.annotations?.[ownerAnnotation] !== this.owner)
      throw new EnvironmentError(
        "policy_denied",
        "Kubernetes resource is owned by another installation",
      );
    if (
      expected &&
      (pod.metadata.labels?.[instanceLabel] !== instanceHash(expected.id) ||
        this.metadata(pod).fingerprint !== expected.fingerprint ||
        JSON.stringify(this.metadata(pod).scope) !== JSON.stringify(expected.scope))
    )
      throw new EnvironmentError(
        "policy_denied",
        "Kubernetes resource identity/configuration mismatch",
      );
    return pod;
  }

  private metadata(pod: PodManifest): EnvironmentInstance {
    try {
      const metadata = JSON.parse(
        pod.metadata.annotations[instanceAnnotation],
      ) as EnvironmentInstance;
      if (!metadata.id || !metadata.scope || !metadata.fingerprint) throw new Error("incomplete");
      return metadata;
    } catch {
      throw new EnvironmentError("infrastructure", "Kubernetes resource metadata is invalid");
    }
  }

  private instanceOf(pod: PodManifest, expected?: EnvironmentInstance): EnvironmentInstance {
    return {
      ...(expected ? this.metadata(pod) : this.metadata(pod)),
      providerResourceId: pod.metadata.name,
      state: podState(pod),
    };
  }

  private mapError(error: unknown, signal: AbortSignal): unknown {
    if (signal.aborted || error instanceof EnvironmentError) return error;
    if (error instanceof KubeError) {
      // Full right now, not forbidden forever: the core retries with backoff (ADR 0012, punto 4).
      if (error.status === 403 && /exceeded quota/i.test(error.message))
        return new CapacityUnavailable(`Kubernetes quota is full: ${error.message}`);
      if (error.status === 403 || error.status === 422)
        return new EnvironmentError(
          "policy_denied",
          `Kubernetes rejected the request: ${error.message}`,
        );
      return new EnvironmentError(
        "infrastructure",
        `Kubernetes API error (${error.status}): ${error.message}`,
      );
    }
    return new EnvironmentError("infrastructure", "Kubernetes API transport failed");
  }
}
