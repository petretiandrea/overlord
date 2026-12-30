import { isClosedWork, isOpenWork } from "./works.js";
import type { EnvironmentInstance, WorkspaceInstance } from "./execution.js";
import type { EnvironmentDefinition, Work } from "./orchestration.js";

export class EnvironmentError extends Error {
  constructor(
    readonly code:
      "conflict" | "not_found" | "policy_denied" | "unsupported_capability" | "infrastructure",
    message: string,
  ) {
    super(message);
    this.name = "EnvironmentError";
  }
}

/** The environment's definition cannot run as written; the owner has to change it before a retry can work. */
export class InvalidEnvironmentDefinition extends EnvironmentError {
  constructor(code: EnvironmentError["code"], message: string) {
    super(code, message);
    this.name = "InvalidEnvironmentDefinition";
  }
}

/**
 * The compute backend has no room for this execution right now and will have later (a full quota, a full node).
 * It is an `infrastructure` error that the scheduler waits out instead of counting against the retry limit.
 */
export class CapacityUnavailable extends EnvironmentError {
  constructor(message: string) {
    super("infrastructure", message);
    this.name = "CapacityUnavailable";
  }
}

export interface EnvironmentRecord {
  instance: EnvironmentInstance;
  definition: EnvironmentDefinition;
  workId: string;
  /** The Task this environment serves; absent for the Work's own (implicit) Task. */
  taskId?: string;
  workspaceId: string;
  idleTimeoutMs: number;
  idleSince: string | null;
  updatedAt: string;
  error: string | null;
}

export interface Allocation {
  executionId: string;
  workId: string;
  /** The Task whose execution holds it; absent for the Work's own (implicit) Task. */
  taskId?: string;
  environmentId: string;
  status: "allocating" | "active" | "released" | "failed";
}

export interface AllocationRequest {
  work: Work;
  executionId: string;
  fingerprint: string;
  workspaceId: string;
  now: number;
  /** The environment may serve several executions at once, so one that is busy can still be joined. */
  joint?: boolean;
}
export interface PersistentScope {
  key: string;
  principalId: string;
  tenantId: string;
  workId: string;
  createdAt: string;
}
export function allocationScope(work: Work, executionId: string): EnvironmentInstance["scope"] {
  const lifecycle = work.route.policies.environmentLifecycle;
  if (lifecycle.mode === "persistent") {
    if (
      !lifecycle.persistent?.key ||
      !lifecycle.persistent.principalId ||
      !Number.isSafeInteger(lifecycle.maxLifetimeMs) ||
      lifecycle.maxLifetimeMs <= 0 ||
      lifecycle.maxLifetimeMs > 2592000000
    )
      throw new EnvironmentError(
        "policy_denied",
        "Persistent allocation requires explicit scope key and security principal",
      );
    return {
      kind: "persistent",
      key: lifecycle.persistent.key,
      principalId: lifecycle.persistent.principalId,
      tenantId: work.integrationId,
    };
  }
  return {
    kind: lifecycle.mode === "per_work" ? "work" : "execution",
    key: lifecycle.mode === "per_work" ? work.id : executionId,
    tenantId: work.integrationId,
  };
}

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
}

export interface WorkspaceMaterializationPolicy {
  decide(
    work: Work,
    existing: WorkspaceInstance | null,
  ): { action: "materialize" | "restore" | "reject"; reason: string };
}
export class IsolatedWorkMaterialization implements WorkspaceMaterializationPolicy {
  decide(work: Work, existing: WorkspaceInstance | null) {
    if (
      work.route.workspace.isolation !== "per_work" ||
      (existing &&
        (existing.workId !== work.id || existing.definitionId !== work.route.workspace.id))
    )
      return { action: "reject" as const, reason: "Workspace isolation/ownership mismatch" };
    return existing
      ? { action: "restore" as const, reason: "Reuse durable isolated Work checkout" }
      : { action: "materialize" as const, reason: "Create isolated checkout for Work" };
  }
}

