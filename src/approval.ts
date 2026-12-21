import type { ExecutionConfig, Work } from "@overlord/core/domain";

/** Plan-approval policy: publication needs an explicit human decision when enabled. */
export class PlanApproval {
  constructor(private readonly config: () => ExecutionConfig) {}
  required(): boolean {
    return !!this.config().requirePlanApproval;
  }
  /** Reason publication is blocked for this Work, or null when allowed. */
  blocked(work: Work): string | null {
    if (!this.required() || work.approval?.status === "approved") return null;
    return work.approval?.status === "pending"
      ? "Plan awaiting approval: do not publish until a user approves."
      : work.approval?.status === "rejected"
        ? "Plan rejected: revise the plan, call request_plan_approval again and wait."
        : "Plan not approved: define the plan with update_work_plan, call request_plan_approval and end the turn.";
  }
}
