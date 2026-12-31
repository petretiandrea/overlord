import { transitionWork, type WorkStatus } from "../domain/works.js";
import {
  queuedExecution,
  type ExecutionConfig,
  type ScheduledExecution,
} from "../domain/execution-policy.js";
import { type FailureIds, type FailureLogger } from "./failure-log.js";
import { type WorkBudget } from "../domain/execution-policy.js";
import type { AgentDefinition, Work } from "../domain/orchestration.js";
import type { EnvironmentService } from "./environments.js";
import type { Tracer } from "./trace.js";

import type { SchedulerStores, TaskExecution } from "./scheduler-ports.js";

export const activeStates: ScheduledExecution["status"][] = ["queued", "provisioning", "running"];

/** What the scheduler and its parts share. */
export interface SchedulerContext {
  readonly stores: SchedulerStores;
  readonly resources: EnvironmentService;
  readonly newId: () => string;
  readonly clock: () => number;
  /** The execution settings in force now. */
  readonly configuration: () => ExecutionConfig;
  readonly tasks?: TaskExecution;
  readonly failures: FailureLogger;
  readonly trace: Tracer;
  readonly shutdown: AbortController;
  /** Mutable: every part reports failures into it, and draining stops all of them from starting work. */
  readonly state: {
    lastError: string | null;
    draining: boolean;
    /** When the first tick began and the last one succeeded, and how many failures ticks have had. */
    tickStartedAt: number | null;
    lastTickAt: number | null;
    tickFailures: number;
  };
}

export abstract class SchedulerPart {
  constructor(protected readonly context: SchedulerContext) {}
  protected get stores() {
    return this.context.stores;
  }
  protected get resources() {
    return this.context.resources;
  }
  protected get newId() {
    return this.context.newId;
  }
  protected get clock() {
    return this.context.clock;
  }
  protected get tasks() {
    return this.context.tasks;
  }
  protected get trace() {
    return this.context.trace;
  }
  protected get failures() {
    return this.context.failures;
  }
  protected get shutdown() {
    return this.context.shutdown;
  }
  /** The execution settings in force now. */
  get config(): ExecutionConfig {
    return this.context.configuration();
  }
  protected set lastError(message: string) {
    this.context.state.lastError = message;
  }

  /** Records the cause of a failure of the tick; the status only says that one happened. */
  protected tickFailed(operation: string, ids: FailureIds, error: unknown): void {
    this.lastError = "Scheduler persistence/claim failed; retry required";
    this.context.state.tickFailures++;
    this.context.state.tickFailures++;
    this.failures.failure(operation, ids, error);
  }

  /** Runs one record's share of a tick, so that its failure does not stop the other records. */
  protected isolated(operation: string, ids: FailureIds, run: () => void): void {
    try {
      run();
    } catch (error) {
      this.tickFailed(operation, ids, error);
    }
  }

  /** The agent a Task runs with. With `lenient`, an agent that cannot be resolved falls back to the Work's. */
  protected agentOf(work: Work, taskId: string | undefined, lenient = false): AgentDefinition {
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

  protected budgetOf(work: Work): WorkBudget | undefined {
    return this.tasks?.budget?.(work) ?? this.config.budget;
  }

  protected queued(
    workId: string,
    sessionId: string,
    sequence: number,
    attempt: number,
    availableAt: number,
  ): ScheduledExecution {
    return queuedExecution({
      id: this.newId(),
      workId,
      sessionId,
      attempt,
      inputWatermark: sequence,
      createdAt: new Date(this.clock()).toISOString(),
      availableAt,
    });
  }

  protected moved(work: Work, to: WorkStatus): Work {
    return transitionWork(work, to, new Date(this.clock()).toISOString());
  }

  /** Draining, or execution switched off in the settings: nothing new starts. */
  protected get paused(): boolean {
    return this.context.state.draining || this.config.enabled === false;
  }
}
