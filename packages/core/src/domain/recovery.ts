import { needsAttention } from "./works.js";
import type { WorkspaceInstance } from "./execution.js";
import type { Work } from "./orchestration.js";
import type { OutboxRecord, ScheduledExecution } from "./execution-policy.js";

export type RecoveryItem =
  | { kind: "retry_work"; label: string; detail: string }
  | { kind: "reconcile"; label: string; detail: string }
  | { kind: "retry_action"; id: string; label: string; detail: string }
  | { kind: "checkout_incomplete"; id: string; label: string; detail: string };

const activeStates = ["queued", "provisioning", "running"];

/**
 * Pure diagnosis of what an operator can safely do to unblock a Work.
 * Only reports actions that already exist as explicit, non-destructive commands:
 * retry of the Work, retry of a failed outbox action, and incomplete checkouts
 * (files are preserved; a new turn can retry with a corrected base ref).
 */
export function diagnoseRecovery(input: {
  work: Work;
  executions: ScheduledExecution[];
  outbox: OutboxRecord[];
  workspace?: WorkspaceInstance | null;
}): RecoveryItem[] {
  const items: RecoveryItem[] = [];
  const active = input.executions.some((execution) => activeStates.includes(execution.status));
  if (active) return items;
  if (needsAttention(input.work))
    items.push({
      kind: "retry_work",
      label: "Retry request",
      detail: "Reopens the Work; the new turn receives the failed input and context exactly once.",
    });
  if (input.outbox.some((record) => ["failed", "needs_attention"].includes(record.status)))
    items.push({
      kind: "reconcile",
      label: "Check actual state",
      detail:
        "Checks on the provider whether uncertain deliveries already happened; confirms or requeues only the verified ones.",
    });
  for (const record of input.outbox)
    if (["failed", "needs_attention"].includes(record.status))
      items.push({
        kind: "retry_action",
        id: record.action.id,
        label: "Retry delivery " + record.action.kind,
        detail: record.error ?? "Delivery not completed",
      });
  for (const checkout of input.workspace?.repositories ?? [])
    if (checkout.status === "preparing")
      items.push({
        kind: "checkout_incomplete",
        id: checkout.id,
        label: "Incomplete checkout: " + checkout.fullName,
        detail:
          "Preparation failed (base: " +
          checkout.ref +
          "). Files preserved: send a message naming the correct base branch.",
      });
  return items;
}
