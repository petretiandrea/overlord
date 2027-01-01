import type { Tracer } from "./trace.js";
import { activeExecution, mayStillRun } from "./active-execution.js";
import { transitionWork } from "../domain/works.js";
import {
  ExecutionFailure,
  ownResource,
  type ApprovalPolicy,
  type ExecutionConfig,
  type OutboxRecord,
  type PostExecutionPolicy,
  type ScheduledExecution,
} from "../domain/execution-policy.js";
import type { Work } from "../domain/orchestration.js";
import type { ExternalAction, WorkspaceInstance } from "../domain/execution.js";
import type { ExternalActionPublisher } from "./execution-ports.js";
import type { EnvironmentService } from "./environments.js";
import type {
  ExecutionRepository,
  OutboxRepository,
  UnitOfWork,
  WorkRepository,
} from "./persistence.js";

/** Rejects when the signal aborts, without cancelling the underlying operation. */
export function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}

/**
 * Something the platform says on a Work's own conversation, outside any execution's tools. The
 * key names it: the same key is the same update.
 */
export interface ConversationUpdate {
  kind: string;
  key: string;
  attributes: Record<string, string>;
}

export interface OutboxStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork">;
  executions: Pick<ExecutionRepository, "getExecution" | "listExecutions">;
  outbox: Pick<
    OutboxRepository,
    "listOutbox" | "listOutboxByStatus" | "saveOutbox" | "renewOutbox" | "withOutboxClaim"
  >;
}

export interface OutboxDeps {
  stores: OutboxStores;
  resources: EnvironmentService;
  publishers: ReadonlyMap<string, ExternalActionPublisher>;
  policies: { approval: ApprovalPolicy; postExecution: PostExecutionPolicy };
  /** Read at each use: a revoked action must be denied from the next delivery. */
  config: () => ExecutionConfig;
  clock: () => number;
  newId: () => string;
  trace: Tracer;
  shutdown: AbortSignal;
  launch: (job: Promise<void>) => void;
}

