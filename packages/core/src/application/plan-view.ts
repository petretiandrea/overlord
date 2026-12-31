import { createHash } from "node:crypto";
import {
  awaitingSteps as stepsOf,
  boardStage,
  decideStep,
  taskProgress,
  type ApprovalEvent,
  type AutonomyMode,
  type AwaitingStep,
  type BoardEntry,
  type PlanView,
  type Requirement,
  type Task,
  type TaskPlan,
  type Work,
} from "../domain/index.js";

/**
 * Where the read side of a Work's plan comes from: the Tasks, the requirements they serve, and how each step of the
 * Work's Team is run and was decided (ADR 0016). Steps without a mode are not asked.
 */
export interface PlanViewSources {
  plan: (workId: string) => TaskPlan;
  requirements: (workId: string) => readonly Requirement[];
  planMode: (work: Work) => AutonomyMode;
  planDecision: (workId: string, revision: number) => ApprovalEvent | undefined;
  requirementsMode?: (work: Work) => AutonomyMode;
  requirementsDecision?: (workId: string, revision: number) => ApprovalEvent | undefined;
  /** Reacting to a pull request signal is decided per Task and round. */
  feedbackMode?: (work: Work) => AutonomyMode;
  feedbackDecision?: (
    workId: string,
    taskId: string,
    revision: number,
  ) => ApprovalEvent | undefined;
  /** Publishing (push, PR, GitHub credentials) is decided once per Work. */
  publishMode?: (work: Work) => AutonomyMode;
  publishDecision?: (workId: string) => ApprovalEvent | undefined;
}

/**
 * What the owner approves when approving requirements: a number that changes when a requirement is added, removed or
 * reworded (not when one is only marked done), so an edited set asks again, like an edited plan does.
 */
export function requirementsRevision(
  requirements: readonly Pick<Requirement, "id" | "text">[],
): number {
  const text = requirements
    .map((requirement) => requirement.id + "\u0000" + requirement.text)
    .sort()
    .join("\u0001");
  return parseInt(createHash("sha256").update(text).digest("hex").slice(0, 8), 16);
}

/** False while the requirements of the Work wait for the owner (or were rejected); true when none, or decided, or skipped. */
export function requirementsSettled(
  sources: Pick<PlanViewSources, "requirements" | "requirementsMode" | "requirementsDecision">,
  work: Work,
): boolean {
  if (!sources.requirementsMode) return true;
  const requirements = sources.requirements(work.id);
  if (requirements.length === 0) return true;
  const action = decideStep(
    sources.requirementsMode(work),
    sources.requirementsDecision?.(work.id, requirementsRevision(requirements)),
  ).action;
  return action === "proceed" || action === "skip";
}

/** What the owner is asked about a Work right now: its plan, its requirements and which of them wait. */
export function describePlan(sources: PlanViewSources, work: Work): PlanView {
  const plan = sources.plan(work.id);
  const mode = sources.planMode(work);
  const decision = sources.planDecision(work.id, plan.revision);
  const requirements = sources.requirements(work.id);
  const revision = requirementsRevision(requirements);
  const requirementsDecision = sources.requirementsDecision?.(work.id, revision);
  const publishDecision = sources.publishDecision?.(work.id);
  const awaitingFeedback = plan.tasks.flatMap((task) =>
    task.signal &&
    (task.status === "pending" || task.status === "ready") &&
    sources.feedbackMode &&
    decideStep(
      sources.feedbackMode(work),
      sources.feedbackDecision?.(work.id, task.id, task.signal.revision),
    ).action === "wait"
      ? [{ taskId: task.id, title: task.title, revision: task.signal.revision }]
      : [],
  );
  return {
    awaitingFeedback,
    plan,
    requirements,
    requirementsRevision: revision,
    requirementsDecision: requirementsDecision ?? null,
    awaitingRequirements:
      !!sources.requirementsMode &&
      requirements.length > 0 &&
      decideStep(sources.requirementsMode(work), requirementsDecision).action === "wait",
    mode,
    decision: decision ?? null,
    // The scheduler's own condition (`TaskExecution.mayStart`).
    mayStart: requirementsSettled(sources, work) && decideStep(mode, decision).action === "proceed",
    publishDecision: publishDecision ?? null,
    awaitingPublish:
      !!sources.publishMode &&
      decideStep(sources.publishMode(work), publishDecision).action === "wait",
    // Signal Tasks are gated by `feedback`, not by the plan.
    awaitingDecision:
      plan.tasks.some((task) => !task.signal) && decideStep(mode, decision).action === "wait",
  };
}

/** The steps that wait for a decision, requirements first. */
export function awaitingSteps(sources: PlanViewSources, work: Work): AwaitingStep[] {
  return stepsOf(describePlan(sources, work));
}

/** One Work as the Board shows it: its column, what waits for the owner and how far its Tasks got. */
export function boardEntry(sources: PlanViewSources, work: Work): BoardEntry {
  const view = describePlan(sources, work);
  return {
    workId: work.id,
    stage: boardStage(work, view),
    awaiting: stepsOf(view).map((entry) => entry.step),
    progress: taskProgress(view.plan.tasks),
    pullRequests: work.pullRequests ?? [],
  };
}

export type PlanStatus = "pending" | "inProgress" | "completed" | "canceled";

/** How a Task is shown in a tracker's plan. A failed Task waits for a retry, so it is not shown as running. */
export function planStatus(task: Pick<Task, "status">): PlanStatus {
  if (task.status === "running") return "inProgress";
  if (task.status === "done") return "completed";
  if (task.status === "skipped" || task.status === "failed" || task.status === "conflict")
    return "canceled";
  return "pending";
}

/** The plan as a tracker shows it: one line per Task, in plan order. */
export function planSteps(plan: TaskPlan): { content: string; status: PlanStatus }[] {
  return plan.tasks.map((task) => ({
    content:
      task.status === "failed"
        ? `${task.title} (failed, waiting for a retry)`
        : task.status === "conflict"
          ? `${task.title} (conflict, waiting for a decision)`
          : task.title,
    status: planStatus(task),
  }));
}
