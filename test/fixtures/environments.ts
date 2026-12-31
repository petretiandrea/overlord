import type { StageReporter } from "@overlord/core/application";
import type { PageRequest } from "@overlord/core/application";
import { randomUUID } from "node:crypto";
import type { PersistentScope, ScheduledExecution } from "@overlord/core/domain";
import {
  EnvironmentError,
  type Allocation,
  type EnvironmentRecord,
  type EnvironmentInstance,
  type WorkspaceInstance,
  type Work,
  type WorkspaceDefinition,
  type EnvironmentDefinition,
  type ReadinessCheck,
} from "@overlord/core/domain";
import type {
  Command,
  EnvironmentLease,
  EnvironmentRepository,
  EnvironmentSpec,
  ExecutionBackend,
  WorkspaceManager,
} from "@overlord/core/application";

const leaseKey = (lease: EnvironmentLease) =>
  lease.taskId ? `${lease.workId}:${lease.taskId}` : lease.workId;

export class FakeBackend implements ExecutionBackend {
  readonly resources = new Map<string, EnvironmentInstance>();
  provisions = 0;
  unavailable = false;
  failDestroy = false;
  provisionGate?: (signal: AbortSignal) => Promise<void>;
  /** Whether executions can run side by side in one environment. */
  concurrentExec = false;
  constructor(private readonly key = "compute-x") {}
  capabilities() {
    return {
      exec: true,
      blueprint: "unsupported" as const,
      persistentVolume: true,
      cancellation: true,
      concurrentExec: this.concurrentExec,
    };
  }
  /** Fake accepts no configuration keys at all. */
  validateDefinition(definition: EnvironmentDefinition) {
    return Object.keys(definition.configuration).map((key) => `Unsupported key: ${key}`);
  }
  /** Readiness problems the test wants preflight to report; none by default. */
  preflightChecks: ReadinessCheck[] = [
    { id: "fake", label: "Backend di prova", status: "ok", detail: "Raggiungibile." },
  ];
  async preflight(signal: AbortSignal) {
    signal.throwIfAborted();
    return structuredClone(this.preflightChecks);
  }
  configurationKey(definition: EnvironmentDefinition) {
    return JSON.stringify(definition.configuration);
  }
  private available(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.unavailable) throw new EnvironmentError("infrastructure", "Backend unavailable");
  }
  async provision(
    spec: EnvironmentSpec,
    signal: AbortSignal,
    stage?: StageReporter,
  ): Promise<EnvironmentInstance> {
    this.available(signal);
    stage?.("Start environment");
    await this.provisionGate?.(signal);
    const previous = this.resources.get(spec.instanceId);
    if (previous) {
      if (previous.fingerprint !== spec.fingerprint)
        throw new EnvironmentError("policy_denied", "Configuration mismatch");
      return structuredClone(previous);
    }
    this.provisions++;
    const instance: EnvironmentInstance = {
      id: spec.instanceId,
      backend: this.key,
      providerResourceId: randomUUID(),
      definitionId: spec.definition.id,
      definitionVersion: spec.definition.version,
      fingerprint: spec.fingerprint,
      scope: spec.scope,
      state: "ready",
      createdAt: new Date().toISOString(),
      expiresAt: spec.expiresAt,
    };
    this.resources.set(instance.id, structuredClone(instance));
    return instance;
  }
  async inspect(instance: EnvironmentInstance, signal: AbortSignal) {
    this.available(signal);
    const current = this.resources.get(instance.id);
    if (
      current &&
      (current.fingerprint !== instance.fingerprint ||
        JSON.stringify(current.scope) !== JSON.stringify(instance.scope))
    )
      throw new EnvironmentError("policy_denied", "Configuration/ownership mismatch");
    return structuredClone(current ?? { ...instance, state: "terminated" as const });
  }
  async exec(instance: EnvironmentInstance, _command: Command, signal: AbortSignal) {
    this.available(signal);
    if (!this.resources.has(instance.id))
      throw new EnvironmentError("not_found", "Environment not running");
    return { exitCode: 0, output: "ok\n" };
  }
  async destroy(instance: EnvironmentInstance, signal: AbortSignal) {
    this.available(signal);
    if (this.failDestroy) throw new EnvironmentError("infrastructure", "Destroy failed");
    this.resources.delete(instance.id);
  }
  async listManaged(signal: AbortSignal) {
    this.available(signal);
    return structuredClone([...this.resources.values()]);
  }
}

