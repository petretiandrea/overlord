import type { ExecutionTimings } from "../domain/execution-policy.js";
import type { TraceSpan } from "../domain/trace.js";
import { isClosedWork, isOpenWork } from "../domain/works.js";
import type { BuiltContext } from "../domain/context-window.js";
import {
  ExecutionFailure,
  defaultExecutionConfig,
  type ExecutionSession,
  type ScheduledExecution,
} from "../domain/execution-policy.js";
import {
  CapacityUnavailable,
  EnvironmentError,
  InvalidEnvironmentDefinition,
} from "../domain/environment-policy.js";
import { SessionUnavailable, budgetExceeded } from "../domain/execution-policy.js";
import type { Work } from "../domain/orchestration.js";
import { buildPublishPrompt, type TaskWorktree } from "../domain/task-prompt.js";
import { planFinished } from "../domain/tasks.js";
import type { RuntimeActivity } from "../domain/execution.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type { AgentRuntime, AgentRunRequest, AgentRunResult } from "./execution-ports.js";
import { OutboxDelivery, bounded } from "./outbox.js";

import type { SchedulerContext } from "./scheduler-part.js";
import { SchedulerPart } from "./scheduler-part.js";
import type { AgentInstructions, SchedulerPolicies } from "./scheduler-ports.js";
import { LoginGate } from "./scheduler-logins.js";
import { TaskCoordinator } from "./scheduler-tasks.js";
/** Appended to an execution's decision when its prompt does not carry the whole history. */
const historyNote = ({ omitted }: BuiltContext) => (omitted ? `; history: ${omitted}` : "");

/** When the execution first could start: created, retried, or first left waiting for room. */
const queuedSince = (execution: ScheduledExecution) =>
  execution.queuedSince ?? Math.max(Date.parse(execution.createdAt) || 0, execution.availableAt);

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
  /** The open Agent phase, and what the runtime has reported inside it. */
  agentSpan?: TraceSpan;
  setupSpan?: TraceSpan;
  toolSpans: Map<string, TraceSpan>;
  untracedTools: number;
}

/** Tool calls kept in one execution's trace; the rest are only counted. */
const MAX_TOOL_SPANS = 500;

export interface ExecutionRunnerOptions {
  runtimes: ReadonlyMap<string, AgentRuntime>;
  instructions: AgentInstructions;
  policies: SchedulerPolicies;
  outboxDelivery: OutboxDelivery;
  logins: LoginGate;
  taskRuns: TaskCoordinator;
}

/** Carries one claimed execution from preparation to its recorded outcome. */
export class ExecutionRunner extends SchedulerPart {
  private readonly runtimes: ReadonlyMap<string, AgentRuntime>;
  private readonly instructions: AgentInstructions;
  private readonly policies: SchedulerPolicies;
  private readonly outboxDelivery: OutboxDelivery;
  private readonly logins: LoginGate;
  private readonly taskRuns: TaskCoordinator;
  constructor(context: SchedulerContext, options: ExecutionRunnerOptions) {
    super(context);
    this.runtimes = options.runtimes;
    this.instructions = options.instructions;
    this.policies = options.policies;
    this.outboxDelivery = options.outboxDelivery;
    this.logins = options.logins;
    this.taskRuns = options.taskRuns;
  }

  /** The session an execution runs in: its Task's, or the Work's own when it has no Task. */
  private sessionOf(execution: ScheduledExecution): ExecutionSession {
    return this.stores.sessions.getTaskSession(execution.workId, execution.taskId);
  }

  private saveSessionOf(session: ExecutionSession, execution: ScheduledExecution): void {
    this.stores.sessions.saveTaskSession(session, execution.taskId);
  }

