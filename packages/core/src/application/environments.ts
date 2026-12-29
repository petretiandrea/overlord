import type { StageReporter } from "./execution-ports.js";
import { isClosedWork } from "../domain/works.js";
import {
  ArchiveClosedWorkspaces,
  BoundedEnvironmentCleanup,
  BoundedEnvironmentTimeouts,
  DefaultEnvironmentLifecycle,
  EnvironmentError,
  IsolatedWorkMaterialization,
  type CleanupPolicy,
  type EnvironmentLifecyclePolicy,
  type TimeoutPolicy,
  type WorkspaceMaterializationPolicy,
  type WorkspaceRetentionPolicy,
  type PersistentScope,
} from "../domain/environment-policy.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type { Work } from "../domain/orchestration.js";
import type { ExecutionBackend, WorkspaceManager, Command } from "./execution-ports.js";
import type {
  AllocatedEnvironment,
  EnvironmentLease,
  EnvironmentStores,
  ReconciliationReport,
} from "./environment-ports.js";
import type { PageRequest } from "./persistence.js";

export * from "./environment-ports.js";

import { EnvironmentLocks } from "./environment-locks.js";
import { EnvironmentRecords } from "./environment-records.js";
import { EnvironmentAllocations } from "./environment-allocations.js";
import { WorkspaceCustody } from "./environment-workspaces.js";
import { EnvironmentReconciler } from "./environment-reconciler.js";

export interface EnvironmentServiceOptions {
  stores: EnvironmentStores;
  backends: ReadonlyMap<string, ExecutionBackend>;
  workspaces: WorkspaceManager;
  newId: () => string;
  hash: (input: string) => string;
  clock?: () => number;
  lifecycle?: EnvironmentLifecyclePolicy;
  cleanup?: CleanupPolicy;
  materialization?: WorkspaceMaterializationPolicy;
  timeouts?: TimeoutPolicy;
  retention?: WorkspaceRetentionPolicy;
}

/** Manages compute and durable workspaces; does not schedule or invoke agents. */
export class EnvironmentService {
  private readonly stores: EnvironmentStores;
  private readonly workspaces: WorkspaceManager;
  private readonly clock: () => number;
  private readonly locks: EnvironmentLocks;
  private readonly records: EnvironmentRecords;
  private readonly allocations: EnvironmentAllocations;
  private readonly custody: WorkspaceCustody;
  private readonly reconciler: EnvironmentReconciler;
  constructor({
    stores,
    backends,
    workspaces,
    newId,
    hash,
    clock = Date.now,
    lifecycle = new DefaultEnvironmentLifecycle(),
    cleanup = new BoundedEnvironmentCleanup(),
    materialization = new IsolatedWorkMaterialization(),
    timeouts = new BoundedEnvironmentTimeouts(),
    retention = new ArchiveClosedWorkspaces(),
  }: EnvironmentServiceOptions) {
    this.stores = stores;
    this.workspaces = workspaces;
    this.clock = clock;
    this.locks = new EnvironmentLocks({ stores, newId, clock, timeouts });
    this.records = new EnvironmentRecords({ stores, backends, clock });
    const shared = { stores, clock, locks: this.locks, records: this.records };
    this.allocations = new EnvironmentAllocations({
      ...shared,
      workspaces,
      newId,
      hash,
      lifecycle,
      cleanup,
      materialization,
      timeouts,
    });
    this.custody = new WorkspaceCustody({
      stores,
      workspaces,
      clock,
      retention,
      locks: this.locks,
    });
    this.reconciler = new EnvironmentReconciler({ ...shared, backends, cleanup, timeouts });
  }

  list(workId?: string) {
    return this.stores.environments.listEnvironments(workId);
  }

  workspace(workId: string) {
    return this.stores.environments.getWorkspaceInstance(workId);
  }

  scopes() {
    return this.stores.environments.listPersistentScopes();
  }

  pageEnvironments(page: PageRequest) {
    return this.stores.environments.pageEnvironments(page);
  }

  pageScopes(page: PageRequest) {
    return this.stores.environments.pagePersistentScopes(page);
  }

  auditLog(workId: string) {
    return this.stores.environments.listEnvironmentAudit(workId);
  }

  async finalizeWork(workId: string, signal: AbortSignal): Promise<void> {
    // Each Task's environments are stopped under that Task's own lease; the Work's own come last, with the
    // durable workspace.
    const taskIds = [
      ...new Set(
        this.stores.environments
          .listEnvironments(workId)
          .flatMap((record) => (record.taskId ? [record.taskId] : [])),
      ),
    ];
    for (const taskId of taskIds)
      await this.locks.locked(
        workId,
        signal,
        async (lease, operationSignal) => {
          const work = this.stores.works.getWork(workId);
          if (!work || !isClosedWork(work)) return;
          for (const record of this.stores.environments.listEnvironments(workId))
            if (
              record.taskId === taskId &&
              record.instance.state !== "terminated" &&
              !(record.instance.scope.kind === "persistent" && work.status === "completed")
            )
              await this.records.terminate(
                record,
                lease,
                operationSignal,
                "Work closed; finalize durable workspace",
              );
        },
        taskId,
      );
    return this.locks.locked(workId, signal, async (_lease, operationSignal) => {
      const work = this.stores.works.getWork(workId);
      if (!work || !isClosedWork(work)) return;
      for (const record of this.stores.environments.listEnvironments(workId)) {
        if (
          !record.taskId &&
          record.instance.state !== "terminated" &&
          !(record.instance.scope.kind === "persistent" && work.status === "completed")
        )
          await this.records.terminate(
            record,
            _lease,
            operationSignal,
            "Work closed; finalize durable workspace",
          );
      }
      if (this.stores.environments.getWorkspaceInstance(workId))
        await this.workspaces.finalize(work, operationSignal);
    });
  }

