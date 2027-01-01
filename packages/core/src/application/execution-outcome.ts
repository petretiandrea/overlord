/**
 * What the end of a run means, and every write that follows from it: the execution, its session, its Task and its
 * Work change in one transaction, under the execution's claim. The runner reports what happened; it decides
 * nothing about the result.
 */
import {
  CapacityUnavailable,
  EnvironmentError,
  InvalidEnvironmentDefinition,
} from "../domain/environment-policy.js";
import {
  ExecutionFailure,
  dropHandle,
  queuedExecution,
  queuedSince,
  type ExecutionConfig,
  type ExecutionTimings,
  type ExecutionUsage,
  type RetryPolicy,
  type RuntimeUsage,
  type ScheduledExecution,
} from "../domain/execution-policy.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type { Work } from "../domain/orchestration.js";
import { blockedByFailure, planFinished } from "../domain/tasks.js";
import { isOpenWork, transitionWork, type WorkStatus } from "../domain/works.js";
import type { AgentRunResult } from "./execution-ports.js";
import type { FailureLogger } from "./failure-log.js";
import type { OutboxDelivery } from "./outbox.js";
import type { SchedulerStores, TaskPlanStore } from "./scheduler-ports.js";

export type TaskIntegrationOutcome = "done" | "failed" | "conflict";

/**
 * `stopped`: canceled, or its Work no longer open. `waiting_for_room`: the same execution is queued again, without
 * using up an attempt. `retrying`: a new execution is queued. `failed`: nothing more will run for this one.
 */
export type ExecutionOutcome = "succeeded" | "stopped" | "waiting_for_room" | "retrying" | "failed";

/** A run that finished. */
export interface SucceededRun {
  result: AgentRunResult;
  environmentId: string;
  workspace: WorkspaceInstance | null;
  startedAt: number;
  /** How the Task's branch was merged; absent for a turn of the Work. */
  integrated?: TaskIntegrationOutcome;
  timings: ExecutionTimings;
}

/** A run that threw, or was taken over after its lease expired. */
export interface FailedRun {
  error: unknown;
  /** The runtime was called, so the agent may have acted. */
  invoked: boolean;
  recovering: boolean;
  /** Its compute could not be stopped. */
  cleanupFailed: boolean;
  timedOut: boolean;
  /** Aborted for a reason of its own: a controller shutdown does not count. */
  aborted: boolean;
  /** When the run began; its time counts only if the runtime was called. */
  startedAt: number;
  /** What the runtime had reported before the failure. */
  usage?: RuntimeUsage;
  timings: ExecutionTimings;
}

export interface ExecutionOutcomesOptions {
  stores: Pick<SchedulerStores, "uow" | "works" | "sessions" | "executions">;
  /** Absent means plans are not run as Tasks. */
  plans?: TaskPlanStore;
  retry: RetryPolicy;
  config: () => ExecutionConfig;
  clock: () => number;
  newId: () => string;
  workspace: (workId: string) => WorkspaceInstance | null;
  /** Queues the post-execution actions; returns the Work, parked when one of them is refused. */
  delivery: Pick<OutboxDelivery, "enqueue">;
  failures: FailureLogger;
  /** A Task could not be moved: reconciliation has to settle it. */
  unsettled?: () => void;
}

/** A thrown value as a failure the retry policy can judge. */
function toFailure(error: unknown, invoked: boolean): ExecutionFailure {
  if (error instanceof ExecutionFailure) return error;
  if (!(error instanceof EnvironmentError))
    return new ExecutionFailure(
      invoked ? "runtime" : "infrastructure",
      "Execution failed; review required",
      !invoked,
    );
  const transient = error.code === "infrastructure" || error.code === "conflict";
  return new ExecutionFailure(
    transient
      ? "infrastructure"
      : error.code === "unsupported_capability"
        ? "unsupported_capability"
        : "policy_denied",
    error.message,
    !invoked && transient,
    error instanceof CapacityUnavailable,
  );
}

