import type { TraceSpan } from "../domain/trace.js";
import type {
  ExecutionSession,
  OutboxRecord,
  ScheduledExecution,
  WorkMigrationRecord,
} from "../domain/execution-policy.js";
import type {
  ExternalResourceRef,
  InboundEventRecord,
  Session,
  Work,
  WorkInput,
} from "../domain/orchestration.js";

/*
 * One repository per aggregate, sharing a connection through the unit of work (ADR 0027). A consumer asks for
 * the repositories it needs and, with `Pick`, only for the methods it calls.
 */

/**
 * Makes the writes of `operation` atomic, across every repository on the same connection. The operation is
 * synchronous: nothing may be awaited while the write lock is held. A nested call is a savepoint of the outer one.
 */
export interface UnitOfWork {
  transaction<T>(operation: () => T): T;
}

/** Rows removed by one pass of history retention. */
export interface PrunedHistory {
  traces: number;
  outputs: number;
  auditRows: number;
  environments: number;
  payloads: number;
}
export interface HistoryRetention {
  /** Prunes the history of Works closed, and of events without a Work received, before `before` (ISO). */
  pruneHistory(before: string): PrunedHistory;
}

/** A slice of a list, newest first: at most `limit` records older than the `before` cursor. */
export interface PageRequest {
  limit: number;
  before?: number;
}
export interface Page<T> {
  items: T[];
  /** The `before` of the following page; null on the last one. */
  next: number | null;
}

/** Usage summed over the executions one agent ran; one that never started counts for the Work's agent. */
export interface AgentUsage {
  agent: string;
  executions: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  unpricedExecutions: number;
  durationMs: number;
}

/** A Work with its inputs and its Profile migration history. */
export interface WorkRepository {
  findWork(integrationId: string, resource: ExternalResourceRef): Work | null;
  getWork(id: string): Work | null;
  /** All Works, oldest first; with `statuses`, only those in one of them. */
  listWorks(statuses?: readonly Work["status"][]): Work[];
  countWorks(statuses: readonly Work["status"][]): number;
  pageWorks(page: PageRequest, statuses?: readonly Work["status"][]): Page<Work>;
  /** Closed Works whose session is not closed yet. */
  listWorksToFinalize(): Work[];
  insertWork(work: Work): void;
  saveWorkState(work: Work): void;
  appendInput(input: Omit<WorkInput, "sequence">): WorkInput;
  listInputs(workId: string): WorkInput[];
  recordMigration(record: WorkMigrationRecord): void;
  listMigrations(workId: string): WorkMigrationRecord[];
}

/** The agent conversations of a Work: its own and one per Task. */
export interface SessionRepository {
  insertSession(session: Session): void;
  /** The session as stored at intake; `getExecutionSession` adds the execution defaults. */
  getSession(workId: string): Session | null;
  getExecutionSession(workId: string): ExecutionSession;
  saveExecutionSession(session: ExecutionSession): void;
  /** The session of a Task; without a Task id, the Work's own session. */
  getTaskSession(workId: string, taskId?: string): ExecutionSession;
  saveTaskSession(session: ExecutionSession, taskId?: string): void;
}

/** Inbound events and their payloads. */
export interface InboxRepository {
  savePayload(reference: string, payload: string): void;
  findEvent(
    integrationId: string,
    provider: string,
    providerEventId: string,
  ): InboundEventRecord | null;
  saveEvent(record: InboundEventRecord): void;
  listEvents(): InboundEventRecord[];
  getEvent(id: string): InboundEventRecord | null;
  countUnroutableEvents(): number;
  pageEvents(page: PageRequest): Page<InboundEventRecord>;
  /** The newest unroutable event of each resource that still has no Work. */
  pageUnassignedEvents(page: PageRequest): Page<InboundEventRecord>;
}

export interface ExecutionRepository {
  listExecutions(workId?: string): ScheduledExecution[];
  listExecutionsByStatus(statuses: readonly ScheduledExecution["status"][]): ScheduledExecution[];
  countExecutionsByStatus(status: ScheduledExecution["status"]): number;
  pageExecutions(page: PageRequest): Page<ScheduledExecution>;
  usageByAgent(): AgentUsage[];
  /** Every execution in creation order, without its output: for reports over the whole history. */
  listExecutionRecords(): ScheduledExecution[];
  getExecution(id: string): ScheduledExecution | null;
  insertExecution(execution: ScheduledExecution): void;
  saveExecution(execution: ScheduledExecution): void;
  /** Executions that hold capacity: provisioning or running. */
  countActiveExecutions(): number;
  /** In claim order: queued and available at `now`, or (`expired`) active with a lapsed lease. */
  listClaimableExecutions(now: number, expired: boolean): ScheduledExecution[];
  renewExecution(id: string, owner: string, now: number, until: number): boolean;
  /** Runs `operation` atomically while `owner` still holds the execution; false when it does not. */
  withExecutionClaim(id: string, owner: string, now: number, operation: () => void): boolean;
}

/** External actions waiting for, or done with, delivery. */
export interface TraceRepository {
  /** Inserts the span, or replaces the one with the same id. */
  saveSpan(span: TraceSpan): void;
  listSpans(workId: string): TraceSpan[];
  listExecutionSpans(executionId: string): TraceSpan[];
  deleteExecutionSpans(executionId: string): void;
}
export interface OutboxRepository {
  listOutbox(workId?: string): OutboxRecord[];
  saveOutbox(record: OutboxRecord): void;
  claimOutbox(owner: string, now: number, until: number): OutboxRecord | null;
  renewOutbox(id: string, owner: string, now: number, until: number): boolean;
  getOutbox(id: string): OutboxRecord | null;
  listOutboxByStatus(status: OutboxRecord["status"]): OutboxRecord[];
  countOutboxByStatus(status: OutboxRecord["status"]): number;
  pageOutbox(page: PageRequest): Page<OutboxRecord>;
  withOutboxClaim(id: string, owner: string, now: number, operation: () => void): boolean;
}