  terminateEnvironment(id: string, signal: AbortSignal, force = false): Promise<void> {
    const record = this.stores.environments.getEnvironment(id);
    if (!record) return Promise.reject(new EnvironmentError("not_found", "Environment not found"));
    return this.locks.locked(
      record.workId,
      signal,
      async (lease, operationSignal) => {
        const current = this.stores.environments.getEnvironment(id)!;
        if (current.instance.state === "terminated") return;
        if (
          !force &&
          this.stores.environments
            .allocationsForEnvironment(id)
            .some((allocation) => ["active", "allocating"].includes(allocation.status))
        )
          throw new EnvironmentError(
            "conflict",
            "Active allocation requires explicit force termination",
          );
        await this.records.terminate(
          current,
          lease,
          operationSignal,
          force ? "Explicit forced environment termination" : "Manual environment termination",
        );
      },
      record.taskId,
    );
  }

  releaseScope(key: Pick<PersistentScope, "key" | "principalId" | "tenantId">): void {
    const scope = this.scopes().find(
      (scope) =>
        scope.key === key.key &&
        scope.principalId === key.principalId &&
        scope.tenantId === key.tenantId,
    );
    if (!scope) throw new EnvironmentError("not_found", "Persistent scope not found");
    this.locks.withConfigurationLock(scope.workId, (lease) =>
      this.stores.uow.transaction(() => {
        const work = this.stores.works.getWork(scope.workId);
        if (
          !work ||
          !isClosedWork(work) ||
          this.list(scope.workId).some((record) => record.instance.state !== "terminated")
        )
          throw new EnvironmentError(
            "conflict",
            "Close Work and terminate compute before releasing scope ownership",
          );
        // withConfigurationLock owns the only Work lease; deletion additionally matches full identity.
        this.stores.environments.deletePersistentScope(scope, lease, this.clock());
        this.stores.environments.auditEnvironment(
          scope.workId,
          null,
          "scope.release",
          "Explicit release after compute termination; no cross-work compute sharing",
          new Date(this.clock()).toISOString(),
        );
      }),
    );
  }
  withConfigurationLock<T>(workId: string, operation: (lease: EnvironmentLease) => T): T {
    return this.locks.withConfigurationLock(workId, operation);
  }
  /** Whether Tasks of this Work may run at the same time: on a shared workspace, or inside its one environment. */
  runsTasksInParallel(work: Work): boolean {
    return this.allocations.runsTasksInParallel(work);
  }
  /** Whether Tasks of this Work may run in parallel on its workspace (provider capability). */
  sharesWorkspace(work: Work): boolean {
    return this.allocations.sharesWorkspace(work);
  }
  execute(workId: string, executionId: string, command: Command, signal: AbortSignal) {
    return this.allocations.execute(workId, executionId, command, signal);
  }
  allocate(
    workId: string,
    executionId: string,
    signal: AbortSignal,
    taskId?: string,
    stage?: StageReporter,
  ): Promise<AllocatedEnvironment> {
    return this.allocations.allocate(workId, executionId, signal, taskId, stage);
  }
  /** With `idleTimeoutMs`, a shared environment that goes idle stops after that, if sooner than its own limit. */
  release(executionId: string, signal: AbortSignal, idleTimeoutMs?: number): Promise<void> {
    return this.allocations.release(executionId, signal, idleTimeoutMs);
  }
  abortAllocation(executionId: string, signal: AbortSignal): Promise<void> {
    return this.allocations.abortAllocation(executionId, signal);
  }
  workspaceInventory() {
    return this.custody.workspaceInventory();
  }
  pageWorkspaceInventory(page: PageRequest) {
    return this.custody.pageWorkspaceInventory(page);
  }
  /** Serializes checkout changes with lifecycle operations; files remain in same workspace. */
  updateWorkspace(
    workId: string,
    signal: AbortSignal,
    change: (workspace: WorkspaceInstance, signal: AbortSignal, save: () => void) => Promise<void>,
  ) {
    return this.custody.updateWorkspace(workId, signal, change);
  }
  archiveWorkspace(workId: string, signal: AbortSignal, manual = false) {
    return this.custody.archiveWorkspace(workId, signal, manual);
  }
  /** Frees the storage of an archived workspace and forgets it; a reopened Work gets a new one. */
  releaseWorkspace(workId: string, signal: AbortSignal, manual = false): Promise<void> {
    return this.custody.releaseWorkspace(workId, signal, manual);
  }
  /**
   * Frees the folder of a closed Work now, without waiting for the retention time: archives it when it is not yet,
   * then releases the storage. A reopened Work gets a new, empty folder.
   */
  freeWorkspace(workId: string, signal: AbortSignal): Promise<void> {
    return this.custody.freeWorkspace(workId, signal);
  }
  retainClosedWorkspaces(signal: AbortSignal) {
    return this.custody.retainClosedWorkspaces(signal);
  }
  reconcile(signal: AbortSignal): Promise<ReconciliationReport> {
    return this.reconciler.reconcile(signal);
  }
  close(): Promise<void> {
    return this.locks.close();
  }
}