export class FakeWorkspaces implements WorkspaceManager {
  readonly data = new Map<string, string>();
  shares = true;
  sharesAcrossEnvironments() {
    return this.shares;
  }
  materializations = 0;
  async materialize(
    work: Work,
    definition: WorkspaceDefinition,
    signal: AbortSignal,
  ): Promise<WorkspaceInstance> {
    signal.throwIfAborted();
    this.materializations++;
    const key = work.id;
    this.data.set(key, "checkout");
    return {
      id: `workspace-${key}`,
      workId: work.id,
      definitionId: definition.id,
      location: `/workspaces/${key}`,
      artifactRef: null,
    };
  }
  async restore(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    signal.throwIfAborted();
    const key = work.id;
    if (!this.data.has(key) || workspace.workId !== work.id)
      throw new EnvironmentError("policy_denied", "Workspace missing; manual recovery required");
  }
  async finalize(_work: Work, signal: AbortSignal) {
    signal.throwIfAborted();
  }
}

/** Newest first, with the 1-based insertion position as cursor. */
export function memoryPage<T>(items: T[], { limit, before = items.length + 1 }: PageRequest) {
  const older = items.slice(0, before - 1).reverse();
  return { items: older.slice(0, limit), next: older.length > limit ? before - limit : null };
}

