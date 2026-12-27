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

/** A Work with its inputs and its Profile migration history. */
export interface WorkRepository {
  findWork(integrationId: string, resource: ExternalResourceRef): Work | null;
  getWork(id: string): Work | null;
  listWorks(): Work[];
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
}

export interface ExecutionRepository {
  listExecutions(workId?: string): ScheduledExecution[];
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
export interface OutboxRepository {
  listOutbox(workId?: string): OutboxRecord[];
  saveOutbox(record: OutboxRecord): void;
  claimOutbox(owner: string, now: number, until: number): OutboxRecord | null;
  renewOutbox(id: string, owner: string, now: number, until: number): boolean;
  withOutboxClaim(id: string, owner: string, now: number, operation: () => void): boolean;
}
