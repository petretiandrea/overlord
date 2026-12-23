import { resolveMode, type AutonomyMode, type Work } from "@overlord/core/domain";

/**
 * Publication policy of a Work: the mode of its `publish` step (ADR 0016) decides whether the agent may publish on
 * its own (`auto`), needs an explicit human approval (`approve`) or may not publish at all (`off`).
 */
export class PlanApproval {
  constructor(private readonly mode: (work: Work) => AutonomyMode) {}
  required(work: Work): boolean {
    return this.mode(work) === "approve";
  }
  /** Reason publication is blocked for this Work, or null when allowed. */
  blocked(work: Work): string | null {
    const mode = this.mode(work);
    if (mode === "off") return "Publishing is turned off for this Work.";
    if (mode === "auto" || work.approval?.status === "approved") return null;
    return work.approval?.status === "pending"
      ? "Plan awaiting approval: do not publish until a user approves."
      : work.approval?.status === "rejected"
        ? "Plan rejected: revise the plan, call request_plan_approval again and wait."
        : "Plan not approved: define the plan with update_work_plan, call request_plan_approval and end the turn.";
  }
}

/** The mode of a step for a Work, from the latest version of its Profile; defaults when the Profile is not stored. */
export const stepMode = (
  step: Parameters<typeof resolveMode>[0],
  autonomy: Parameters<typeof resolveMode>[1] | undefined,
): AutonomyMode => resolveMode(step, autonomy ?? {});

/**
 * Why a step may not run now, or null (ADR 0016): `off` never runs, `approve` needs an approval recorded for it,
 * `auto` runs. Silence is never consent, and a rejection stays a rejection until a new decision is recorded.
 */
export function stepBlocked(
  step: string,
  mode: AutonomyMode,
  decision: { type: "approval.granted" | "approval.rejected"; note?: string } | undefined,
): string | null {
  if (mode === "auto") return null;
  if (mode === "off") return `The ${step} step is turned off for this Work.`;
  if (decision?.type === "approval.granted") return null;
  if (decision?.type === "approval.rejected")
    return `The ${step} step was rejected${decision.note ? `: ${decision.note}` : ""}. Revise and ask the owner again.`;
  return `The ${step} step needs the owner's approval: say so and end the turn; you will be told when it is approved.`;
}
