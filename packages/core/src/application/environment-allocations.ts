import type { StageReporter } from "./execution-ports.js";
import { isOpenWork } from "../domain/works.js";
import {
  allocationFingerprintInput,
  allocationScope,
  EnvironmentError,
  type Allocation,
  type CleanupPolicy,
  type EnvironmentLifecyclePolicy,
  type EnvironmentRecord,
  type TimeoutPolicy,
  type WorkspaceMaterializationPolicy,
} from "../domain/environment-policy.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type { Work } from "../domain/orchestration.js";
import type {
  ExecutionBackend,
  EnvironmentSpec,
  WorkspaceManager,
  Command,
} from "./execution-ports.js";

import type {
  AllocatedEnvironment,
  EnvironmentLease,
  EnvironmentStores,
} from "./environment-ports.js";

import { EnvironmentLocks } from "./environment-locks.js";
import { EnvironmentRecords } from "./environment-records.js";

/** Which compute an execution runs in: allocating, reusing and letting go of it. */
export class EnvironmentAllocations {
  private readonly stores: EnvironmentStores;
  private readonly workspaces: WorkspaceManager;
  private readonly newId: () => string;
  private readonly hash: (input: string) => string;
  private readonly clock: () => number;
  private readonly lifecycle: EnvironmentLifecyclePolicy;
  private readonly cleanup: CleanupPolicy;
  private readonly materialization: WorkspaceMaterializationPolicy;
  private readonly timeouts: TimeoutPolicy;
  private readonly locks: EnvironmentLocks;
  private readonly records: EnvironmentRecords;
  constructor(options: {
    stores: EnvironmentStores;
    workspaces: WorkspaceManager;
    newId: () => string;
    hash: (input: string) => string;
    clock: () => number;
    lifecycle: EnvironmentLifecyclePolicy;
    cleanup: CleanupPolicy;
    materialization: WorkspaceMaterializationPolicy;
    timeouts: TimeoutPolicy;
    locks: EnvironmentLocks;
    records: EnvironmentRecords;
  }) {
    this.stores = options.stores;
    this.workspaces = options.workspaces;
    this.newId = options.newId;
    this.hash = options.hash;
    this.clock = options.clock;
    this.lifecycle = options.lifecycle;
    this.cleanup = options.cleanup;
    this.materialization = options.materialization;
    this.timeouts = options.timeouts;
    this.locks = options.locks;
    this.records = options.records;
  }

  /** The Work's own environments (not a Task's); with `free`, only those no allocation is using. */
  private workEnvironments(workId: string, free: boolean): EnvironmentRecord[] {
    return this.stores.environments
      .listEnvironments(workId)
      .filter(
        (record) =>
          !record.taskId &&
          record.instance.state !== "terminated" &&
          !(free && this.records.inUse(record)),
      );
  }

  /**
   * The Work's one environment serves several executions at once: its backend runs commands side by side, the
   * workspace is not shared across environments, and the environment lives as long as the Work.
   */
  private joint(work: Work): boolean {
    if (this.sharesWorkspace(work)) return false;
    if (work.route.policies.environmentLifecycle.mode !== "per_work") return false;
    return (
      this.records.backend(work.route.environment.backend).capabilities().concurrentExec === true
    );
  }

  /** Whether Tasks of this Work may run at the same time: on a shared workspace, or inside its one environment. */
  runsTasksInParallel(work: Work): boolean {
    return this.sharesWorkspace(work) || this.joint(work);
  }

  /** Whether Tasks of this Work may run in parallel on its workspace (provider capability). */
  sharesWorkspace(work: Work): boolean {
    return this.workspaces.sharesAcrossEnvironments?.(work) ?? false;
  }

  execute(workId: string, executionId: string, command: Command, signal: AbortSignal) {
    const allocation = this.stores.environments.getAllocation(executionId);
    if (!allocation || allocation.workId !== workId || allocation.status !== "active")
      throw new EnvironmentError("policy_denied", "Active execution allocation required");
    const record = this.stores.environments.getEnvironment(allocation.environmentId);
    if (!record || record.workId !== workId || record.instance.state === "terminated")
      throw new EnvironmentError("policy_denied", "Execution environment unavailable");
    return this.records.backend(record.instance.backend).exec(record.instance, command, signal);
  }

