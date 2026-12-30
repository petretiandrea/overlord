import type { ScheduledExecution, Work } from "../domain/index.js";
import type { ExecutionRepository, WorkRepository } from "./persistence.js";

export interface ActiveExecutionStores {
  executions: Pick<ExecutionRepository, "getExecution">;
  works: Pick<WorkRepository, "getWork">;
}

export interface ActiveExecution {
  execution: ScheduledExecution & { lease: NonNullable<ScheduledExecution["lease"]> };
  work: Work;
}

/** The execution's half of the rule, for a caller that tells it apart from a Work no longer in progress. */
export function isStillRunning(
  execution: ScheduledExecution,
  clock: () => number = Date.now,
): execution is ActiveExecution["execution"] {
  return (
    execution.status === "running" &&
    !execution.cancelRequested &&
    !!execution.lease &&
    Date.parse(execution.lease.expiresAt) > clock()
  );
}

/**
 * The execution and its Work while the execution may still act, or null. Every door an agent comes through asks here;
 * each decides how to refuse.
 */
export function activeExecution(
  stores: ActiveExecutionStores,
  executionId: string,
  clock: () => number = Date.now,
): ActiveExecution | null {
  const execution = stores.executions.getExecution(executionId);
  if (!execution || !isStillRunning(execution, clock)) return null;
  const work = stores.works.getWork(execution.workId);
  if (work?.status !== "in_progress") return null;
  return { execution, work };
}
