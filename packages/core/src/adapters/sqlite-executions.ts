import { EnvironmentError } from "../domain/environment-policy.js";
import type { ScheduledExecution } from "../domain/execution-policy.js";
import type {
  AgentUsage,
  ExecutionRepository,
  Page,
  PageRequest,
} from "../application/persistence.js";
import { pageRows, placeholders } from "./sqlite-page.js";
import type { SqliteDatabase } from "./sqlite-database.js";

type Row = { record: string; output: string | null };
/** Every read puts the output back, so a caller that saves what it read never loses it. */
const SELECT = `SELECT orchestration_executions.rowid AS cursor, record, output FROM orchestration_executions
  LEFT JOIN orchestration_execution_outputs ON execution_id=id`;
const parse = ({ record, output }: Row) =>
  ({ ...(JSON.parse(record) as ScheduledExecution), output }) satisfies ScheduledExecution;

export class SqliteExecutionRepository implements ExecutionRepository {
  constructor(private readonly database: SqliteDatabase) {}

  listExecutions(workId?: string): ScheduledExecution[] {
    // JSON snapshots keep policy/runtime DTOs independent from database column types.
    return workId === undefined
      ? this.all(`${SELECT} ORDER BY orchestration_executions.rowid`)
      : this.all(`${SELECT} WHERE work_id=? ORDER BY orchestration_executions.rowid`, workId);
  }
  listExecutionsByStatus(statuses: readonly ScheduledExecution["status"][]): ScheduledExecution[] {
    return this.all(
      `${SELECT} WHERE status IN (${placeholders(statuses)}) ORDER BY +orchestration_executions.rowid`,
      ...statuses,
    );
  }
  countExecutionsByStatus(status: ScheduledExecution["status"]): number {
    return this.database.connection
      .prepare("SELECT COUNT(*) FROM orchestration_executions WHERE status=?")
      .pluck()
      .get(status) as number;
  }
  pageExecutions(page: PageRequest): Page<ScheduledExecution> {
    return pageRows(this.database, `${SELECT} WHERE 1`, "orchestration_executions", page, parse);
  }
  listExecutionRecords(): ScheduledExecution[] {
    const rows = this.database.connection
      .prepare("SELECT record FROM orchestration_executions ORDER BY rowid")
      .pluck()
      .all() as string[];
    return rows.map((row) => ({ ...(JSON.parse(row) as ScheduledExecution), output: null }));
  }
  usageByAgent(): AgentUsage[] {
    const usage = (field: string) => `json_extract(e.record,'$.usage.${field}')`;
    const sum = (field: string) => `COALESCE(SUM(${usage(field)}),0) AS ${field}`;
    const fields = ["inputTokens", "cachedInputTokens", "outputTokens", "costUsd", "durationMs"];
    return this.database.connection
      .prepare(
        `SELECT COALESCE(json_extract(e.record,'$.agent.id'),
             json_extract(w.snapshot,'$.route.agent.id')) AS agent,
           COUNT(e.id) AS executions, ${fields.map(sum).join(", ")},
           COUNT(CASE WHEN ${usage("costUsd")} IS NULL
             AND ${usage("inputTokens")}+${usage("outputTokens")}>0 THEN 1 END) AS unpricedExecutions
         FROM orchestration_works w LEFT JOIN orchestration_executions e ON e.work_id=w.id
         GROUP BY 1 ORDER BY MIN(w.rowid), MIN(e.rowid)`,
      )
      .all() as AgentUsage[];
  }
  getExecution(id: string): ScheduledExecution | null {
    return this.all(`${SELECT} WHERE id=?`, id)[0] ?? null;
  }
  insertExecution(execution: ScheduledExecution): void {
    this.database.transaction(() => {
      this.insertRecord(execution);
      this.saveOutput(execution);
    });
  }
  private insertRecord(execution: ScheduledExecution): void {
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
        record(execution),
        execution.taskId ?? "",
      );
  }
  saveExecution(execution: ScheduledExecution): void {
    this.database.transaction(() => {
      this.saveRecord(execution);
      this.saveOutput(execution);
    });
  }
  private saveRecord(execution: ScheduledExecution): void {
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
          record(execution),
          execution.id,
          execution.workId,
        ).changes
    )
      throw new EnvironmentError("not_found", "Execution not found");
  }
  private saveOutput({ id, output }: ScheduledExecution): void {
    if (typeof output === "string")
      this.database.connection
        .prepare(
          `INSERT INTO orchestration_execution_outputs VALUES (?,?)
           ON CONFLICT(execution_id) DO UPDATE SET output=excluded.output WHERE output<>excluded.output`,
        )
        .run(id, output);
    else
      this.database.connection
        .prepare("DELETE FROM orchestration_execution_outputs WHERE execution_id=?")
        .run(id);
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
    return this.all(
      expired
        ? `${SELECT} WHERE status IN ('provisioning','running') AND lease_until<=? ORDER BY +orchestration_executions.rowid`
        : `${SELECT} WHERE status='queued' AND available_at<=? ORDER BY available_at,orchestration_executions.rowid`,
      now,
    );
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

  private all(sql: string, ...parameters: (string | number)[]): ScheduledExecution[] {
    return (this.database.connection.prepare(sql).all(...parameters) as Row[]).map(parse);
  }
}

/** What is stored in the record: the output has its own table. */
function record(execution: ScheduledExecution): string {
  return JSON.stringify({ ...execution, output: undefined });
}
