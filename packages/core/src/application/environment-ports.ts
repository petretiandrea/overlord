import type { UnitOfWork, WorkRepository } from "./persistence.js";
import type {
  Allocation,
  EnvironmentRecord,
  PersistentScope,
} from "../domain/environment-policy.js";
import type { EnvironmentInstance, WorkspaceInstance } from "../domain/execution.js";

export interface EnvironmentLease {
  workId: string;
  /** The Task the operation is for; absent means the Work's own (implicit) Task. */
  taskId?: string;
  owner: string;
}
export interface EnvironmentRepository {
  acquireEnvironmentLease(lease: EnvironmentLease, now: number, until: number): boolean;
  renewEnvironmentLease(lease: EnvironmentLease, now: number, until: number): boolean;
  releaseEnvironmentLease(lease: EnvironmentLease): void;
  getWorkspaceInstance(workId: string, taskId?: string): WorkspaceInstance | null;
  saveWorkspaceInstance(workspace: WorkspaceInstance, lease: EnvironmentLease, now: number): void;
  updateWorkspaceInstance(workspace: WorkspaceInstance, lease: EnvironmentLease, now: number): void;
  /** Forgets a released workspace, so that reopening the Work materializes a new one. */
  deleteWorkspaceInstance(workspace: WorkspaceInstance, lease: EnvironmentLease, now: number): void;
  claimPersistentScope(scope: PersistentScope): boolean;
  listPersistentScopes(): PersistentScope[];
  deletePersistentScope(scope: PersistentScope, lease: EnvironmentLease, now: number): void;
  listEnvironments(workId?: string): EnvironmentRecord[];
  getEnvironment(id: string): EnvironmentRecord | null;
  saveEnvironment(record: EnvironmentRecord, lease: EnvironmentLease, now: number): void;
  getAllocation(executionId: string): Allocation | null;
  saveAllocation(allocation: Allocation, lease: EnvironmentLease, now: number): void;
  allocationsForEnvironment(id: string): Allocation[];
  auditEnvironment(
    workId: string,
    instanceId: string | null,
    action: string,
    reason: string,
    at: string,
  ): void;
  listEnvironmentAudit(
    workId: string,
  ): { instanceId: string | null; action: string; reason: string; at: string }[];
}

/** What the environment service reads and writes. */
export interface EnvironmentStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "listWorks">;
  environments: EnvironmentRepository;
}

export interface AllocatedEnvironment {
  allocation: Allocation;
  environment: EnvironmentInstance;
  workspace: WorkspaceInstance;
}
export interface ReconciliationReport {
  terminated: string[];
  orphans: string[];
  /** `cause` is for the controller log only: the audit trail keeps the generic reason. */
  errors: { instanceId: string; reason: string; cause?: string }[];
}
