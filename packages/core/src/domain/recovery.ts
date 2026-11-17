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
  if (["failed", "needs_attention"].includes(input.work.status))
    items.push({
      kind: "retry_work",
      label: "Riprova richiesta",
      detail: "Riapre il Work; il nuovo turno riceve input e contesto falliti una sola volta.",
    });
  if (input.outbox.some((record) => ["failed", "needs_attention"].includes(record.status)))
    items.push({
      kind: "reconcile",
      label: "Verifica stato reale",
      detail:
        "Controlla sul provider se le consegne incerte sono già avvenute; conferma o rimette in coda solo quelle verificate.",
    });
  for (const record of input.outbox)
    if (["failed", "needs_attention"].includes(record.status))
      items.push({
        kind: "retry_action",
        id: record.action.id,
        label: "Ritenta consegna " + record.action.kind,
        detail: record.error ?? "Consegna non completata",
      });
  for (const checkout of input.workspace?.repositories ?? [])
    if (checkout.status === "preparing")
      items.push({
        kind: "checkout_incomplete",
        id: checkout.id,
        label: "Checkout incompleto: " + checkout.fullName,
        detail:
          "Preparazione non riuscita (base: " +
          checkout.ref +
          "). File conservati: invia un messaggio indicando la branch base corretta.",
      });
  return items;
}
