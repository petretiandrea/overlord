import Database from "better-sqlite3";
import { approvalKey, type ApprovalEvent, type AutonomyStep } from "../domain/autonomy.js";

/**
 * Durable approval decisions (ADR 0016). One decision per (Work, step, target, revision): the first one
 * recorded wins and a repeat of the same thing is ignored, so console, Linear and chat adapters can race.
 */
export class SqliteApprovalRepository {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_approvals (
        key TEXT PRIMARY KEY, work_id TEXT NOT NULL, step TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS orchestration_approvals_work ON orchestration_approvals(work_id, step, at);
    `);
  }

  /** Returns the decision in force: the new one, or the earlier one when this was a repeat. */
  record(event: ApprovalEvent): { event: ApprovalEvent; recorded: boolean } {
    return this.db
      .transaction(() => {
        const key = approvalKey(event);
        const existing = this.db
          .prepare("SELECT record FROM orchestration_approvals WHERE key=?")
          .get(key) as { record: string } | undefined;
        if (existing)
          return { event: JSON.parse(existing.record) as ApprovalEvent, recorded: false };
        this.db
          .prepare(
            "INSERT INTO orchestration_approvals(key,work_id,step,at,record) VALUES (?,?,?,?,?)",
          )
          .run(key, event.workId, event.step, event.at, JSON.stringify(event));
        return { event, recorded: true };
      })
      .immediate();
  }

  /** The decision for exactly this step, target and revision, if any. */
  find(
    workId: string,
    step: AutonomyStep,
    target?: string,
    revision?: number,
  ): ApprovalEvent | undefined {
    const row = this.db
      .prepare("SELECT record FROM orchestration_approvals WHERE key=?")
      .get(approvalKey({ workId, step, target, revision })) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as ApprovalEvent) : undefined;
  }

  list(workId: string): ApprovalEvent[] {
    const rows = this.db
      .prepare("SELECT record FROM orchestration_approvals WHERE work_id=? ORDER BY at, rowid")
      .all(workId) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as ApprovalEvent);
  }

  close(): void {
    this.db.close();
  }
}
