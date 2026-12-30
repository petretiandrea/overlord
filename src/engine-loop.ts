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
 * second. `close` stops the timers, then the scheduler and the environments.
 */
export function createEngineLoop({
  resources,
  scheduler,
  retentionEnabled,
}: {
  resources: EnvironmentService;
  scheduler: ExecutionScheduler;
  retentionEnabled: () => boolean;
}) {
  let timer: NodeJS.Timeout | undefined;
  let schedulerTimer: NodeJS.Timeout | undefined;
  return {
    start: async () => {
      if (timer) return;
      const initial = await resources.reconcile(AbortSignal.timeout(120_000));
      if (retentionEnabled()) await resources.retainClosedWorkspaces(AbortSignal.timeout(120_000));
      logReconciliationErrors(initial.errors);
      let reconciling = false;
      timer = setInterval(() => {
        if (reconciling) return;
        reconciling = true;
        void resources
          .reconcile(AbortSignal.timeout(120_000))
          .then(async (report) => {
            logReconciliationErrors(report.errors);
            if (retentionEnabled())
              await resources.retainClosedWorkspaces(AbortSignal.timeout(120_000));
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