  /** The scope the execution's compute belongs to; a persistent one is taken for this Work alone. */
  private claimScope(work: Work, executionId: string) {
    const workId = work.id;
    const scope = allocationScope(work, executionId);
    if (
      scope.kind === "persistent" &&
      !this.stores.environments.claimPersistentScope({
        key: scope.key,
        principalId: scope.principalId!,
        tenantId: scope.tenantId,
        workId,
        createdAt: new Date(this.clock()).toISOString(),
      })
    )
      throw new EnvironmentError(
        "policy_denied",
        "Persistent scope is owned by another Work; cross-work reuse denied",
      );
    return scope;
  }

  /** What an environment has to match to serve this Work on this backend. */
  private fingerprint(work: Work, workspace: WorkspaceInstance, backendConfiguration: unknown) {
    return this.hash(
      JSON.stringify({
        requirements: allocationFingerprintInput(work, workspace.id, workspace.location),
        backend: backendConfiguration,
      }),
    );
  }

  /** The same execution asking again gets the environment it already holds, if that is still good. */
  private async resume({
    prior,
    work,
    taskId,
    lease,
    signal: operationSignal,
    backend,
    backendConfiguration,
  }: {
    prior: Allocation;
    work: Work;
    taskId: string | undefined;
    lease: EnvironmentLease;
    signal: AbortSignal;
    backend: ExecutionBackend;
    backendConfiguration: unknown;
  }): Promise<AllocatedEnvironment> {
    const workId = work.id;
    if (
      prior.workId !== workId ||
      (prior.taskId ?? "") !== (taskId ?? "") ||
      prior.status !== "active"
    )
      throw new EnvironmentError("conflict", "Execution allocation is not active for this Work");
    const record = this.stores.environments.getEnvironment(prior.environmentId)!;
    let workspace = this.stores.environments.getWorkspaceInstance(workId)!;
    if (!workspace)
      throw new EnvironmentError(
        "policy_denied",
        "Durable workspace metadata missing; manual recovery required",
      );
    const current = workspace;
    const restored = await this.locks.workspaceLease(
      workId,
      taskId,
      lease,
      operationSignal,
      async (workLease, workSignal) => {
        const next = await this.workspaces.restore(work, current, workSignal);
        if (next) {
          this.validateRestored(current, next);
          this.stores.environments.updateWorkspaceInstance(next, workLease, this.clock());
        }
        return next;
      },
    );
    if (restored) workspace = restored;
    const currentFingerprint = this.fingerprint(work, workspace, backendConfiguration);
    if (record.instance.fingerprint !== currentFingerprint)
      throw new EnvironmentError(
        "conflict",
        "Active environment configuration changed; release before retry",
      );
    const inspected = await backend.inspect(record.instance, operationSignal);
    if (inspected.state !== "ready" || this.clock() >= Date.parse(record.instance.expiresAt))
      throw new EnvironmentError(
        "conflict",
        "Active execution lost its environment; reconcile before retry",
      );
    return { allocation: prior, environment: record.instance, workspace };
  }

  /** The Work has one workspace; a Task allocation prepares it under the Work's own lease (ADR 0022). */
  private prepareWorkspace(
    work: Work,
    taskId: string | undefined,
    lease: EnvironmentLease,
    operationSignal: AbortSignal,
  ): Promise<WorkspaceInstance> {
    const workId = work.id;
    return this.locks.workspaceLease(
      workId,
      taskId,
      lease,
      operationSignal,
      async (workLease, workSignal) => {
        let current = this.stores.environments.getWorkspaceInstance(workId);
        const materialization = this.materialization.decide(work, current);
        if (materialization.action === "reject")
          throw new EnvironmentError("policy_denied", materialization.reason);
        this.stores.environments.auditEnvironment(
          workId,
          null,
          `workspace.${materialization.action}`,
          materialization.reason,
          new Date(this.clock()).toISOString(),
        );
        if (materialization.action === "restore" && current) {
          const restored = await this.workspaces.restore(work, current, workSignal);
          if (restored) {
            this.validateRestored(current, restored);
            this.stores.environments.updateWorkspaceInstance(restored, workLease, this.clock());
            current = restored;
          }
        } else {
          current = await this.workspaces.materialize(work, work.route.workspace, workSignal);
          this.stores.environments.saveWorkspaceInstance(current, workLease, this.clock());
        }
        return current!;
      },
    );
  }

