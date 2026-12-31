import { Tracer } from "./trace.js";
import { OPEN_WORK_STATUSES, isOpenWork } from "../domain/works.js";
import {
  ConfiguredPostExecution,
  DurableContext,
  ExplicitExternalWrites,
  ExplicitRuntimeNetwork,
  ResumeOrRehydrate,
  SafeInfrastructureRetry,
  GlobalCapacityConcurrency,
  defaultExecutionConfig,
  type ExecutionConfig,
  type OutboxRecord,
  type ScheduledExecution,
} from "../domain/execution-policy.js";
import { AgentLoginLease } from "./login-lease.js";
import { createFailureLogger, type FailureIds } from "./failure-log.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import type { OrchestrationConfig } from "../domain/orchestration.js";
import type { Work } from "../domain/orchestration.js";
import type { ExternalAction } from "../domain/execution.js";
import type { ExternalActionPublisher } from "./execution-ports.js";
import { OutboxDelivery, type ConversationUpdate } from "./outbox.js";
import type { PageRequest } from "./persistence.js";
import { claimExecution } from "./work-state.js";

import { SchedulerPart, activeStates } from "./scheduler-part.js";
import type { SchedulerPolicies, SchedulerOptions } from "./scheduler-ports.js";
import { LoginGate } from "./scheduler-logins.js";
import { TaskCoordinator } from "./scheduler-tasks.js";
import { WorkLifecycle } from "./scheduler-works.js";
import { ExecutionRunner } from "./scheduler-run.js";
import { ExecutionOutcomes } from "./execution-outcome.js";

export * from "./scheduler-ports.js";

/** Durable FIFO scheduling. Technology-specific invocation and delivery remain adapters. */
export class ExecutionScheduler extends SchedulerPart {
  private readonly jobs = new Set<Promise<void>>();
  private pumping = false;
  private readonly publishers: ReadonlyMap<string, ExternalActionPublisher>;
  private readonly policies: SchedulerPolicies;
  private readonly loginLeases: readonly AgentLoginLease[];
  private readonly outboxDelivery: OutboxDelivery;
  private readonly logins: LoginGate;
  private readonly taskRuns: TaskCoordinator;
  private readonly works: WorkLifecycle;
  private readonly runner: ExecutionRunner;
  constructor(options: SchedulerOptions) {
    const config = options.config ?? defaultExecutionConfig;
    let configuration: () => ExecutionConfig;
    if (typeof config === "function") configuration = config;
    else {
      const copy = structuredClone(config);
      configuration = () => copy;
    }
    const clock = options.clock ?? Date.now;
    const failures = options.failures ?? createFailureLogger();
    super({
      stores: options.stores,
      resources: options.resources,
      newId: options.newId,
      clock,
      configuration,
      tasks: options.tasks,
      failures,
      trace: new Tracer(options.stores.traces, clock, options.newId, failures),
      shutdown: new AbortController(),
      state: {
        lastError: null,
        draining: false,
        tickStartedAt: null,
        lastTickAt: null,
        tickFailures: 0,
      },
    });
    this.publishers = options.publishers;
    this.policies = options.policies ?? {
      retry: new SafeInfrastructureRetry(),
      continuity: new ResumeOrRehydrate(),
      context: new DurableContext(),
      network: new ExplicitRuntimeNetwork(),
      approval: new ExplicitExternalWrites(),
      postExecution: new ConfiguredPostExecution(),
      concurrency: new GlobalCapacityConcurrency(),
    };
    this.loginLeases = options.loginLeases ?? [];
    this.outboxDelivery = new OutboxDelivery({
      stores: this.stores,
      resources: this.resources,
      publishers: this.publishers,
      policies: this.policies,
      config: configuration,
      clock: this.clock,
      newId: this.newId,
      trace: this.context.trace,
      shutdown: this.shutdown.signal,
      launch: (job) => this.launch(job),
    });
    this.logins = new LoginGate(this.context, this.loginLeases);
    const outcomes = new ExecutionOutcomes({
      stores: this.stores,
      plans: options.tasks?.plans,
      retry: this.policies.retry,
      config: configuration,
      clock: this.clock,
      newId: this.newId,
      workspace: (workId) => this.resources.workspace(workId),
      delivery: this.outboxDelivery,
      failures,
      unsettled: () => {
        this.lastError = "Task status update requires reconciliation";
      },
    });
    this.taskRuns = new TaskCoordinator(this.context, this.logins, outcomes);
    this.works = new WorkLifecycle(this.context);
    this.runner = new ExecutionRunner(this.context, {
      runtimes: options.runtimes,
      instructions: options.instructions,
      policies: this.policies,
      outboxDelivery: this.outboxDelivery,
      logins: this.logins,
      taskRuns: this.taskRuns,
      outcomes,
      runtimeCleanupMs: options.runtimeCleanupMs,
    });
  }

