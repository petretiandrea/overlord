import type { ExternalAction, OutboxRecord } from "../domain/index.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import type { ExternalActionPublisher } from "./execution-ports.js";
import type { ExecutionRepository } from "./scheduler.js";

export interface ReconcileItem {
  actionId: string;
  kind: string;
  outcome: "delivered" | "requeued" | "unknown";
  detail: string;
  receipt?: { externalId: string; url?: string };
}
export interface ReconcileReport {
  workId: string;
  items: ReconcileItem[];
  workReopened: boolean;
}

const activeStates = ["queued", "provisioning", "running"];
const unsettled = ["failed", "needs_attention"];

/**
 * Compares recorded outbound deliveries with the real provider state (read-only lookups) and
 * settles uncertain records: delivered → succeeded with receipt, verified absent → requeued,
 * unverifiable → left untouched. Never resends blindly and never changes unverified records.
 */
export class WorkReconciler {
  constructor(
    private readonly repository: ExecutionRepository,
    private readonly publishers: Map<string, ExternalActionPublisher>,
    private readonly clock: () => number = Date.now,
  ) {}

  async reconcile(workId: string, signal: AbortSignal): Promise<ReconcileReport> {
    const work = this.repository.getWork(workId);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    if (this.repository.listExecutions(workId).some((entry) => activeStates.includes(entry.status)))
      throw new EnvironmentError("conflict", "Work still has an active execution");
    const items: ReconcileItem[] = [];
    const candidates = this.repository
      .listOutbox(workId)
      .filter((record) => unsettled.includes(record.status));
    for (const record of candidates) {
      const publisher = this.publishers.get(record.action.integrationId);
      let verdict: Awaited<ReturnType<NonNullable<ExternalActionPublisher["verify"]>>> = {
        state: "unknown",
      };
      let detail = "Provider non verificabile";
      if (publisher?.verify)
        try {
          verdict = await publisher.verify(record.action, signal);
        } catch {
          detail = "Verifica provider non riuscita";
        }
      items.push(this.settle(record, record.action, verdict, detail));
    }
    const workReopened = this.reopenIfSettled(workId);
    return { workId, items, workReopened };
  }

  private settle(
    original: OutboxRecord,
    action: ExternalAction,
    verdict: { state: string; receipt?: { externalId: string; url?: string } },
    unknownDetail: string,
  ): ReconcileItem {
    const base = { actionId: action.id, kind: action.kind };
    if (verdict.state === "unknown") return { ...base, outcome: "unknown", detail: unknownDetail };
    return this.repository.transaction(() => {
      // Re-read: only settle if nothing changed while the provider was queried.
      const record = this.repository
        .listOutbox(action.workId)
        .find((e) => e.action.id === action.id);
      if (!record || !unsettled.includes(record.status) || record.status !== original.status)
        return {
          ...base,
          outcome: "unknown",
          detail: "Stato cambiato durante la verifica",
        } as const;
      if (verdict.state === "delivered") {
        record.status = "succeeded";
        record.receipt = verdict.receipt ?? record.receipt;
        record.lease = null;
        record.error = null;
        this.repository.saveOutbox(record);
        return {
          ...base,
          outcome: "delivered",
          detail: "Consegna confermata sul provider",
          receipt: verdict.receipt,
        } as const;
      }
      record.status = "pending";
      record.availableAt = this.clock();
      record.lease = null;
      record.error = "Verificata assente sul provider; nuovo invio in coda";
      this.repository.saveOutbox(record);
      return { ...base, outcome: "requeued", detail: "Assente sul provider: reinviata" } as const;
    });
  }

  /** A Work parked only because of deliveries returns to waiting once all are settled. */
  private reopenIfSettled(workId: string): boolean {
    return this.repository.transaction(() => {
      const work = this.repository.getWork(workId)!;
      if (!["failed", "needs_attention"].includes(work.status)) return false;
      const executions = this.repository.listExecutions(workId);
      if (executions.some((entry) => activeStates.includes(entry.status))) return false;
      if (executions.at(-1)?.status !== "succeeded") return false;
      const outbox = this.repository.listOutbox(workId);
      if (outbox.some((entry) => unsettled.includes(entry.status))) return false;
      work.status = "waiting";
      work.closedAt = null;
      this.repository.saveWorkState(work);
      return true;
    });
  }
}
