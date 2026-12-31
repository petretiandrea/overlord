import {
  ApprovalReminders,
  type ExecutionScheduler,
  type ExternalActionPublisher,
  type StepGate,
} from "@overlord/core/application";
import { OPEN_WORK_STATUSES, PROFILE_DEFAULTS } from "@overlord/core/domain";
import type { ProviderHost } from "@overlord/provider";
import type { ProviderRegistry } from "../providers/registry.js";
import { liveProfilePolicies } from "../work/task-execution.js";
import { WorkStatusSync } from "../work/status-sync.js";
import type { Storage } from "./storage.js";

/** The periodic passes over open Works: approval reminders and status updates. Returns how to stop them. */
export function startSupervision(options: {
  storage: Storage;
  scheduler: ExecutionScheduler;
  gate: StepGate;
  publishers: ReadonlyMap<string, ExternalActionPublisher>;
  providers: ProviderRegistry;
  providerHost: ProviderHost;
}) {
  const { storage, scheduler, gate, publishers, providers, providerHost } = options;
  const { stores, plans, approvals, profiles } = storage;
  const reminders = new ApprovalReminders({
    openWorks: () => stores.works.listWorks(OPEN_WORK_STATUSES),
    view: (entry) => gate.describe(entry),
    afterMs: (entry) =>
      liveProfilePolicies(profiles, entry)?.reminderAfterMs ?? PROFILE_DEFAULTS.reminderAfterMs,
    state: {
      get: (workId, revision) => approvals.reminderState(workId, "plan", revision),
      save: (workId, revision, state) =>
        approvals.saveReminderState(workId, "plan", revision, state),
    },
    remind: (entry, body, key) =>
      scheduler.queueToConversation(entry.id, {
        kind: "resource.comment",
        key,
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
    awaiting: (entry) => gate.awaiting(entry),
    executions: (workId) => stores.executions.listExecutions(workId),
    supports: (integrationId) => publishers.get(integrationId)?.supports("session.plan") ?? false,
    send: (workId, update, expiresInMs) => scheduler.tellConversation(workId, update, expiresInMs),
    enabled: (work) => providers.mayWriteBack(providerHost, work),
  });
  const statusTimer = setInterval(() => void statusSync.tick().catch(() => {}), 15 * 1000);
  statusTimer.unref();

  return () => {
    clearInterval(reminderTimer);
    clearInterval(statusTimer);
  };
}