  status() {
    return {
      active: this.jobs.size,
      lastError: this.context.state.lastError,
      logins: this.loginLeases.map((lease) => {
        const { state, heldBy } = lease.status();
        return {
          runtime: lease.runtime,
          state,
          workId: heldBy ? (this.stores.executions.getExecution(heldBy)?.workId ?? null) : null,
        };
      }),
    };
  }

  /**
   * Whether ticks are getting through. `staleForMs` counts from the last successful tick, or from the first one
   * when none has succeeded; null before the engine starts. A single record that fails does not make a tick
   * unsuccessful: it is only counted in `failures`.
   */
  tickHealth(): { staleForMs: number | null; failures: number } {
    const { tickStartedAt, lastTickAt, tickFailures } = this.context.state;
    const since = lastTickAt ?? tickStartedAt;
    return { staleForMs: since === null ? null : this.clock() - since, failures: tickFailures };
  }

  /**
   * Claims the next execution. A Work whose claim throws is left out for the rest of the tick, or it would stay
   * first in the queue and keep every other execution from being claimed.
   */
  private claim(
    owner: string,
    expired: boolean,
    skipped: Set<string>,
    eligible: (execution: ScheduledExecution) => boolean,
  ): ScheduledExecution | null {
    for (;;) {
      let candidate: ScheduledExecution | undefined;
      try {
        return claimExecution(
          this.stores,
          {
            owner,
            now: this.clock(),
            until: this.clock() + this.config.leaseMs,
            capacity: this.config.maxConcurrent,
            expired,
          },
          (execution) => {
            if (skipped.has(execution.workId)) return false;
            candidate = execution;
            return eligible(execution);
          },
        );
      } catch (error) {
        if (!candidate) throw error;
        skipped.add(candidate.workId);
        const ids = { workId: candidate.workId, executionId: candidate.id };
        this.tickFailed("claim execution", ids, error);
      }
    }
  }

  executions(workId: string) {
    return this.stores.executions.listExecutions(workId);
  }

  /** Durable delivery to a Work's conversation, claimed by the next tick. */
  queueToConversation(workId: string, update: ConversationUpdate): void {
    this.outboxDelivery.queueToConversation(workId, update);
  }

  /** A short-lived update there: same authorisation, one attempt, no record. */
  tellConversation(workId: string, update: ConversationUpdate, expiresInMs: number): Promise<void> {
    return this.outboxDelivery.tellConversation(workId, update, expiresInMs);
  }

  outbox(workId: string) {
    return this.stores.outbox.listOutbox(workId);
  }

  pageExecutions(page: PageRequest) {
    return this.stores.executions.pageExecutions(page);
  }

  pageOutbox(page: PageRequest) {
    return this.stores.outbox.pageOutbox(page);
  }

  /** Agent-requested actions share approval, publishers and durable receipts with automatic delivery. */
  performAction(
    executionId: string,
    request: Pick<
      ExternalAction,
      "integrationId" | "kind" | "target" | "attributes" | "idempotencyKey"
    >,
    signal: AbortSignal,
  ) {
    return this.outboxDelivery.perform(executionId, request, signal);
  }

  cancelWork(workId: string) {
    this.works.cancelWork(workId);
  }
  migrations(workId: string) {
    return this.works.migrations(workId);
  }
  migrateWork(workId: string, profileId: string, config: OrchestrationConfig): void {
    this.works.migrateWork(workId, profileId, config);
  }
  closeWork(workId: string) {
    this.works.closeWork(workId);
  }
  /** Completes the Work now, or once its running execution and pending deliveries are over (`tick`). */
  requestClose(workId: string) {
    this.works.requestClose(workId);
  }
  retryWork(workId: string): void {
    this.works.retryWork(workId);
  }
  /**
   * The owner's retry of a Task that failed or hit an integration conflict: it goes back to `ready` and runs again
   * in its own worktree, and a Work that was waiting on it for attention opens again. Nothing else is touched.
   */
  retryTask(workId: string, taskId: string): void {
    this.taskRuns.retryTask(workId, taskId);
  }

  retryAction(id: string): void {
    this.stores.uow.transaction(() => {
      const record = this.stores.outbox.getOutbox(id);
      if (!record) throw new EnvironmentError("not_found", "Action not found");
      if (!["failed", "needs_attention"].includes(record.status))
        throw new EnvironmentError("conflict", "Action is not available for manual retry");
      const work = this.stores.works.getWork(record.action.workId)!;
      this.policies.approval.authorize(
        record.action,
        work,
        this.config,
        this.resources.workspace(work.id),
      );
      record.status = "pending";
      record.availableAt = this.clock();
      record.lease = null;
      record.error = null;
      this.stores.outbox.saveOutbox(record);
    });
  }

