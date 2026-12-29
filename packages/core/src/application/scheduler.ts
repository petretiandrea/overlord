import {
  OPEN_WORK_STATUSES,
  ATTENTION_WORK_STATUSES,
  isClosedWork,
  isOpenWork,
  needsAttention,
  transitionWork,
  type WorkStatus,
} from "../domain/works.js";
import type { BuiltContext } from "../domain/context-window.js";
import {
  ConfiguredPostExecution,
  DurableContext,
  ExecutionFailure,
  ExplicitExternalWrites,
  ExplicitRuntimeNetwork,
  ResumeOrRehydrate,
  SafeInfrastructureRetry,
  GlobalCapacityConcurrency,
  defaultExecutionConfig,
  type ApprovalPolicy,
  type ContextPolicy,
  type ConcurrencyPolicy,
  type ExecutionConfig,
  type ExecutionSession,
  type NetworkPolicy,
  type OutboxRecord,
  type PostExecutionPolicy,
  type RetryPolicy,
  type ExecutionTimings,
  type ScheduledExecution,
  type SessionContinuityPolicy,
} from "../domain/execution-policy.js";
import { AgentLoginLease } from "./login-lease.js";
import { createFailureLogger, type FailureIds, type FailureLogger } from "./failure-log.js";
import { CapacityUnavailable, EnvironmentError } from "../domain/environment-policy.js";
import { SessionUnavailable, budgetExceeded, type WorkBudget } from "../domain/execution-policy.js";
import type { OrchestrationConfig } from "../domain/orchestration.js";
import { snapshotProfile } from "../domain/profiles.js";
import type { AgentDefinition, Work } from "../domain/orchestration.js";
import { blockedByFailure, selectTasksToStart } from "../domain/tasks.js";
import type { Task, TaskPlan, TaskStatus } from "../domain/tasks.js";
import type { TaskWorktree } from "../domain/task-prompt.js";
import type { ExternalAction, RuntimeActivity } from "../domain/execution.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type {
  AgentRuntime,
  AgentRunRequest,
  AgentRunResult,
  AgentSkill,
  ExternalActionPublisher,
} from "./execution-ports.js";
import type { EnvironmentService } from "./environments.js";
import { OutboxDelivery, bounded, type PlatformAction } from "./outbox.js";
import type {
  ExecutionRepository,
  OutboxRepository,
  SessionRepository,
  UnitOfWork,
  WorkRepository,
  PageRequest,
} from "./persistence.js";
import { claimExecution, stopWork } from "./work-state.js";

export interface SchedulerStores {
  uow: UnitOfWork;
  works: Pick<
    WorkRepository,
    | "getWork"
    | "listWorks"
    | "listWorksToFinalize"
    | "listInputs"
    | "saveWorkState"
    | "recordMigration"
    | "listMigrations"
  >;
  sessions: Pick<
    SessionRepository,
    "getExecutionSession" | "saveExecutionSession" | "getTaskSession" | "saveTaskSession"
  >;
  executions: ExecutionRepository;
  outbox: OutboxRepository;
}
export interface AgentInstructions {
  load(work: Work, signal: AbortSignal): Promise<string>;
  /** Optional administrator skills for this Work. */
  skills?(work: Work, signal: AbortSignal): Promise<AgentSkill[]>;
}
export interface SchedulerPolicies {
  retry: RetryPolicy;
  continuity: SessionContinuityPolicy;
  context: ContextPolicy;
  network: NetworkPolicy;
  approval: ApprovalPolicy;
  postExecution: PostExecutionPolicy;
  concurrency: ConcurrencyPolicy;
}
/** What the scheduler needs to run the Tasks of a plan. */
export interface TaskExecution {
  plans: TaskPlanStore;
  /** The prompt of one Task (rules excluded: they travel as the instructions). */
  context(work: Work, task: Task, plan: TaskPlan, worktrees: readonly TaskWorktree[]): string;
  /** False while the plan may not run yet (for example, it awaits approval); absent means it may. */
  mayStart?(work: Work, plan: TaskPlan): boolean;
  /** Tasks of this Work that may run at once; absent means the execution config's limit applies. */
  maxParallel?(work: Work): number | undefined;
  /** The budget in force for this Work; absent means the execution config's budget. */
  budget?(work: Work): WorkBudget | undefined;
  /**
   * The agent a Task runs with (ADR 0019); absent, or undefined for a Task without its own agent, means the Work's
   * agent. It throws when the Task's agent can no longer be used, which fails that execution.
   */
  agent?(work: Work, task: Task): AgentDefinition | undefined;
  /**
   * Gives the Task its own worktrees before its agent starts, inside its environment (ADR 0022); absent means the
   * Task works in the Work's checkouts like any other execution.
   */
  prepare?(
    work: Work,
    task: Task,
    executionId: string,
    signal: AbortSignal,
  ): Promise<readonly TaskWorktree[]>;
  /**
   * Merges the Task's commits into the Work's branch; absent means there is nothing to integrate. It runs while the
   * Task's execution still holds its environment (`executionId`), which mounts the Work's workspace.
   */
  integrate?(
    work: Work,
    task: Task,
    executionId: string,
    signal: AbortSignal,
  ): Promise<TaskIntegrationResult>;
}
export type TaskIntegrationResult =
  { outcome: "merged" } | { outcome: "conflict"; message: string };
/** The slice of the plan store the scheduler needs to start Tasks. */
export interface TaskPlanStore {
  getPlan(workId: string): TaskPlan;
  worksWithRunningTasks(): string[];
  moveTask(workId: string, taskId: string, to: TaskStatus, now: string): TaskPlan;
}
const activeStates: ScheduledExecution["status"][] = ["queued", "provisioning", "running"];
/** Appended to an execution's decision when its prompt does not carry the whole history. */
const historyNote = ({ omitted }: BuiltContext) => (omitted ? `; history: ${omitted}` : "");

/** Durable FIFO scheduling. Technology-specific invocation and delivery remain adapters. */
/** What one execution call shares with the pieces `execute` is split into. */
interface ExecutionRun {
  runtime?: AgentRuntime;
  invoked: boolean;
  allocated: boolean;
  cleanupFailed: boolean;
  progressTail: Promise<void>;
  settle: "done" | "failed" | null;
  stopped: boolean;
  timings: ExecutionTimings;
}

