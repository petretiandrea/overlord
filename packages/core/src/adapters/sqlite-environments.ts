import type { EnvironmentLease, EnvironmentRepository } from "../application/environments.js";
import {
  EnvironmentError,
  type Allocation,
  type EnvironmentRecord,
  type PersistentScope,
} from "../domain/environment-policy.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import { SqliteIngestionRepository } from "./sqlite-ingestion.js";

export class SqliteEnvironmentRepository
  extends SqliteIngestionRepository
  implements EnvironmentRepository
{
  constructor(path: string) {
    super(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_environment_leases (
        work_id TEXT NOT NULL, task_id TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (work_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS orchestration_workspace_instances (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL UNIQUE REFERENCES orchestration_works(id), record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_environments (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id), record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_allocations (
        execution_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id),
        environment_id TEXT NOT NULL REFERENCES orchestration_environments(id), status TEXT NOT NULL,
        task_id TEXT NOT NULL DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS orchestration_one_active_allocation_per_task
        ON orchestration_allocations(work_id, task_id) WHERE status IN ('allocating','active');
      CREATE TABLE IF NOT EXISTS orchestration_environment_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL, instance_id TEXT,
        action TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_persistent_scopes (
        tenant_id TEXT NOT NULL, principal_id TEXT NOT NULL, scope_key TEXT NOT NULL,
        work_id TEXT NOT NULL REFERENCES orchestration_works(id), record TEXT NOT NULL,
        PRIMARY KEY(tenant_id,principal_id,scope_key)
      );
    `);
  }

  acquireEnvironmentLease(lease: EnvironmentLease, now: number, until: number): boolean {
    return (
      this.db
        .prepare(
          `INSERT INTO orchestration_environment_leases(work_id,task_id,owner,expires_at) VALUES (?,?,?,?)
      ON CONFLICT(work_id,task_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at
      WHERE orchestration_environment_leases.expires_at<=?`,
        )
        .run(lease.workId, lease.taskId ?? "", lease.owner, until, now).changes === 1
    );
  }
  renewEnvironmentLease(lease: EnvironmentLease, now: number, until: number): boolean {
    return (
      this.db
        .prepare(
          "UPDATE orchestration_environment_leases SET expires_at=? WHERE work_id=? AND task_id=? AND owner=? AND expires_at>?",
        )
        .run(until, lease.workId, lease.taskId ?? "", lease.owner, now).changes === 1
    );
  }
  releaseEnvironmentLease(lease: EnvironmentLease): void {
    this.db
      .prepare(
        "DELETE FROM orchestration_environment_leases WHERE work_id=? AND task_id=? AND owner=?",
      )
      .run(lease.workId, lease.taskId ?? "", lease.owner);
  }
  private assertLease(lease: EnvironmentLease, now: number): void {
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM orchestration_environment_leases WHERE work_id=? AND task_id=? AND owner=? AND expires_at>?",
        )
        .get(lease.workId, lease.taskId ?? "", lease.owner, now)
    )
      throw new EnvironmentError("conflict", "Environment operation lease lost");
  }

  getWorkspaceInstance(workId: string): WorkspaceInstance | null {
    const row = this.db
      .prepare("SELECT record FROM orchestration_workspace_instances WHERE work_id=?")
      .get(workId) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as WorkspaceInstance) : null;
  }
  updateWorkspaceInstance(
    workspace: WorkspaceInstance,
    lease: EnvironmentLease,
    now: number,
  ): void {
    this.transaction(() => {
      this.assertLease(lease, now);
      const previous = this.getWorkspaceInstance(lease.workId);
      if (
        !previous ||
        workspace.workId !== lease.workId ||
        previous.id !== workspace.id ||
        previous.location !== workspace.location ||
        previous.definitionId !== workspace.definitionId
      )
        throw new EnvironmentError(
          "policy_denied",
          "Workspace identity cannot change during restore/archive",
        );
      this.db
        .prepare("UPDATE orchestration_workspace_instances SET record=? WHERE work_id=? AND id=?")
        .run(JSON.stringify(workspace), lease.workId, workspace.id);
    });
  }
  deleteWorkspaceInstance(
    workspace: WorkspaceInstance,
    lease: EnvironmentLease,
    now: number,
  ): void {
    this.transaction(() => {
      this.assertLease(lease, now);
      if (workspace.workId !== lease.workId)
        throw new EnvironmentError("policy_denied", "Workspace ownership mismatch");
      this.db
        .prepare("DELETE FROM orchestration_workspace_instances WHERE work_id=? AND id=?")
        .run(lease.workId, workspace.id);
    });
  }
  claimPersistentScope(scope: PersistentScope): boolean {
    return this.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO orchestration_persistent_scopes VALUES (?,?,?,?,?)")
        .run(scope.tenantId, scope.principalId, scope.key, scope.workId, JSON.stringify(scope));
      const row = this.db
        .prepare(
          "SELECT work_id FROM orchestration_persistent_scopes WHERE tenant_id=? AND principal_id=? AND scope_key=?",
        )
        .get(scope.tenantId, scope.principalId, scope.key) as { work_id: string };
      return row.work_id === scope.workId;
    });
  }
  listPersistentScopes(): PersistentScope[] {
    return (
      this.db
        .prepare("SELECT record FROM orchestration_persistent_scopes ORDER BY rowid")
        .all() as { record: string }[]
    ).map((row) => JSON.parse(row.record) as PersistentScope);
  }
  deletePersistentScope(scope: PersistentScope, lease: EnvironmentLease, now: number): void {
    this.transaction(() => {
      this.assertLease(lease, now);
      if (scope.workId !== lease.workId)
        throw new EnvironmentError("policy_denied", "Persistent scope ownership mismatch");
      this.db
        .prepare(
          "DELETE FROM orchestration_persistent_scopes WHERE tenant_id=? AND principal_id=? AND scope_key=? AND work_id=?",
        )
        .run(scope.tenantId, scope.principalId, scope.key, scope.workId);
    });
  }
  saveWorkspaceInstance(workspace: WorkspaceInstance, lease: EnvironmentLease, now: number): void {
    this.transaction(() => {
      this.assertLease(lease, now);
      if (workspace.workId !== lease.workId)
        throw new EnvironmentError("policy_denied", "Workspace ownership mismatch");
      this.db
        .prepare("INSERT INTO orchestration_workspace_instances(id,work_id,record) VALUES (?,?,?)")
        .run(workspace.id, workspace.workId, JSON.stringify(workspace));
    });
  }
  listEnvironments(workId?: string): EnvironmentRecord[] {
    const rows = (
      workId === undefined
        ? this.db.prepare("SELECT record FROM orchestration_environments ORDER BY rowid").all()
        : this.db
            .prepare("SELECT record FROM orchestration_environments WHERE work_id=? ORDER BY rowid")
            .all(workId)
    ) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as EnvironmentRecord);
  }
  getEnvironment(id: string): EnvironmentRecord | null {
    const row = this.db
      .prepare("SELECT record FROM orchestration_environments WHERE id=?")
      .get(id) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as EnvironmentRecord) : null;
  }
  saveEnvironment(record: EnvironmentRecord, lease: EnvironmentLease, now: number): void {
    this.transaction(() => {
      this.assertLease(lease, now);
      if (record.workId !== lease.workId)
        throw new EnvironmentError("policy_denied", "Environment ownership mismatch");
      const changed = this.db
        .prepare(
          `INSERT INTO orchestration_environments VALUES (?,?,?)
        ON CONFLICT(id) DO UPDATE SET record=excluded.record WHERE work_id=excluded.work_id`,
        )
        .run(record.instance.id, record.workId, JSON.stringify(record));
      if (!changed.changes)
        throw new EnvironmentError("conflict", "Environment belongs to another Work");
    });
  }
  getAllocation(executionId: string): Allocation | null {
    const row = this.db
      .prepare("SELECT * FROM orchestration_allocations WHERE execution_id=?")
      .get(executionId) as
      | {
          execution_id: string;
          work_id: string;
          task_id: string;
          environment_id: string;
          status: Allocation["status"];
        }
      | undefined;
    return row
      ? {
          executionId: row.execution_id,
          workId: row.work_id,
          ...(row.task_id && { taskId: row.task_id }),
          environmentId: row.environment_id,
          status: row.status,
        }
      : null;
  }
  saveAllocation(allocation: Allocation, lease: EnvironmentLease, now: number): void {
    this.transaction(() => {
      this.assertLease(lease, now);
      if (
        allocation.workId !== lease.workId ||
        (allocation.taskId ?? "") !== (lease.taskId ?? "") ||
        this.getEnvironment(allocation.environmentId)?.workId !== lease.workId
      )
        throw new EnvironmentError("policy_denied", "Allocation ownership mismatch");
      const changed = this.db
        .prepare(
          `INSERT INTO orchestration_allocations(execution_id,work_id,environment_id,status,task_id) VALUES (?,?,?,?,?)
        ON CONFLICT(execution_id) DO UPDATE SET status=excluded.status
        WHERE work_id=excluded.work_id AND environment_id=excluded.environment_id`,
        )
        .run(
          allocation.executionId,
          allocation.workId,
          allocation.environmentId,
          allocation.status,
          allocation.taskId ?? "",
        );
      if (!changed.changes)
        throw new EnvironmentError(
          "conflict",
          "Execution allocation already belongs to another Work/environment",
        );
    });
  }
  allocationsForEnvironment(id: string): Allocation[] {
    return (
      this.db
        .prepare("SELECT execution_id FROM orchestration_allocations WHERE environment_id=?")
        .all(id) as { execution_id: string }[]
    ).map((row) => this.getAllocation(row.execution_id)!);
  }
  auditEnvironment(
    workId: string,
    instanceId: string | null,
    action: string,
    reason: string,
    at: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO orchestration_environment_audit(work_id,instance_id,action,reason,at) VALUES (?,?,?,?,?)",
      )
      .run(workId, instanceId, action, reason, at);
  }
  listEnvironmentAudit(
    workId: string,
  ): { instanceId: string | null; action: string; reason: string; at: string }[] {
    return this.db
      .prepare(
        "SELECT instance_id AS instanceId,action,reason,at FROM orchestration_environment_audit WHERE work_id=? ORDER BY id",
      )
      .all(workId) as { instanceId: string | null; action: string; reason: string; at: string }[];
  }
}
