import { isClosedWork, isOpenWork } from "../domain/works.js";
import {
  allocationFingerprintInput,
  allocationScope,
  ArchiveClosedWorkspaces,
  BoundedEnvironmentCleanup,
  BoundedEnvironmentTimeouts,
  DefaultEnvironmentLifecycle,
  EnvironmentError,
  IsolatedWorkMaterialization,
  type Allocation,
  type CleanupPolicy,
  type EnvironmentLifecyclePolicy,
  type EnvironmentRecord,
  type TimeoutPolicy,
  type WorkspaceMaterializationPolicy,
  type WorkspaceRetentionPolicy,
  type PersistentScope,
} from "../domain/environment-policy.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type { Work } from "../domain/orchestration.js";
import type { ExecutionBackend, EnvironmentSpec, WorkspaceManager } from "./execution-ports.js";

export * from "./environment-ports.js";
import type {
  AllocatedEnvironment,
  EnvironmentLease,
  EnvironmentStores,
  ReconciliationReport,
} from "./environment-ports.js";
import type { PageRequest } from "./persistence.js";

/** Manages compute and durable workspaces; does not schedule or invoke agents. */
export class EnvironmentService {
  private readonly active = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();
  constructor(
    private readonly stores: EnvironmentStores,
    private readonly backends: ReadonlyMap<string, ExecutionBackend>,
    private readonly workspaces: WorkspaceManager,
    private readonly newId: () => string,
    private readonly hash: (input: string) => string,
    private readonly clock: () => number = Date.now,
    private readonly lifecycle: EnvironmentLifecyclePolicy = new DefaultEnvironmentLifecycle(),
    private readonly cleanup: CleanupPolicy = new BoundedEnvironmentCleanup(),
    private readonly materialization: WorkspaceMaterializationPolicy = new IsolatedWorkMaterialization(),
    private readonly timeouts: TimeoutPolicy = new BoundedEnvironmentTimeouts(),
    private readonly retention: WorkspaceRetentionPolicy = new ArchiveClosedWorkspaces(),
  ) {}

  list(workId?: string) {
    return this.stores.environments.listEnvironments(workId);
  }
  workspace(workId: string) {
    return this.stores.environments.getWorkspaceInstance(workId);
  }
  scopes() {
    return this.stores.environments.listPersistentScopes();
  }
  workspaceInventory() {
    // Only existing workspaces: a released one is forgotten, and a Work without one has nothing to report.
    return this.stores.environments
      .listWorkspaceInstances()
      .flatMap((item) => this.inventory(item));
  }
  pageWorkspaceInventory(page: PageRequest) {
    const { items, next } = this.stores.environments.pageWorkspaceInstances(page);
    return { items: items.flatMap((item) => this.inventory(item)), next };
  }
  pageEnvironments(page: PageRequest) {
    return this.stores.environments.pageEnvironments(page);
  }
  pageScopes(page: PageRequest) {
    return this.stores.environments.pagePersistentScopes(page);
  }
  private inventory(workspace: WorkspaceInstance) {
    const work = this.stores.works.getWork(workspace.workId);
    if (!work) return [];
    return [
      {
        workId: work.id,
        workStatus: work.status,
        workspace,
        retention: this.retention.decide(
          work,
          workspace,
          this.list(work.id).some((record) => record.instance.state !== "terminated"),
          this.clock(),
        ),
      },
    ];
  }
  auditLog(workId: string) {
    return this.stores.environments.listEnvironmentAudit(workId);
  }
  withConfigurationLock<T>(workId: string, operation: (lease: EnvironmentLease) => T): T {
    this.shutdown.signal.throwIfAborted();
    const lease = { workId, owner: this.newId() };
    if (
      !this.stores.environments.acquireEnvironmentLease(
        lease,
        this.clock(),
        this.clock() + this.timeouts.limits().leaseMs,
      )
    )
      throw new EnvironmentError("conflict", "Work environment operation already in progress");
    try {
      return operation(lease);
    } finally {
      this.stores.environments.releaseEnvironmentLease(lease);
    }
  }