export class ExecutionScheduler {
  private readonly shutdown = new AbortController();
  private readonly jobs = new Set<Promise<void>>();
  private pumping = false;
  private draining = false;
  private readonly finalizing = new Set<string>();
  private readonly integrations = new Map<string, Promise<unknown>>();
  private lastError: string | null = null;
  private readonly configuration: () => ExecutionConfig;
  private readonly outboxDelivery: OutboxDelivery;
  constructor(
    private readonly stores: SchedulerStores,
    private readonly resources: EnvironmentService,
    private readonly runtimes: ReadonlyMap<string, AgentRuntime>,
    private readonly publishers: ReadonlyMap<string, ExternalActionPublisher>,
    private readonly instructions: AgentInstructions,
    private readonly newId: () => string,
    /** A function is read at each use, so saved changes apply while running; an object is copied once. */
    config: ExecutionConfig | (() => ExecutionConfig) = defaultExecutionConfig,
    private readonly clock: () => number = Date.now,
    private readonly policies: SchedulerPolicies = {
      retry: new SafeInfrastructureRetry(),
      continuity: new ResumeOrRehydrate(),
      context: new DurableContext(),
      network: new ExplicitRuntimeNetwork(),
      approval: new ExplicitExternalWrites(),
      postExecution: new ConfiguredPostExecution(),
      concurrency: new GlobalCapacityConcurrency(),
    },
    private readonly loginLeases: readonly AgentLoginLease[] = [],
    private readonly tasks?: TaskExecution,
    private readonly failures: FailureLogger = createFailureLogger(),
  ) {
    if (typeof config === "function") this.configuration = config;
    else {
      const copy = structuredClone(config);
      this.configuration = () => copy;
    }
    this.outboxDelivery = new OutboxDelivery({
      stores: this.stores,
      resources: this.resources,
      publishers: this.publishers,
      policies: this.policies,
      config: this.configuration,
      clock: this.clock,
      newId: this.newId,
      shutdown: this.shutdown.signal,
      launch: (job) => this.launch(job),
    });
  }

  /** The execution settings in force now. */
  get config(): ExecutionConfig {
    return this.configuration();
  }

