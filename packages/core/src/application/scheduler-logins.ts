import { type ScheduledExecution } from "../domain/execution-policy.js";
import { AgentLoginLease } from "./login-lease.js";

import type { SchedulerContext } from "./scheduler-part.js";
import { SchedulerPart } from "./scheduler-part.js";

/** Which executions a held agent login keeps waiting. */
export class LoginGate extends SchedulerPart {
  constructor(
    context: SchedulerContext,
    private readonly loginLeases: readonly AgentLoginLease[],
  ) {
    super(context);
  }

  leaseFor(execution: ScheduledExecution): AgentLoginLease | undefined {
    const work = this.stores.works.getWork(execution.workId);
    const runtime = work && this.agentOf(work, execution.taskId, true).runtime;
    return this.loginLeases.find((lease) => lease.runtime === runtime);
  }

  /** Queued executions that need a held login lease stay queued, with a visible reason. */
  markLeaseWaits(): void {
    for (const execution of this.stores.executions.listExecutionsByStatus(["queued"])) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.isolated("mark login wait", ids, () => {
        const lease = this.leaseFor(execution);
        const reason = lease && !lease.available() ? lease.waitingReason : null;
        if (reason ? execution.decision !== reason : execution.decision === lease?.waitingReason) {
          execution.decision = reason;
          this.stores.executions.saveExecution(execution);
        }
      });
    }
  }

  /** Undefined when the execution's Work cannot be read: the claim still limits the login. */
  private loginHeldBy(execution: ScheduledExecution): AgentLoginLease | undefined {
    try {
      return this.leaseFor(execution);
    } catch (error) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.tickFailed("read login holder", ids, error);
      return undefined;
    }
  }

  loginSlots(active: ScheduledExecution[]) {
    const holders = active.map((execution) => this.loginHeldBy(execution));
    return this.loginLeases.map((lease) => ({
      runtime: lease.runtime,
      free: lease.limit - holders.filter((holder) => holder === lease).length,
      reason: lease.waitingReason,
    }));
  }
}
