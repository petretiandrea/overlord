import {
  ExecutionFailure,
  sumUsage,
  type ExecutionSession,
  type OutboxRecord,
  type RuntimeActivity,
  type ScheduledExecution,
} from "@overlord/core/domain";
import type {
  AgentRunRequest,
  AgentRunResult,
  AgentRuntime,
  AgentUsage,
  ExecutionRepository,
  OutboxRepository,
  PageRequest,
} from "@overlord/core/application";
import { memoryPage, MemoryEnvironmentRepository } from "./environments.js";
import type { WorkMigrationRecord } from "@overlord/core/domain";
import type { Work, WorkInput } from "@overlord/core/domain";

export class MemoryExecutionRepository
  extends MemoryEnvironmentRepository
  implements ExecutionRepository, OutboxRepository
{
  readonly sessions = new Map<string, ExecutionSession>();
  readonly inputs: WorkInput[] = [];
  readonly executions = new Map<string, ScheduledExecution>();
  readonly outbox = new Map<string, OutboxRecord>();
  readonly migrationRecords: WorkMigrationRecord[] = [];
  transaction<T>(operation: () => T): T {
    const works = structuredClone(this.works);
    const sessions = structuredClone(this.sessions);
    const executions = structuredClone(this.executions);
    const outbox = structuredClone(this.outbox);
    try {
      return super.transaction(operation);
    } catch (error) {
      const restore = <T>(target: Map<string, T>, source: Map<string, T>) => {
        target.clear();
        for (const [key, value] of source) target.set(key, value);
      };
      restore(this.works, works);
      restore(this.sessions, sessions);
      restore(this.executions, executions);
      restore(this.outbox, outbox);
      throw error;
    }
  }
  override listWorks(statuses?: readonly Work["status"][]) {
    return super.listWorks().filter((work) => !statuses || statuses.includes(work.status));
  }
  pageWorks(page: PageRequest, statuses?: readonly Work["status"][]) {
    return memoryPage(this.listWorks(statuses), page);
  }
  listWorksToFinalize() {
    return this.listWorks(["completed", "canceled"]).filter(
      (work) => this.sessions.get(work.id)!.status !== "closed",
    );
  }
  listExecutionsByStatus(statuses: readonly ScheduledExecution["status"][]) {
    return this.listExecutions().filter((execution) => statuses.includes(execution.status));
  }
  countExecutionsByStatus(status: ScheduledExecution["status"]) {
    return this.listExecutionsByStatus([status]).length;
  }
  pageExecutions(page: PageRequest) {
    return memoryPage(this.listExecutions(), page);
  }
  listExecutionRecords() {
    return this.listExecutions().map((execution) => ({ ...execution, output: null }));
  }
  usageByAgent(): AgentUsage[] {
    const agents = new Map<string, ScheduledExecution[]>();
    for (const work of this.listWorks()) {
      const executions = this.listExecutions().filter((execution) => execution.workId === work.id);
      if (!executions.length && !agents.has(work.route.agent.id))
        agents.set(work.route.agent.id, []);
      for (const execution of executions) {
        const agent = execution.agent?.id ?? work.route.agent.id;
        agents.set(agent, [...(agents.get(agent) ?? []), execution]);
      }
    }
    return [...agents].map(([agent, executions]) => ({ agent, ...sumUsage(executions) }));
  }
  getOutbox(id: string) {
    return structuredClone(this.outbox.get(id) ?? null);
  }
  listOutboxByStatus(status: OutboxRecord["status"]) {
    return this.listOutbox().filter((record) => record.status === status);
  }
  countOutboxByStatus(status: OutboxRecord["status"]) {
    return this.listOutboxByStatus(status).length;
  }
  pageOutbox(page: PageRequest) {
    return memoryPage(this.listOutbox(), page);
  }
  listInputs(workId: string) {
    return structuredClone(
      this.inputs
        .filter((input) => input.workId === workId)
        .sort((a, b) => a.sequence - b.sequence),
    );
  }
  getExecutionSession(workId: string) {
    return structuredClone(this.sessions.get(workId)!);
  }
  saveExecutionSession(session: ExecutionSession) {
    this.sessions.set(session.workId, structuredClone(session));
  }
  readonly taskSessions = new Map<string, ExecutionSession>();
  getTaskSession(workId: string, taskId?: string) {
    if (!taskId) return this.getExecutionSession(workId);
    const key = workId + "\u0000" + taskId;
    const existing = this.taskSessions.get(key);
    if (existing) return structuredClone(existing);
    const work = this.getExecutionSession(workId);
    const session: ExecutionSession = {
      ...work,
      id: workId + ":" + taskId,
      handle: null,
      status: "idle",
      consumedThrough: 0,
      handleEnvironmentId: null,
      instructionsSnapshot: null,
    };
    this.taskSessions.set(key, structuredClone(session));
    return session;
  }
  saveTaskSession(session: ExecutionSession, taskId?: string) {
    if (!taskId) return this.saveExecutionSession(session);
    this.taskSessions.set(session.workId + "\u0000" + taskId, structuredClone(session));
  }
  saveWorkState(work: Work) {
    this.works.set(work.id, structuredClone(work));
  }
  recordMigration(record: WorkMigrationRecord) {
    this.migrationRecords.push(structuredClone(record));
  }
  listMigrations(workId: string) {
    return structuredClone(this.migrationRecords.filter((record) => record.workId === workId));
  }
  listExecutions(workId?: string) {
    return structuredClone(
      [...this.executions.values()].filter(
        (execution) => workId === undefined || execution.workId === workId,
      ),
    );
  }
  getExecution(id: string) {
    return structuredClone(this.executions.get(id) ?? null);
  }
  insertExecution(execution: ScheduledExecution) {
    if (this.executions.has(execution.id)) throw new Error("Duplicate execution");
    this.saveExecution(execution);
  }
  saveExecution(execution: ScheduledExecution) {
    if (
      ["queued", "provisioning", "running"].includes(execution.status) &&
      this.listExecutions(execution.workId).some(
        (other) =>
          other.id !== execution.id &&
          (other.taskId ?? "") === (execution.taskId ?? "") &&
          ["queued", "provisioning", "running"].includes(other.status),
      )
    )
      throw new Error("Concurrent execution constraint");
    this.executions.set(execution.id, structuredClone(execution));
  }
  countActiveExecutions() {
    return this.listExecutions().filter((execution) =>
      ["provisioning", "running"].includes(execution.status),
    ).length;
  }
  listClaimableExecutions(now: number, expired: boolean) {
    return this.listExecutions().filter((entry) =>
      expired
        ? ["provisioning", "running"].includes(entry.status) &&
          Boolean(entry.lease && Date.parse(entry.lease.expiresAt) <= now)
        : entry.status === "queued" && entry.availableAt <= now,
    );
  }
  withExecutionClaim(id: string, owner: string, now: number, operation: () => void) {
    return this.transaction(() => {
      const execution = this.getExecution(id);
      if (
        !execution?.lease ||
        execution.lease.owner !== owner ||
        Date.parse(execution.lease.expiresAt) <= now ||
        !["provisioning", "running"].includes(execution.status)
      )
        return false;
      operation();
      return true;
    });
  }
  renewExecution(id: string, owner: string, now: number, until: number) {
    return this.withExecutionClaim(id, owner, now, () => {
      const execution = this.getExecution(id)!;
      execution.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveExecution(execution);
    });
  }
  listOutbox(workId?: string) {
    return structuredClone(
      [...this.outbox.values()].filter(
        (record) => workId === undefined || record.action.workId === workId,
      ),
    );
  }
  saveOutbox(record: OutboxRecord) {
    this.outbox.set(record.action.id, structuredClone(record));
  }
  claimOutbox(owner: string, now: number, until: number) {
    const record = this.listOutbox().find(
      (record) => record.status === "pending" && record.availableAt <= now,
    );
    if (!record) return null;
    record.status = "sending";
    record.attempt++;
    record.lease = { owner, expiresAt: new Date(until).toISOString() };
    this.saveOutbox(record);
    return record;
  }
  withOutboxClaim(id: string, owner: string, now: number, operation: () => void) {
    return this.transaction(() => {
      const record = this.outbox.get(id);
      if (
        !record?.lease ||
        record.status !== "sending" ||
        record.lease.owner !== owner ||
        Date.parse(record.lease.expiresAt) <= now
      )
        return false;
      operation();
      return true;
    });
  }
  renewOutbox(id: string, owner: string, now: number, until: number) {
    return this.withOutboxClaim(id, owner, now, () => {
      const record = this.outbox.get(id)!;
      record.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveOutbox(record);
    });
  }
}