/** Durable delivery of external actions: planning, leases, retries and crash recovery. */
export class OutboxDelivery {
  private readonly stores: OutboxStores;
  private readonly resources: EnvironmentService;
  private readonly publishers: ReadonlyMap<string, ExternalActionPublisher>;
  private readonly policies: OutboxDeps["policies"];
  private readonly config: () => ExecutionConfig;
  private readonly clock: () => number;
  private readonly newId: () => string;
  private readonly trace: Tracer;
  private readonly shutdown: { signal: AbortSignal };
  private readonly launch: (job: Promise<void>) => void;
  constructor(deps: OutboxDeps) {
    this.stores = deps.stores;
    this.resources = deps.resources;
    this.publishers = deps.publishers;
    this.policies = deps.policies;
    this.config = deps.config;
    this.clock = deps.clock;
    this.newId = deps.newId;
    this.trace = deps.trace;
    this.shutdown = { signal: deps.shutdown };
    this.launch = deps.launch;
  }
  async perform(
    executionId: string,
    request: Pick<
      ExternalAction,
      "integrationId" | "kind" | "target" | "attributes" | "idempotencyKey"
    >,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const owner = this.newId();
    const record = this.stores.uow.transaction(() => {
      const active = activeExecution(this.stores, executionId, this.clock);
      if (!active) {
        const execution = this.stores.executions.getExecution(executionId);
        throw new ExecutionFailure(
          "policy_denied",
          execution && mayStillRun(execution, this.clock)
            ? "Active Work required for tools"
            : "Active execution required for tools",
        );
      }
      const { work } = active;
      const action: ExternalAction = {
        ...structuredClone(request),
        id: this.newId(),
        workId: work.id,
        executionId,
      };
      this.permit(action, work);
      const existing = this.stores.outbox
        .listOutbox(work.id)
        .find((item) => item.action.idempotencyKey === action.idempotencyKey);
      if (existing) {
        if (
          JSON.stringify([
            existing.action.kind,
            existing.action.integrationId,
            existing.action.target,
            existing.action.attributes,
          ]) !==
          JSON.stringify([action.kind, action.integrationId, action.target, action.attributes])
        )
          throw new ExecutionFailure(
            "policy_denied",
            "Tool idempotency key already used for different action",
          );
        return existing;
      }
      const next: OutboxRecord = {
        action,
        status: "sending",
        attempt: 1,
        availableAt: this.clock(),
        lease: { owner, expiresAt: new Date(this.clock() + this.config().leaseMs).toISOString() },
        error: null,
      };
      this.stores.outbox.saveOutbox(next);
      return next;
    });
    if (record.status === "sending" && record.lease?.owner === owner) {
      const task = this.deliver(record, owner, signal);
      this.launch(task);
      await task;
    }
    const result = this.stores.outbox
      .listOutbox(record.action.workId)
      .find((item) => item.action.id === record.action.id)!;
    if (result.status !== "succeeded")
      throw new ExecutionFailure(
        "task",
        `Tool action ${result.action.id}: ${result.status}; ${result.error ?? "delivery in progress"}`,
      );
    return { actionId: result.action.id, ...result.receipt };
  }
  /**
   * Records an update for a Work's conversation, for durable delivery. Its key names it for good:
   * queuing it again, also after a restart, adds nothing. A denied or unsupported one is not recorded.
   */
  queueToConversation(workId: string, update: ConversationUpdate): void {
    this.stores.uow.transaction(() => {
      const queued = this.stores.outbox
        .listOutbox(workId)
        .some((item) => item.action.idempotencyKey === update.key);
      if (queued) return;
      const work = this.workOf(workId);
      const action = this.toConversation(work, update, this.newId());
      this.permit(action, work);
      this.stores.outbox.saveOutbox({
        action,
        status: "pending",
        attempt: 0,
        availableAt: this.clock(),
        lease: null,
        error: null,
      });
    });
  }
  /**
   * Says something short-lived on a Work's conversation: authorised like any other action, but
   * attempted once, dropped when it expires and not recorded. The key is its id, so a publisher
   * can tell a repeat.
   */
  async tellConversation(
    workId: string,
    update: ConversationUpdate,
    expiresInMs: number,
  ): Promise<void> {
    const work = this.workOf(workId);
    const action = this.toConversation(work, update, update.key);
    const publisher = this.permit(action, work);
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(expiresInMs)]);
    signal.throwIfAborted();
    await bounded(publisher.publish(action, signal), signal);
  }
  private toConversation(work: Work, update: ConversationUpdate, id: string): ExternalAction {
    return {
      ...ownResource(work),
      id,
      workId: work.id,
      executionId: this.stores.executions.listExecutions(work.id).at(-1)?.id ?? "",
      kind: update.kind,
      idempotencyKey: update.key,
      attributes: { ...update.attributes },
    };
  }
  private workOf(workId: string): Work {
    const work = this.stores.works.getWork(workId);
    if (!work) throw new ExecutionFailure("policy_denied", "External action without a Work");
    return work;
  }
  /**
   * The one check before an external write of a Work (ADR 0035): returns the publisher that may
   * take this action now, and throws when it is denied or unsupported.
   */
  private permit(
    action: ExternalAction,
    work: Work,
    workspace: WorkspaceInstance | null = this.resources.workspace(work.id),
  ): ExternalActionPublisher {
    this.policies.approval.authorize(action, work, this.config(), workspace);
    const publisher = this.publishers.get(action.integrationId);
    if (!publisher?.supports(action.kind))
      throw new ExecutionFailure("unsupported_capability", "Outbound action unsupported");
    return publisher;
  }
  /**
   * A step for a delivery that follows a run. What the agent sends while it runs is already one
   * of its tool calls.
   */
  private traced({ executionId, workId, kind, integrationId }: ExternalAction) {
    const execution = this.stores.executions.getExecution(executionId);
    if (!execution || execution.status === "running") return undefined;
    return this.trace.start({
      workId,
      executionId,
      kind: "publish",
      name: "Publish: " + kind.replaceAll(/[._]/g, " "),
      detail: integrationId,
    });
  }
  /** Returns the Work, parked when an action cannot be queued; the caller stores it. */
  enqueue(work: Work, execution: ScheduledExecution, workspace: WorkspaceInstance | null): Work {
    const parked = () =>
      transitionWork(work, "needs_attention", new Date(this.clock()).toISOString());
    try {
      for (const action of this.policies.postExecution.plan(
        work,
        execution,
        workspace,
        this.newId,
      )) {
        if (
          this.stores.outbox
            .listOutbox(work.id)
            .some((item) => item.action.idempotencyKey === action.idempotencyKey)
        )
          continue;
        const record: OutboxRecord = {
          action,
          status: "pending",
          attempt: 0,
          availableAt: this.clock(),
          lease: null,
          error: null,
        };
        try {
          this.permit(action, work, workspace);
        } catch {
          record.status = "failed";
          record.error = "External action denied or unsupported; explicit review required";
          work = parked();
        }
        this.stores.outbox.saveOutbox(record);
      }
    } catch {
      work = parked();
      execution.decision = `${execution.decision}; post-execution policy requires review`;
    }
    return work;
  }
  /** A record that cannot be recovered is reported and does not stop the others. */
  recover(failed: (record: OutboxRecord, error: unknown) => void): void {
    this.stores.uow.transaction(() => {
      for (const record of this.stores.outbox.listOutboxByStatus("sending")) {
        if (!record.lease || Date.parse(record.lease.expiresAt) > this.clock()) continue;
        try {
          const safe =
            this.publishers.get(record.action.integrationId)?.deliveryGuarantee === "idempotent";
          record.status = safe ? "pending" : "needs_attention";
          record.lease = null;
          record.error = safe
            ? "Interrupted idempotent delivery; retry pending"
            : "Delivery outcome uncertain; automatic resend denied";
          this.stores.outbox.saveOutbox(record);
        } catch (error) {
          failed(record, error);
        }
      }
    });
  }
  async deliver(record: OutboxRecord, owner: string, callerSignal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    // Fixed for this delivery: the heartbeat interval and the lease it renews have to agree.
    const { leaseMs } = this.config();
    const signal = AbortSignal.any([
      controller.signal,
      this.shutdown.signal,
      AbortSignal.timeout(30000),
      ...(callerSignal ? [callerSignal] : []),
    ]);
    const heartbeat = setInterval(
      () => {
        try {
          if (
            !this.stores.outbox.renewOutbox(
              record.action.id,
              owner,
              this.clock(),
              this.clock() + leaseMs,
            )
          )
            controller.abort();
        } catch {
          controller.abort();
        }
      },
      Math.max(100, Math.floor(leaseMs / 3)),
    );
    const publisher = this.publishers.get(record.action.integrationId);
    const span = this.traced(record.action);
    try {
      const permitted = this.permit(record.action, this.workOf(record.action.workId));
      const receipt = await bounded(permitted.publish(record.action, signal), signal);
      if (span) this.trace.end(span);
      this.stores.outbox.withOutboxClaim(record.action.id, owner, this.clock(), () => {
        record.status = "succeeded";
        record.receipt = receipt ?? undefined;
        record.lease = null;
        record.error = null;
        this.stores.outbox.saveOutbox(record);
      });
    } catch (error) {
      if (span) this.trace.end(span, "failed");
      this.stores.outbox.withOutboxClaim(record.action.id, owner, this.clock(), () => {
        const retryable =
          publisher?.deliveryGuarantee === "idempotent" &&
          record.attempt < this.config().maxAttempts &&
          !(
            error instanceof ExecutionFailure &&
            ["policy_denied", "unsupported_capability"].includes(error.failureClass)
          );
        record.status = retryable
          ? "pending"
          : publisher?.deliveryGuarantee === "guarded"
            ? "needs_attention"
            : "failed";
        // The provider's own time wins over a shorter backoff.
        const backoff =
          this.clock() + Math.min(60000, this.config().retryBaseMs * 2 ** record.attempt);
        const retryAt = error instanceof ExecutionFailure ? (error.retryAt ?? 0) : 0;
        record.availableAt = Math.max(backoff, retryAt);
        record.lease = null;
        record.error =
          retryable && retryAt > backoff
            ? `Outbound action delayed by the provider; retry after ${new Date(retryAt).toISOString()}`
            : "Outbound action delivery failed; inspect delivery state";
        this.stores.outbox.saveOutbox(record);
      });
    } finally {
      clearInterval(heartbeat);
    }
  }
}
