import {
  awaitingSteps,
  boardStage,
  sha256Hex,
  taskProgress,
  type BoardEntry,
  type PlanView,
  type Requirement,
  type Task,
  type TaskPlan,
  type Work,
} from "../domain/index.js";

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
  return parseInt(sha256Hex(text).slice(0, 8), 16);
}

/** One Work as the Board shows it: its column, what waits for the owner and how far its Tasks got. */
export function boardEntry(work: Work, view: PlanView): BoardEntry {
  return {
    workId: work.id,
    stage: boardStage(work, view),
    awaiting: awaitingSteps(view).map((entry) => entry.step),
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
