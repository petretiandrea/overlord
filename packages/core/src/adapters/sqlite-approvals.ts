import type { SqliteDatabase } from "./sqlite-database.js";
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
  constructor(private readonly database: SqliteDatabase) {}

  /** Returns the decision in force: the new one, or the earlier one when this was a repeat. */
  record(event: ApprovalEvent): { event: ApprovalEvent; recorded: boolean } {
    return this.database.connection
      .transaction(() => {
        const key = approvalKey(event);
        const existing = this.database.connection
          .prepare("SELECT record FROM orchestration_approvals WHERE key=?")
          .get(key) as { record: string } | undefined;
        if (existing)
          return { event: JSON.parse(existing.record) as ApprovalEvent, recorded: false };
        this.database.connection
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
    return this.read({ workId, step, target, revision });
  }

  /** The decision on one revision of a step that has no target (plan, requirements). */
  atRevision(workId: string, step: AutonomyStep, revision: number): ApprovalEvent | undefined {
    return this.read({ workId, step, revision });
  }

  private read(key: Parameters<typeof approvalKey>[0]): ApprovalEvent | undefined {
    const row = this.database.connection
      .prepare("SELECT record FROM orchestration_approvals WHERE key=?")
      .get(approvalKey(key)) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as ApprovalEvent) : undefined;
  }

  list(workId: string): ApprovalEvent[] {
    const rows = this.database.connection
      .prepare("SELECT record FROM orchestration_approvals WHERE work_id=? ORDER BY at, rowid")
      .all(workId) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as ApprovalEvent);
  }

  /** When a step of this revision started waiting and when it was last reminded (ADR 0016). */
  reminderState(workId: string, step: AutonomyStep, revision: number): ReminderState | undefined {
    const row = this.database.connection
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
    this.database.connection
      .prepare(
        "INSERT OR REPLACE INTO orchestration_approval_reminders(work_id,step,revision,waiting_since,last_reminder_at) VALUES (?,?,?,?,?)",
      )
      .run(workId, step, revision, state.waitingSince, state.lastReminderAt ?? null);
  }
}
