import { OPEN_WORK_STATUSES, isClosedWork, isOpenWork, needsAttention } from "../domain/works.js";
import { type ScheduledExecution } from "../domain/execution-policy.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import { budgetExceeded } from "../domain/execution-policy.js";
import type { Work } from "../domain/orchestration.js";
import { FEEDBACK_DEFAULTS } from "../domain/feedback.js";
import {
  blockedByFailure,
  planFinished,
  selectTasksToStart,
  type Task,
  type TaskPlan,
} from "../domain/tasks.js";

import type { SchedulerContext } from "./scheduler-part.js";
import { SchedulerPart, activeStates } from "./scheduler-part.js";
import type { TaskPlanStore } from "./scheduler-ports.js";
import { LoginGate } from "./scheduler-logins.js";

/** Runs the Tasks of a Work's plan: which start, how each settles and how its commits are integrated. */
export class TaskCoordinator extends SchedulerPart {
  constructor(
    context: SchedulerContext,
    private readonly logins: LoginGate,
  ) {
    super(context);
  }

  private readonly integrations = new Map<string, Promise<unknown>>();

  /**
   * A Task is moved after its execution is committed, in a separate write. When that write is lost (controller
   * stopped, plan store failed) the Task stays `running` with nothing to run it: settle it from its last execution.
   */
  reconcileTasks(): void {
    const plans = this.tasks?.plans;
    if (!plans) return;
    for (const workId of plans.worksWithRunningTasks())
      this.isolated("reconcile Tasks", { workId }, () => {
        const work = this.stores.works.getWork(workId);
        if (work) this.reconcileWork(work, plans);
      });
  }

  private reconcileWork(work: Work, plans: TaskPlanStore): void {
    for (const task of plans.getPlan(work.id).tasks) {
      if (task.status !== "running") continue;
      const history = this.stores.executions
        .listExecutions(work.id)
        .filter((execution) => execution.taskId === task.id);
      const last = history.at(-1);
      if (!last || history.some((execution) => activeStates.includes(execution.status))) continue;
      if (last.status === "canceled") this.releaseTask(last);
      else if (last.status !== "succeeded") this.settleTask(last, "failed");
      else {
        // Without the recorded result nothing proves the commits were merged.
        const unknown = !last.taskOutcome && Boolean(this.tasks?.integrate);
        if (unknown) {
          last.error ??= "Integration result not recorded; retry the Task";
          this.stores.executions.saveExecution(last);
        }
        this.settleTask(last, "done", unknown ? "failed" : last.taskOutcome);
      }
    }
  }

  /**
   * Creates one queued execution for each ready Task the limits allow (design v3 section 7). Without a plan store
   * nothing happens. Idempotent: a Task that already has an active execution is skipped. The execution and the
   * Task's move to `running` commit together.
   */
  startTasks(): void {
    const plans = this.tasks?.plans;
    if (!plans || this.paused) return;
    const now = new Date(this.clock()).toISOString();
    const active = this.stores.executions.listExecutionsByStatus(activeStates);
    for (const work of this.stores.works.listWorks(OPEN_WORK_STATUSES))
      this.isolated("start Tasks", { workId: work.id }, () =>
        this.startWorkTasks(work, plans, active, now),
      );
  }

