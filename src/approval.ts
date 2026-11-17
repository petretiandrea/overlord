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
      ? "Piano in attesa di approvazione: non pubblicare finché un utente non approva."
      : work.approval?.status === "rejected"
        ? "Piano rifiutato: rivedi il piano, chiama di nuovo request_plan_approval e attendi."
        : "Piano non approvato: definisci il piano con update_work_plan, chiama request_plan_approval e termina il turno.";
  }
}
