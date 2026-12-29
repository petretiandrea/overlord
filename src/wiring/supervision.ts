import type { ExecutionScheduler, ExternalActionPublisher } from "@overlord/core/application";
import { OPEN_WORK_STATUSES, PROFILE_DEFAULTS } from "@overlord/core/domain";
import { ApprovalReminders } from "../approval-reminders.js";
import { stepMode } from "../approval.js";
import type { ProviderHost, ProviderRegistry } from "../providers.js";
import { liveProfilePolicies } from "../task-execution.js";
import { awaitingSteps, type PlanViewOptions } from "../work-plan-http.js";
import { WorkStatusSync } from "../work-status-sync.js";
import type { Storage } from "./storage.js";

/** The periodic passes over open Works: approval reminders and status updates. Returns how to stop them. */
export function startSupervision(options: {
  storage: Storage;
  scheduler: ExecutionScheduler;
  planView: PlanViewOptions;
  publishers: ReadonlyMap<string, ExternalActionPublisher>;
  providers: ProviderRegistry;
  providerHost: ProviderHost;
}) {
  const { storage, scheduler, planView, publishers, providers, providerHost } = options;
  const { stores, plans, approvals, profiles } = storage;
  const reminders = new ApprovalReminders({
    openWorks: () => stores.works.listWorks(OPEN_WORK_STATUSES),
    plan: (workId) => plans.getPlan(workId),
    planMode: (entry) => stepMode("plan", liveProfilePolicies(profiles, entry)?.autonomy),
    planDecision: (workId, revision) => approvals.atRevision(workId, "plan", revision),
    afterMs: (entry) =>
      liveProfilePolicies(profiles, entry)?.reminderAfterMs ?? PROFILE_DEFAULTS.reminderAfterMs,
    state: {
      get: (workId, revision) => approvals.reminderState(workId, "plan", revision),
      save: (workId, revision, state) =>
        approvals.saveReminderState(workId, "plan", revision, state),
    },
    remind: (entry, body, key) =>
      scheduler.queueAction({
        integrationId: entry.integrationId,
        workId: entry.id,
        executionId: stores.executions.listExecutions(entry.id).at(-1)?.id ?? "",
        kind: "resource.comment",
        target: {
          provider: entry.resource.provider,
          type: entry.resource.type,
          id: entry.resource.id,
        },
        idempotencyKey: key,
        attributes: { body },
      }),
  });
  const reminderTimer = setInterval(
    () => {
      try {
        reminders.tick();
      } catch (error) {
        console.error("Approval reminders failed:", error);
      }
    },
    10 * 60 * 1000,
  );
  reminderTimer.unref();

  // What a tracker shows on the Work's conversation: the plan, the question when a step needs the owner, a sign of life.
  const statusSync = new WorkStatusSync({
    openWorks: () => stores.works.listWorks(OPEN_WORK_STATUSES),
    plan: (workId) => plans.getPlan(workId),
    awaiting: (entry) => awaitingSteps(planView, entry),
    executions: (workId) => stores.executions.listExecutions(workId),
    supports: (integrationId) => publishers.get(integrationId)?.supports("session.plan") ?? false,
    send: (action, expiresInMs) => scheduler.notify(action, expiresInMs),
    enabled: (work) => providers.mayWriteBack(providerHost, work),
  });
  const statusTimer = setInterval(() => void statusSync.tick().catch(() => {}), 15 * 1000);
  statusTimer.unref();

  return () => {
    clearInterval(reminderTimer);
    clearInterval(statusTimer);
  };
}
