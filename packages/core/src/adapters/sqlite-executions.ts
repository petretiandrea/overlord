import { EnvironmentError } from "../domain/environment-policy.js";
import type { ScheduledExecution } from "../domain/execution-policy.js";
import type { ExecutionRepository } from "../application/persistence.js";
import type { SqliteDatabase } from "./sqlite-database.js";

export class SqliteExecutionRepository implements ExecutionRepository {
  constructor(private readonly database: SqliteDatabase) {}

  listExecutions(workId?: string): ScheduledExecution[] {
    // JSON snapshots keep policy/runtime DTOs independent from database column types.
    const rows = (
      workId === undefined
        ? this.database.connection
            .prepare("SELECT record FROM orchestration_executions ORDER BY rowid")
            .all()
        : this.database.connection
            .prepare("SELECT record FROM orchestration_executions WHERE work_id=? ORDER BY rowid")
            .all(workId)
    ) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as ScheduledExecution);
  }
  getExecution(id: string): ScheduledExecution | null {
    const row = this.database.connection
      .prepare("SELECT record FROM orchestration_executions WHERE id=?")
      .get(id) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as ScheduledExecution) : null;
  }
  insertExecution(execution: ScheduledExecution): void {
    this.database.connection
      .prepare(
        "INSERT INTO orchestration_executions(id,work_id,status,available_at,lease_owner,lease_until,record,task_id) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        execution.id,
        execution.workId,
        execution.status,
        execution.availableAt,
        execution.lease?.owner ?? null,
        execution.lease ? Date.parse(execution.lease.expiresAt) : null,
        JSON.stringify(execution),
        execution.taskId ?? "",
      );
  }
  saveExecution(execution: ScheduledExecution): void {
    if (
      !this.database.connection
        .prepare(
          "UPDATE orchestration_executions SET status=?,available_at=?,lease_owner=?,lease_until=?,record=? WHERE id=? AND work_id=?",
        )
        .run(
          execution.status,
          execution.availableAt,
          execution.lease?.owner ?? null,
          execution.lease ? Date.parse(execution.lease.expiresAt) : null,
          JSON.stringify(execution),
          execution.id,
          execution.workId,
        ).changes
    )
      throw new EnvironmentError("not_found", "Execution not found");
  }
  countActiveExecutions(): number {
    const row = this.database.connection
      .prepare(
        "SELECT COUNT(*) AS count FROM orchestration_executions WHERE status IN ('provisioning','running')",
      )
      .get() as { count: number };
    return row.count;
  }
  listClaimableExecutions(now: number, expired: boolean): ScheduledExecution[] {
    const rows = this.database.connection
      .prepare(
        expired
          ? "SELECT record FROM orchestration_executions WHERE status IN ('provisioning','running') AND lease_until<=? ORDER BY rowid"
          : "SELECT record FROM orchestration_executions WHERE status='queued' AND available_at<=? ORDER BY available_at,rowid",
      )
      .all(now) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as ScheduledExecution);
  }
  renewExecution(id: string, owner: string, now: number, until: number): boolean {
    return this.withExecutionClaim(id, owner, now, () => {
      const execution = this.getExecution(id)!;
      execution.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveExecution(execution);
    });
  }
  withExecutionClaim(id: string, owner: string, now: number, operation: () => void): boolean {
    return this.database.transaction(() => {
      if (
        !this.database.connection
          .prepare(
            "SELECT 1 FROM orchestration_executions WHERE id=? AND lease_owner=? AND lease_until>? AND status IN ('provisioning','running')",
          )
          .get(id, owner, now)
      )
        return false;
      operation();
      return true;
    });
  }
}
