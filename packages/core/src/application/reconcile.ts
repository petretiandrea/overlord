import { needsAttention, transitionWork } from "../domain/works.js";
import type { ExternalAction, OutboxRecord } from "../domain/index.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import type { ExternalActionPublisher } from "./execution-ports.js";
import type {
  ExecutionRepository,
  OutboxRepository,
  UnitOfWork,
  WorkRepository,
} from "./persistence.js";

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

export interface ReconcilerStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "saveWorkState">;
  executions: Pick<ExecutionRepository, "listExecutions">;
  outbox: Pick<OutboxRepository, "listOutbox" | "saveOutbox">;
}

/**
 * Compares recorded outbound deliveries with the real provider state (read-only lookups) and
 * settles uncertain records: delivered → succeeded with receipt, verified absent → requeued,
 * unverifiable → left untouched. Never resends blindly and never changes unverified records.
 */
export class WorkReconciler {
  constructor(
    private readonly stores: ReconcilerStores,
    private readonly publishers: Map<string, ExternalActionPublisher>,
    private readonly clock: () => number = Date.now,
  ) {}

  async reconcile(workId: string, signal: AbortSignal): Promise<ReconcileReport> {
    const work = this.stores.works.getWork(workId);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    if (
      this.stores.executions
        .listExecutions(workId)
        .some((entry) => activeStates.includes(entry.status))
    )
      throw new EnvironmentError("conflict", "Work still has an active execution");
    const items: ReconcileItem[] = [];
    const candidates = this.stores.outbox
      .listOutbox(workId)
      .filter((record) => unsettled.includes(record.status));
    for (const record of candidates) {
      const publisher = this.publishers.get(record.action.integrationId);
      let verdict: Awaited<ReturnType<NonNullable<ExternalActionPublisher["verify"]>>> = {
        state: "unknown",
      };
      let detail = "Provider cannot be verified";
      if (publisher?.verify)
        try {
          verdict = await publisher.verify(record.action, signal);
        } catch {
          detail = "Provider verification failed";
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
    return this.stores.uow.transaction(() => {
      // Re-read: only settle if nothing changed while the provider was queried.
      const record = this.stores.outbox
        .listOutbox(action.workId)
        .find((e) => e.action.id === action.id);
      if (!record || !unsettled.includes(record.status) || record.status !== original.status)
        return {
          ...base,
          outcome: "unknown",
          detail: "State changed during verification",
        } as const;
      if (verdict.state === "delivered") {
        record.status = "succeeded";
        record.receipt = verdict.receipt ?? record.receipt;
        record.lease = null;
        record.error = null;
        this.stores.outbox.saveOutbox(record);
        return {
          ...base,
          outcome: "delivered",
          detail: "Delivery confirmed on the provider",
          receipt: verdict.receipt,
        } as const;
      }
      record.status = "pending";
      record.availableAt = this.clock();
      record.lease = null;
      record.error = "Verified absent on the provider; resend queued";
      this.stores.outbox.saveOutbox(record);
      return { ...base, outcome: "requeued", detail: "Absent on the provider: resent" } as const;
    });
  }

  /** A Work parked only because of deliveries returns to waiting once all are settled. */
  private reopenIfSettled(workId: string): boolean {
    return this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId)!;
      if (!needsAttention(work)) return false;
      const executions = this.stores.executions.listExecutions(workId);
      if (executions.some((entry) => activeStates.includes(entry.status))) return false;
      if (executions.at(-1)?.status !== "succeeded") return false;
      const outbox = this.stores.outbox.listOutbox(workId);
      if (outbox.some((entry) => unsettled.includes(entry.status))) return false;
      const now = new Date(this.clock()).toISOString();
      this.stores.works.saveWorkState(transitionWork(work, "waiting", now));
      return true;
    });
  }
}
