import Database from "better-sqlite3";
import {
  approvalKey,
  type ApprovalEvent,
  type AutonomyStep,
  type ReminderState,
} from "../domain/autonomy.js";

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
      CREATE TABLE IF NOT EXISTS orchestration_approval_reminders (
        work_id TEXT NOT NULL, step TEXT NOT NULL, revision INTEGER NOT NULL,
        waiting_since INTEGER NOT NULL, last_reminder_at INTEGER,
        PRIMARY KEY (work_id, step, revision)
      );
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

  /** When a step of this revision started waiting and when it was last reminded (ADR 0016). */
  reminderState(workId: string, step: AutonomyStep, revision: number): ReminderState | undefined {
    const row = this.db
      .prepare(
        "SELECT waiting_since, last_reminder_at FROM orchestration_approval_reminders WHERE work_id=? AND step=? AND revision=?",
      )
      .get(workId, step, revision) as
      { waiting_since: number; last_reminder_at: number | null } | undefined;
    return row
      ? {
          waitingSince: row.waiting_since,
          ...(row.last_reminder_at !== null && { lastReminderAt: row.last_reminder_at }),
        }
      : undefined;
  }

  saveReminderState(
    workId: string,
    step: AutonomyStep,
    revision: number,
    state: ReminderState,
  ): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO orchestration_approval_reminders(work_id,step,revision,waiting_since,last_reminder_at) VALUES (?,?,?,?,?)",
      )
      .run(workId, step, revision, state.waitingSince, state.lastReminderAt ?? null);
  }

  close(): void {
    this.db.close();
  }
}