export class ExecutionOutcomes {
  constructor(private readonly options: ExecutionOutcomesOptions) {}

  /** Null, and nothing written, when `owner` no longer holds the execution. */
  succeeded(executionId: string, owner: string, run: SucceededRun): ExecutionOutcome | null {
    return this.claimed(executionId, owner, (current, stored) => {
      const { stores, clock } = this.options;
      let work = stored;
      const session = stores.sessions.getTaskSession(current.workId, current.taskId);
      const stopped = current.cancelRequested || !isOpenWork(work);
      if (stopped) {
        current.status = "canceled";
        dropHandle(session);
      } else {
        current.status = "succeeded";
        current.taskOutcome = run.integrated;
        current.output = run.result.output;
        session.status = "idle";
        session.consumedThrough = current.inputWatermark;
        if (current.publishes) session.publishPending = false;
        session.handle = run.result.handle;
        session.handleEnvironmentId = run.environmentId;
        work = this.options.delivery.enqueue(
          this.moved(work, "waiting"),
          current,
          this.options.workspace(work.id) ?? run.workspace,
        );
      }
      // A stopped run spent its tokens all the same.
      current.usage = this.usageOf(run.result.usage, run.startedAt);
      current.finishedAt = new Date(clock()).toISOString();
      current.timings = { ...run.timings };
      current.lease = null;
      stores.executions.saveExecution(current);
      stores.sessions.saveTaskSession(session, current.taskId);
      stores.works.saveWorkState(work);
      if (stopped) this.releaseTask(current);
      else this.settleTask(current, "done", run.integrated);
      return stopped ? "stopped" : "succeeded";
    });
  }

  /** Null, and nothing written, when `owner` no longer holds the execution. */
  failed(executionId: string, owner: string, run: FailedRun): ExecutionOutcome | null {
    const failure = toFailure(run.error, run.invoked);
    return this.claimed(executionId, owner, (current, stored) => {
      const { stores, clock, config, retry } = this.options;
      let work = stored;
      const stopped = current.cancelRequested || !isOpenWork(work);
      const mayRetry = !stopped && !run.recovering && !run.cleanupFailed && !run.aborted;
      // No room on the backend is not an attempt: the same execution waits, keeping its session handle.
      const roomDelay =
        mayRetry && failure.waitsForCapacity && !run.invoked
          ? retry.delay(failure, current.attempt, config())
          : null;
      if (roomDelay !== null) {
        current.status = "queued";
        current.error = failure.message;
        current.failureClass = null;
        current.lease = null;
        current.environmentInstanceId = null;
        current.queuedSince = queuedSince(current);
        current.availableAt = clock() + roomDelay;
        stores.executions.saveExecution(current);
        stores.works.saveWorkState(this.moved(work, "waiting"));
        return "waiting_for_room";
      }
      if (run.invoked) current.usage = this.usageOf(run.usage, run.startedAt);
      current.status = stopped ? "canceled" : run.timedOut ? "timed_out" : "failed";
      current.error = stopped ? "Execution canceled" : failure.message;
      current.failureClass = failure.failureClass;
      current.failureReason =
        !stopped && run.error instanceof InvalidEnvironmentDefinition
          ? "environment_definition"
          : undefined;
      current.finishedAt = new Date(clock()).toISOString();
      // A recovery reached no phase of its own and must not erase the ones already saved.
      current.timings = { ...current.timings, ...run.timings };
      current.lease = null;
      const session = stores.sessions.getTaskSession(current.workId, current.taskId);
      stores.sessions.saveTaskSession(dropHandle(session), current.taskId);
      if (stopped) {
        stores.executions.saveExecution(current);
        this.releaseTask(current);
        return "stopped";
      }
      const delay =
        mayRetry && (!run.invoked || failure.safeToRetry)
          ? retry.delay(failure, current.attempt, config())
          : null;
      if (delay !== null) {
        stores.executions.saveExecution(current);
        stores.works.saveWorkState(this.moved(work, "waiting"));
        const next = queuedExecution({
          id: this.options.newId(),
          workId: work.id,
          sessionId: session.id,
          attempt: current.attempt + 1,
          inputWatermark: current.inputWatermark,
          createdAt: new Date(clock()).toISOString(),
          availableAt: clock() + delay,
        });
        if (current.taskId) next.taskId = current.taskId;
        stores.executions.insertExecution(next);
        return "retrying";
      }
      // A Task failure must not stop its siblings: `settleTask` decides the Work status once the plan is known.
      if (!current.taskId)
        work = this.moved(
          work,
          run.invoked || run.recovering || run.cleanupFailed ? "needs_attention" : "failed",
        );
      work = this.options.delivery.enqueue(work, current, this.options.workspace(work.id));
      stores.executions.saveExecution(current);
      stores.works.saveWorkState(work);
      this.settleTask(current, "failed");
      return "failed";
    });
  }