  status() {
    return {
      active: this.jobs.size,
      lastError: this.lastError,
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
  private leaseFor(execution: ScheduledExecution): AgentLoginLease | undefined {
    const work = this.stores.works.getWork(execution.workId);
    const runtime = work && this.agentOf(work, execution.taskId, true).runtime;
    return this.loginLeases.find((lease) => lease.runtime === runtime);
  }
  /** Queued executions that need a held login lease stay queued, with a visible reason. */
  private markLeaseWaits(): void {
    for (const execution of this.stores.executions.listExecutionsByStatus(["queued"])) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.isolated("mark login wait", ids, () => {
        const lease = this.leaseFor(execution);
        const reason = lease && !lease.available() ? lease.waitingReason : null;
        if (reason ? execution.decision !== reason : execution.decision === lease?.waitingReason) {
          execution.decision = reason;
          this.stores.executions.saveExecution(execution);
        }
      });
    }
  }
  /** Records the cause of a failure of the tick; the status only says that one happened. */
  private tickFailed(operation: string, ids: FailureIds, error: unknown): void {
    this.lastError = "Scheduler persistence/claim failed; retry required";
    this.failures.failure(operation, ids, error);
  }
  /** Runs one record's share of a tick, so that its failure does not stop the other records. */
  private isolated(operation: string, ids: FailureIds, run: () => void): void {
    try {
      run();
    } catch (error) {
      this.tickFailed(operation, ids, error);
    }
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
  /** Durable delivery of a platform action, claimed by the next tick. */
  queueAction(action: PlatformAction): void {
    this.outboxDelivery.queue(action);
  }
  /** A short-lived update: same authorisation, one attempt, no record. */
  notify(action: PlatformAction, expiresInMs: number): Promise<void> {
    return this.outboxDelivery.notify(action, expiresInMs);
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
    stopWork(this.stores, workId, "canceled");
  }
  migrations(workId: string) {
    return this.stores.works.listMigrations(workId);
  }
  migrateWork(workId: string, profileId: string, config: OrchestrationConfig): void {
    this.resources.withConfigurationLock(workId, () =>
      this.stores.uow.transaction(() => {
        const work = this.stores.works.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        if (
          config.integrations.find((integration) => integration.id === work.integrationId)
            ?.provider !== work.resource.provider
        )
          throw new EnvironmentError("policy_denied", "Work integration provider mismatch");
        if (
          this.stores.executions
            .listExecutions(workId)
            .some((execution) => activeStates.includes(execution.status)) ||
          this.resources
            .list(workId)
            .some((record) => !["ready", "idle", "terminated"].includes(record.instance.state))
        )
          throw new EnvironmentError(
            "conflict",
            "Stop active executions and settle compute cleanup before Work migration",
          );
        const profile = config.profiles.find((item) => item.id === profileId);
        if (!profile) throw new EnvironmentError("not_found", "Profile not found");
        const decision = snapshotProfile(
          profile,
          config,
          "Explicit authenticated Work migration",
          undefined,
          config.integrations.find((integration) => integration.id === work.integrationId)
            ?.answerInPlace,
          [
            ...(work.route.repositoryHints ?? []),
            ...(this.resources.workspace(workId)?.repositories ?? []).map((item) => item.fullName),
          ],
        );
        if (decision.outcome !== "routed")
          throw new EnvironmentError("policy_denied", decision.reason);
        if (
          this.resources.workspace(workId) &&
          JSON.stringify(work.route.workspace) !== JSON.stringify(decision.route.workspace)
        )
          throw new EnvironmentError(
            "policy_denied",
            "Existing checkout requires separate workspace migration",
          );
        const previous = structuredClone(work.route);
        work.route = { ...decision.route, repositoryHints: previous.repositoryHints };
        // Where the result goes was fixed by the request, not by the Profile.
        if (previous.policies.postExecution?.reply)
          work.route.policies.postExecution = previous.policies.postExecution;
        const next = needsAttention(work) ? this.moved(work, "waiting") : work;
        const session = this.stores.sessions.getExecutionSession(workId);
        session.runtime = work.route.agent.runtime;
        session.instructionsSnapshot = null;
        session.handle = null;
        session.handleEnvironmentId = null;
        session.status = "interrupted";
        this.stores.works.saveWorkState(next);
        this.stores.sessions.saveExecutionSession(session);
        this.stores.works.recordMigration({
          workId,
          from: previous,
          to: work.route,
          at: new Date(this.clock()).toISOString(),
        });
      }),
    );
  }
  closeWork(workId: string) {
    stopWork(this.stores, workId, "completed");
  }
  /** Completes the Work now, or once its running execution and pending deliveries are over (`tick`). */
  requestClose(workId: string) {
    this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId);
      if (!work || isClosedWork(work)) return;
      if (this.busy(workId)) {
        if (!work.closeRequestedAt)
          this.stores.works.saveWorkState({
            ...work,
            closeRequestedAt: new Date(this.clock()).toISOString(),
          });
      } else this.closeWork(workId);
    });
  }
  /** Something of the Work still runs or still has to be delivered. A queued execution does not count. */
  private busy(workId: string): boolean {
    return (
      this.stores.executions
        .listExecutions(workId)
        .some((execution) => ["provisioning", "running"].includes(execution.status)) ||
      this.stores.outbox.listOutbox(workId).some((record) => record.status === "pending")
    );
  }
  private idleSweepAt = 0;
  /** Completes Works left waiting longer than `closeWaitingAfterMs`; checked at most once a minute. */
  private closeIdleWorks(): void {
    const after = this.config.closeWaitingAfterMs ?? defaultExecutionConfig.closeWaitingAfterMs!;
    const now = this.clock();
    if (after <= 0 || now - this.idleSweepAt < 60_000) return;
    this.idleSweepAt = now;
    for (const work of this.stores.works.listWorks(["waiting"]))
      this.isolated("close idle Work", { workId: work.id }, () => {
        const executions = this.stores.executions.listExecutions(work.id);
        if (this.busy(work.id) || executions.some((execution) => execution.status === "queued"))
          return;
        const last = Math.max(
          Date.parse(work.createdAt),
          ...this.stores.works.listInputs(work.id).map((input) => Date.parse(input.receivedAt)),
          ...executions.map((execution) => Date.parse(execution.finishedAt ?? execution.createdAt)),
        );
        if (now - last >= after) this.closeWork(work.id);
      });
  }
  private closeRequested(): void {
    // A Work parked after a failure is closed too: the tracker says the work is over.
    for (const work of this.stores.works.listWorks([
      ...OPEN_WORK_STATUSES,
      ...ATTENTION_WORK_STATUSES,
    ]))
      if (work.closeRequestedAt && !this.busy(work.id))
        this.isolated("close Work", { workId: work.id }, () => this.closeWork(work.id));
  }
  retryWork(workId: string): void {
    this.resources.withConfigurationLock(workId, () =>
      this.stores.uow.transaction(() => {
        const work = this.stores.works.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        const executions = this.stores.executions.listExecutions(workId);
        if (executions.some((execution) => activeStates.includes(execution.status)))
          throw new EnvironmentError("conflict", "Work still has an active execution");
        if (isOpenWork(work)) throw new EnvironmentError("conflict", "Work is already open");
        this.stores.works.saveWorkState(this.moved(work, "waiting"));
        const session = this.stores.sessions.getExecutionSession(workId);
        session.status = "interrupted";
        session.handle = null;
        session.handleEnvironmentId = null;
        session.batchPendingOnRetry = true;
        this.stores.sessions.saveExecutionSession(session);
      }),
    );
  }
  /**
   * The owner's retry of a Task that failed or hit an integration conflict: it goes back to `ready` and runs again
   * in its own worktree, and a Work that was waiting on it for attention opens again. Nothing else is touched.
   */
  retryTask(workId: string, taskId: string): void {
    const plans = this.tasks?.plans;
    if (!plans) throw new EnvironmentError("conflict", "This Work does not run Tasks");
    this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId);
      if (!work) throw new EnvironmentError("not_found", "Work not found");
      if (isClosedWork(work)) throw new EnvironmentError("conflict", "Work is closed");
      const task = plans.getPlan(workId).tasks.find((entry) => entry.id === taskId);
      if (!task) throw new EnvironmentError("not_found", "Task not found");
      if (task.status !== "failed" && task.status !== "conflict")
        throw new EnvironmentError(
          "conflict",
          "Only a failed Task or one in conflict can be retried",
        );
      plans.moveTask(workId, taskId, "ready", new Date(this.clock()).toISOString());
      if (needsAttention(work)) this.stores.works.saveWorkState(this.moved(work, "waiting"));
    });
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
    try {
      this.enqueueInputs();
      this.reconcileTasks();
      this.startTasks();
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
              (candidate) => this.leaseFor(candidate)?.availableTo(candidate.id) ?? true,
            );
        if (expired) {
          if (this.leaseFor(expired)?.acquire(expired.id) === false) continue;
          this.launch(this.execute(expired, owner, true), { executionId: expired.id });
          continue;
        }
        if (!this.policies.concurrency.capacity(this.config, this.jobs.size)) break;
        const execution = this.paused
          ? null
          : this.claim(
              owner,
              false,
              skipped,
              (candidate) => this.leaseFor(candidate)?.available() ?? true,
            );
        if (execution) {
          // Eligibility was checked in the same tick: a refusal is only defensive. The claim then
          // lapses with its lease and the execution is taken over again once the login is free.
          if (this.leaseFor(execution)?.acquire(execution.id) === false) continue;
          this.launch(this.execute(execution, owner, false), { executionId: execution.id });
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
          this.tickFailed("claim delivery", {}, error);
        }
        if (action) {
          this.launch(this.outboxDelivery.deliver(action, owner), { actionId: action.action.id });
          continue;
        }
        break;
      }
      this.markLeaseWaits();
      this.closeRequested();
      this.closeIdleWorks();
      // Failed archival/finalization must not starve runnable executions or deliveries.
      for (const work of this.stores.works.listWorksToFinalize()) {
        if (this.jobs.size >= this.config.maxConcurrent) break;
        this.isolated("finalize closed Work", { workId: work.id }, () => {
          if (
            !this.finalizing.has(work.id) &&
            !this.stores.executions
              .listExecutions(work.id)
              .some((execution) => activeStates.includes(execution.status))
          ) {
            this.finalizing.add(work.id);
            this.launch(this.finalizeClosedWork(work.id), { workId: work.id });
          }
        });
      }
    } catch (error) {
      this.tickFailed("scheduler tick", {}, error);
    } finally {
      this.pumping = false;
    }
  }

  /** The session an execution runs in: its Task's, or the Work's own when it has no Task. */
  private sessionOf(execution: ScheduledExecution): ExecutionSession {
    return this.stores.sessions.getTaskSession(execution.workId, execution.taskId);
  }
  private saveSessionOf(session: ExecutionSession, execution: ScheduledExecution): void {
    this.stores.sessions.saveTaskSession(session, execution.taskId);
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
    const session = this.stores.sessions.getExecutionSession(work.id);
    const pending = this.stores.works
      .listInputs(work.id)
      .filter((input) => input.sequence > session.consumedThrough);
    const input = session.batchPendingOnRetry ? pending.at(-1) : pending[0];
    if (!input) return;
    session.batchPendingOnRetry = false;
    this.stores.sessions.saveExecutionSession(session);
    const attempt =
      Math.max(
        0,
        ...history
          .filter((execution) => execution.inputWatermark === input.sequence)
          .map((execution) => execution.attempt),
      ) + 1;
    this.stores.executions.insertExecution(
      this.queued(work.id, session.id, input.sequence, attempt, this.clock()),
    );
  }
  /**
   * A Task is moved after its execution is committed, in a separate write. When that write is lost (controller
   * stopped, plan store failed) the Task stays `running` with nothing to run it: settle it from its last execution.
   */
  private reconcileTasks(): void {
    const plans = this.tasks?.plans;
    if (!plans) return;
    for (const workId of plans.worksWithRunningTasks())
      this.isolated("reconcile Tasks", { workId }, () => {
        const work = this.stores.works.getWork(workId);
        if (work) this.reconcileWork(work, plans);
      });
  }
  private reconcileWork(work: Work, plans: TaskPlanStore): void {
    for (const task of plans.getPlan(work.id).tasks) {
      if (task.status !== "running") continue;
      const history = this.stores.executions
        .listExecutions(work.id)
        .filter((execution) => execution.taskId === task.id);
      const last = history.at(-1);
      if (!last || history.some((execution) => activeStates.includes(execution.status))) continue;
      if (last.status === "canceled") this.releaseTask(last);
      else if (last.status !== "succeeded") this.settleTask(last, "failed");
      else {
        // Without the recorded result nothing proves the commits were merged.
        const unknown = !last.taskOutcome && Boolean(this.tasks?.integrate);
        if (unknown) {
          last.error ??= "Integration result not recorded; retry the Task";
          this.stores.executions.saveExecution(last);
        }
        this.settleTask(last, "done", unknown ? "failed" : last.taskOutcome);
      }
    }
  }
  /**
   * Creates one queued execution for each ready Task the limits allow (design v3 section 7). Without a plan store
   * nothing happens. Idempotent: a Task that already has an active execution is skipped. The execution and the
   * Task's move to `running` commit together.
   */
  private startTasks(): void {
    const plans = this.tasks?.plans;
    if (!plans || this.paused) return;
    const now = new Date(this.clock()).toISOString();
    const active = this.stores.executions.listExecutionsByStatus(activeStates);
    for (const work of this.stores.works.listWorks(OPEN_WORK_STATUSES))
      this.isolated("start Tasks", { workId: work.id }, () =>
        this.startWorkTasks(work, plans, active, now),
      );
  }
  /** Undefined when the execution's Work cannot be read: the claim still limits the login. */
  private loginHeldBy(execution: ScheduledExecution): AgentLoginLease | undefined {
    try {
      return this.leaseFor(execution);
    } catch (error) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.tickFailed("read login holder", ids, error);
      return undefined;
    }
  }
  private loginSlots(active: ScheduledExecution[]) {
    const holders = active.map((execution) => this.loginHeldBy(execution));
    return this.loginLeases.map((lease) => ({
      runtime: lease.runtime,
      free: lease.limit - holders.filter((holder) => holder === lease).length,
      reason: lease.waitingReason,
    }));
  }
  /** The active list is shared by all Works, so the global limit counts what this tick already queued. */
  private startWorkTasks(
    work: Work,
    plans: TaskPlanStore,
    active: ScheduledExecution[],
    now: string,
  ): void {
    if (!isOpenWork(work)) return;
    const plan = plans.getPlan(work.id);
    if (plan.tasks.length === 0) return;
    if (this.tasks?.mayStart && !this.tasks.mayStart(work, plan)) return;
    const taken = new Set(
      active
        .filter((execution) => execution.workId === work.id && execution.taskId)
        .map((execution) => execution.taskId),
    );
    const exceeded = budgetExceeded(
      this.budgetOf(work),
      this.stores.executions.listExecutions(work.id),
    );
    const decision = selectTasksToStart(
      { ...plan, tasks: plan.tasks.filter((task) => !taken.has(task.id)) },
      {
        globalRunning: active.length,
        globalCap: this.config.maxConcurrent,
        workRunning: taken.size,
        maxParallelTasks: this.resources.runsTasksInParallel(work)
          ? (this.tasks?.maxParallel?.(work) ?? this.config.maxParallelTasks ?? 1)
          : 1,
        logins: this.loginSlots(active),
        runtimeOf: (task) => this.agentOf(work, task.id, true).runtime,
        budgetExceeded: exceeded,
      },
    );
    // A spent budget starts nothing; once the running Tasks are done the Work waits for the owner.
    if (decision.needsAttention && taken.size === 0)
      this.stores.works.saveWorkState(this.moved(work, "needs_attention"));
    const sequence = this.stores.works.listInputs(work.id).at(-1)?.sequence ?? 0;
    for (const task of decision.start) {
      const session = this.stores.sessions.getTaskSession(work.id, task.id);
      const execution = this.queued(work.id, session.id, sequence, task.attempts + 1, this.clock());
      execution.taskId = task.id;
      this.stores.uow.transaction(() => {
        this.stores.executions.insertExecution(execution);
        plans.moveTask(work.id, task.id, "running", now);
      });
      active.push(execution);
    }
  }
  /** A Task's context is its own prompt; any other execution gets the Work's input history. */
  private contextOf(
    work: Work,
    execution: ScheduledExecution,
    resuming: boolean,
    consumedThrough: number,
    worktrees: readonly TaskWorktree[] = [],
  ): BuiltContext {
    const plans = this.tasks?.plans;
    if (execution.taskId && this.tasks && plans) {
      const plan = plans.getPlan(work.id);
      const task = plan.tasks.find((candidate) => candidate.id === execution.taskId);
      if (task) return { text: this.tasks.context(work, task, plan, worktrees), omitted: null };
    }
    return this.policies.context.build(
      this.stores.works.listInputs(work.id),
      this.stores.executions.listExecutions(work.id),
      execution.inputWatermark,
      this.config.contextMaxChars,
      resuming,
      consumedThrough,
    );
  }
  /** A Task whose execution was stopped is not finished: it goes back to `ready` for when the Work is reopened. */
  private releaseTask(execution: ScheduledExecution): void {
    if (!this.tasks || !execution.taskId) return;
    try {
      this.tasks.plans.moveTask(
        execution.workId,
        execution.taskId,
        "ready",
        new Date(this.clock()).toISOString(),
      );
    } catch {
      // Already settled or removed: nothing to release.
    }
  }
  /** The agent a Task runs with. With `lenient`, an agent that cannot be resolved falls back to the Work's. */
  private agentOf(work: Work, taskId: string | undefined, lenient = false): AgentDefinition {
    const resolve = this.tasks?.agent;
    if (!taskId || !resolve) return work.route.agent;
    try {
      const task = this.tasks!.plans.getPlan(work.id).tasks.find((entry) => entry.id === taskId);
      return (task && resolve.call(this.tasks, work, task)) ?? work.route.agent;
    } catch (error) {
      if (lenient) return work.route.agent;
      throw error;
    }
  }
  private budgetOf(work: Work): WorkBudget | undefined {
    return this.tasks?.budget?.(work) ?? this.config.budget;
  }
  /**
   * A finished Task execution settles its Task. A failed Task keeps the Work waiting while other Tasks can still
   * run, and needs attention only when nothing is left to start or run. Runs outside the execution claim.
   */
  private settleTask(
    execution: ScheduledExecution,
    outcome: "done" | "failed",
    integrated?: "done" | "failed" | "conflict",
  ): void {
    const plans = this.tasks?.plans;
    const taskId = execution.taskId;
    if (!plans || !taskId) return;
    try {
      // The Task and the Work status that follows from it change together.
      this.stores.uow.transaction(() => {
        const final = outcome === "done" ? (integrated ?? "done") : outcome;
        const now = new Date(this.clock()).toISOString();
        const plan = plans.moveTask(execution.workId, taskId, final, now);
        // A Task that finishes last also settles the Work when an earlier Task failed or conflicted.
        if (final === "done" && !blockedByFailure(plan)) return;
        const work = this.stores.works.getWork(execution.workId);
        if (!work || !isOpenWork(work)) return;
        const moving = plan.tasks.some(
          (task) => task.status === "running" || task.status === "ready",
        );
        if (!moving) this.stores.works.saveWorkState(this.moved(work, "needs_attention"));
      });
    } catch (error) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.failures.failure("settle Task", ids, error);
      this.lastError = "Task status update requires reconciliation";
    }
  }
  /**
   * Brings a finished Task into the Work's branch (ADR 0018), one Task at a time per Work. Without an integration
   * port the Task is simply done. A merge git cannot do makes the Task `conflict`; nothing is resolved by itself.
   */
  private async integrate(execution: ScheduledExecution): Promise<"done" | "failed" | "conflict"> {
    const integrate = this.tasks?.integrate;
    if (!integrate || !execution.taskId) return "done";
    const work = this.stores.works.getWork(execution.workId);
    const task = this.tasks?.plans
      .getPlan(execution.workId)
      .tasks.find((candidate) => candidate.id === execution.taskId);
    if (!work || !task) return "failed";
    const previous = this.integrations.get(work.id) ?? Promise.resolve();
    const run = previous
      .catch(() => {})
      .then(async (): Promise<"done" | "failed" | "conflict"> => {
        try {
          const result = await integrate(
            work,
            task,
            execution.id,
            AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120000)]),
          );
          if (result.outcome === "merged") return "done";
          const finished = this.stores.executions.getExecution(execution.id);
          if (finished) {
            finished.error = `Integration conflict: ${result.message}`.slice(0, 2000);
            this.stores.executions.saveExecution(finished);
          }
          return "conflict";
        } catch {
          this.lastError = "Task integration failed; review required";
          return "failed";
        }
      });
    this.integrations.set(work.id, run);
    try {
      return await run;
    } finally {
      if (this.integrations.get(work.id) === run) this.integrations.delete(work.id);
    }
  }
  private queued(
    workId: string,
    sessionId: string,
    sequence: number,
    attempt: number,
    availableAt: number,
  ): ScheduledExecution {
    return {
      id: this.newId(),
      workId,
      sessionId,
      attempt,
      inputWatermark: sequence,
      environmentInstanceId: null,
      status: "queued",
      lease: null,
      createdAt: new Date(this.clock()).toISOString(),
      availableAt,
      finishedAt: null,
      output: null,
      error: null,
      failureClass: null,
      cancelRequested: false,
      continuity: null,
      decision: null,
    };
  }

  /** State one `execute` call shares with the pieces it is split into. */
  private newRun(): ExecutionRun {
    return {
      invoked: false,
      allocated: false,
      cleanupFailed: false,
      progressTail: Promise.resolve(),
      settle: null,
      stopped: false,
      timings: {},
    };
  }

  /** Records what the runtime reports and forwards agent messages as progress comments. */
  private activityRecorder(
    execution: ScheduledExecution,
    owner: string,
    signal: AbortSignal,
    run: ExecutionRun,
  ): (event: RuntimeActivity) => void {
    return (event) => {
      let source: Work | undefined;
      const accepted = this.stores.executions.withExecutionClaim(
        execution.id,
        owner,
        this.clock(),
        () => {
          const current = this.stores.executions.getExecution(execution.id)!;
          const work = this.stores.works.getWork(current.workId);
          if (!work || work.status !== "in_progress" || current.cancelRequested) return;
          source = work;
          const snapshot = (current.activity ??= {
            updatedAt: new Date(this.clock()).toISOString(),
            messages: [],
          });
          snapshot.updatedAt = new Date(this.clock()).toISOString();
          if (event.kind === "tool")
            snapshot.tool = {
              label: event.label,
              ...(event.detail && { detail: event.detail }),
              status: event.status,
            };
          else if (!snapshot.messages.some((message) => message.id === event.id))
            snapshot.messages = [
              ...snapshot.messages,
              { id: event.id, text: event.text, at: snapshot.updatedAt },
            ].slice(-30);
          this.stores.executions.saveExecution(current);
        },
      );
      if (
        accepted &&
        source &&
        event.kind === "message" &&
        event.forward &&
        source.route.policies.postExecution?.comment
      ) {
        const work = source;
        run.progressTail = run.progressTail
          .then(async () => {
            if (
              !this.stores.executions.withExecutionClaim(
                execution.id,
                owner,
                this.clock(),
                () => {},
              )
            )
              return;
            await this.performAction(
              execution.id,
              {
                kind: "resource.comment",
                integrationId: work.integrationId,
                target: {
                  provider: work.resource.provider,
                  type: work.resource.type,
                  id: work.resource.id,
                },
                attributes: { body: event.text, delivery: "progress" },
                idempotencyKey: execution.id + ":progress:" + event.id,
              },
              signal,
            );
          })
          .catch(() => {
            this.lastError = "Agent progress delivery requires review";
          });
      }
    };
  }

  /** Renews the lease and aborts the run when the lease is lost, the Work is closed or a stop was asked. */
  private startHeartbeat(
    execution: ScheduledExecution,
    owner: string,
    controller: AbortController,
  ): ReturnType<typeof setInterval> {
    // Fixed for this run: a shorter lease saved now would expire before the next beat of this timer.
    const { leaseMs } = this.config;
    return setInterval(
      () => {
        try {
          const current = this.stores.executions.getExecution(execution.id);
          const work = this.stores.works.getWork(execution.workId);
          if (
            !this.stores.executions.renewExecution(
              execution.id,
              owner,
              this.clock(),
              this.clock() + leaseMs,
            )
          )
            controller.abort(new ExecutionFailure("infrastructure", "Execution lease lost"));
          else if (current?.cancelRequested || !work || !isOpenWork(work)) controller.abort();
        } catch {
          controller.abort(
            new ExecutionFailure("infrastructure", "Execution lease renewal failed"),
          );
        }
      },
      Math.max(100, Math.floor(leaseMs / 3)),
    );
  }

  /** Starts or resumes the runtime; a rejected native handle falls back to rehydrating from the inputs. */
  private async invokeRuntime(call: {
    runtime: AgentRuntime;
    request: AgentRunRequest;
    continuity: NonNullable<ScheduledExecution["continuity"]>;
    session: ExecutionSession;
    work: Work;
    execution: ScheduledExecution;
    owner: string;
    worktrees: readonly TaskWorktree[];
    signal: AbortSignal;
    activity: (event: RuntimeActivity) => void;
  }): Promise<AgentRunResult> {
    const { runtime, request, continuity, session, work, execution, owner, worktrees, signal } =
      call;
    try {
      return continuity === "resume"
        ? await this.bounded(runtime.resume(request, signal, call.activity), signal)
        : await this.bounded(runtime.start(request, signal, call.activity), signal);
    } catch (error) {
      if (!(error instanceof SessionUnavailable) || continuity !== "resume") throw error;
      request.session = {
        ...session,
        handle: null,
        handleEnvironmentId: null,
      } as ExecutionSession;
      const rebuilt = this.contextOf(work, execution, false, session.consumedThrough, worktrees);
      request.context = rebuilt.text;
      signal.throwIfAborted();
      if (
        !this.stores.executions.withExecutionClaim(execution.id, owner, this.clock(), () => {
          const current = this.stores.executions.getExecution(execution.id)!;
          if (current.cancelRequested || !isOpenWork(this.stores.works.getWork(work.id)!))
            throw new ExecutionFailure("policy_denied", "Execution canceled before rehydration");
          current.continuity = "rehydrate";
          current.decision = `Native handle rejected; rehydrate inputs through ${execution.inputWatermark}${historyNote(rebuilt)}`;
          this.stores.executions.saveExecution(current);
        })
      )
        throw new ExecutionFailure("runtime", "Execution lease lost before rehydration");
      return await this.bounded(runtime.start(request, signal, call.activity), signal);
    }
  }

  /** Stores a finished run: the output, usage and session, and the post-execution actions. */
  private recordSuccess(done: {
    execution: ScheduledExecution;
    owner: string;
    work: Work;
    environmentId: string;
    workspace: WorkspaceInstance | null;
    result: AgentRunResult;
    runStartedAt: number;
    integrated?: "done" | "failed" | "conflict";
    run: ExecutionRun;
  }): void {
    const { execution, owner, work, result, run } = done;
    this.stores.executions.withExecutionClaim(execution.id, owner, this.clock(), () => {
      const current = this.stores.executions.getExecution(execution.id)!;
      let freshWork = this.stores.works.getWork(work.id)!;
      const session = this.sessionOf(execution);
      if (current.cancelRequested || !isOpenWork(freshWork)) {
        run.allocated = true;
        current.status = "canceled";
        run.stopped = true;
        session.status = "interrupted";
        session.handle = null;
        session.handleEnvironmentId = null;
      } else {
        current.status = "succeeded";
        current.taskOutcome = done.integrated;
        current.output = result.output;
        current.usage = {
          inputTokens: result.usage?.inputTokens ?? 0,
          outputTokens: result.usage?.outputTokens ?? 0,
          costUsd: result.usage?.costUsd,
          durationMs: Math.max(0, this.clock() - done.runStartedAt),
        };
        session.status = "idle";
        session.consumedThrough = current.inputWatermark;
        session.handle = result.handle;
        session.handleEnvironmentId = done.environmentId;
        freshWork = this.enqueuePostExecution(
          this.moved(freshWork, "waiting"),
          current,
          this.resources.workspace(work.id) ?? done.workspace,
        );
      }
      current.finishedAt = new Date(this.clock()).toISOString();
      current.timings = { ...run.timings };
      current.lease = null;
      this.stores.executions.saveExecution(current);
      this.saveSessionOf(session, execution);
      this.stores.works.saveWorkState(freshWork);
      if (current.status === "succeeded") run.settle = "done";
    });
  }

  /** Stores a failed or stopped run and decides between a retry and the end of the Work or Task. */
  private async recordFailure(failed: {
    execution: ScheduledExecution;
    owner: string;
    error: unknown;
    recovering: boolean;
    timeout: AbortSignal;
    signal: AbortSignal;
    run: ExecutionRun;
  }): Promise<void> {
    const { execution, owner, error, recovering, timeout, signal, run } = failed;
    // Before retrying or accepting a stale completion, stop any possibly live command.
    await this.bounded(run.progressTail, signal).catch(() => {});
    try {
      await this.resources.abortAllocation(execution.id, AbortSignal.timeout(120000));
      run.allocated = false;
    } catch {
      run.cleanupFailed = true;
      this.lastError = "Execution compute cleanup requires reconciliation";
    }
    // A typed error keeps its message on the execution; any other is replaced below, so record it here.
    if (!(error instanceof ExecutionFailure || error instanceof EnvironmentError)) {
      const ids = { workId: execution.workId, executionId: execution.id };
      this.failures.failure("execution failed", ids, error);
    }
    const failure =
      error instanceof ExecutionFailure
        ? error
        : error instanceof EnvironmentError
          ? new ExecutionFailure(
              error.code === "infrastructure" || error.code === "conflict"
                ? "infrastructure"
                : error.code === "unsupported_capability"
                  ? "unsupported_capability"
                  : "policy_denied",
              error.message,
              !run.invoked && ["infrastructure", "conflict"].includes(error.code),
              error instanceof CapacityUnavailable,
            )
          : new ExecutionFailure(
              run.invoked ? "runtime" : "infrastructure",
              "Execution failed; review required",
              !run.invoked,
            );
    this.stores.executions.withExecutionClaim(execution.id, owner, this.clock(), () => {
      const current = this.stores.executions.getExecution(execution.id)!;
      let work = this.stores.works.getWork(current.workId)!;
      const session = this.sessionOf(execution);
      run.stopped = current.cancelRequested || !isOpenWork(work);
      // No room on the backend is not an attempt: the same execution waits, keeping its session handle.
      const roomDelay =
        !run.stopped &&
        failure.waitsForCapacity &&
        !run.invoked &&
        !recovering &&
        !run.cleanupFailed &&
        (!signal.aborted || this.shutdown.signal.aborted)
          ? this.policies.retry.delay(failure, current.attempt, this.config)
          : null;
      if (roomDelay !== null) {
        current.status = "queued";
        current.error = failure.message;
        current.failureClass = null;
        current.lease = null;
        current.environmentInstanceId = null;
        current.availableAt = this.clock() + roomDelay;
        this.stores.executions.saveExecution(current);
        this.stores.works.saveWorkState(this.moved(work, "waiting"));
        return;
      }
      current.status = run.stopped ? "canceled" : timeout.aborted ? "timed_out" : "failed";
      current.error = run.stopped ? "Execution canceled" : failure.message;
      current.failureClass = failure.failureClass;
      current.finishedAt = new Date(this.clock()).toISOString();
      current.timings = { ...run.timings };
      current.lease = null;
      session.status = "interrupted";
      session.handle = null;
      session.handleEnvironmentId = null;
      this.stores.executions.saveExecution(current);
      this.saveSessionOf(session, execution);
      if (!run.stopped) {
        const delay =
          !recovering &&
          (!run.invoked || failure.safeToRetry) &&
          !run.cleanupFailed &&
          (!signal.aborted || this.shutdown.signal.aborted)
            ? this.policies.retry.delay(failure, current.attempt, this.config)
            : null;
        // A Task failure must not stop its siblings: `settleTask` decides the Work status once the plan is known.
        if (delay !== null) work = this.moved(work, "waiting");
        else if (!execution.taskId)
          work = this.moved(
            work,
            run.invoked || recovering || run.cleanupFailed ? "needs_attention" : "failed",
          );
        this.stores.works.saveWorkState(work);
        if (delay !== null) {
          const retry = this.queued(
            work.id,
            session.id,
            current.inputWatermark,
            current.attempt + 1,
            this.clock() + delay,
          );
          if (execution.taskId) retry.taskId = execution.taskId;
          this.stores.executions.insertExecution(retry);
        } else {
          run.settle = "failed";
          work = this.enqueuePostExecution(work, current, this.resources.workspace(work.id));
          this.stores.executions.saveExecution(current);
          this.stores.works.saveWorkState(work);
        }
      }
    });
  }

  private async execute(
    execution: ScheduledExecution,
    owner: string,
    recovering: boolean,
  ): Promise<void> {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(this.config.runTimeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout, this.shutdown.signal]);
    const run = this.newRun();
    const activity = this.activityRecorder(execution, owner, signal, run);
    const heartbeat = this.startHeartbeat(execution, owner, controller);
    const abortRuntime = () => {
      if (run.runtime?.capabilities().cancellation)
        void run.runtime.cancel(execution.id, AbortSignal.timeout(30000)).catch(() => {});
    };
    signal.addEventListener("abort", abortRuntime, { once: true });
    const attemptStartedAt = this.clock();
    run.timings.queuedMs = Math.max(
      0,
      attemptStartedAt - Math.max(Date.parse(execution.createdAt) || 0, execution.availableAt),
    );
    try {
      const stored = this.stores.works.getWork(execution.workId)!;
      // The Task's own agent applies to this run only: the stored Work keeps the agent it was routed with.
      const work: Work = {
        ...stored,
        route: { ...stored.route, agent: this.agentOf(stored, execution.taskId) },
      };
      if (recovering)
        throw new ExecutionFailure(
          "runtime",
          "Execution interrupted after lease expiry; outcome uncertain",
        );
      if (execution.cancelRequested || !isOpenWork(work)) {
        controller.abort();
        signal.throwIfAborted();
      }
      run.runtime = this.runtimes.get(work.route.agent.runtime);
      const runtime = run.runtime;
      if (!runtime)
        throw new ExecutionFailure("unsupported_capability", "Agent runtime not registered");
      this.policies.network.authorize(work, runtime.capabilities(), this.config);
      const exceeded = budgetExceeded(
        this.budgetOf(work),
        this.stores.executions.listExecutions(work.id).filter((entry) => entry.id !== execution.id),
      );
      if (exceeded)
        throw new ExecutionFailure("policy_denied", "Work budget exceeded: " + exceeded);
      const runStartedAt = this.clock();
      let session = this.sessionOf(execution);
      if (session.instructionsSnapshot === null) {
        const snapshot = await this.bounded(this.instructions.load(work, signal), signal);
        if (
          !this.stores.executions.withExecutionClaim(execution.id, owner, this.clock(), () => {
            session = this.sessionOf(execution);
            session.instructionsSnapshot ??= snapshot;
            this.saveSessionOf(session, execution);
          })
        )
          throw new ExecutionFailure(
            "infrastructure",
            "Execution lease lost before instructions snapshot",
          );
      }
      const allocationStartedAt = this.clock();
      const prepared = await this.resources.allocate(
        work.id,
        execution.id,
        signal,
        execution.taskId,
      );
      run.allocated = true;
      run.timings.environmentMs = this.clock() - allocationStartedAt;
      const worktrees =
        execution.taskId && this.tasks?.prepare
          ? await this.bounded(
              this.tasks.prepare(
                work,
                this.tasks.plans
                  .getPlan(work.id)
                  .tasks.find((entry) => entry.id === execution.taskId)!,
                execution.id,
                signal,
              ),
              signal,
            )
          : [];
      const request: AgentRunRequest = {
        executionId: execution.id,
        work,
        session,
        environment: prepared.environment,
        workspace: prepared.workspace,
        context: "",
        instructions: session.instructionsSnapshot ?? "",
        skills: await this.bounded(
          this.instructions.skills?.(work, signal) ?? Promise.resolve([]),
          signal,
        ),
      };
      const capabilities = runtime.capabilities();
      const eligible = Boolean(
        session.handle &&
        capabilities.nativeSessionResume &&
        (capabilities.resumeScope === "workspace" ||
          session.handleEnvironmentId === prepared.environment.id),
      );
      const valid =
        eligible && (await this.bounded(runtime.validateHandle(request, signal), signal));
      const continuity = this.policies.continuity.decide(
        session,
        work.route.agent.runtime,
        capabilities,
        prepared.environment.id,
        valid,
      );
      const context = this.contextOf(
        work,
        execution,
        continuity === "resume",
        session.consumedThrough,
        worktrees,
      );
      request.context = context.text;
      run.timings.prepareMs = Math.max(
        0,
        this.clock() - attemptStartedAt - (run.timings.environmentMs ?? 0),
      );
      if (
        !this.stores.executions.withExecutionClaim(execution.id, owner, this.clock(), () => {
          const current = this.stores.executions.getExecution(execution.id)!;
          if (current.cancelRequested || !isOpenWork(this.stores.works.getWork(work.id)!))
            throw new ExecutionFailure(
              "policy_denied",
              "Execution canceled before runtime invocation",
            );
          current.status = "running";
          // The reason a capacity wait left on it no longer applies once it runs.
          current.error = null;
          current.environmentInstanceId = prepared.environment.id;
          current.continuity = continuity;
          current.timings = { ...run.timings };
          current.decision = `${continuity}; input=${execution.inputWatermark}; context_chars=${context.text.length}${historyNote(context)}`;
          this.stores.executions.saveExecution(current);
        })
      )
        throw new ExecutionFailure(
          "infrastructure",
          "Execution lease lost before runtime invocation",
        );
      signal.throwIfAborted();
      run.invoked = true;
      const agentStartedAt = this.clock();
      const result = await this.invokeRuntime({
        runtime,
        request,
        continuity,
        session,
        work,
        execution,
        owner,
        worktrees,
        signal,
        activity,
      });
      run.timings.agentMs = this.clock() - agentStartedAt;
      const finishStartedAt = this.clock();
      signal.throwIfAborted();
      await this.bounded(run.progressTail, signal);
      // The Task's environment still mounts the Work's workspace: merge its branch before releasing it.
      const integrated = execution.taskId ? await this.integrate(execution) : undefined;
      // A session kept on the workspace resumes anywhere: the environment need not wait long for the next turn.
      await this.resources.release(
        execution.id,
        AbortSignal.timeout(120000),
        run.runtime?.capabilities().resumeScope === "workspace"
          ? (this.config.resumableIdleMs ?? defaultExecutionConfig.resumableIdleMs)
          : undefined,
      );
      run.allocated = false;
      run.timings.finishMs = this.clock() - finishStartedAt;
      this.recordSuccess({
        execution,
        owner,
        work,
        environmentId: prepared.environment.id,
        workspace: prepared.workspace,
        result,
        runStartedAt,
        integrated,
        run,
      });
      if (run.settle) this.settleTask(execution, run.settle, integrated);
      else if (run.stopped) this.releaseTask(execution);
    } catch (error) {
      await this.recordFailure({ execution, owner, error, recovering, timeout, signal, run });
      if (run.settle) this.settleTask(execution, run.settle);
      else if (run.stopped) this.releaseTask(execution);
    } finally {
      clearInterval(heartbeat);
      // The runtime has already written the refreshed login back; only now can another run start.
      this.leaseFor(execution)?.release(execution.id);
      signal.removeEventListener("abort", abortRuntime);
      if (run.allocated)
        await this.resources
          .abortAllocation(execution.id, AbortSignal.timeout(120000))
          .catch(() => {
            this.lastError = "Stale execution cleanup requires reconciliation";
          });
      const work = this.stores.works.getWork(execution.workId);
      if (work && isClosedWork(work))
        await this.resources.finalizeWork(work.id, AbortSignal.timeout(120000)).catch(() => {
          this.lastError = "Workspace finalization requires retry";
        });
    }
  }

  private enqueuePostExecution(
    work: Work,
    execution: ScheduledExecution,
    workspace: WorkspaceInstance | null,
  ): Work {
    return this.outboxDelivery.enqueue(work, execution, workspace);
  }

  private moved(work: Work, to: WorkStatus): Work {
    return transitionWork(work, to, new Date(this.clock()).toISOString());
  }

  private async finalizeClosedWork(workId: string): Promise<void> {
    try {
      await this.resources.finalizeWork(
        workId,
        AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120000)]),
      );
      this.stores.uow.transaction(() => {
        if (isClosedWork(this.stores.works.getWork(workId)!)) {
          const session = this.stores.sessions.getExecutionSession(workId);
          session.status = "closed";
          session.handle = null;
          session.handleEnvironmentId = null;
          this.stores.sessions.saveExecutionSession(session);
        }
      });
    } finally {
      this.finalizing.delete(workId);
    }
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
  private bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return bounded(operation, signal);
  }
  /** Stops claiming new executions; running jobs and outbox deliveries continue. */
  setDraining(value: boolean): void {
    this.draining = value;
  }
  /** Draining, or execution switched off in the settings: nothing new starts. */
  private get paused(): boolean {
    return this.draining || this.config.enabled === false;
  }
  isDraining(): boolean {
    return this.draining;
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