export interface EnvironmentTimeouts {
  operationMs: number;
  leaseMs: number;
  cleanupMs: number;
}
export interface TimeoutPolicy {
  limits(): Readonly<EnvironmentTimeouts>;
}
export class BoundedEnvironmentTimeouts implements TimeoutPolicy {
  private readonly config: EnvironmentTimeouts;
  constructor(
    config: EnvironmentTimeouts = { operationMs: 120_000, leaseMs: 30_000, cleanupMs: 30_000 },
  ) {
    if (
      Object.values(config).some(
        (value) => !Number.isSafeInteger(value) || value < 1000 || value > 600_000,
      )
    )
      throw new EnvironmentError(
        "policy_denied",
        "Environment timeouts must be integers between 1000 and 600000 ms",
      );
    this.config = { ...config };
  }
  limits() {
    return { ...this.config };
  }
}
export interface EnvironmentReusePolicy {
  canReuse(record: EnvironmentRecord, request: AllocationRequest): PolicyDecision;
}

export class SameWorkEnvironmentReuse implements EnvironmentReusePolicy {
  canReuse(record: EnvironmentRecord, request: AllocationRequest): PolicyDecision {
    const instance = record.instance;
    const checks: [boolean, string][] = [
      [
        request.work.route.policies.environmentLifecycle.mode !== "per_execution",
        "Fresh compute required per execution",
      ],
      [
        record.workId === request.work.id && record.workspaceId === request.workspaceId,
        "Workspace/work ownership mismatch",
      ],
      [
        instance.scope.kind === allocationScope(request.work, request.executionId).kind &&
          instance.scope.key === allocationScope(request.work, request.executionId).key &&
          instance.scope.principalId ===
            allocationScope(request.work, request.executionId).principalId &&
          instance.scope.tenantId === request.work.integrationId,
        "Security scope mismatch",
      ],
      [
        instance.backend === request.work.route.environment.backend &&
          instance.fingerprint === request.fingerprint,
        "Effective configuration mismatch",
      ],
      [
        ["ready", "idle"].includes(instance.state) ||
          (request.joint === true && instance.state === "busy"),
        "Environment is not available",
      ],
      [
        Number.isFinite(Date.parse(instance.expiresAt)) &&
          request.now < Date.parse(instance.expiresAt),
        "Maximum lifetime exceeded",
      ],
      [
        record.idleSince === null ||
          (Number.isFinite(Date.parse(record.idleSince)) &&
            request.now - Date.parse(record.idleSince) < record.idleTimeoutMs),
        "Idle timeout exceeded",
      ],
    ];
    const rejected = checks.find(([allowed]) => !allowed);
    return rejected
      ? { allowed: false, reason: rejected[1] }
      : { allowed: true, reason: "Healthy compatible environment owned by same Work" };
  }
}

export interface EnvironmentLifecyclePolicy {
  decide(
    request: AllocationRequest,
    candidates: EnvironmentRecord[],
  ):
    | { action: "reuse"; instanceId: string; reason: string }
    | { action: "provision"; reason: string };
}

export class DefaultEnvironmentLifecycle implements EnvironmentLifecyclePolicy {
  constructor(private readonly reuse: EnvironmentReusePolicy = new SameWorkEnvironmentReuse()) {}
  decide(request: AllocationRequest, candidates: EnvironmentRecord[]) {
    for (const candidate of candidates) {
      const result = this.reuse.canReuse(candidate, request);
      if (result.allowed)
        return {
          action: "reuse" as const,
          instanceId: candidate.instance.id,
          reason: result.reason,
        };
    }
    return {
      action: "provision" as const,
      reason:
        request.work.route.policies.environmentLifecycle.mode === "per_execution"
          ? "Fresh compute required per execution"
          : "No healthy compatible environment available",
    };
  }
}

export interface CleanupPolicy {
  decide(
    record: EnvironmentRecord,
    work: Work | null,
    now: number,
  ): { terminate: boolean; reason: string };
}