  /** A Task whose execution was stopped is not finished: it goes back to `ready` for when the Work is reopened. */
  releaseTask(execution: ScheduledExecution): void {
    const { plans, stores, clock } = this.options;
    const taskId = execution.taskId;
    if (!plans || !taskId) return;
    try {
      stores.uow.transaction(() => {
        plans.moveTask(execution.workId, taskId, "ready", new Date(clock()).toISOString());
      });
    } catch {
      // Already settled or removed: nothing to release.
    }
  }

  /**
   * A finished Task execution settles its Task. A failed Task keeps the Work waiting while other Tasks can still
   * run, and needs attention only when nothing is left to start or run. A failure here rolls back only these writes,
   * never the outcome of the execution.
   */
  settleTask(
    execution: ScheduledExecution,
    outcome: "done" | "failed",
    integrated?: TaskIntegrationOutcome,
  ): void {
    const { plans, stores, clock } = this.options;
    const taskId = execution.taskId;
    if (!plans || !taskId) return;
    try {
      // The Task and the Work status that follows from it change together.
      stores.uow.transaction(() => {
        const final = outcome === "done" ? (integrated ?? "done") : outcome;
        const now = new Date(clock()).toISOString();
        const plan = plans.moveTask(execution.workId, taskId, final, now);
        const signal = plan.tasks.find((task) => task.id === taskId)?.signal;
        if (final === "done" && !signal && planFinished(plan)) {
          const session = stores.sessions.getExecutionSession(execution.workId);
          session.publishPending = true;
          stores.sessions.saveExecutionSession(session);
        }
        // A Task that finishes last also settles the Work when an earlier Task failed or conflicted.
        if (final === "done" && !blockedByFailure(plan)) return;
        const work = stores.works.getWork(execution.workId);
        if (!work || !isOpenWork(work)) return;
        const moving = plan.tasks.some(
          (task) => task.status === "running" || task.status === "ready",
        );
        if (!moving) stores.works.saveWorkState(this.moved(work, "needs_attention"));
      });
    } catch (error) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.options.failures.failure("settle Task", ids, error);
      this.options.unsettled?.();
    }
  }

  private claimed(
    executionId: string,
    owner: string,
    apply: (current: ScheduledExecution, work: Work) => ExecutionOutcome,
  ): ExecutionOutcome | null {
    const { stores, clock } = this.options;
    let outcome: ExecutionOutcome | null = null;
    stores.executions.withExecutionClaim(executionId, owner, clock(), () => {
      const current = stores.executions.getExecution(executionId)!;
      outcome = apply(current, stores.works.getWork(current.workId)!);
    });
    return outcome;
  }

  private usageOf(usage: RuntimeUsage | undefined, startedAt: number): ExecutionUsage {
    return {
      ...(usage ?? { inputTokens: 0, outputTokens: 0 }),
      durationMs: Math.max(0, this.options.clock() - startedAt),
    };
  }

  private moved(work: Work, to: WorkStatus): Work {
    return transitionWork(work, to, new Date(this.options.clock()).toISOString());
  }
}