export class FakeRuntime implements AgentRuntime {
  private readonly active = new Map<string, AbortController>();
  private readonly handles = new Set<string>();
  calls: { mode: "start" | "resume"; request: AgentRunRequest }[] = [];
  nativeResume = true;
  handleValid = true;
  /** `workspace`: the session files live on the workspace, so any environment of the Work can resume it. */
  resumeScope: "environment" | "workspace" = "environment";
  run?: (
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ) => Promise<AgentRunResult>;
  capabilities() {
    return {
      nativeSessionResume: this.nativeResume,
      cancellation: true,
      resumeScope: this.resumeScope,
      requiresNetwork: false,
    };
  }
  async validateHandle(_request: AgentRunRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    return (
      this.handleValid &&
      Boolean(_request.session.handle && this.handles.has(_request.session.handle.value))
    );
  }
  async cancel(_id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.active.get(_id)?.abort();
  }
  start(
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ) {
    return this.invoke("start", request, signal, activity);
  }
  resume(
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ) {
    if (!request.session.handle)
      return Promise.reject(new ExecutionFailure("runtime", "Session handle unavailable"));
    return this.invoke("resume", request, signal, activity);
  }
  private async invoke(
    mode: "start" | "resume",
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ): Promise<AgentRunResult> {
    signal.throwIfAborted();
    const controller = new AbortController();
    this.active.set(request.executionId, controller);
    signal = AbortSignal.any([signal, controller.signal]);
    this.calls.push({ mode, request: structuredClone(request) });
    try {
      const result = this.run
        ? await this.run(request, signal, activity)
        : {
            output: `result-${this.calls.length}`,
            handle: this.nativeResume
              ? { namespace: request.work.route.agent.runtime, value: `session-${request.work.id}` }
              : null,
          };
      if (result.handle) this.handles.add(result.handle.value);
      return result;
    } finally {
      this.active.delete(request.executionId);
    }
  }
}
export function interrupted(): never {
  throw new ExecutionFailure("runtime", "Interrupted; outcome uncertain");
}