  /** The active list is shared by all Works, so the global limit counts what this tick already queued. */
  private startWorkTasks(
    work: Work,
    plans: TaskPlanStore,
    active: ScheduledExecution[],
    now: string,
  ): void {
    if (!isOpenWork(work)) return;
    const plan = plans.getPlan(work.id);
    if (plan.tasks.length === 0) return;
    const running = active.filter((execution) => execution.workId === work.id);
    // A turn of the Work itself may be doing, or still rewriting, what the Tasks say: they wait for it to end.
    if (running.some((execution) => !execution.taskId)) return;
    const taken = new Set(
      running.filter((execution) => execution.taskId).map((execution) => execution.taskId),
    );
    // A signal Task works in the Work's own checkouts, so it runs with nothing else of the Work beside it.
    if (plan.tasks.some((task) => task.signal && taken.has(task.id))) return;
    const signalled = this.signalTask(work, plans, plan, now);
    if (signalled && running.length) return;
    if (!signalled && this.tasks?.mayStart && !this.tasks.mayStart(work, plan)) return;
    const exceeded = budgetExceeded(
      this.budgetOf(work),
      this.stores.executions.listExecutions(work.id),
    );
    const decision = selectTasksToStart(
      {
        ...plan,
        tasks: signalled
          ? [signalled]
          : plan.tasks.filter((task) => !task.signal && !taken.has(task.id)),
      },
      {
        globalRunning: active.length,
        globalCap: this.config.maxConcurrent,
        workRunning: taken.size,
        maxParallelTasks: this.resources.runsTasksInParallel(work)
          ? (this.tasks?.maxParallel?.(work) ?? this.config.maxParallelTasks ?? 1)
          : 1,
        logins: this.logins.loginSlots(active),
        runtimeOf: (task) => this.agentOf(work, task.id, true).runtime,
        budgetExceeded: exceeded,
      },
    );
    // A spent budget starts nothing; once the running Tasks are done the Work waits for the owner.
    if (decision.needsAttention && taken.size === 0)
      this.stores.works.saveWorkState(this.moved(work, "needs_attention"));
    const sequence = this.stores.works.listInputs(work.id).at(-1)?.sequence ?? 0;
    for (const task of decision.start) {
      const session = this.stores.sessions.getTaskSession(work.id, task.id);
      const execution = this.queued(work.id, session.id, sequence, task.attempts + 1, this.clock());
      execution.taskId = task.id;
      this.stores.uow.transaction(() => {
        this.stores.executions.insertExecution(execution);
        plans.moveTask(work.id, task.id, "running", now);
      });
      active.push(execution);
    }
  }

  /**
   * The first signal Task that may start now: its coalescing window is over and the `feedback` step lets it. One the
   * step refuses is skipped.
   */
  private signalTask(
    work: Work,
    plans: TaskPlanStore,
    plan: TaskPlan,
    now: string,
  ): Task | undefined {
    for (const task of plan.tasks) {
      if (task.status !== "ready" || !task.signal) continue;
      if (this.clock() - Date.parse(task.signal.since) < FEEDBACK_DEFAULTS.coalesceMs) continue;
      const gate = this.tasks?.feedbackGate?.(work, task) ?? "start";
      if (gate === "start") return task;
      if (gate === "skip") plans.moveTask(work.id, task.id, "skipped", now);
    }
    return undefined;
  }

  /** A Task whose execution was stopped is not finished: it goes back to `ready` for when the Work is reopened. */
  releaseTask(execution: ScheduledExecution): void {
    if (!this.tasks || !execution.taskId) return;
    try {
      this.tasks.plans.moveTask(
        execution.workId,
        execution.taskId,
        "ready",
        new Date(this.clock()).toISOString(),
      );
    } catch {
      // Already settled or removed: nothing to release.
    }
  }