  async tick(): Promise<void> {
    if (this.pumping || this.shutdown.signal.aborted) return;
    this.pumping = true;
    this.context.state.tickStartedAt ??= this.clock();
    let succeeded = true;
    try {
      this.enqueueInputs();
      this.taskRuns.reconcileTasks();
      this.taskRuns.startTasks();
      this.outboxDelivery.recover((record, error) => {
        const ids = { workId: record.action.workId, actionId: record.action.id };
        this.tickFailed("recover delivery", ids, error);
      });
      const skipped = new Set<string>();
      while (this.jobs.size < this.config.maxConcurrent) {
        const owner = this.newId();
        const expired = this.paused
          ? null
          : // Taking over a dead execution needs the login lease like a fresh start does.
            this.claim(
              owner,
              true,
              skipped,
              (candidate) => this.logins.leaseFor(candidate)?.availableTo(candidate.id) ?? true,
            );
        if (expired) {
          if (this.logins.leaseFor(expired)?.acquire(expired.id) === false) continue;
          this.launch(this.runner.execute(expired, owner, true), { executionId: expired.id });
          continue;
        }
        if (!this.policies.concurrency.capacity(this.config, this.jobs.size)) break;
        const execution = this.paused
          ? null
          : this.claim(
              owner,
              false,
              skipped,
              (candidate) => this.logins.leaseFor(candidate)?.available() ?? true,
            );
        if (execution) {
          // Eligibility was checked in the same tick: a refusal is only defensive. The claim then
          // lapses with its lease and the execution is taken over again once the login is free.
          if (this.logins.leaseFor(execution)?.acquire(execution.id) === false) continue;
          this.launch(this.runner.execute(execution, owner, false), { executionId: execution.id });
          continue;
        }
        let action: OutboxRecord | null = null;
        try {
          action = this.stores.outbox.claimOutbox(
            owner,
            this.clock(),
            this.clock() + this.config.leaseMs,
          );
        } catch (error) {
          succeeded = false;
          this.tickFailed("claim delivery", {}, error);
        }
        if (action) {
          this.launch(this.outboxDelivery.deliver(action, owner), { actionId: action.action.id });
          continue;
        }
        break;
      }
      this.logins.markLeaseWaits();
      this.works.closeRequested();
      this.works.closeIdleWorks();
      this.works.finalizeClosedWorks(
        () => this.jobs.size >= this.config.maxConcurrent,
        (job, ids) => this.launch(job, ids),
      );
      if (succeeded) this.context.state.lastTickAt = this.clock();
    } catch (error) {
      this.tickFailed("scheduler tick", {}, error);
    } finally {
      this.pumping = false;
    }
  }

  private enqueueInputs(): void {
    for (const { id } of this.stores.works.listWorks(OPEN_WORK_STATUSES))
      this.isolated("enqueue input", { workId: id }, () =>
        this.stores.uow.transaction(() => this.enqueueInput(this.stores.works.getWork(id)!)),
      );
  }

  private enqueueInput(work: Work): void {
    if (!isOpenWork(work)) return;
    const history = this.stores.executions.listExecutions(work.id);
    if (history.some((execution) => !execution.taskId && activeStates.includes(execution.status)))
      return;
    // A signal Task is editing the Work's checkouts: the turn waits for it.
    const signalled = new Set(
      this.context.tasks?.plans
        .getPlan(work.id)
        .tasks.filter((task) => task.signal)
        .map((task) => task.id),
    );
    if (
      history.some(
        (execution) => signalled.has(execution.taskId!) && activeStates.includes(execution.status),
      )
    )
      return;
    const session = this.stores.sessions.getExecutionSession(work.id);
    const pending = this.stores.works
      .listInputs(work.id)
      .filter((input) => input.sequence > session.consumedThrough);
    const input = session.batchPendingOnRetry ? pending.at(-1) : pending[0];
    // A finished plan is owed a turn of its own, unless the Work is about to be closed.
    if (!input && (!session.publishPending || work.closeRequestedAt)) return;
    const sequence = input?.sequence ?? this.stores.works.listInputs(work.id).at(-1)?.sequence ?? 0;
    session.batchPendingOnRetry = false;
    this.stores.sessions.saveExecutionSession(session);
    const attempt =
      Math.max(
        0,
        ...history
          .filter((execution) => !execution.taskId && execution.inputWatermark === sequence)
          .map((execution) => execution.attempt),
      ) + 1;
    this.stores.executions.insertExecution(
      this.queued(work.id, session.id, sequence, attempt, this.clock()),
    );
  }

  private launch(job: Promise<void>, ids: FailureIds = {}): void {
    this.jobs.add(job);
    void job
      .catch((error) => {
        this.failures.failure("background job", ids, error);
        this.lastError = "Execution persistence failed; lease recovery required";
      })
      .finally(() => this.jobs.delete(job));
  }

  /** Stops claiming new executions; running jobs and outbox deliveries continue. */
  setDraining(value: boolean): void {
    this.context.state.draining = value;
  }

  isDraining(): boolean {
    return this.context.state.draining;
  }

  activeJobs(): number {
    return this.jobs.size;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.jobs]);
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await this.drain();
  }
}
