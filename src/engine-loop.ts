import type { EnvironmentService, ExecutionScheduler } from "@overlord/core/application";

/** One line per failing environment, so the cause is in the controller log and not only a count. */
function logReconciliationErrors(errors: { instanceId: string; reason: string; cause?: string }[]) {
  if (!errors.length) return;
  console.error("V2 environment reconciliation requires retry", errors.length);
  for (const error of errors.slice(0, 10))
    console.error(`  environment ${error.instanceId}: ${error.cause ?? error.reason}`);
}

/**
 * What keeps the engine moving: environment reconciliation and retention every minute, a scheduler tick twice a
 * second, data retention when it is due. `close` stops the timers, then the scheduler and the environments.
 */
export function createEngineLoop({
  resources,
  scheduler,
  retentionEnabled,
  pruneData,
}: {
  resources: EnvironmentService;
  scheduler: ExecutionScheduler;
  retentionEnabled: () => boolean;
  /** Data retention (ADR 0036): called at each pass, it decides whether one is due. */
  pruneData: (signal: AbortSignal) => Promise<void>;
}) {
  let timer: NodeJS.Timeout | undefined;
  let schedulerTimer: NodeJS.Timeout | undefined;
  // The last reconciliation that ran to the end; before the first one, `at` is when the loop started.
  let reconciled: { at: number | null; errors: number } = { at: null, errors: 0 };
  const completed = (errors: number) => {
    reconciled = { at: Date.now(), errors };
  };
  return {
    /** Age of the last completed environment reconciliation and how many environments it could not settle. */
    reconciliation: () => ({
      staleForMs: reconciled.at === null ? null : Date.now() - reconciled.at,
      errors: reconciled.errors,
    }),
    start: async () => {
      if (timer) return;
      reconciled = { at: Date.now(), errors: 0 };
      const initial = await resources.reconcile(AbortSignal.timeout(120_000));
      if (retentionEnabled()) await resources.retainClosedWorkspaces(AbortSignal.timeout(120_000));
      logReconciliationErrors(initial.errors);
      completed(initial.errors.length);
      let reconciling = false;
      timer = setInterval(() => {
        if (reconciling) return;
        reconciling = true;
        void resources
          .reconcile(AbortSignal.timeout(120_000))
          .then(async (report) => {
            logReconciliationErrors(report.errors);
            completed(report.errors.length);
            if (retentionEnabled())
              await resources.retainClosedWorkspaces(AbortSignal.timeout(120_000));
            await pruneData(AbortSignal.timeout(120_000)).catch((error) =>
              console.error("Data retention failed:", error),
            );
          })
          .catch(() => console.error("V2 environment reconciliation failed"))
          .finally(() => {
            reconciling = false;
          });
      }, 60_000);
      timer.unref();
      await scheduler.tick();
      schedulerTimer = setInterval(() => {
        void scheduler.tick();
      }, 500);
      schedulerTimer.unref();
    },
    close: async () => {
      if (timer) clearInterval(timer);
      if (schedulerTimer) clearInterval(schedulerTimer);
      await scheduler.close();
      await resources.close();
    },
  };
}