  /**
   * A finished Task execution settles its Task. A failed Task keeps the Work waiting while other Tasks can still
   * run, and needs attention only when nothing is left to start or run. Runs outside the execution claim.
   */
  settleTask(
    execution: ScheduledExecution,
    outcome: "done" | "failed",
    integrated?: "done" | "failed" | "conflict",
  ): void {
    const plans = this.tasks?.plans;
    const taskId = execution.taskId;
    if (!plans || !taskId) return;
    try {
      // The Task and the Work status that follows from it change together.
      this.stores.uow.transaction(() => {
        const final = outcome === "done" ? (integrated ?? "done") : outcome;
        const now = new Date(this.clock()).toISOString();
        const plan = plans.moveTask(execution.workId, taskId, final, now);
        const signal = plan.tasks.find((task) => task.id === taskId)?.signal;
        if (final === "done" && !signal && planFinished(plan)) {
          const session = this.stores.sessions.getExecutionSession(execution.workId);
          session.publishPending = true;
          this.stores.sessions.saveExecutionSession(session);
        }
        // A Task that finishes last also settles the Work when an earlier Task failed or conflicted.
        if (final === "done" && !blockedByFailure(plan)) return;
        const work = this.stores.works.getWork(execution.workId);
        if (!work || !isOpenWork(work)) return;
        const moving = plan.tasks.some(
          (task) => task.status === "running" || task.status === "ready",
        );
        if (!moving) this.stores.works.saveWorkState(this.moved(work, "needs_attention"));
      });
    } catch (error) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.failures.failure("settle Task", ids, error);
      this.lastError = "Task status update requires reconciliation";
    }
  }

  /**
   * Brings a finished Task into the Work's branch (ADR 0018), one Task at a time per Work. Without an integration
   * port the Task is simply done. A merge git cannot do makes the Task `conflict`; nothing is resolved by itself.
   */
  async integrate(
    execution: ScheduledExecution,
    signal: AbortSignal,
  ): Promise<"done" | "failed" | "conflict"> {
    const integrate = this.tasks?.integrate;
    if (!integrate || !execution.taskId) return "done";
    const work = this.stores.works.getWork(execution.workId);
    const task = this.tasks?.plans
      .getPlan(execution.workId)
      .tasks.find((candidate) => candidate.id === execution.taskId);
    if (!work || !task) return "failed";
    const previous = this.integrations.get(work.id) ?? Promise.resolve();
    const run = previous
      .catch(() => {})
      .then(async (): Promise<"done" | "failed" | "conflict"> => {
        try {
          const result = await integrate(
            work,
            task,
            execution.id,
            AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120000)]),
          );
          if (result.outcome === "merged") {
            if (result.files?.length)
              this.tasks?.plans.recordFiles?.(work.id, task.id, result.files);
            return await this.verifyMerged(work, task, execution, result.files ?? [], signal);
          }
          this.noteOn(execution, `Integration conflict: ${result.message}`);
          return "conflict";
        } catch {
          this.lastError = "Task integration failed; review required";
          return "failed";
        }
      });
    this.integrations.set(work.id, run);
    try {
      return await run;
    } finally {
      if (this.integrations.get(work.id) === run) this.integrations.delete(work.id);
    }
  }

  /** The merge is done either way: a check that cannot run is recorded and left to the gate before the PR. */
  private async verifyMerged(
    work: Work,
    task: Task,
    execution: ScheduledExecution,
    files: readonly string[],
    signal: AbortSignal,
  ): Promise<"done" | "failed"> {
    try {
      const checked = await this.tasks?.verify?.(
        work,
        task,
        execution.id,
        files,
        AbortSignal.any([this.shutdown.signal, signal]),
      );
      if (checked?.status !== "failed") return "done";
      this.noteOn(execution, checked.message);
      return "failed";
    } catch (error) {
      const ids = { workId: work.id, executionId: execution.id };
      this.failures.failure("verify merged HEAD", ids, error);
      this.noteOn(execution, "Merged, but verification of the merged HEAD could not run");
      return "done";
    }
  }

  private noteOn(execution: ScheduledExecution, message: string): void {
    const finished = this.stores.executions.getExecution(execution.id);
    if (!finished) return;
    finished.error = message.slice(0, 2000);
    this.stores.executions.saveExecution(finished);
  }

  /**
   * The owner's retry of a Task that failed or hit an integration conflict: it goes back to `ready` and runs again
   * in its own worktree, and a Work that was waiting on it for attention opens again. Nothing else is touched.
   */
  retryTask(workId: string, taskId: string): void {
    const plans = this.tasks?.plans;
    if (!plans) throw new EnvironmentError("conflict", "This Work does not run Tasks");
    this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId);
      if (!work) throw new EnvironmentError("not_found", "Work not found");
      if (isClosedWork(work)) throw new EnvironmentError("conflict", "Work is closed");
      const task = plans.getPlan(workId).tasks.find((entry) => entry.id === taskId);
      if (!task) throw new EnvironmentError("not_found", "Task not found");
      if (task.status !== "failed" && task.status !== "conflict")
        throw new EnvironmentError(
          "conflict",
          "Only a failed Task or one in conflict can be retried",
        );
      plans.moveTask(workId, taskId, "ready", new Date(this.clock()).toISOString());
      if (needsAttention(work)) this.stores.works.saveWorkState(this.moved(work, "waiting"));
    });
  }
}
