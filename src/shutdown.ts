/** How the controller stops on SIGTERM: what is running finishes first, the rest waits in the database. */

export interface Drainable {
  setDraining(value: boolean): void;
  activeJobs(): number;
}

/** `OVERLORD_SHUTDOWN_DRAIN_SECONDS`: how long to wait for running jobs. Unset or 0: do not wait. */
export function shutdownDrainMs(value: string | undefined): number {
  const seconds = Number(value || 0);
  if (!Number.isInteger(seconds) || seconds < 0)
    throw new Error("Invalid OVERLORD_SHUTDOWN_DRAIN_SECONDS");
  return seconds * 1000;
}

/**
 * Stops starting executions and waits for the running ones. The listeners stay up meanwhile: agents call their
 * tools on them, and what arrives (webhooks, console) is saved and run by the next controller.
 * Resolves with the number of jobs still running when the time ran out.
 */
export async function drainForShutdown(
  engine: Drainable,
  timeoutMs: number,
  pollMs = 500,
): Promise<number> {
  engine.setDraining(true);
  const deadline = Date.now() + timeoutMs;
  while (engine.activeJobs() > 0 && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, Math.min(pollMs, deadline - Date.now())));
  return engine.activeJobs();
}
