import { EnvironmentError } from "../domain/environment-policy.js";
import { isClosedWork, needsAttention } from "../domain/works.js";
import {
  DeterministicRoutingPolicy,
  ParkUnroutablePolicy,
  PerExternalResourcePolicy,
  SubscribedTriggerPolicy,
  type InboundEventRecord,
  type OrchestrationConfig,
  type RouteDecision,
  type RouteSnapshot,
  type RoutingFailurePolicy,
  type RoutingPolicy,
  type TriggerEligibilityPolicy,
  type TriggerEvent,
  type Work,
  type WorkCreationPolicy,
} from "../domain/orchestration.js";
import type {
  InboxRepository,
  SessionRepository,
  UnitOfWork,
  WorkRepository,
} from "./persistence.js";

/** The unit of work makes the inbox, Work, session and input writes of one event atomic. */
export interface IngestionStores {
  uow: UnitOfWork;
  inbox: Pick<InboxRepository, "findEvent" | "saveEvent">;
  works: Pick<WorkRepository, "findWork" | "insertWork" | "appendInput" | "saveWorkState">;
  sessions: Pick<SessionRepository, "insertSession">;
}

export interface IngestionResult {
  duplicate: boolean;
  record: InboundEventRecord;
}

export interface IngestionPolicies {
  eligibility: TriggerEligibilityPolicy;
  creation: WorkCreationPolicy;
  routing: RoutingPolicy;
  failure: RoutingFailurePolicy;
}

interface WorkControl {
  cancelWork(workId: string): void;
  reopenWork?(workId: string): void;
  /** Completes the Work now, or once its running execution and deliveries are over. */
  requestClose?(workId: string): void;
}
/** What the sender of a chosen start asked for, as recorded on the Work. */
const chosenParts = (route: RouteSnapshot) =>
  JSON.stringify([
    route.agent.id,
    route.workspace.id,
    route.environment.id,
    route.repositoryHints ?? [],
    route.policies.postExecution,
  ]);

export class IngestEvent {
  private config: OrchestrationConfig;
  private readonly policies: IngestionPolicies;
  private readonly workControl?: WorkControl;

  constructor(
    private readonly stores: IngestionStores,
    config: OrchestrationConfig,
    private readonly newId: () => string,
    options: { policies?: IngestionPolicies; workControl?: WorkControl } = {},
  ) {
    this.policies = options.policies ?? {
      eligibility: new SubscribedTriggerPolicy(),
      creation: new PerExternalResourcePolicy(),
      routing: new DeterministicRoutingPolicy(),
      failure: new ParkUnroutablePolicy(),
    };
    this.workControl = options.workControl;
    this.config = structuredClone(config);
  }

  /**
   * `chosen` is the route of a start whose sender already picked it (a manual start, ADR 0017): no Intake rule
   * applies, and its delivery id is an idempotency key that only the same request may reuse.
   */
  execute(input: TriggerEvent, chosen?: RouteDecision): IngestionResult {
    // Snapshot before any adapter callbacks; callers cannot mutate persisted decisions.
    const event = structuredClone(input);
    if (
      event.schemaVersion !== 1 ||
      !event.id ||
      !event.integrationId ||
      !event.providerEventId ||
      !event.resource.id ||
      !event.resource.type ||
      event.resource.provider !== event.provider ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      !Number.isFinite(Date.parse(event.receivedAt))
    )
      throw new EnvironmentError("policy_denied", "Invalid normalized trigger event");
    return this.stores.uow.transaction(() => {
      const previous = this.stores.inbox.findEvent(
        event.integrationId,
        event.provider,
        event.providerEventId,
      );
      if (previous) {
        if (chosen) this.assertSameStart(event, previous, chosen);
        return { duplicate: true, record: previous };
      }
      const integration = this.config.integrations.find((item) => item.id === event.integrationId);
      const ineligible = this.policies.eligibility.decide(event, integration);
      const record = this.resolve(event, ineligible, chosen);
      this.stores.inbox.saveEvent(record);
      if (
        record.status === "routed" &&
        record.workId &&
        event.intent !== "cancel" &&
        event.intent !== "close" &&
        event.intent !== "signal"
      )
        this.stores.works.appendInput({
          id: this.newId(),
          workId: record.workId,
          eventId: event.id,
          input: event.input,
          receivedAt: event.receivedAt,
        });
      return { duplicate: false, record };
    });
  }

