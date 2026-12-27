export type AgentLoginState = "active" | "in_use";

/**
 * Login lease: the right for a limited number of executions of a runtime to use and renew the agent login
 * at a time (ADR 0009). The limit comes from the runtime's descriptor; independent of the compute backend.
 */
export class AgentLoginLease {
  private readonly holders = new Set<string>();
  readonly limit: number;
  /** Queue reason shown while no slot is free. */
  readonly waitingReason: string;
  constructor(
    /** Runtime id whose executions are limited by this lease. */
    readonly runtime: string,
    options: { name?: string; limit?: number } = {},
  ) {
    this.limit = options.limit ?? 1;
    this.waitingReason = `waiting for ${options.name ?? runtime} login`;
  }

  available(): boolean {
    return this.holders.size < this.limit;
  }
  /** Free, or already held by this very execution (a takeover after a restart). */
  availableTo(executionId: string): boolean {
    return this.holders.has(executionId) || this.available();
  }
  acquire(executionId: string): boolean {
    if (!this.availableTo(executionId)) return false;
    this.holders.add(executionId);
    return true;
  }
  release(executionId: string): void {
    this.holders.delete(executionId);
  }
  status(): { state: AgentLoginState; heldBy: string | null } {
    const [first] = this.holders;
    return { state: first ? "in_use" : "active", heldBy: first ?? null };
  }
}