  /** The Work's own environments (not a Task's); with `free`, only those no allocation is using. */
  private workEnvironments(workId: string, free: boolean): EnvironmentRecord[] {
    return this.stores.environments
      .listEnvironments(workId)
      .filter(
        (record) =>
          !record.taskId && record.instance.state !== "terminated" && !(free && this.inUse(record)),
      );
  }
  private inUse(record: EnvironmentRecord): boolean {
    return this.stores.environments
      .allocationsForEnvironment(record.instance.id)
      .some((allocation) => ["active", "allocating"].includes(allocation.status));
  }
  /**
   * The Work's one environment serves several executions at once: its backend runs commands side by side, the
   * workspace is not shared across environments, and the environment lives as long as the Work.
   */
  private joint(work: Work): boolean {
    if (this.sharesWorkspace(work)) return false;
    if (work.route.policies.environmentLifecycle.mode !== "per_work") return false;
    return this.backend(work.route.environment.backend).capabilities().concurrentExec === true;
  }
  /** Whether Tasks of this Work may run at the same time: on a shared workspace, or inside its one environment. */
  runsTasksInParallel(work: Work): boolean {
    return this.sharesWorkspace(work) || this.joint(work);
  }
  /** Serializes checkout changes with lifecycle operations; files remain in same workspace. */
  /** Whether Tasks of this Work may run in parallel on its workspace (provider capability). */
  sharesWorkspace(work: Work): boolean {
    return this.workspaces.sharesAcrossEnvironments?.(work) ?? false;
  }
  updateWorkspace(
    workId: string,
    signal: AbortSignal,
    change: (workspace: WorkspaceInstance, signal: AbortSignal, save: () => void) => Promise<void>,
  ) {
    return this.locked(workId, signal, async (lease, operationSignal) => {
      const workspace = this.stores.environments.getWorkspaceInstance(workId);
      if (!workspace || workspace.state === "archived")
        throw new EnvironmentError("conflict", "Workspace not ready");
      const identity = JSON.stringify([
        workspace.id,
        workspace.workId,
        workspace.definitionId,
        workspace.location,
        workspace.artifactRef,
        workspace.state,
      ]);
      const save = () => {
        if (
          JSON.stringify([
            workspace.id,
            workspace.workId,
            workspace.definitionId,
            workspace.location,
            workspace.artifactRef,
            workspace.state,
          ]) !== identity
        )
          throw new EnvironmentError("policy_denied", "Workspace identity cannot change");
        this.stores.environments.updateWorkspaceInstance(workspace, lease, this.clock());
      };
      await change(workspace, operationSignal, save);
      save();
      return workspace;
    });
  }
  execute(
    workId: string,
    executionId: string,
    command: import("./execution-ports.js").Command,
    signal: AbortSignal,
  ) {
    const allocation = this.stores.environments.getAllocation(executionId);
    if (!allocation || allocation.workId !== workId || allocation.status !== "active")
      throw new EnvironmentError("policy_denied", "Active execution allocation required");
    const record = this.stores.environments.getEnvironment(allocation.environmentId);
    if (!record || record.workId !== workId || record.instance.state === "terminated")
      throw new EnvironmentError("policy_denied", "Execution environment unavailable");
    return this.backend(record.instance.backend).exec(record.instance, command, signal);
  }

