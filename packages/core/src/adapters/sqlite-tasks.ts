import type { SqliteDatabase } from "./sqlite-database.js";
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
  constructor(private readonly database: SqliteDatabase) {}

  /** An empty plan at revision 0 when the Work has none yet. */
  getPlan(workId: string): TaskPlan {
    const plan = this.database.connection
      .prepare("SELECT revision FROM orchestration_plans WHERE work_id=?")
      .get(workId) as { revision: number } | undefined;
    const rows = this.database.connection
      .prepare("SELECT record FROM orchestration_tasks WHERE work_id=? ORDER BY position")
      .all(workId) as { record: string }[];
    return {
      workId,
      revision: plan?.revision ?? 0,
      tasks: rows.map((row) => JSON.parse(row.record) as Task),
    };
  }

  /** Works with a Task recorded as `running`, open or not. */
  worksWithRunningTasks(): string[] {
    return this.database.connection
      .prepare("SELECT DISTINCT work_id FROM orchestration_tasks WHERE status='running'")
      .pluck()
      .all() as string[];
  }

  /** Applies plan operations atomically against the stored revision. */
  editPlan(
    workId: string,
    expectedRevision: number,
    operations: readonly PlanOperation[],
    now: string,
  ): TaskPlan {
    return this.database.connection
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
    return this.database.connection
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
    return this.database.connection
      .transaction(() => {
        const current = this.getPlan(workId);
        const next = transitionTask(current, taskId, to, now);
        this.write(next, now);
        return next;
      })
      .immediate();
  }

  /** Adds the files a Task changed. Not a plan edit: the revision does not change. */
  recordFiles(workId: string, taskId: string, files: readonly string[]): void {
    this.database.connection
      .transaction(() => {
        const current = this.getPlan(workId);
        const tasks = current.tasks.map((task) =>
          task.id === taskId
            ? { ...task, files: [...new Set([...(task.files ?? []), ...files])].slice(0, 500) }
            : task,
        );
        this.write({ ...current, tasks }, new Date().toISOString());
      })
      .immediate();
  }

  /** Flags the Tasks that serve a changed requirement as maybe_stale. The plan revision does not change. */
  flagForRequirement(workId: string, requirementId: string, now: string): TaskPlan {
    return this.database.connection
      .transaction(() => {
        const current = this.getPlan(workId);
        const next = flagTasksForRequirement(current, requirementId, now);
        if (next !== current) this.write(next, now);
        return next;
      })
      .immediate();
  }

  private write(plan: TaskPlan, now: string): void {
    this.database.connection
      .prepare(
        `INSERT INTO orchestration_plans(work_id,revision,updated_at) VALUES (?,?,?)
         ON CONFLICT(work_id) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at`,
      )
      .run(plan.workId, plan.revision, now);
    this.database.connection
      .prepare("DELETE FROM orchestration_tasks WHERE work_id=?")
      .run(plan.workId);
    const insert = this.database.connection.prepare(
      "INSERT INTO orchestration_tasks(work_id,id,position,status,record) VALUES (?,?,?,?,?)",
    );
    plan.tasks.forEach((task, index) =>
      insert.run(plan.workId, task.id, index, task.status, JSON.stringify(task)),
    );
  }
}