  /** Creates the compute when the decision asks for it and activates the allocation, or undoes both. */
  private async provision({
    decision,
    record,
    allocation,
    backend,
    workspace,
    lease,
    signal: operationSignal,
    stage,
  }: {
    stage?: StageReporter;
    decision: ReturnType<EnvironmentLifecyclePolicy["decide"]>["action"];
    record: EnvironmentRecord;
    allocation: Allocation;
    backend: ExecutionBackend;
    workspace: WorkspaceInstance;
    lease: EnvironmentLease;
    signal: AbortSignal;
  }): Promise<AllocatedEnvironment> {
    const fingerprint = record.instance.fingerprint;
    try {
      if (decision === "provision") {
        const spec: EnvironmentSpec = {
          instanceId: record.instance.id,
          definition: record.definition,
          scope: record.instance.scope,
          fingerprint,
          expiresAt: record.instance.expiresAt,
          workspace,
        };
        const provisioned = await backend.provision(spec, operationSignal, stage);
        if (
          provisioned.id !== record.instance.id ||
          !provisioned.providerResourceId ||
          provisioned.fingerprint !== fingerprint ||
          provisioned.backend !== record.instance.backend ||
          provisioned.definitionId !== record.instance.definitionId ||
          provisioned.definitionVersion !== record.instance.definitionVersion ||
          provisioned.scope.kind !== record.instance.scope.kind ||
          provisioned.scope.key !== record.instance.scope.key ||
          provisioned.scope.tenantId !== record.instance.scope.tenantId ||
          provisioned.scope.principalId !== record.instance.scope.principalId ||
          provisioned.expiresAt !== record.instance.expiresAt ||
          provisioned.state !== "ready" ||
          this.clock() >= Date.parse(record.instance.expiresAt)
        )
          throw new EnvironmentError(
            "infrastructure",
            "Backend returned incompatible or expired provisioned instance",
          );
        record.instance.providerResourceId = provisioned.providerResourceId;
      }
      record.instance.state = "busy";
      record.idleSince = null;
      record.error = null;
      allocation.status = "active";
      this.stores.uow.transaction(() => {
        this.records.save(record, lease);
        this.stores.environments.saveAllocation(allocation, lease, this.clock());
      });
      return { allocation, environment: record.instance, workspace };
    } catch (error) {
      allocation.status = "failed";
      this.stores.environments.saveAllocation(allocation, lease, this.clock());
      record.error = "Allocation failed; cleanup required";
      await this.records
        .terminate(
          record,
          lease,
          AbortSignal.timeout(this.timeouts.limits().cleanupMs),
          record.error,
        )
        .catch(() => {});
      throw error;
    }
  }