export class MemoryEnvironmentRepository implements EnvironmentRepository {
  /** Only environments here: `MemoryExecutionRepository` knows the executions. */
  getExecution(_id: string): ScheduledExecution | null {
    return null;
  }
  readonly works = new Map<string, Work>();
  readonly workspaces = new Map<string, WorkspaceInstance>();
  readonly environments = new Map<string, EnvironmentRecord>();
  readonly allocations = new Map<string, Allocation>();
  readonly leases = new Map<string, { owner: string; expiresAt: number }>();
  readonly persistentScopes = new Map<string, PersistentScope>();
  readonly audits: {
    workId: string;
    instanceId: string | null;
    action: string;
    reason: string;
    at: string;
  }[] = [];
  transaction<T>(operation: () => T): T {
    const environments = structuredClone(this.environments);
    const allocations = structuredClone(this.allocations);
    const scopes = structuredClone(this.persistentScopes);
    const workspaces = structuredClone(this.workspaces);
    const auditCount = this.audits.length;
    try {
      return operation();
    } catch (error) {
      this.environments.clear();
      for (const [key, value] of environments) this.environments.set(key, value);
      this.allocations.clear();
      for (const [key, value] of allocations) this.allocations.set(key, value);
      this.persistentScopes.clear();
      for (const [key, value] of scopes) this.persistentScopes.set(key, value);
      this.workspaces.clear();
      for (const [key, value] of workspaces) this.workspaces.set(key, value);
      this.audits.splice(auditCount);
      throw error;
    }
  }
  getWork(id: string) {
    return structuredClone(this.works.get(id) ?? null);
  }
  listWorks() {
    return structuredClone([...this.works.values()]);
  }
  listUnsettledEnvironments() {
    return this.listEnvironments().filter(
      (record) =>
        record.instance.state !== "terminated" ||
        this.allocationsForEnvironment(record.instance.id).some((allocation) =>
          ["allocating", "active"].includes(allocation.status),
        ),
    );
  }
  pageEnvironments(page: PageRequest) {
    return memoryPage(this.listEnvironments(), page);
  }
  listWorkspaceInstances() {
    return structuredClone([...this.workspaces.values()]);
  }
  pageWorkspaceInstances(page: PageRequest) {
    return memoryPage(this.listWorkspaceInstances(), page);
  }
  pagePersistentScopes(page: PageRequest) {
    return memoryPage(this.listPersistentScopes(), page);
  }
  claimPersistentScope(scope: PersistentScope) {
    const key = JSON.stringify([scope.tenantId, scope.principalId, scope.key]);
    const previous = this.persistentScopes.get(key);
    if (previous && previous.workId !== scope.workId) return false;
    this.persistentScopes.set(key, structuredClone(previous ?? scope));
    return true;
  }
  listPersistentScopes() {
    return structuredClone([...this.persistentScopes.values()]);
  }
  deletePersistentScope(scope: PersistentScope, lease: EnvironmentLease, now: number) {
    this.guard(lease, now);
    this.persistentScopes.delete(JSON.stringify([scope.tenantId, scope.principalId, scope.key]));
  }
  acquireEnvironmentLease(lease: EnvironmentLease, now: number, until: number) {
    const prior = this.leases.get(leaseKey(lease));
    if (prior && prior.expiresAt > now) return false;
    this.leases.set(leaseKey(lease), { owner: lease.owner, expiresAt: until });
    return true;
  }
  renewEnvironmentLease(lease: EnvironmentLease, now: number, until: number) {
    const prior = this.leases.get(leaseKey(lease));
    if (!prior || prior.owner !== lease.owner || prior.expiresAt <= now) return false;
    prior.expiresAt = until;
    return true;
  }
  releaseEnvironmentLease(lease: EnvironmentLease) {
    if (this.leases.get(leaseKey(lease))?.owner === lease.owner)
      this.leases.delete(leaseKey(lease));
  }
  private guard(lease: EnvironmentLease, now: number) {
    const current = this.leases.get(leaseKey(lease));
    if (!current || current.owner !== lease.owner || current.expiresAt <= now)
      throw new EnvironmentError("conflict", "Environment operation lease lost");
  }
  getWorkspaceInstance(id: string) {
    return structuredClone(this.workspaces.get(id) ?? null);
  }
  saveWorkspaceInstance(workspace: WorkspaceInstance, lease: EnvironmentLease, now: number) {
    this.guard(lease, now);
    this.workspaces.set(workspace.workId, structuredClone(workspace));
  }
  updateWorkspaceInstance(workspace: WorkspaceInstance, lease: EnvironmentLease, now: number) {
    this.guard(lease, now);
    this.workspaces.set(workspace.workId, structuredClone(workspace));
  }
  deleteWorkspaceInstance(workspace: WorkspaceInstance, lease: EnvironmentLease, now: number) {
    this.guard(lease, now);
    this.workspaces.delete(workspace.workId);
  }
  listEnvironments(workId?: string) {
    return structuredClone(
      [...this.environments.values()].filter(
        (record) => workId === undefined || record.workId === workId,
      ),
    );
  }
  getEnvironment(id: string) {
    return structuredClone(this.environments.get(id) ?? null);
  }
  saveEnvironment(record: EnvironmentRecord, lease: EnvironmentLease, now: number) {
    this.guard(lease, now);
    this.environments.set(record.instance.id, structuredClone(record));
  }
  getAllocation(id: string) {
    return structuredClone(this.allocations.get(id) ?? null);
  }
  saveAllocation(allocation: Allocation, lease: EnvironmentLease, now: number) {
    this.guard(lease, now);
    const prior = this.allocations.get(allocation.executionId);
    if (
      prior &&
      (prior.workId !== allocation.workId ||
        (prior.environmentId !== allocation.environmentId && prior.status !== "failed"))
    )
      throw new EnvironmentError("conflict", "Allocation identity mismatch");
    this.allocations.set(allocation.executionId, structuredClone(allocation));
  }
  allocationsForEnvironment(id: string) {
    return structuredClone(
      [...this.allocations.values()].filter((record) => record.environmentId === id),
    );
  }
  auditEnvironment(
    workId: string,
    instanceId: string | null,
    action: string,
    reason: string,
    at: string,
  ) {
    this.audits.push({ workId, instanceId, action, reason, at });
  }
  listEnvironmentAudit(workId: string) {
    return structuredClone(this.audits.filter((audit) => audit.workId === workId));
  }
}