  /**
   * Any execution gets the Work's input history. A Task gets it inside its own prompt: the inputs only, whole even
   * on a resumed session, without the results of other runs.
   */
  private contextOf(
    work: Work,
    execution: ScheduledExecution,
    resuming: boolean,
    consumedThrough: number,
    worktrees: readonly TaskWorktree[] = [],
  ): BuiltContext & { publishes?: boolean } {
    const plans = this.tasks?.plans;
    if (execution.taskId && this.tasks && plans) {
      const plan = plans.getPlan(work.id);
      const task = plan.tasks.find((candidate) => candidate.id === execution.taskId);
      if (task) {
        const request = this.policies.context.build(
          this.stores.works.listInputs(work.id),
          [],
          execution.inputWatermark,
          this.config.contextMaxChars,
          false,
          0,
        );
        return {
          text: this.tasks.context(work, task, plan, worktrees, request.text),
          omitted: request.omitted,
        };
      }
    }
    // The plan is read again: it may have grown since it finished, and then there is nothing to publish yet.
    const owed = !execution.taskId && this.sessionOf(execution).publishPending;
    const plan = owed ? plans?.getPlan(work.id) : undefined;
    const publish = plan && planFinished(plan) ? buildPublishPrompt(plan) + "\n\n" : "";
    const history = this.policies.context.build(
      this.stores.works.listInputs(work.id),
      this.stores.executions.listExecutions(work.id),
      execution.inputWatermark,
      this.config.contextMaxChars - publish.length,
      resuming,
      consumedThrough,
    );
    // First, so that no untrusted text comes before it.
    return publish ? { ...history, text: publish + history.text, publishes: true } : history;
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
      toolSpans: new Map(),
      untracedTools: 0,
    };
  }

  /** Steps one after the other inside a phase: each ends where the next begins. */
  private stagesOf(phase: TraceSpan) {
    const spans: TraceSpan[] = [];
    const close = () => {
      const last = spans.at(-1);
      if (last?.status === "running") this.trace.end(last);
    };
    return {
      next: (name: string) => {
        close();
        const { workId, executionId, id: parentId } = phase;
        spans.push(this.trace.start({ workId, executionId, parentId, kind: "step", name }));
      },
      /** `failed` names a step that returned a failure instead of throwing one. */
      done: (failed = "") => {
        close();
        for (const span of spans) if (span.name === failed) this.trace.end(span, "failed");
      },
    };
  }

  /** Turns what the runtime reports into steps under the Agent phase. */
  private traceActivity(
    execution: ScheduledExecution,
    run: ExecutionRun,
    event: Exclude<RuntimeActivity, { kind: "message" }>,
  ): void {
    const agent = run.agentSpan;
    if (!agent) return;
    const step = { workId: execution.workId, executionId: execution.id, parentId: agent.id };
    if (event.kind === "setup") {
      if (event.status === "running")
        run.setupSpan = this.trace.start({ ...step, kind: "step", name: "Runtime setup" });
      else if (run.setupSpan) this.trace.end(run.setupSpan);
      return;
    }
    let span = run.toolSpans.get(event.id);
    if (!span) {
      if (run.toolSpans.size >= MAX_TOOL_SPANS) {
        // A call past the cap is counted once, when it starts.
        if (event.status === "running")
          this.trace.note(agent, `${++run.untracedTools} more tool calls not recorded`);
        return;
      }
      // Some tools only report that they finished.
      span = this.trace.start({
        ...step,
        kind: "tool",
        name: event.tool ?? event.label,
        detail: event.detail,
      });
      run.toolSpans.set(event.id, span);
    }
    if (event.status === "completed" && span.status === "running")
      this.trace.end(span, event.failed ? "failed" : "ok");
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
          if (event.kind !== "message") this.traceActivity(execution, run, event);
          if (event.kind === "setup") return;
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
            await this.outboxDelivery.perform(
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
        if (current.publishes) session.publishPending = false;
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
        current.queuedSince = queuedSince(execution);
        current.availableAt = this.clock() + roomDelay;
        this.stores.executions.saveExecution(current);
        this.stores.works.saveWorkState(this.moved(work, "waiting"));
        // Its steps go with it: the wait shows as one stretch of queue when it does run.
        this.trace.discard(current.id);
        return;
      }
      current.status = run.stopped ? "canceled" : timeout.aborted ? "timed_out" : "failed";
      current.error = run.stopped ? "Execution canceled" : failure.message;
      current.failureClass = failure.failureClass;
      current.failureReason =
        !run.stopped && error instanceof InvalidEnvironmentDefinition
          ? "environment_definition"
          : undefined;
      current.finishedAt = new Date(this.clock()).toISOString();
      // A recovery reached no phase of its own and must not erase the ones already saved.
      current.timings = { ...current.timings, ...run.timings };
      current.lease = null;
      this.trace.endOpen(current.id, run.stopped ? "canceled" : "failed");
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

  async execute(execution: ScheduledExecution, owner: string, recovering: boolean): Promise<void> {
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
    const phase = (name: string, startedAt?: number) =>
      this.trace.start({
        workId: execution.workId,
        executionId: execution.id,
        kind: "phase",
        name,
        startedAt,
      });
    // A recovery is not another attempt: what the lost run recorded is left as it was.
    if (!recovering) {
      const since = queuedSince(execution);
      run.timings.queuedMs = Math.max(0, attemptStartedAt - since);
      this.trace.end(phase("Queued", Math.min(since, attemptStartedAt)));
    }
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
        const loading = phase("Instructions");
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
        this.trace.end(loading);
      }
      const allocationStartedAt = this.clock();
      const allocating = phase("Environment");
      const stages = this.stagesOf(allocating);
      const prepared = await this.resources.allocate(
        work.id,
        execution.id,
        signal,
        execution.taskId,
        stages.next,
      );
      run.allocated = true;
      run.timings.environmentMs = this.clock() - allocationStartedAt;
      stages.done();
      this.trace.end(allocating);
      const preparing = phase("Preparation");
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
          current.publishes = context.publishes;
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
      this.trace.end(preparing);
      run.invoked = true;
      const agentStartedAt = this.clock();
      const working = phase("Agent");
      run.agentSpan = working;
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
      // A tool the runtime never reported back on did not finish.
      for (const span of run.toolSpans.values())
        if (span.status === "running") this.trace.end(span, "canceled");
      this.trace.end(working);
      run.agentSpan = undefined;
      const finishStartedAt = this.clock();
      const finishing = phase("Finish");
      signal.throwIfAborted();
      await this.bounded(run.progressTail, signal);
      const finishStages = this.stagesOf(finishing);
      // The Task's environment still mounts the Work's workspace: merge its branch before releasing it.
      if (execution.taskId) finishStages.next("Merge Task branch");
      const integrated = execution.taskId
        ? await this.taskRuns.integrate(execution, signal)
        : undefined;
      finishStages.next("Release environment");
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
      finishStages.done(
        integrated === "conflict" || integrated === "failed" ? "Merge Task branch" : "",
      );
      this.trace.end(finishing);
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
      if (run.settle) this.taskRuns.settleTask(execution, run.settle, integrated);
      else if (run.stopped) this.taskRuns.releaseTask(execution);
    } catch (error) {
      await this.recordFailure({ execution, owner, error, recovering, timeout, signal, run });
      if (run.settle) this.taskRuns.settleTask(execution, run.settle);
      else if (run.stopped) this.taskRuns.releaseTask(execution);
    } finally {
      clearInterval(heartbeat);
      // The runtime has already written the refreshed login back; only now can another run start.
      this.logins.leaseFor(execution)?.release(execution.id);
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

  private bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return bounded(operation, signal);
  }
}