  private assertSameStart(
    event: TriggerEvent,
    previous: InboundEventRecord,
    chosen: RouteDecision,
  ): void {
    const work = this.stores.works.findWork(event.integrationId, event.resource);
    if (!work) return;
    // Without a route the request cannot be compared with the Work: refuse it rather than guess.
    if (chosen.outcome === "unroutable") throw new EnvironmentError("policy_denied", chosen.reason);
    if (
      previous.event.input !== event.input ||
      chosenParts(work.route) !== chosenParts(chosen.route)
    )
      throw new EnvironmentError(
        "conflict",
        "Idempotency key already used with a different request",
      );
  }

  private resolve(
    event: TriggerEvent,
    ineligible: string | null,
    chosen?: RouteDecision,
  ): InboundEventRecord {
    // Existing Work snapshots remain pinned even after explicit configuration updates.
    if (ineligible) return { event, status: "ignored", workId: null, reason: ineligible };
    const integration = this.config.integrations.find((item) => item.id === event.integrationId)!;
    let existing = this.stores.works.findWork(event.integrationId, event.resource);
    if (event.intent === "cancel") {
      if (!existing || !this.workControl)
        return {
          event,
          status: "ignored",
          workId: existing?.id ?? null,
          reason: "Cancellation target or handler unavailable",
        };
      this.workControl.cancelWork(existing.id);
      return {
        event,
        status: "routed",
        workId: existing.id,
        reason: "Durable cancellation requested",
      };
    }
    if (event.intent === "close") {
      if (!existing || isClosedWork(existing) || !this.workControl?.requestClose)
        return {
          event,
          status: "ignored",
          workId: existing?.id ?? null,
          reason: existing
            ? "Work already closed or close handler unavailable"
            : "No Work for this resource",
        };
      this.workControl.requestClose(existing.id);
      return { event, status: "routed", workId: existing.id, reason: "Closed by the tracker" };
    }
    // New input after the tracker closed it means the work goes on; it also answers the agent's question.
    // A signal is not the owner's answer: the question stays.
    const signal = event.intent === "signal";
    if (existing?.closeRequestedAt || (existing?.question && !signal)) {
      existing = { ...existing, closeRequestedAt: null, ...(!signal && { question: null }) };
      this.stores.works.saveWorkState(existing);
    }
    const reopens = event.intent === "reopen" || signal;
    if (
      existing &&
      reopens &&
      isClosedWork(existing) &&
      existing.closedAt &&
      Date.parse(event.occurredAt) < Date.parse(existing.closedAt)
    )
      return {
        event,
        status: "ignored",
        workId: existing.id,
        reason: "Request predates Work closure; send new input to resume",
      };
    if (
      existing &&
      reopens &&
      (isClosedWork(existing) || needsAttention(existing)) &&
      this.workControl?.reopenWork
    ) {
      this.workControl.reopenWork(existing.id);
      existing = this.stores.works.findWork(event.integrationId, event.resource);
    }
    const denied = this.policies.creation.decide(event, integration, existing);
    if (denied) return { event, status: "ignored", workId: existing?.id ?? null, reason: denied };
    if (existing)
      return {
        event,
        status: "routed",
        workId: existing.id,
        reason: `Existing work ${existing.id}; pinned profile ${existing.route.profileId}@${existing.route.profileVersion}`,
      };
    const decision = chosen ?? this.policies.routing.resolve(event, this.config);
    if (decision.outcome === "unroutable")
      return this.policies.failure.decide(event, decision.reason);
    const work: Work = {
      id: this.newId(),
      integrationId: event.integrationId,
      resource: event.resource,
      route: decision.route,
      status: "open",
      createdAt: event.receivedAt,
    };
    this.stores.works.insertWork(work);
    this.stores.sessions.insertSession({
      id: this.newId(),
      workId: work.id,
      runtime: work.route.agent.runtime,
      handle: null,
      status: "idle",
    });
    return { event, status: "routed", workId: work.id, reason: decision.route.reason };
  }
  replaceConfiguration(config: OrchestrationConfig): void {
    this.config = structuredClone(config);
  }
}