export class BoundedEnvironmentCleanup implements CleanupPolicy {
  decide(record: EnvironmentRecord, work: Work | null, now: number) {
    const state = record.instance.state;
    if (state === "terminated") return { terminate: false, reason: "Already terminated" };
    if (
      !work ||
      work.status === "canceled" ||
      (record.instance.scope.kind !== "persistent" && !isOpenWork(work))
    )
      return { terminate: true, reason: "Work absent or terminal" };
    if (["requested", "provisioning", "terminating", "failed", "unhealthy"].includes(state))
      return { terminate: true, reason: "Incomplete or unhealthy allocation" };
    if (
      !Number.isFinite(Date.parse(record.instance.expiresAt)) ||
      now >= Date.parse(record.instance.expiresAt)
    )
      return { terminate: true, reason: "Maximum lifetime exceeded" };
    if (
      record.idleSince !== null &&
      (!Number.isFinite(Date.parse(record.idleSince)) ||
        now - Date.parse(record.idleSince) >= record.idleTimeoutMs)
    )
      return { terminate: true, reason: "Idle timeout exceeded" };
    return { terminate: false, reason: "Within lifecycle bounds" };
  }
}

/** Canonical effective requirements. Hashing is injected by the composition root. */
export function allocationFingerprintInput(
  work: Work,
  workspaceId: string,
  location: string,
): string {
  const environment = work.route.environment;
  return JSON.stringify({
    tenant: work.integrationId,
    work: work.id,
    environment: {
      ...environment,
      capabilities: [...environment.capabilities].sort(),
      configuration: Object.entries(environment.configuration).sort(([a], [b]) =>
        a.localeCompare(b),
      ),
      blueprint: environment.blueprint ?? null,
    },
    workspace: { ...work.route.workspace, instanceId: workspaceId, location },
    runtime: work.route.agent.runtime,
    agentVersion: work.route.agent.version,
    lifecycle: work.route.policies.environmentLifecycle,
  });
}

export interface WorkspaceRetentionPolicy {
  decide(
    work: Work,
    workspace: WorkspaceInstance,
    hasLiveCompute: boolean,
    now: number,
  ): { archive: boolean; reason: string };
  release(
    work: Work,
    workspace: WorkspaceInstance,
    hasLiveCompute: boolean,
    now: number,
  ): { release: boolean; reason: string };
}
export class ArchiveClosedWorkspaces implements WorkspaceRetentionPolicy {
  constructor(
    private readonly archiveAfterMs = 48 * 60 * 60000,
    private readonly releaseAfterMs = 7 * 24 * 60 * 60000,
  ) {}
  /** An archived workspace of a closed Work is freed once the Work has been closed for long enough. */
  release(work: Work, workspace: WorkspaceInstance, hasLiveCompute: boolean, now: number) {
    if (!workspace.artifactRef && workspace.state !== "archived")
      return { release: false, reason: "Workspace not archived" };
    if (!isClosedWork(work) || !work.closedAt)
      return { release: false, reason: "Work open or closure time unavailable" };
    if (hasLiveCompute)
      return { release: false, reason: "Live compute still references workspace" };
    const closed = Date.parse(work.closedAt);
    return Number.isFinite(closed) && now - closed >= this.releaseAfterMs
      ? { release: true, reason: "Closed Work exceeded configured workspace release time" }
      : { release: false, reason: "Within release period" };
  }
  decide(work: Work, workspace: WorkspaceInstance, hasLiveCompute: boolean, now: number) {
    if (workspace.artifactRef || workspace.state === "archived")
      return { archive: false, reason: "Workspace already archived" };
    if (!isClosedWork(work) || !work.closedAt)
      return { archive: false, reason: "Work open or closure time unavailable" };
    if (hasLiveCompute)
      return { archive: false, reason: "Live compute still references workspace" };
    const closed = Date.parse(work.closedAt);
    const retention = work.route.policies.workspaceRetention?.archiveAfterMs ?? this.archiveAfterMs;
    return Number.isFinite(closed) && now - closed >= retention
      ? { archive: true, reason: "Closed Work exceeded configured workspace retention" }
      : { archive: false, reason: "Within retention period" };
  }
}
