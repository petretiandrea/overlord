import {
  ConfiguredPostExecution,
  DurableContext,
  ExecutionFailure,
  ExplicitExternalWrites,
  ExplicitRuntimeNetwork,
  ResumeOrRehydrate,
  SafeInfrastructureRetry,
  SerialWorkConcurrency,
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
  type ScheduledExecution,
  type SessionContinuityPolicy,
} from "../domain/execution-policy.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import { SessionUnavailable, budgetExceeded } from "../domain/execution-policy.js";
import type { WorkMigrationRecord } from "../domain/execution-policy.js";
import { snapshotBinding, type OrchestrationConfig } from "../domain/orchestration.js";
import type { Work, WorkInput } from "../domain/orchestration.js";
import type { ExternalAction, RuntimeActivity } from "../domain/execution.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type {
  AgentRuntime,
  AgentRunRequest,
  AgentRunResult,
  ExternalActionPublisher,
} from "./execution-ports.js";
import type { EnvironmentService } from "./environments.js";

export interface ExecutionRepository {
  transaction<T>(operation: () => T): T;
  listWorks(): Work[];
  getWork(id: string): Work | null;
  listInputs(workId: string): WorkInput[];
  getExecutionSession(workId: string): ExecutionSession;
  saveExecutionSession(session: ExecutionSession): void;
  saveWorkState(work: Work): void;
  recordMigration(record: WorkMigrationRecord): void;
  listMigrations(workId: string): WorkMigrationRecord[];
  listExecutions(workId?: string): ScheduledExecution[];
  getExecution(id: string): ScheduledExecution | null;
  insertExecution(execution: ScheduledExecution): void;
  saveExecution(execution: ScheduledExecution): void;
  claimExecution(
    owner: string,
    now: number,
    until: number,
    capacity: number,
    expired: boolean,
  ): ScheduledExecution | null;
  renewExecution(id: string, owner: string, now: number, until: number): boolean;
  withExecutionClaim(id: string, owner: string, now: number, operation: () => void): boolean;
  requestWorkStop(workId: string, status: "canceled" | "completed"): void;
  listOutbox(workId?: string): OutboxRecord[];
  saveOutbox(record: OutboxRecord): void;
  claimOutbox(owner: string, now: number, until: number): OutboxRecord | null;
  renewOutbox(id: string, owner: string, now: number, until: number): boolean;
  withOutboxClaim(id: string, owner: string, now: number, operation: () => void): boolean;
}
export interface AgentInstructions {
  load(work: Work, signal: AbortSignal): Promise<string>;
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
const activeStates = ["queued", "provisioning", "running"];
const openStates = ["open", "in_progress", "waiting"];

/** Durable FIFO scheduling. Technology-specific invocation and delivery remain adapters. */
export class ExecutionScheduler {
  private readonly shutdown = new AbortController();
  private readonly jobs = new Set<Promise<void>>();
  private pumping = false;
  private draining = false;
  private readonly finalizing = new Set<string>();
  private lastError: string | null = null;
  readonly config: ExecutionConfig;
  constructor(
    private readonly repository: ExecutionRepository,
    private readonly resources: EnvironmentService,
    private readonly runtimes: ReadonlyMap<string, AgentRuntime>,
    private readonly publishers: ReadonlyMap<string, ExternalActionPublisher>,
    private readonly instructions: AgentInstructions,
    private readonly newId: () => string,
    config: ExecutionConfig = { ...defaultExecutionConfig },
    private readonly clock: () => number = Date.now,
    private readonly policies: SchedulerPolicies = {
      retry: new SafeInfrastructureRetry(),
      continuity: new ResumeOrRehydrate(),
      context: new DurableContext(),
      network: new ExplicitRuntimeNetwork(),
      approval: new ExplicitExternalWrites(),
      postExecution: new ConfiguredPostExecution(),
      concurrency: new SerialWorkConcurrency(),
    },
  ) {
    this.config = structuredClone(config);
  }