  allocate(
    workId: string,
    executionId: string,
    signal: AbortSignal,
    taskId?: string,
    stage?: StageReporter,
  ): Promise<AllocatedEnvironment> {
    if (!executionId.trim())
      return Promise.reject(new EnvironmentError("policy_denied", "Execution ID required"));
    return this.locks.locked(
      workId,
      signal,
      async (lease, operationSignal) => {
        const work = this.stores.works.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        if (!isOpenWork(work)) throw new EnvironmentError("policy_denied", "Work is terminal");
        const backend = this.records.backend(work.route.environment.backend);
        this.checkCapabilities(backend, work);
        const backendConfiguration = backend.configurationKey(work.route.environment);
        const scope = this.claimScope(work, executionId);
        const found = this.stores.environments.getAllocation(executionId);
        // A failed allocation of the same execution (no room on the backend) may be tried again from scratch.
        if (
          found?.status === "failed" &&
          (found.workId !== workId || (found.taskId ?? "") !== (taskId ?? ""))
        )
          throw new EnvironmentError(
            "conflict",
            "Execution allocation is not active for this Work",
          );
        const prior = found?.status === "failed" ? null : found;
        if (prior)
          return this.resume({
            prior,
            work,
            taskId,
            lease,
            signal: operationSignal,
            backend,
            backendConfiguration,
          });
        const records = this.stores.environments
          .listEnvironments(workId)
          .filter(
            (record) =>
              (record.taskId ?? "") === (taskId ?? "") && record.instance.state !== "terminated",
          );
        // One execution at a time per Task (and per Work); a Task never blocks the Work's own execution.
        if (
          this.stores.environments
            .listEnvironments(workId)
            .some((record) =>
              this.stores.environments
                .allocationsForEnvironment(record.instance.id)
                .some(
                  (allocation) =>
                    ["active", "allocating"].includes(allocation.status) &&
                    (allocation.taskId ?? "") === (taskId ?? ""),
                ),
            )
        )
          throw new EnvironmentError("conflict", "Work already has an active allocation");
        stage?.("Workspace and repositories");
        const workspace = await this.prepareWorkspace(work, taskId, lease, operationSignal);
        stage?.("Look for an environment to reuse");
        const fingerprint = this.fingerprint(work, workspace, backendConfiguration);
        const candidates: EnvironmentRecord[] = [];
        for (const record of records) {
          const inspected = await this.records
            .backend(record.instance.backend)
            .inspect(record.instance, operationSignal);
          if (inspected.state === "terminated") {
            record.instance.state = "terminated";
            this.records.save(record, lease);
          } else if (inspected.state === "ready") candidates.push(record);
          else {
            record.instance.state = "unhealthy";
            this.records.save(record, lease);
          }
        }
        // Tasks that cannot run in parallel on the Work's workspace take turns in the Work's own environment when
        // it is free, instead of each starting compute of its own. Its owner (the Work) keeps managing it.
        const joint = this.joint(work);
        const lent =
          taskId && !this.sharesWorkspace(work) ? this.workEnvironments(workId, !joint) : [];
        for (const record of lent) {
          const inspected = await this.records
            .backend(record.instance.backend)
            .inspect(record.instance, operationSignal);
          if (inspected.state === "ready") candidates.push(record);
        }
        const decision = this.lifecycle.decide(
          { work, executionId, fingerprint, workspaceId: workspace.id, now: this.clock(), joint },
          candidates,
        );
        for (const record of records) {
          // An environment another execution is running in is never retired from under it.
          if (
            record.instance.state !== "terminated" &&
            !(decision.action === "reuse" && record.instance.id === decision.instanceId) &&
            !this.records.inUse(record)
          )
            await this.records.terminate(
              record,
              lease,
              operationSignal,
              "Retiring incompatible or expired environment",
            );
        }
        let record: EnvironmentRecord;
        if (decision.action === "reuse")
          record = candidates.find((candidate) => candidate.instance.id === decision.instanceId)!;
        else {
          const now = this.clock();
          record = {
            instance: {
              id: this.newId(),
              backend: work.route.environment.backend,
              providerResourceId: "",
              definitionId: work.route.environment.id,
              definitionVersion: work.route.environment.version,
              fingerprint,
              scope,
              state: "provisioning",
              createdAt: new Date(now).toISOString(),
              expiresAt: new Date(
                now + work.route.policies.environmentLifecycle.maxLifetimeMs,
              ).toISOString(),
            },
            definition: work.route.environment,
            workId,
            ...(taskId && { taskId }),
            workspaceId: workspace.id,
            idleTimeoutMs: work.route.policies.environmentLifecycle.idleTimeoutMs,
            idleSince: null,
            updatedAt: new Date(now).toISOString(),
            error: null,
          };
        }
        stage?.(decision.action === "reuse" ? "Reuse environment" : "New environment");
        const allocation: Allocation = {
          executionId,
          workId,
          ...(taskId && { taskId }),
          environmentId: record.instance.id,
          status: "allocating",
        };
        this.stores.uow.transaction(() => {
          // Another operation holds a different lease, so a lent environment is checked again where it is taken.
          if (lent.includes(record) && !joint && this.records.inUse(record))
            throw new EnvironmentError("conflict", "Work environment is in use");
          this.records.save(record, lease);
          this.stores.environments.saveAllocation(allocation, lease, this.clock());
          this.records.audit(record, decision.action, decision.reason);
        });
        return this.provision({
          stage,
          decision: decision.action,
          record,
          allocation,
          backend,
          workspace,
          lease,
          signal: operationSignal,
        });
      },
      taskId,
    );
  }

