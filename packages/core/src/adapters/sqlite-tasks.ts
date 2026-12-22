import Database from "better-sqlite3";
import {
  PlanError,
  applyPlanOperations,
  type PlanOperation,
  type Task,
  type TaskPlan,
  type TaskStatus,
  transitionTask,
} from "../domain/tasks.js";
import { flagTasksForRequirement } from "../domain/requirements.js";

/**
 * Durable plan and Task storage (ADR 0015). Tasks are rows, not part of the Work snapshot. Every change runs
 * in one immediate transaction and is compare-and-set on the plan revision, so two writers cannot overwrite
 * each other: the loser gets `stale_revision` with the current plan.
 */
export class SqliteTaskRepository {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_plans (
        work_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_tasks (
        work_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, status TEXT NOT NULL,
        record TEXT NOT NULL, PRIMARY KEY (work_id, id)
      );
      CREATE INDEX IF NOT EXISTS orchestration_tasks_status ON orchestration_tasks(work_id, status);
    `);
  }

  /** An empty plan at revision 0 when the Work has none yet. */
  getPlan(workId: string): TaskPlan {
    const plan = this.db
      .prepare("SELECT revision FROM orchestration_plans WHERE work_id=?")
      .get(workId) as { revision: number } | undefined;
    const rows = this.db
      .prepare("SELECT record FROM orchestration_tasks WHERE work_id=? ORDER BY position")
      .all(workId) as { record: string }[];
    return {
      workId,
      revision: plan?.revision ?? 0,
      tasks: rows.map((row) => JSON.parse(row.record) as Task),
    };
  }

  /** Applies plan operations atomically against the stored revision. */
  editPlan(
    workId: string,
    expectedRevision: number,
    operations: readonly PlanOperation[],
    now: string,
  ): TaskPlan {
    return this.db
      .transaction(() => {
        const next = applyPlanOperations(this.getPlan(workId), expectedRevision, operations, now);
        this.write(next, now);
        return next;
      })
      .immediate();
  }

  /**
   * Stores a plan computed from the current one (for example by `planCorrection`), compare-and-set on the
   * revision it was computed from. Throws `stale_revision` with the current plan when it moved meanwhile.
   */
  savePlan(next: TaskPlan, computedFromRevision: number, now: string): TaskPlan {
    return this.db
      .transaction(() => {
        const current = this.getPlan(next.workId);
        if (current.revision !== computedFromRevision)
          throw new PlanError(
            "stale_revision",
            `Plan is at revision ${current.revision}, not ${computedFromRevision}`,
            current,
          );
        this.write(next, now);
        return next;
      })
      .immediate();
  }

  /**
   * Moves one Task through its state machine and unblocks the dependents it satisfies. The plan revision
   * does not change (it counts edits, not progress), so a running Task never makes an agent's edit stale.
   */
  moveTask(workId: string, taskId: string, to: TaskStatus, now: string): TaskPlan {
    return this.db
      .transaction(() => {
        const current = this.getPlan(workId);
        const next = transitionTask(current, taskId, to, now);
        this.write(next, now);
        return next;
      })
      .immediate();
  }

  /** Flags the Tasks that serve a changed requirement as maybe_stale. The plan revision does not change. */
  flagForRequirement(workId: string, requirementId: string, now: string): TaskPlan {
    return this.db
      .transaction(() => {
        const current = this.getPlan(workId);
        const next = flagTasksForRequirement(current, requirementId, now);
        if (next !== current) this.write(next, now);
        return next;
      })
      .immediate();
  }

  private write(plan: TaskPlan, now: string): void {
    this.db
      .prepare(
        `INSERT INTO orchestration_plans(work_id,revision,updated_at) VALUES (?,?,?)
         ON CONFLICT(work_id) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at`,
      )
      .run(plan.workId, plan.revision, now);
    this.db.prepare("DELETE FROM orchestration_tasks WHERE work_id=?").run(plan.workId);
    const insert = this.db.prepare(
      "INSERT INTO orchestration_tasks(work_id,id,position,status,record) VALUES (?,?,?,?,?)",
    );
    plan.tasks.forEach((task, index) =>
      insert.run(plan.workId, task.id, index, task.status, JSON.stringify(task)),
    );
  }

  close(): void {
    this.db.close();
  }
}