  status() {
    return { active: this.jobs.size, lastError: this.lastError };
  }
  executions(workId?: string) {
    return this.repository.listExecutions(workId);
  }
  outbox(workId?: string) {
    return this.repository.listOutbox(workId);
  }
  /** Agent-requested actions share approval, publishers and durable receipts with automatic delivery. */
  async performAction(
    executionId: string,
    request: Pick<
      ExternalAction,
      "integrationId" | "kind" | "target" | "attributes" | "idempotencyKey"
    >,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const owner = this.newId();
    const record = this.repository.transaction(() => {
      const execution = this.repository.getExecution(executionId);
      if (
        !execution ||
        execution.status !== "running" ||
        execution.cancelRequested ||
        !execution.lease ||
        Date.parse(execution.lease.expiresAt) <= this.clock()
      )
        throw new ExecutionFailure("policy_denied", "Active execution required for tools");
      const work = this.repository.getWork(execution.workId);
      if (!work || work.status !== "in_progress")
        throw new ExecutionFailure("policy_denied", "Active Work required for tools");
      const action: ExternalAction = {
        ...structuredClone(request),
        id: this.newId(),
        workId: work.id,
        executionId,
      };
      this.policies.approval.authorize(
        action,
        work,
        this.config,
        this.resources.workspace(work.id),
      );
      if (!this.publishers.get(action.integrationId)?.supports(action.kind))
        throw new ExecutionFailure("unsupported_capability", "Tool action publisher unavailable");
      const existing = this.repository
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
        lease: { owner, expiresAt: new Date(this.clock() + this.config.leaseMs).toISOString() },
        error: null,
      };
      this.repository.saveOutbox(next);
      return next;
    });
    if (record.status === "sending" && record.lease?.owner === owner) {
      const task = this.deliver(record, owner, signal);
      this.launch(task);
      await task;
    }
    const result = this.repository
      .listOutbox(record.action.workId)
      .find((item) => item.action.id === record.action.id)!;
    if (result.status !== "succeeded")
      throw new ExecutionFailure(
        "task",
        `Tool action ${result.action.id}: ${result.status}; ${result.error ?? "delivery in progress"}`,
      );
    return { actionId: result.action.id, ...result.receipt };
  }
  cancelWork(workId: string) {
    this.repository.requestWorkStop(workId, "canceled");
  }
  migrations(workId: string) {
    return this.repository.listMigrations(workId);
  }
  migrateWork(workId: string, bindingId: string, config: OrchestrationConfig): void {
    this.resources.withConfigurationLock(workId, () =>
      this.repository.transaction(() => {
        const work = this.repository.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        if (
          config.integrations.find((integration) => integration.id === work.integrationId)
            ?.provider !== work.resource.provider
        )
          throw new EnvironmentError("policy_denied", "Work integration provider mismatch");
        if (
          this.repository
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
        const binding = config.bindings.find(
          (binding) =>
            binding.id === bindingId &&
            binding.integrationId === work.integrationId &&
            binding.enabled,
        );
        if (!binding)
          throw new EnvironmentError("not_found", "Enabled binding for this integration not found");
        const decision = snapshotBinding(binding, config, "Explicit authenticated Work migration");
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
        work.route = decision.route;
        if (["failed", "needs_attention"].includes(work.status)) work.status = "waiting";
        const session = this.repository.getExecutionSession(workId);
        session.runtime = work.route.agent.runtime;
        session.instructionsSnapshot = null;
        session.handle = null;
        session.handleEnvironmentId = null;
        session.status = "interrupted";
        this.repository.saveWorkState(work);
        this.repository.saveExecutionSession(session);
        this.repository.recordMigration({
          workId,
          from: previous,
          to: work.route,
          at: new Date(this.clock()).toISOString(),
        });
      }),
    );
  }
  closeWork(workId: string) {
    this.repository.requestWorkStop(workId, "completed");
  }
  retryWork(workId: string): void {
    this.resources.withConfigurationLock(workId, () =>
      this.repository.transaction(() => {
        const work = this.repository.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        const executions = this.repository.listExecutions(workId);
        if (executions.some((execution) => activeStates.includes(execution.status)))
          throw new EnvironmentError("conflict", "Work still has an active execution");
        if (openStates.includes(work.status))
          throw new EnvironmentError("conflict", "Work is already open");
        work.status = "waiting";
        work.closedAt = null;
        this.repository.saveWorkState(work);
        const session = this.repository.getExecutionSession(workId);
        session.status = "interrupted";
        session.handle = null;
        session.handleEnvironmentId = null;
        session.batchPendingOnRetry = true;
        this.repository.saveExecutionSession(session);
      }),
    );
  }
  retryAction(id: string): void {
    this.repository.transaction(() => {
      const record = this.repository.listOutbox().find((entry) => entry.action.id === id);
      if (!record) throw new EnvironmentError("not_found", "Action not found");
      if (!["failed", "needs_attention"].includes(record.status))
        throw new EnvironmentError("conflict", "Action is not available for manual retry");
      const work = this.repository.getWork(record.action.workId)!;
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
      this.repository.saveOutbox(record);
    });
  }

  async tick(): Promise<void> {
    if (this.pumping || this.shutdown.signal.aborted) return;
    this.pumping = true;
    try {
      this.enqueueInputs();
      this.recoverOutbox();
      while (this.jobs.size < this.config.maxConcurrent) {
        const owner = this.newId();
        const expired = this.draining
          ? null
          : this.repository.claimExecution(
              owner,
              this.clock(),
              this.clock() + this.config.leaseMs,
              this.config.maxConcurrent,
              true,
            );
        if (expired) {
          this.launch(this.execute(expired, owner, true));
          continue;
        }
        if (!this.policies.concurrency.capacity(this.config, this.jobs.size)) break;
        const execution = this.draining
          ? null
          : this.repository.claimExecution(
              owner,
              this.clock(),
              this.clock() + this.config.leaseMs,
              this.config.maxConcurrent,
              false,
            );
        if (execution) {
          this.launch(this.execute(execution, owner, false));
          continue;
        }
        const action = this.repository.claimOutbox(
          owner,
          this.clock(),
          this.clock() + this.config.leaseMs,
        );
        if (action) {
          this.launch(this.deliver(action, owner));
          continue;
        }
        break;
      }
      // Failed archival/finalization must not starve runnable executions or deliveries.
      for (const work of this.repository.listWorks()) {
        if (this.jobs.size >= this.config.maxConcurrent) break;
        if (
          ["completed", "canceled"].includes(work.status) &&
          this.repository.getExecutionSession(work.id).status !== "closed" &&
          !this.finalizing.has(work.id) &&
          !this.repository
            .listExecutions(work.id)
            .some((execution) => activeStates.includes(execution.status))
        ) {
          this.finalizing.add(work.id);
          this.launch(this.finalizeClosedWork(work.id));
        }
      }
    } catch {
      this.lastError = "Scheduler persistence/claim failed; retry required";
    } finally {
      this.pumping = false;
    }
  }

  private enqueueInputs(): void {
    this.repository.transaction(() => {
      for (const work of this.repository.listWorks()) {
        if (!openStates.includes(work.status)) continue;
        const history = this.repository.listExecutions(work.id);
        if (history.some((execution) => activeStates.includes(execution.status))) continue;
        const session = this.repository.getExecutionSession(work.id);
        const pending = this.repository
          .listInputs(work.id)
          .filter((input) => input.sequence > session.consumedThrough);
        const input = session.batchPendingOnRetry ? pending.at(-1) : pending[0];
        if (!input) continue;
        session.batchPendingOnRetry = false;
        this.repository.saveExecutionSession(session);
        const attempt =
          Math.max(
            0,
            ...history
              .filter((execution) => execution.inputWatermark === input.sequence)
              .map((execution) => execution.attempt),
          ) + 1;
        this.repository.insertExecution(
          this.queued(work.id, session.id, input.sequence, attempt, this.clock()),
        );
      }
    });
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

  private async execute(
    execution: ScheduledExecution,
    owner: string,
    recovering: boolean,
  ): Promise<void> {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(this.config.runTimeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout, this.shutdown.signal]);
    let runtime: AgentRuntime | undefined;
    let invoked = false;
    let allocated = false;
    let cleanupFailed = false;
    let progressTail: Promise<void> = Promise.resolve();
    const activity = (event: RuntimeActivity) => {
      let source: Work | undefined;
      const accepted = this.repository.withExecutionClaim(execution.id, owner, this.clock(), () => {
        const current = this.repository.getExecution(execution.id)!;
        const work = this.repository.getWork(current.workId);
        if (!work || work.status !== "in_progress" || current.cancelRequested) return;
        source = work;
        const snapshot = (current.activity ??= {
          updatedAt: new Date(this.clock()).toISOString(),
          messages: [],
        });
        snapshot.updatedAt = new Date(this.clock()).toISOString();
        if (event.kind === "tool") snapshot.tool = { label: event.label, status: event.status };
        else if (!snapshot.messages.some((message) => message.id === event.id))
          snapshot.messages = [
            ...snapshot.messages,
            { id: event.id, text: event.text, at: snapshot.updatedAt },
          ].slice(-30);
        this.repository.saveExecution(current);
      });
      if (
        accepted &&
        source &&
        event.kind === "message" &&
        event.forward &&
        source.route.policies.postExecution?.comment
      ) {
        const work = source;
        progressTail = progressTail
          .then(async () => {
            if (!this.repository.withExecutionClaim(execution.id, owner, this.clock(), () => {}))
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
    const heartbeat = setInterval(
      () => {
        try {
          const current = this.repository.getExecution(execution.id);
          const work = this.repository.getWork(execution.workId);
          if (
            !this.repository.renewExecution(
              execution.id,
              owner,
              this.clock(),
              this.clock() + this.config.leaseMs,
            )
          )
            controller.abort(new ExecutionFailure("infrastructure", "Execution lease lost"));
          else if (current?.cancelRequested || !work || !openStates.includes(work.status))
            controller.abort();
        } catch {
          controller.abort(
            new ExecutionFailure("infrastructure", "Execution lease renewal failed"),
          );
        }
      },
      Math.max(100, Math.floor(this.config.leaseMs / 3)),
    );
    const abortRuntime = () => {
      if (runtime?.capabilities().cancellation)
        void runtime.cancel(execution.id, AbortSignal.timeout(30000)).catch(() => {});
    };
    signal.addEventListener("abort", abortRuntime, { once: true });
    try {
      const work = this.repository.getWork(execution.workId)!;
      if (recovering)
        throw new ExecutionFailure(
          "runtime",
          "Execution interrupted after lease expiry; outcome uncertain",
        );
      if (execution.cancelRequested || !openStates.includes(work.status)) {
        controller.abort();
        signal.throwIfAborted();
      }
      runtime = this.runtimes.get(work.route.agent.runtime);
      if (!runtime)
        throw new ExecutionFailure("unsupported_capability", "Agent runtime not registered");
      this.policies.network.authorize(work, runtime.capabilities(), this.config);
      const exceeded = budgetExceeded(
        this.config.budget,
        this.repository.listExecutions(work.id).filter((entry) => entry.id !== execution.id),
      );
      if (exceeded)
        throw new ExecutionFailure("policy_denied", "Budget del lavoro superato: " + exceeded);
      const runStartedAt = this.clock();
      let session = this.repository.getExecutionSession(work.id);
      if (session.instructionsSnapshot === null) {
        const snapshot = await this.bounded(this.instructions.load(work, signal), signal);
        if (
          !this.repository.withExecutionClaim(execution.id, owner, this.clock(), () => {
            session = this.repository.getExecutionSession(work.id);
            session.instructionsSnapshot ??= snapshot;
            this.repository.saveExecutionSession(session);
          })
        )
          throw new ExecutionFailure(
            "infrastructure",
            "Execution lease lost before instructions snapshot",
          );
      }
      const prepared = await this.resources.allocate(work.id, execution.id, signal);
      allocated = true;
      const request: AgentRunRequest = {
        executionId: execution.id,
        work,
        session,
        environment: prepared.environment,
        workspace: prepared.workspace,
        context: "",
        instructions: session.instructionsSnapshot ?? "",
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
      request.context = this.policies.context.build(
        this.repository.listInputs(work.id),
        this.repository.listExecutions(work.id),
        execution.inputWatermark,
        this.config.contextMaxChars,
        continuity === "resume",
        session.consumedThrough,
      );
      if (
        !this.repository.withExecutionClaim(execution.id, owner, this.clock(), () => {
          const current = this.repository.getExecution(execution.id)!;
          if (
            current.cancelRequested ||
            !openStates.includes(this.repository.getWork(work.id)!.status)
          )
            throw new ExecutionFailure(
              "policy_denied",
              "Execution canceled before runtime invocation",
            );
          current.status = "running";
          current.environmentInstanceId = prepared.environment.id;
          current.continuity = continuity;
          current.decision = `${continuity}; input=${execution.inputWatermark}; context_chars=${request.context.length}`;
          this.repository.saveExecution(current);
        })
      )
        throw new ExecutionFailure(
          "infrastructure",
          "Execution lease lost before runtime invocation",
        );
      signal.throwIfAborted();
      invoked = true;
      let result: AgentRunResult;
      try {
        result =
          continuity === "resume"
            ? await this.bounded(runtime.resume(request, signal, activity), signal)
            : await this.bounded(runtime.start(request, signal, activity), signal);
      } catch (error) {
        if (!(error instanceof SessionUnavailable) || continuity !== "resume") throw error;
        request.session = {
          ...session,
          handle: null,
          handleEnvironmentId: null,
        } as ExecutionSession;
        request.context = this.policies.context.build(
          this.repository.listInputs(work.id),
          this.repository.listExecutions(work.id),
          execution.inputWatermark,
          this.config.contextMaxChars,
          false,
          session.consumedThrough,
        );
        signal.throwIfAborted();
        if (
          !this.repository.withExecutionClaim(execution.id, owner, this.clock(), () => {
            const current = this.repository.getExecution(execution.id)!;
            if (
              current.cancelRequested ||
              !openStates.includes(this.repository.getWork(work.id)!.status)
            )
              throw new ExecutionFailure("policy_denied", "Execution canceled before rehydration");
            current.continuity = "rehydrate";
            current.decision = `Native handle rejected; rehydrate inputs through ${execution.inputWatermark}`;
            this.repository.saveExecution(current);
          })
        )
          throw new ExecutionFailure("runtime", "Execution lease lost before rehydration");
        result = await this.bounded(runtime.start(request, signal, activity), signal);
      }
      signal.throwIfAborted();
      await this.bounded(progressTail, signal);
      await this.resources.release(execution.id, AbortSignal.timeout(120000));
      allocated = false;
      this.repository.withExecutionClaim(execution.id, owner, this.clock(), () => {
        const current = this.repository.getExecution(execution.id)!;
        const freshWork = this.repository.getWork(work.id)!;
        session = this.repository.getExecutionSession(work.id);
        if (current.cancelRequested || !openStates.includes(freshWork.status)) {
          allocated = true;
          current.status = "canceled";
          session.status = "interrupted";
          session.handle = null;
          session.handleEnvironmentId = null;
        } else {
          current.status = "succeeded";
          current.output = result.output;
          current.usage = {
            inputTokens: result.usage?.inputTokens ?? 0,
            outputTokens: result.usage?.outputTokens ?? 0,
            costUsd: result.usage?.costUsd,
            durationMs: Math.max(0, this.clock() - runStartedAt),
          };
          session.status = "idle";
          session.consumedThrough = current.inputWatermark;
          session.handle = result.handle;
          session.handleEnvironmentId = prepared.environment.id;
          freshWork.status = "waiting";
          this.enqueuePostExecution(
            freshWork,
            current,
            this.resources.workspace(work.id) ?? prepared.workspace,
          );
        }
        current.finishedAt = new Date(this.clock()).toISOString();
        current.lease = null;
        this.repository.saveExecution(current);
        this.repository.saveExecutionSession(session);
        this.repository.saveWorkState(freshWork);
      });
    } catch (error) {
      // Before retrying or accepting a stale completion, stop any possibly live command.
      await this.bounded(progressTail, signal).catch(() => {});
      try {
        await this.resources.abortAllocation(execution.id, AbortSignal.timeout(120000));
        allocated = false;
      } catch {
        cleanupFailed = true;
        this.lastError = "Execution compute cleanup requires reconciliation";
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
                !invoked && ["infrastructure", "conflict"].includes(error.code),
              )
            : new ExecutionFailure(
                invoked ? "runtime" : "infrastructure",
                "Execution failed; review required",
                !invoked,
              );
      this.repository.withExecutionClaim(execution.id, owner, this.clock(), () => {
        const current = this.repository.getExecution(execution.id)!;
        const work = this.repository.getWork(current.workId)!;
        const session = this.repository.getExecutionSession(work.id);
        const stopped = current.cancelRequested || !openStates.includes(work.status);
        current.status = stopped ? "canceled" : timeout.aborted ? "timed_out" : "failed";
        current.error = stopped ? "Execution canceled" : failure.message;
        current.failureClass = failure.failureClass;
        current.finishedAt = new Date(this.clock()).toISOString();
        current.lease = null;
        session.status = "interrupted";
        session.handle = null;
        session.handleEnvironmentId = null;
        this.repository.saveExecution(current);
        this.repository.saveExecutionSession(session);
        if (!stopped) {
          const delay =
            !recovering &&
            (!invoked || failure.safeToRetry) &&
            !cleanupFailed &&
            (!signal.aborted || this.shutdown.signal.aborted)
              ? this.policies.retry.delay(failure, current.attempt, this.config)
              : null;
          work.status =
            delay !== null
              ? "waiting"
              : invoked || recovering || cleanupFailed
                ? "needs_attention"
                : "failed";
          this.repository.saveWorkState(work);
          if (delay !== null)
            this.repository.insertExecution(
              this.queued(
                work.id,
                session.id,
                current.inputWatermark,
                current.attempt + 1,
                this.clock() + delay,
              ),
            );
          else {
            this.enqueuePostExecution(work, current, this.resources.workspace(work.id));
            this.repository.saveExecution(current);
            this.repository.saveWorkState(work);
          }
        }
      });
    } finally {
      clearInterval(heartbeat);
      signal.removeEventListener("abort", abortRuntime);
      if (allocated)
        await this.resources
          .abortAllocation(execution.id, AbortSignal.timeout(120000))
          .catch(() => {
            this.lastError = "Stale execution cleanup requires reconciliation";
          });
      const work = this.repository.getWork(execution.workId);
      if (work && ["completed", "canceled"].includes(work.status))
        await this.resources.finalizeWork(work.id, AbortSignal.timeout(120000)).catch(() => {
          this.lastError = "Workspace finalization requires retry";
        });
    }
  }

  private enqueuePostExecution(
    work: Work,
    execution: ScheduledExecution,
    workspace: WorkspaceInstance | null,
  ): void {
    try {
      for (const action of this.policies.postExecution.plan(
        work,
        execution,
        workspace,
        this.newId,
      )) {
        if (
          this.repository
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
          this.policies.approval.authorize(action, work, this.config, workspace);
          if (!this.publishers.get(action.integrationId)?.supports(action.kind))
            throw new ExecutionFailure(
              "unsupported_capability",
              "No compatible outbound publisher registered",
            );
        } catch {
          record.status = "failed";
          record.error = "External action denied or unsupported; explicit review required";
          work.status = "needs_attention";
        }
        this.repository.saveOutbox(record);
      }
    } catch {
      work.status = "needs_attention";
      execution.decision = `${execution.decision}; post-execution policy requires review`;
    }
  }

  private recoverOutbox(): void {
    this.repository.transaction(() => {
      for (const record of this.repository.listOutbox()) {
        if (
          record.status !== "sending" ||
          !record.lease ||
          Date.parse(record.lease.expiresAt) > this.clock()
        )
          continue;
        const safe =
          this.publishers.get(record.action.integrationId)?.deliveryGuarantee === "idempotent";
        record.status = safe ? "pending" : "needs_attention";
        record.lease = null;
        record.error = safe
          ? "Interrupted idempotent delivery; retry pending"
          : "Delivery outcome uncertain; automatic resend denied";
        this.repository.saveOutbox(record);
      }
    });
  }
  private async finalizeClosedWork(workId: string): Promise<void> {
    try {
      await this.resources.finalizeWork(
        workId,
        AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120000)]),
      );
      this.repository.transaction(() => {
        if (["completed", "canceled"].includes(this.repository.getWork(workId)!.status)) {
          const session = this.repository.getExecutionSession(workId);
          session.status = "closed";
          session.handle = null;
          session.handleEnvironmentId = null;
          this.repository.saveExecutionSession(session);
        }
      });
    } finally {
      this.finalizing.delete(workId);
    }
  }
  private async deliver(
    record: OutboxRecord,
    owner: string,
    callerSignal?: AbortSignal,
  ): Promise<void> {
    const controller = new AbortController();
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
            !this.repository.renewOutbox(
              record.action.id,
              owner,
              this.clock(),
              this.clock() + this.config.leaseMs,
            )
          )
            controller.abort();
        } catch {
          controller.abort();
        }
      },
      Math.max(100, Math.floor(this.config.leaseMs / 3)),
    );
    const publisher = this.publishers.get(record.action.integrationId);
    try {
      const work = this.repository.getWork(record.action.workId)!;
      this.policies.approval.authorize(
        record.action,
        work,
        this.config,
        this.resources.workspace(work.id),
      );
      if (!publisher?.supports(record.action.kind))
        throw new ExecutionFailure("unsupported_capability", "Outbound action unsupported");
      const receipt = await this.bounded(publisher.publish(record.action, signal), signal);
      this.repository.withOutboxClaim(record.action.id, owner, this.clock(), () => {
        record.status = "succeeded";
        record.receipt = receipt ?? undefined;
        record.lease = null;
        record.error = null;
        this.repository.saveOutbox(record);
      });
    } catch (error) {
      this.repository.withOutboxClaim(record.action.id, owner, this.clock(), () => {
        const retryable =
          publisher?.deliveryGuarantee === "idempotent" &&
          record.attempt < this.config.maxAttempts &&
          !(
            error instanceof ExecutionFailure &&
            ["policy_denied", "unsupported_capability"].includes(error.failureClass)
          );
        record.status = retryable
          ? "pending"
          : publisher?.deliveryGuarantee === "guarded"
            ? "needs_attention"
            : "failed";
        record.availableAt =
          this.clock() + Math.min(60000, this.config.retryBaseMs * 2 ** record.attempt);
        record.lease = null;
        record.error = "Outbound action delivery failed; inspect delivery state";
        this.repository.saveOutbox(record);
      });
    } finally {
      clearInterval(heartbeat);
    }
  }

  private launch(job: Promise<void>): void {
    this.jobs.add(job);
    void job
      .catch(() => {
        this.lastError = "Execution persistence failed; lease recovery required";
      })
      .finally(() => this.jobs.delete(job));
  }
  private bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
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
  /** Stops claiming new executions; running jobs and outbox deliveries continue. */
  setDraining(value: boolean): void {
    this.draining = value;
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
