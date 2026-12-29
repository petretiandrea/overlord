import type { TraceRepository } from "../application/persistence.js";
import type { TraceSpan } from "../domain/trace.js";
import type { SqliteDatabase } from "./sqlite-database.js";

export class SqliteTraceRepository implements TraceRepository {
  constructor(private readonly database: SqliteDatabase) {}

  saveSpan(span: TraceSpan): void {
    this.database.connection
      .prepare(
        `INSERT INTO trace_spans(id,work_id,execution_id,record) VALUES (?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET record=excluded.record`,
      )
      .run(span.id, span.workId, span.executionId, JSON.stringify(span));
  }
  getSpan(id: string): TraceSpan | null {
    return this.all("SELECT record FROM trace_spans WHERE id=?", id)[0] ?? null;
  }
  /** In the order they were first recorded. */
  listSpans(workId: string): TraceSpan[] {
    return this.all("SELECT record FROM trace_spans WHERE work_id=? ORDER BY rowid", workId);
  }
  listExecutionSpans(executionId: string): TraceSpan[] {
    return this.all(
      "SELECT record FROM trace_spans WHERE execution_id=? ORDER BY rowid",
      executionId,
    );
  }
  deleteExecutionSpans(executionId: string): void {
    this.database.connection
      .prepare("DELETE FROM trace_spans WHERE execution_id=?")
      .run(executionId);
  }

  private all(sql: string, parameter: string): TraceSpan[] {
    return (this.database.connection.prepare(sql).all(parameter) as { record: string }[]).map(
      (row) => JSON.parse(row.record) as TraceSpan,
    );
  }
}