  allocate(
    workId: string,
    executionId: string,
    signal: AbortSignal,
    taskId?: string,
  ): Promise<AllocatedEnvironment> {
    if (!executionId.trim())
      return Promise.reject(new EnvironmentError("policy_denied", "Execution ID required"));
    return this.locked(
      workId,
      signal,
      async (lease, operationSignal) => {
        const work = this.stores.works.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        if (!isOpenWork(work)) throw new EnvironmentError("policy_denied", "Work is terminal");
        const backend = this.backend(work.route.environment.backend);
        this.checkCapabilities(backend, work);
        const backendConfiguration = backend.configurationKey(work.route.environment);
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
        if (prior) {
          if (
            prior.workId !== workId ||
            (prior.taskId ?? "") !== (taskId ?? "") ||
            prior.status !== "active"
          )
            throw new EnvironmentError(
              "conflict",
              "Execution allocation is not active for this Work",
            );
          const record = this.stores.environments.getEnvironment(prior.environmentId)!;
          let workspace = this.stores.environments.getWorkspaceInstance(workId)!;
          if (!workspace)
            throw new EnvironmentError(
              "policy_denied",
              "Durable workspace metadata missing; manual recovery required",
            );
          const current = workspace;
          const restored = await this.workspaceLease(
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
          const currentFingerprint = this.hash(
            JSON.stringify({
              requirements: allocationFingerprintInput(work, workspace.id, workspace.location),
              backend: backendConfiguration,
            }),
          );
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
        // The Work has one workspace; a Task allocation prepares it under the Work's own lease (ADR 0022).
        const workspace = await this.workspaceLease(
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
        const fingerprint = this.hash(
          JSON.stringify({
            requirements: allocationFingerprintInput(work, workspace.id, workspace.location),
            backend: backendConfiguration,
          }),
        );
        const candidates: EnvironmentRecord[] = [];
        for (const record of records) {
          const inspected = await this.backend(record.instance.backend).inspect(
            record.instance,
            operationSignal,
          );
          if (inspected.state === "terminated") {
            record.instance.state = "terminated";
            this.save(record, lease);
          } else if (inspected.state === "ready") candidates.push(record);
          else {
            record.instance.state = "unhealthy";
            this.save(record, lease);
          }
        }
        // Tasks that cannot run in parallel on the Work's workspace take turns in the Work's own environment when
        // it is free, instead of each starting compute of its own. Its owner (the Work) keeps managing it.
        const joint = this.joint(work);
        const lent =
          taskId && !this.sharesWorkspace(work) ? this.workEnvironments(workId, !joint) : [];
        for (const record of lent) {
          const inspected = await this.backend(record.instance.backend).inspect(
            record.instance,
            operationSignal,
          );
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
            !this.inUse(record)
          )
            await this.terminate(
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
        const allocation: Allocation = {
          executionId,
          workId,
          ...(taskId && { taskId }),
          environmentId: record.instance.id,
          status: "allocating",
        };
        this.stores.uow.transaction(() => {
          // Another operation holds a different lease, so a lent environment is checked again where it is taken.
          if (lent.includes(record) && !joint && this.inUse(record))
            throw new EnvironmentError("conflict", "Work environment is in use");
          this.save(record, lease);
          this.stores.environments.saveAllocation(allocation, lease, this.clock());
          this.audit(record, decision.action, decision.reason);
        });
        try {
          if (decision.action === "provision") {
            const spec: EnvironmentSpec = {
              instanceId: record.instance.id,
              definition: record.definition,
              scope: record.instance.scope,
              fingerprint,
              expiresAt: record.instance.expiresAt,
              workspace,
            };
            const provisioned = await backend.provision(spec, operationSignal);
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
            this.save(record, lease);
            this.stores.environments.saveAllocation(allocation, lease, this.clock());
          });
          return { allocation, environment: record.instance, workspace };
        } catch (error) {
          allocation.status = "failed";
          this.stores.environments.saveAllocation(allocation, lease, this.clock());
          record.error = "Allocation failed; cleanup required";
          await this.terminate(
            record,
            lease,
            AbortSignal.timeout(this.timeouts.limits().cleanupMs),
            record.error,
          ).catch(() => {});
          throw error;
        }
      },
      taskId,
    );
  }

  /** With `idleTimeoutMs`, a shared environment that goes idle stops after that, if sooner than its own limit. */
  release(executionId: string, signal: AbortSignal, idleTimeoutMs?: number): Promise<void> {
    const allocation = this.stores.environments.getAllocation(executionId);
    if (!allocation)
      return Promise.reject(new EnvironmentError("not_found", "Allocation not found"));
    return this.locked(
      allocation.workId,
      signal,
      async (lease, operationSignal) => {
        const current = this.stores.environments.getAllocation(executionId)!;
        const record = this.stores.environments.getEnvironment(current.environmentId)!;
        if (current.status === "released") {
          if (record.instance.state === "terminating")
            await this.terminate(record, lease, operationSignal, "Retrying release cleanup");
          return;
        }
        if (current.status !== "active")
          throw new EnvironmentError("conflict", "Allocation is not active");
        current.status = "released";
        if (record.instance.scope.kind === "execution") {
          record.instance.state = "terminating";
          this.stores.uow.transaction(() => {
            this.save(record, lease);
            this.stores.environments.saveAllocation(current, lease, this.clock());
          });
          await this.terminate(record, lease, operationSignal, "Execution released");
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
            this.audit(record, "release", "Execution released; the environment is still in use");
            return;
          }
          record.instance.state = "idle";
          record.idleSince = new Date(this.clock()).toISOString();
          if (idleTimeoutMs !== undefined && idleTimeoutMs < record.idleTimeoutMs)
            record.idleTimeoutMs = idleTimeoutMs;
          this.stores.uow.transaction(() => {
            this.save(record, lease);
            this.stores.environments.saveAllocation(current, lease, this.clock());
          });
          const cleanup = this.cleanup.decide(
            record,
            this.stores.works.getWork(record.workId),
            this.clock(),
          );
          if (cleanup.terminate)
            await this.terminate(record, lease, operationSignal, cleanup.reason);
          else {
            this.save(record, lease);
            this.audit(record, "idle", "Execution released; compute retained within TTL");
          }
        }
      },
      allocation.taskId,
    );
  }

  abortAllocation(executionId: string, signal: AbortSignal): Promise<void> {
    const allocation = this.stores.environments.getAllocation(executionId);
    if (!allocation) return Promise.resolve();
    return this.locked(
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
          await this.terminate(
            record,
            lease,
            operationSignal,
            "Interrupted or canceled execution; compute must stop",
          );
      },
      allocation.taskId,
    );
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
      await this.locked(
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
              await this.terminate(
                record,
                lease,
                operationSignal,
                "Work closed; finalize durable workspace",
              );
        },
        taskId,
      );
    return this.locked(workId, signal, async (_lease, operationSignal) => {
      const work = this.stores.works.getWork(workId);
      if (!work || !isClosedWork(work)) return;
      for (const record of this.stores.environments.listEnvironments(workId)) {
        if (
          !record.taskId &&
          record.instance.state !== "terminated" &&
          !(record.instance.scope.kind === "persistent" && work.status === "completed")
        )
          await this.terminate(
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
    return this.locked(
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
        await this.terminate(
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
    this.withConfigurationLock(scope.workId, (lease) =>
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
  archiveWorkspace(
    workId: string,
    signal: AbortSignal,
    manual = false,
  ): Promise<WorkspaceInstance> {
    return this.locked(workId, signal, async (lease, operationSignal) => {
      const work = this.stores.works.getWork(workId);
      const workspace = this.stores.environments.getWorkspaceInstance(workId);
      if (!work || !workspace) throw new EnvironmentError("not_found", "Workspace not found");
      const live = this.list(workId).some((record) => record.instance.state !== "terminated");
      if (!isClosedWork(work) || live)
        throw new EnvironmentError(
          "conflict",
          "Close Work and terminate compute before archiving workspace",
        );
      const decision = this.retention.decide(work, workspace, live, this.clock());
      if (workspace.artifactRef) return workspace;
      if (!manual && !decision.archive)
        throw new EnvironmentError("policy_denied", decision.reason);
      if (!this.workspaces.archive)
        throw new EnvironmentError(
          "unsupported_capability",
          "Workspace provider does not support durable archive",
        );
      const archived = await this.workspaces.archive(work, workspace, operationSignal);
      if (
        archived.id !== workspace.id ||
        archived.workId !== workspace.workId ||
        archived.location !== workspace.location ||
        !archived.artifactRef
      )
        throw new EnvironmentError("infrastructure", "Workspace archive identity mismatch");
      this.stores.environments.updateWorkspaceInstance(archived, lease, this.clock());
      this.stores.environments.auditEnvironment(
        workId,
        null,
        "workspace.archive",
        manual ? "Explicit workspace archive" : decision.reason,
        new Date(this.clock()).toISOString(),
      );
      return archived;
    });
  }
  /** Frees the storage of an archived workspace and forgets it; a reopened Work gets a new one. */
  releaseWorkspace(workId: string, signal: AbortSignal, manual = false): Promise<void> {
    return this.locked(workId, signal, async (lease, operationSignal) => {
      const work = this.stores.works.getWork(workId);
      const workspace = this.stores.environments.getWorkspaceInstance(workId);
      if (!work || !workspace) throw new EnvironmentError("not_found", "Workspace not found");
      const live = this.list(workId).some((record) => record.instance.state !== "terminated");
      if (!isClosedWork(work) || live)
        throw new EnvironmentError(
          "conflict",
          "Close Work and terminate compute before releasing workspace",
        );
      if (!workspace.artifactRef && workspace.state !== "archived")
        throw new EnvironmentError("conflict", "Archive the workspace before releasing it");
      const decision = this.retention.release(work, workspace, live, this.clock());
      if (!manual && !decision.release)
        throw new EnvironmentError("policy_denied", decision.reason);
      if (!this.workspaces.release)
        throw new EnvironmentError(
          "unsupported_capability",
          "Workspace provider cannot release storage",
        );
      await this.workspaces.release(work, workspace, operationSignal);
      this.stores.environments.deleteWorkspaceInstance(workspace, lease, this.clock());
      this.stores.environments.auditEnvironment(
        workId,
        null,
        "workspace.release",
        manual ? "Explicit workspace release" : decision.reason,
        new Date(this.clock()).toISOString(),
      );
    });
  }
  /**
   * Frees the folder of a closed Work now, without waiting for the retention time: archives it when it is not yet,
   * then releases the storage. A reopened Work gets a new, empty folder.
   */
  async freeWorkspace(workId: string, signal: AbortSignal): Promise<void> {
    const workspace = this.stores.environments.getWorkspaceInstance(workId);
    if (!workspace) throw new EnvironmentError("not_found", "Workspace not found");
    if (!workspace.artifactRef && workspace.state !== "archived")
      await this.archiveWorkspace(workId, signal, true);
    await this.releaseWorkspace(workId, signal, true);
  }
  async retainClosedWorkspaces(
    signal: AbortSignal,
  ): Promise<{ archived: string[]; released: string[]; errors: string[] }> {
    const result = {
      archived: [] as string[],
      released: [] as string[],
      errors: [] as string[],
    };
    for (const item of this.workspaceInventory())
      if (item.retention.archive) {
        try {
          await this.archiveWorkspace(item.workId, signal);
          result.archived.push(item.workId);
        } catch {
          result.errors.push(item.workId);
        }
      }
    if (this.workspaces.release)
      for (const item of this.workspaceInventory()) {
        const work = this.stores.works.getWork(item.workId);
        if (!work) continue;
        const live = this.list(item.workId).some(
          (record) => record.instance.state !== "terminated",
        );
        if (!this.retention.release(work, item.workspace, live, this.clock()).release) continue;
        try {
          await this.releaseWorkspace(item.workId, signal);
          result.released.push(item.workId);
        } catch {
          result.errors.push(item.workId);
        }
      }
    return result;
  }

  reconcile(signal: AbortSignal): Promise<ReconciliationReport> {
    this.shutdown.signal.throwIfAborted();
    const operation = this.reconcileAll(
      AbortSignal.any([
        signal,
        this.shutdown.signal,
        AbortSignal.timeout(this.timeouts.limits().operationMs),
      ]),
    );
    return this.track(operation);
  }

  private async reconcileAll(signal: AbortSignal): Promise<ReconciliationReport> {
    const report: ReconciliationReport = { terminated: [], orphans: [], errors: [] };
    for (const record of this.stores.environments.listUnsettledEnvironments())
      await this.reconcileEnvironment(record, report, signal);
    await this.destroyOrphans(report, signal);
    return report;
  }

  /** Brings one environment in line with what the provider reports: terminates it if gone, unhealthy or expired. */
  private async reconcileEnvironment(
    record: EnvironmentRecord,
    report: ReconciliationReport,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      record.instance.state === "terminated" &&
      !this.stores.environments
        .allocationsForEnvironment(record.instance.id)
        .some((allocation) => ["active", "allocating"].includes(allocation.status))
    )
      return;
    try {
      await this.locked(
        record.workId,
        signal,
        async (lease, operationSignal) => {
          const current = this.stores.environments.getEnvironment(record.instance.id)!;
          if (current.instance.state === "terminated") {
            this.failAllocations(current, lease);
            return;
          }
          const observed = await this.backend(current.instance.backend).inspect(
            current.instance,
            operationSignal,
          );
          const decision = this.cleanup.decide(
            current,
            this.stores.works.getWork(current.workId),
            this.clock(),
          );
          const releasedExecution =
            (current.instance.scope.kind === "execution" || current.instance.state === "busy") &&
            !this.stores.environments
              .allocationsForEnvironment(current.instance.id)
              .some((allocation) => ["active", "allocating"].includes(allocation.status));
          if (
            observed.state === "terminated" ||
            decision.terminate ||
            observed.state !== "ready" ||
            releasedExecution
          ) {
            await this.terminate(
              current,
              lease,
              operationSignal,
              observed.state === "terminated"
                ? "Provider resource absent"
                : decision.terminate
                  ? decision.reason
                  : releasedExecution
                    ? "Execution already released"
                    : "Provider resource unhealthy",
            );
            report.terminated.push(current.instance.id);
          }
        },
        record.taskId,
      );
    } catch (error) {
      if (!(error instanceof EnvironmentError && error.code === "conflict")) {
        const reason = "Environment reconciliation failed; retry required";
        this.audit(record, "reconcile.failed", reason);
        report.errors.push({
          instanceId: record.instance.id,
          reason,
          cause: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(
            0,
            300,
          ),
        });
      }
    }
  }

  /** Destroys resources a backend owns that have no live durable record. */
  private async destroyOrphans(report: ReconciliationReport, signal: AbortSignal): Promise<void> {
    for (const [key, backend] of this.backends) {
      try {
        for (const instance of await backend.listManaged(signal)) {
          // Re-read after provider I/O: provisioning always commits its record before creating compute.
          const record = this.stores.environments.getEnvironment(instance.id);
          if (!record || record.instance.state === "terminated") {
            await backend.destroy(instance, signal);
            this.stores.environments.auditEnvironment(
              record?.workId ?? "",
              instance.id,
              "orphan.terminate",
              "Owned resource without live durable allocation",
              new Date(this.clock()).toISOString(),
            );
            report.orphans.push(instance.id);
          }
        }
      } catch (error) {
        const reason = "Managed resource inventory/cleanup failed; retry required";
        this.stores.environments.auditEnvironment(
          "",
          null,
          "inventory.failed",
          reason,
          new Date(this.clock()).toISOString(),
        );
        report.errors.push({
          instanceId: key,
          reason,
          cause: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(
            0,
            300,
          ),
        });
      }
    }
  }

  private async terminate(
    record: EnvironmentRecord,
    lease: EnvironmentLease,
    signal: AbortSignal,
    reason: string,
  ): Promise<void> {
    record.instance.state = "terminating";
    this.save(record, lease);
    this.audit(record, "terminate", reason);
    try {
      await this.backend(record.instance.backend).destroy(record.instance, signal);
      record.instance.state = "terminated";
      record.error = null;
      this.stores.uow.transaction(() => {
        this.save(record, lease);
        this.failAllocations(record, lease);
      });
    } catch (error) {
      record.error = "Environment cleanup failed; retry required";
      this.save(record, lease);
      throw error;
    }
  }

  private failAllocations(record: EnvironmentRecord, lease: EnvironmentLease): void {
    this.stores.uow.transaction(() => {
      for (const allocation of this.stores.environments.allocationsForEnvironment(
        record.instance.id,
      )) {
        if (["allocating", "active"].includes(allocation.status)) {
          allocation.status = "failed";
          this.stores.environments.saveAllocation(allocation, lease, this.clock());
        }
      }
    });
  }

  private backend(key: string): ExecutionBackend {
    const backend = this.backends.get(key);
    if (!backend)
      throw new EnvironmentError("unsupported_capability", `Backend not registered: ${key}`);
    return backend;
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

  private save(record: EnvironmentRecord, lease: EnvironmentLease) {
    record.updatedAt = new Date(this.clock()).toISOString();
    this.stores.environments.saveEnvironment(record, lease, this.clock());
  }
  private audit(record: EnvironmentRecord, action: string, reason: string) {
    this.stores.environments.auditEnvironment(
      record.workId,
      record.instance.id,
      action,
      reason,
      new Date(this.clock()).toISOString(),
    );
  }

  private readonly workspaceQueue = new Map<string, Promise<unknown>>();
  /** The Work's one workspace is written under the Work's own lease, also when a Task allocates. */
  private workspaceLease<T>(
    workId: string,
    taskId: string | undefined,
    lease: EnvironmentLease,
    signal: AbortSignal,
    operation: (lease: EnvironmentLease, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!taskId) return operation(lease, signal);
    // Tasks of one Work prepare the shared workspace one after the other instead of colliding on the lease.
    const previous = this.workspaceQueue.get(workId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.lockedWhenFree(workId, signal, operation));
    this.workspaceQueue.set(workId, run);
    return run.finally(() => {
      if (this.workspaceQueue.get(workId) === run) this.workspaceQueue.delete(workId);
    });
  }

  /** Waits for the Work's lease (held by another operation of the same Work) instead of failing at once. */
  private async lockedWhenFree<T>(
    workId: string,
    signal: AbortSignal,
    operation: (lease: EnvironmentLease, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      try {
        return await this.locked(workId, signal, operation);
      } catch (error) {
        if (
          !(error instanceof EnvironmentError) ||
          error.code !== "conflict" ||
          !/already in progress/.test(error.message)
        )
          throw error;
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  private locked<T>(
    workId: string,
    signal: AbortSignal,
    operation: (lease: EnvironmentLease, signal: AbortSignal) => Promise<T>,
    taskId?: string,
  ): Promise<T> {
    const task = (async () => {
      this.shutdown.signal.throwIfAborted();
      signal.throwIfAborted();
      const lease: EnvironmentLease = { workId, ...(taskId && { taskId }), owner: this.newId() };
      const duration = this.timeouts.limits().leaseMs;
      if (
        !this.stores.environments.acquireEnvironmentLease(
          lease,
          this.clock(),
          this.clock() + duration,
        )
      )
        throw new EnvironmentError("conflict", "Work environment operation already in progress");
      const lost = new AbortController();
      const renewal = setInterval(() => {
        try {
          if (
            !this.stores.environments.renewEnvironmentLease(
              lease,
              this.clock(),
              this.clock() + duration,
            )
          )
            lost.abort(new EnvironmentError("conflict", "Environment operation lease lost"));
        } catch {
          lost.abort(
            new EnvironmentError("infrastructure", "Environment operation lease renewal failed"),
          );
        }
      }, duration / 3);
      try {
        const operationSignal = AbortSignal.any([
          signal,
          this.shutdown.signal,
          lost.signal,
          AbortSignal.timeout(this.timeouts.limits().operationMs),
        ]);
        const result = await operation(lease, operationSignal);
        operationSignal.throwIfAborted();
        if (
          !this.stores.environments.renewEnvironmentLease(
            lease,
            this.clock(),
            this.clock() + duration,
          )
        )
          throw new EnvironmentError("conflict", "Environment operation lease lost");
        return result;
      } finally {
        clearInterval(renewal);
        this.stores.environments.releaseEnvironmentLease(lease);
      }
    })();
    return this.track(task);
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.active.add(task);
    void task.finally(() => this.active.delete(task)).catch(() => {});
    return task;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled([...this.active]);
  }
}