  /** With `idleTimeoutMs`, a shared environment that goes idle stops after that, if sooner than its own limit. */
  release(executionId: string, signal: AbortSignal, idleTimeoutMs?: number): Promise<void> {
    const allocation = this.stores.environments.getAllocation(executionId);
    if (!allocation)
      return Promise.reject(new EnvironmentError("not_found", "Allocation not found"));
    return this.locks.locked(
      allocation.workId,
      signal,
      async (lease, operationSignal) => {
        const current = this.stores.environments.getAllocation(executionId)!;
        const record = this.stores.environments.getEnvironment(current.environmentId)!;
        if (current.status === "released") {
          if (record.instance.state === "terminating")
            await this.records.terminate(
              record,
              lease,
              operationSignal,
              "Retrying release cleanup",
            );
          return;
        }
        if (current.status !== "active")
          throw new EnvironmentError("conflict", "Allocation is not active");
        current.status = "released";
        if (record.instance.scope.kind === "execution") {
          record.instance.state = "terminating";
          this.stores.uow.transaction(() => {
            this.records.save(record, lease);
            this.stores.environments.saveAllocation(current, lease, this.clock());
          });
          await this.records.terminate(record, lease, operationSignal, "Execution released");
        } else {
          // Another execution may still be running in the same environment; it goes idle with the last one.
          const stillUsed = this.stores.environments
            .allocationsForEnvironment(record.instance.id)
            .some(
              (entry) =>
                entry.executionId !== executionId &&
                ["active", "allocating"].includes(entry.status),
            );
          if (stillUsed) {
            this.stores.environments.saveAllocation(current, lease, this.clock());
            this.records.audit(
              record,
              "release",
              "Execution released; the environment is still in use",
            );
            return;
          }
          record.instance.state = "idle";
          record.idleSince = new Date(this.clock()).toISOString();
          if (idleTimeoutMs !== undefined && idleTimeoutMs < record.idleTimeoutMs)
            record.idleTimeoutMs = idleTimeoutMs;
          this.stores.uow.transaction(() => {
            this.records.save(record, lease);
            this.stores.environments.saveAllocation(current, lease, this.clock());
          });
          const cleanup = this.cleanup.decide(
            record,
            this.stores.works.getWork(record.workId),
            this.clock(),
          );
          if (cleanup.terminate)
            await this.records.terminate(record, lease, operationSignal, cleanup.reason);
          else {
            this.records.save(record, lease);
            this.records.audit(record, "idle", "Execution released; compute retained within TTL");
          }
        }
      },
      allocation.taskId,
    );
  }

  abortAllocation(executionId: string, signal: AbortSignal): Promise<void> {
    const allocation = this.stores.environments.getAllocation(executionId);
    if (!allocation) return Promise.resolve();
    return this.locks.locked(
      allocation.workId,
      signal,
      async (lease, operationSignal) => {
        const record = this.stores.environments.getEnvironment(allocation.environmentId);
        // Stopping the compute would stop the executions that share it; only this one is let go.
        const shared =
          record &&
          this.stores.environments
            .allocationsForEnvironment(record.instance.id)
            .some(
              (entry) =>
                entry.executionId !== executionId &&
                ["active", "allocating"].includes(entry.status),
            );
        if (shared) {
          const current = this.stores.environments.getAllocation(executionId)!;
          current.status = "released";
          this.stores.environments.saveAllocation(current, lease, this.clock());
          return;
        }
        if (record && record.instance.state !== "terminated")
          await this.records.terminate(
            record,
            lease,
            operationSignal,
            "Interrupted or canceled execution; compute must stop",
          );
      },
      allocation.taskId,
    );
  }

  private validateRestored(previous: WorkspaceInstance, restored: WorkspaceInstance) {
    if (
      restored.id !== previous.id ||
      restored.workId !== previous.workId ||
      restored.location !== previous.location ||
      restored.definitionId !== previous.definitionId ||
      restored.artifactRef ||
      restored.state === "archived"
    )
      throw new EnvironmentError("infrastructure", "Restored workspace identity mismatch");
  }

  private checkCapabilities(backend: ExecutionBackend, work: Work): void {
    const capabilities = backend.capabilities();
    const supported: Record<string, boolean> = {
      exec: capabilities.exec,
      persistent_volume: capabilities.persistentVolume,
      browser: capabilities.browser === true,
    };
    for (const capability of ["persistent_volume", ...work.route.environment.capabilities]) {
      if (supported[capability] !== true)
        throw new EnvironmentError(
          "unsupported_capability",
          `Backend lacks required capability: ${capability}`,
        );
    }
  }
}
