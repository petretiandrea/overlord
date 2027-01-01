import {
  type ApprovalPolicy,
  type ContextPolicy,
  type ConcurrencyPolicy,
  type ExecutionConfig,
  type NetworkPolicy,
  type PostExecutionPolicy,
  type RetryPolicy,
  type SessionContinuityPolicy,
} from "../domain/execution-policy.js";
import { AgentLoginLease } from "./login-lease.js";
import { type FailureLogger } from "./failure-log.js";
import { type WorkBudget } from "../domain/execution-policy.js";
import type { AgentDefinition, Work } from "../domain/orchestration.js";
import type { Task, TaskPlan, TaskStatus } from "../domain/tasks.js";
import type { TaskWorktree } from "../domain/task-prompt.js";
import type { AgentRuntime, AgentSkill, ExternalActionPublisher } from "./execution-ports.js";
import type { EnvironmentService } from "./environments.js";
import type {
  ExecutionRepository,
  OutboxRepository,
  TraceRepository,
  SessionRepository,
  UnitOfWork,
  WorkRepository,
} from "./persistence.js";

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
  /** Without it nothing is traced. */
  traces?: TraceRepository;
}
export interface AgentInstructions {
  load(work: Work, signal: AbortSignal): Promise<string>;
  /** Rules of the checked-out repositories. Asked at every run, not snapshotted with the session. */
  rules?(work: Work, signal: AbortSignal): Promise<string>;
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
  /**
   * The prompt of one Task (rules excluded: they travel as the instructions). `request` is the Work's inputs up to
   * the execution's watermark, already windowed to the context limit.
   */
  context(
    work: Work,
    task: Task,
    plan: TaskPlan,
    worktrees: readonly TaskWorktree[],
    request: string,
    previousError?: string,
  ): string;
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
   * Whether a Task created or reopened by a pull request signal may start (the `feedback` step, ADR 0021);
   * absent means it may. `mayStart` does not apply to such a Task.
   */
  feedbackGate?(work: Work, task: Task): "start" | "wait" | "skip";
  /**
   * Gives the Task its own worktrees before its agent starts, inside its environment (ADR 0022); absent means the
   * Task works in the Work's checkouts like any other execution. With `fresh`, what an earlier attempt left is set
   * aside and the worktrees start again from the Work's branch.
   */
  prepare?(
    work: Work,
    task: Task,
    executionId: string,
    signal: AbortSignal,
    fresh?: boolean,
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
  /**
   * Checks the Work's branch after a Task was merged into it, in the same environment and before the next merge.
   * `files` is what the Task changed, as in the merge result. A failure it can have repaired (by adding a Task to
   * the plan) is `ok`; `failed` fails the merged Task, so the Work waits for the owner.
   */
  verify?(
    work: Work,
    task: Task,
    executionId: string,
    files: readonly string[],
    signal: AbortSignal,
  ): Promise<{ status: "ok" } | { status: "failed"; message: string }>;
}
export type TaskIntegrationResult =
  /** `files`: `owner/name:path` of what the Task changed, when known. */
  { outcome: "merged"; files?: string[] } | { outcome: "conflict"; message: string };
/** The slice of the plan store the scheduler needs to start Tasks. */
export interface TaskPlanStore {
  getPlan(workId: string): TaskPlan;
  worksWithRunningTasks(): string[];
  moveTask(workId: string, taskId: string, to: TaskStatus, now: string): TaskPlan;
  recordFiles?(workId: string, taskId: string, files: readonly string[]): void;
}

/** Everything the scheduler is built from. */
export interface SchedulerOptions {
  stores: SchedulerStores;
  resources: EnvironmentService;
  runtimes: ReadonlyMap<string, AgentRuntime>;
  publishers: ReadonlyMap<string, ExternalActionPublisher>;
  instructions: AgentInstructions;
  newId: () => string;
  /** A function is read at each use, so saved changes apply while running; an object is copied once. */
  config?: ExecutionConfig | (() => ExecutionConfig);
  clock?: () => number;
  policies?: SchedulerPolicies;
  loginLeases?: readonly AgentLoginLease[];
  /**
   * How long a stopped runtime may take to clean up (kill its command, read a refreshed login back)
   * before its compute is destroyed anyway. Default 90 s.
   */
  runtimeCleanupMs?: number;
  /** Absent means plans are not run as Tasks. */
  tasks?: TaskExecution;
  failures?: FailureLogger;
}
