import { isClosedWork, isOpenWork, transitionWork } from "../domain/works.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import type { ScheduledExecution } from "../domain/execution-policy.js";
import type {
  ExecutionRepository,
  OutboxRepository,
  SessionRepository,
  UnitOfWork,
  WorkRepository,
} from "./persistence.js";

export interface StopWorkStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "saveWorkState">;
  executions: Pick<ExecutionRepository, "listExecutions" | "saveExecution">;
  outbox: Pick<OutboxRepository, "listOutbox" | "saveOutbox">;
}

/** Closes a Work: cancels what has not run, asks what runs to stop and drops undelivered actions. */
export function stopWork(
  { uow, works, executions, outbox }: StopWorkStores,
  workId: string,
  status: "canceled" | "completed",
): void {
  uow.transaction(() => {
    const work = works.getWork(workId);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    if (isClosedWork(work)) return;
    works.saveWorkState(transitionWork(work, status, new Date().toISOString()));
    for (const execution of executions.listExecutions(workId)) {
      if (["provisioning", "running"].includes(execution.status)) {
        execution.cancelRequested = true;
        executions.saveExecution(execution);
      } else if (execution.status === "queued") {
        execution.status = "canceled";
        execution.cancelRequested = true;
        execution.finishedAt = new Date().toISOString();
        executions.saveExecution(execution);
      }
    }
    for (const record of outbox.listOutbox(workId))
      if (record.status === "pending") {
        record.status = "failed";
        record.error = "Work closed before external delivery";
        outbox.saveOutbox(record);
      }
  });
}

export interface ClaimExecutionStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "saveWorkState">;
  sessions: Pick<SessionRepository, "getExecutionSession" | "saveExecutionSession">;
  executions: Pick<
    ExecutionRepository,
    "countActiveExecutions" | "listClaimableExecutions" | "saveExecution"
  >;
}

/** Leases the next eligible execution and marks its Work and session as running, all or nothing. */
export function claimExecution(
  { uow, works, sessions, executions }: ClaimExecutionStores,
  claim: { owner: string; now: number; until: number; capacity: number; expired: boolean },
  eligible: (execution: ScheduledExecution) => boolean = () => true,
): ScheduledExecution | null {
  return uow.transaction(() => {
    if (!claim.expired && executions.countActiveExecutions() >= claim.capacity) return null;
    const execution = executions
      .listClaimableExecutions(claim.now, claim.expired)
      .find((candidate) => eligible(candidate));
    if (!execution) return null;
    const work = works.getWork(execution.workId)!;
    if (!claim.expired) execution.status = "provisioning";
    execution.lease = { owner: claim.owner, expiresAt: new Date(claim.until).toISOString() };
    if (isOpenWork(work))
      works.saveWorkState(transitionWork(work, "in_progress", new Date(claim.now).toISOString()));
    const session = sessions.getExecutionSession(work.id);
    session.status = "running";
    sessions.saveExecutionSession(session);
    executions.saveExecution(execution);
    return execution;
  });
}
