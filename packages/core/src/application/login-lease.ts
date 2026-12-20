export type AgentLoginState = "active" | "in_use";

/**
 * Lease del login: exclusive right for one execution of a runtime at a time to use and renew the
 * agent login (ADR 0009). A capacity slot fixed at 1; independent of the compute backend.
 */
export class AgentLoginLease {
  private holder: string | null = null;
  constructor(
    /** Runtime id whose executions are serialized by this lease. */
    readonly runtime: string,
    /** Queue reason shown while another execution holds the lease. */
    readonly waitingReason = "in attesa del login Codex",
  ) {}

  available(): boolean {
    return this.holder === null;
  }
  /** Free, or already held by this very execution (a takeover after a restart). */
  availableTo(executionId: string): boolean {
    return this.holder === null || this.holder === executionId;
  }
  acquire(executionId: string): boolean {
    if (this.holder !== null && this.holder !== executionId) return false;
    this.holder = executionId;
    return true;
  }
  release(executionId: string): void {
    if (this.holder === executionId) this.holder = null;
  }
  status(): { state: AgentLoginState; heldBy: string | null } {
    return {
      state: this.holder ? "in_use" : "active",
      heldBy: this.holder,
    };
  }
}
