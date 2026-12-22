import { EnvironmentError } from "../domain/environment-policy.js";
import type {
  ExecutionSession,
  OutboxRecord,
  ScheduledExecution,
} from "../domain/execution-policy.js";
import type { ExecutionRepository } from "../application/scheduler.js";
import type { Work } from "../domain/orchestration.js";
import type { WorkMigrationRecord } from "../domain/execution-policy.js";
import { SqliteEnvironmentRepository } from "./sqlite-environments.js";

export class SqliteExecutionRepository
  extends SqliteEnvironmentRepository
  implements ExecutionRepository
{
  constructor(path: string) {
    super(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_executions (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id),
        status TEXT NOT NULL, available_at INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER,
        record TEXT NOT NULL, task_id TEXT NOT NULL DEFAULT ''
      );
      -- One pending execution per Work and Task; executions without a Task share the empty Task, so they stay serial.
      CREATE UNIQUE INDEX IF NOT EXISTS orchestration_one_pending_per_task
        ON orchestration_executions(work_id, task_id) WHERE status IN ('queued','provisioning','running');
      CREATE INDEX IF NOT EXISTS orchestration_execution_queue ON orchestration_executions(status,available_at);
      -- Sessions of explicit Tasks; the Work's own session (orchestration_sessions) serves the implicit Task.
      CREATE TABLE IF NOT EXISTS orchestration_task_sessions (
        work_id TEXT NOT NULL REFERENCES orchestration_works(id), task_id TEXT NOT NULL,
        id TEXT NOT NULL UNIQUE, record TEXT NOT NULL, PRIMARY KEY (work_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS orchestration_outbox (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id),
        idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, available_at INTEGER NOT NULL,
        lease_owner TEXT, lease_until INTEGER, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS orchestration_outbox_queue ON orchestration_outbox(status,available_at);
      CREATE TABLE IF NOT EXISTS orchestration_work_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL REFERENCES orchestration_works(id), record TEXT NOT NULL
      );
    `);
  }
  getExecutionSession(workId: string): ExecutionSession {
    const session = this.getSession(workId);
    if (!session) throw new EnvironmentError("not_found", "Work session not found");
    return {
      consumedThrough: 0,
      handleEnvironmentId: null,
      instructionsSnapshot: null,
      ...session,
    } as ExecutionSession;
  }
  /**
   * The session of a Task. Without a Task id it is the Work's own session. A Task gets its own session on
   * first use: same runtime, no resume handle, nothing consumed, and its own instructions snapshot.
   */
  getTaskSession(workId: string, taskId?: string): ExecutionSession {
    if (!taskId) return this.getExecutionSession(workId);
    const row = this.db
      .prepare("SELECT record FROM orchestration_task_sessions WHERE work_id=? AND task_id=?")
      .get(workId, taskId) as { record: string } | undefined;
    if (row) return JSON.parse(row.record) as ExecutionSession;
    const work = this.getExecutionSession(workId);
    const session: ExecutionSession = {
      id: `${workId}:${taskId}`,
      workId,
      runtime: work.runtime,
      handle: null,
      status: "idle",
      consumedThrough: 0,
      handleEnvironmentId: null,
      instructionsSnapshot: null,
    };
    this.db
      .prepare(
        "INSERT INTO orchestration_task_sessions(work_id,task_id,id,record) VALUES (?,?,?,?)",
      )
      .run(workId, taskId, session.id, JSON.stringify(session));
    return session;
  }
  saveTaskSession(session: ExecutionSession, taskId?: string): void {
    if (!taskId) return this.saveExecutionSession(session);
    const result = this.db
      .prepare(
        "UPDATE orchestration_task_sessions SET record=? WHERE work_id=? AND task_id=? AND id=?",
      )
      .run(JSON.stringify(session), session.workId, taskId, session.id);
    if (!result.changes) throw new EnvironmentError("not_found", "Task session not found");
  }
  saveExecutionSession(session: ExecutionSession): void {
    const result = this.db
      .prepare("UPDATE orchestration_sessions SET record=? WHERE work_id=? AND id=?")
      .run(JSON.stringify(session), session.workId, session.id);
    if (!result.changes) throw new EnvironmentError("not_found", "Work session not found");
  }
  saveWorkState(work: Work): void {
    if (
      !this.db
        .prepare("UPDATE orchestration_works SET snapshot=? WHERE id=?")
        .run(JSON.stringify(work), work.id).changes
    )
      throw new EnvironmentError("not_found", "Work not found");
  }
  listExecutions(workId?: string): ScheduledExecution[] {
    // JSON snapshots keep policy/runtime DTOs independent from database column types.
    const rows = (
      workId === undefined
        ? this.db.prepare("SELECT record FROM orchestration_executions ORDER BY rowid").all()
        : this.db
            .prepare("SELECT record FROM orchestration_executions WHERE work_id=? ORDER BY rowid")
            .all(workId)
    ) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as ScheduledExecution);
  }
  recordMigration(record: WorkMigrationRecord): void {
    this.db
      .prepare("INSERT INTO orchestration_work_migrations(work_id,record) VALUES (?,?)")
      .run(record.workId, JSON.stringify(record));
  }
  listMigrations(workId: string): WorkMigrationRecord[] {
    return (
      this.db
        .prepare("SELECT record FROM orchestration_work_migrations WHERE work_id=? ORDER BY id")
        .all(workId) as { record: string }[]
    ).map((row) => JSON.parse(row.record) as WorkMigrationRecord);
  }
  getExecution(id: string): ScheduledExecution | null {
    const row = this.db
      .prepare("SELECT record FROM orchestration_executions WHERE id=?")
      .get(id) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as ScheduledExecution) : null;
  }
  insertExecution(execution: ScheduledExecution): void {
    this.db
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
      !this.db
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
  claimExecution(
    owner: string,
    now: number,
    until: number,
    capacity: number,
    expired: boolean,
    eligible: (execution: ScheduledExecution) => boolean = () => true,
  ): ScheduledExecution | null {
    return this.transaction(() => {
      if (!expired) {
        const count = this.db
          .prepare(
            "SELECT COUNT(*) AS count FROM orchestration_executions WHERE status IN ('provisioning','running')",
          )
          .get() as { count: number };
        if (count.count >= capacity) return null;
      }
      const rows = (
        expired
          ? this.db
              .prepare(
                "SELECT record FROM orchestration_executions WHERE status IN ('provisioning','running') AND lease_until<=? ORDER BY rowid",
              )
              .all(now)
          : this.db
              .prepare(
                "SELECT record FROM orchestration_executions WHERE status='queued' AND available_at<=? ORDER BY available_at,rowid",
              )
              .all(now)
      ) as { record: string }[];
      const execution = rows
        .map((row) => JSON.parse(row.record) as ScheduledExecution)
        .find((candidate) => eligible(candidate));
      if (!execution) return null;
      const work = this.getWork(execution.workId)!;
      if (!expired) execution.status = "provisioning";
      execution.lease = { owner, expiresAt: new Date(until).toISOString() };
      if (["open", "waiting", "in_progress"].includes(work.status)) {
        work.status = "in_progress";
        this.saveWorkState(work);
      }
      const session = this.getExecutionSession(work.id);
      session.status = "running";
      this.saveExecutionSession(session);
      this.saveExecution(execution);
      return execution;
    });
  }
  renewExecution(id: string, owner: string, now: number, until: number): boolean {
    return this.withExecutionClaim(id, owner, now, () => {
      const execution = this.getExecution(id)!;
      execution.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveExecution(execution);
    });
  }
  withExecutionClaim(id: string, owner: string, now: number, operation: () => void): boolean {
    return this.transaction(() => {
      if (
        !this.db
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
  requestWorkStop(workId: string, status: "canceled" | "completed"): void {
    this.transaction(() => {
      const work = this.getWork(workId);
      if (!work) throw new EnvironmentError("not_found", "Work not found");
      if (["completed", "canceled"].includes(work.status)) return;
      work.status = status;
      work.closedAt = new Date().toISOString();
      this.saveWorkState(work);
      for (const execution of this.listExecutions(workId)) {
        if (["provisioning", "running"].includes(execution.status)) {
          execution.cancelRequested = true;
          this.saveExecution(execution);
        } else if (execution.status === "queued") {
          execution.status = "canceled";
          execution.cancelRequested = true;
          execution.finishedAt = new Date().toISOString();
          this.saveExecution(execution);
        }
      }
      for (const record of this.listOutbox(workId))
        if (record.status === "pending") {
          record.status = "failed";
          record.error = "Work closed before external delivery";
          this.saveOutbox(record);
        }
    });
  }
  listOutbox(workId?: string): OutboxRecord[] {
    const rows = (
      workId === undefined
        ? this.db.prepare("SELECT record FROM orchestration_outbox ORDER BY rowid").all()
        : this.db
            .prepare("SELECT record FROM orchestration_outbox WHERE work_id=? ORDER BY rowid")
            .all(workId)
    ) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as OutboxRecord);
  }
  saveOutbox(record: OutboxRecord): void {
    const result = this.db
      .prepare(
        `INSERT INTO orchestration_outbox VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,available_at=excluded.available_at,lease_owner=excluded.lease_owner,lease_until=excluded.lease_until,record=excluded.record
      WHERE work_id=excluded.work_id AND idempotency_key=excluded.idempotency_key`,
      )
      .run(
        record.action.id,
        record.action.workId,
        record.action.idempotencyKey,
        record.status,
        record.availableAt,
        record.lease?.owner ?? null,
        record.lease ? Date.parse(record.lease.expiresAt) : null,
        JSON.stringify(record),
      );
    if (!result.changes) throw new EnvironmentError("conflict", "Outbox action identity mismatch");
  }
  claimOutbox(owner: string, now: number, until: number): OutboxRecord | null {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT record FROM orchestration_outbox WHERE status='pending' AND available_at<=? ORDER BY available_at,rowid LIMIT 1",
        )
        .get(now) as { record: string } | undefined;
      if (!row) return null;
      const record = JSON.parse(row.record) as OutboxRecord;
      record.status = "sending";
      record.attempt++;
      record.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveOutbox(record);
      return record;
    });
  }
  renewOutbox(id: string, owner: string, now: number, until: number): boolean {
    return this.withOutboxClaim(id, owner, now, () => {
      const record = this.listOutbox().find((entry) => entry.action.id === id)!;
      record.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveOutbox(record);
    });
  }
  withOutboxClaim(id: string, owner: string, now: number, operation: () => void): boolean {
    return this.transaction(() => {
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM orchestration_outbox WHERE id=? AND lease_owner=? AND lease_until>? AND status='sending'",
          )
          .get(id, owner, now)
      )
        return false;
      operation();
      return true;
    });
  }
}
