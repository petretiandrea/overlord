import { CLOSED_WORK_STATUSES } from "../domain/works.js";
import type { HistoryRetention, PrunedHistory } from "../application/persistence.js";
import type { SqliteDatabase } from "./sqlite-database.js";

/** Deletes the bulk of old history. Works, inputs, executions, events and outbox actions stay. */
export class SqliteHistoryRetention implements HistoryRetention {
  constructor(private readonly database: SqliteDatabase) {}

  pruneHistory(before: string): PrunedHistory {
    const closed = CLOSED_WORK_STATUSES.map((status) => `'${status}'`).join(",");
    const expired = `SELECT id FROM orchestration_works
      WHERE status IN (${closed}) AND json_extract(snapshot,'$.closedAt') < @before`;
    const run = (sql: string) => this.database.connection.prepare(sql).run({ before }).changes;
    return this.database.transaction(() => {
      const traces = run(`DELETE FROM trace_spans WHERE work_id IN (${expired})`);
      // The last answer of each Work stays: a reopened Work continues from it.
      const outputs = run(`DELETE FROM orchestration_execution_outputs WHERE execution_id IN (
          SELECT id FROM orchestration_executions WHERE work_id IN (${expired}))
        AND execution_id NOT IN (
          SELECT id FROM orchestration_executions WHERE rowid IN (
            SELECT MAX(e.rowid) FROM orchestration_executions e
            JOIN orchestration_execution_outputs o ON o.execution_id=e.id
            WHERE e.status='succeeded' GROUP BY e.work_id))`);
      // Rows of no Work (backend inventory, orphans) age on their own date.
      const auditRows = run(`DELETE FROM orchestration_environment_audit
        WHERE work_id IN (${expired}) OR (work_id='' AND at < @before)`);
      const terminated = `SELECT id FROM orchestration_environments
        WHERE state='terminated' AND work_id IN (${expired})
          AND id NOT IN (SELECT environment_id FROM orchestration_allocations
            WHERE status IN ('allocating','active'))`;
      run(`DELETE FROM orchestration_allocations WHERE environment_id IN (${terminated})`);
      const environments = run(
        `DELETE FROM orchestration_environments WHERE id IN (${terminated})`,
      );
      // A payload goes only when every event that refers to it is old.
      const old = `(work_id IN (${expired})
        OR (work_id IS NULL AND json_extract(record,'$.event.receivedAt') < @before))`;
      const reference = "json_extract(record,'$.event.payloadRef')";
      const payloads = run(`DELETE FROM orchestration_payloads
        WHERE reference IN (SELECT ${reference} FROM orchestration_inbox WHERE ${old})
          AND reference NOT IN (SELECT ${reference} FROM orchestration_inbox
            WHERE NOT COALESCE(${old},0) AND ${reference} IS NOT NULL)`);
      return { traces, outputs, auditRows, environments, payloads };
    });
  }
}
