/**
 * Tasks under a Work and the operations that edit the plan (ADR 0015, design v3 section 6).
 * Pure: no I/O. Persistence and tools sit on top of these functions.
 */

export type TaskStatus =
  "pending" | "ready" | "running" | "done" | "failed" | "conflict" | "skipped";

export interface TaskAgentRef {
  id: string;
  version: number;
}

export interface Task {
  id: string;
  workId: string;
  title: string;
  status: TaskStatus;
  /** Ids of Tasks of the same Work; always acyclic. */
  dependsOn: string[];
  /** Registry agent; absent means the Profile's coordinator. */
  agentRef?: TaskAgentRef;
  /** Free text the agent keeps for itself, outside the graph. */
  notes: string;
  requirementIds: string[];
  kind: "plan" | "correction";
  attempts: number;
  /** For example "maybe_stale" when a linked requirement changed. */
  flags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TaskPlan {
  workId: string;
  revision: number;
  tasks: Task[];
}

export type PlanOperation =
  | {
      op: "add_task";
      id: string;
      title: string;
      dependsOn?: string[];
      notes?: string;
      requirementIds?: string[];
      agentRef?: TaskAgentRef;
      kind?: "plan" | "correction";
    }
  | {
      op: "update_task";
      id: string;
      title?: string;
      notes?: string;
      requirementIds?: string[];
      status?: TaskStatus;
    }
  | { op: "remove_task"; id: string }
  | { op: "set_depends_on"; id: string; dependsOn: string[] }
  | { op: "set_agent"; id: string; agentRef: TaskAgentRef | null };

export type PlanErrorCode =
  | "stale_revision"
  | "unknown_task"
  | "duplicate_task"
  | "unknown_dependency"
  | "dependency_cycle"
  | "task_running"
  | "has_dependents"
  | "invalid_title"
  | "invalid_transition";

export class PlanError extends Error {
  constructor(
    readonly code: PlanErrorCode,
    message: string,
    /** The current plan, so a caller that lost a race can retry from it. */
    readonly plan?: TaskPlan,
  ) {
    super(message);
    this.name = "PlanError";
  }
}

const SATISFIED: ReadonlySet<TaskStatus> = new Set(["done", "skipped"]);

/** `pending` becomes `ready` once every dependency is done or skipped; nothing moves back to `pending`. */
export function recomputeReadiness(tasks: readonly Task[], now: string): Task[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return tasks.map((task) => {
    if (task.status !== "pending") return task;
    const ready = task.dependsOn.every((id) => {
      const dependency = byId.get(id);
      return dependency !== undefined && SATISFIED.has(dependency.status);
    });
    return ready ? { ...task, status: "ready", updatedAt: now } : task;
  });
}

export function hasCycle(tasks: readonly Pick<Task, "id" | "dependsOn">[]): boolean {
  const edges = new Map(tasks.map((task) => [task.id, task.dependsOn]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    const mark = state.get(id);
    if (mark === 2) return false;
    if (mark === 1) return true;
    state.set(id, 1);
    for (const next of edges.get(id) ?? []) if (edges.has(next) && visit(next)) return true;
    state.set(id, 2);
    return false;
  };
  return tasks.some((task) => visit(task.id));
}

/** Tasks that can start now: ready, with no execution already running for them. */
export function runnableTasks(plan: TaskPlan): Task[] {
  return plan.tasks.filter((task) => task.status === "ready");
}

/** A failed or conflicting Task blocks its dependents, so the Work needs attention. */
export function blockedByFailure(plan: TaskPlan): boolean {
  return plan.tasks.some((task) => task.status === "failed" || task.status === "conflict");
}

/**
 * Applies the operations atomically: either all apply and the revision increases by one, or the plan is
 * unchanged and a `PlanError` is thrown. `expectedRevision` is compare-and-set.
 */
export function applyPlanOperations(
  plan: TaskPlan,
  expectedRevision: number,
  operations: readonly PlanOperation[],
  now: string,
): TaskPlan {
  if (plan.revision !== expectedRevision)
    throw new PlanError(
      "stale_revision",
      `Plan is at revision ${plan.revision}, not ${expectedRevision}`,
      plan,
    );
  let tasks = plan.tasks.map((task) => ({ ...task }));
  const find = (id: string): Task => {
    const task = tasks.find((candidate) => candidate.id === id);
    if (!task) throw new PlanError("unknown_task", `Unknown task ${id}`, plan);
    return task;
  };
  const checkDependencies = (ids: readonly string[]) => {
    for (const id of ids)
      if (!tasks.some((task) => task.id === id))
        throw new PlanError("unknown_dependency", `Unknown dependency ${id}`, plan);
  };
  for (const operation of operations) {
    if (operation.op === "add_task") {
      if (!operation.title.trim())
        throw new PlanError("invalid_title", "A task needs a title", plan);
      if (tasks.some((task) => task.id === operation.id))
        throw new PlanError("duplicate_task", `Task ${operation.id} already exists`, plan);
      const dependsOn = [...new Set(operation.dependsOn ?? [])];
      checkDependencies(dependsOn);
      tasks.push({
        id: operation.id,
        workId: plan.workId,
        title: operation.title.trim(),
        status: "pending",
        dependsOn,
        agentRef: operation.agentRef,
        notes: operation.notes ?? "",
        requirementIds: operation.requirementIds ?? [],
        kind: operation.kind ?? "plan",
        attempts: 0,
        flags: [],
        createdAt: now,
        updatedAt: now,
      });
    } else if (operation.op === "update_task") {
      const task = find(operation.id);
      if (operation.title !== undefined) {
        if (!operation.title.trim())
          throw new PlanError("invalid_title", "A task needs a title", plan);
        task.title = operation.title.trim();
      }
      if (operation.notes !== undefined) task.notes = operation.notes;
      if (operation.requirementIds !== undefined) task.requirementIds = operation.requirementIds;
      if (operation.status !== undefined) task.status = operation.status;
      task.updatedAt = now;
    } else if (operation.op === "remove_task") {
      const task = find(operation.id);
      if (task.status === "running")
        throw new PlanError("task_running", `Task ${task.id} is running: cancel it instead`, plan);
      if (tasks.some((other) => other.dependsOn.includes(task.id)))
        throw new PlanError(
          "has_dependents",
          `Other tasks depend on ${task.id}: change them first`,
          plan,
        );
      tasks = tasks.filter((candidate) => candidate.id !== task.id);
    } else if (operation.op === "set_depends_on") {
      const task = find(operation.id);
      const dependsOn = [...new Set(operation.dependsOn)];
      checkDependencies(dependsOn);
      task.dependsOn = dependsOn;
      if (task.status === "ready" && dependsOn.length) task.status = "pending";
      task.updatedAt = now;
    } else {
      const task = find(operation.id);
      if (operation.agentRef === null) delete task.agentRef;
      else task.agentRef = operation.agentRef;
      task.updatedAt = now;
    }
    if (hasCycle(tasks))
      throw new PlanError("dependency_cycle", "Dependencies would form a cycle", plan);
  }
  return {
    workId: plan.workId,
    revision: plan.revision + 1,
    tasks: recomputeReadiness(tasks, now),
  };
}

/** Moves one Task to a new status and unblocks the dependents it satisfies. Not a plan edit: no revision bump. */
export function transitionTask(
  plan: TaskPlan,
  taskId: string,
  to: TaskStatus,
  now: string,
): TaskPlan {
  const allowed: Record<TaskStatus, readonly TaskStatus[]> = {
    pending: ["ready", "skipped"],
    ready: ["running", "skipped"],
    running: ["done", "failed", "conflict"],
    failed: ["ready", "skipped"],
    conflict: ["ready", "skipped"],
    done: [],
    skipped: [],
  };
  const task = plan.tasks.find((candidate) => candidate.id === taskId);
  if (!task) throw new PlanError("unknown_task", `Unknown task ${taskId}`, plan);
  if (!allowed[task.status].includes(to))
    throw new PlanError("invalid_transition", `Cannot move ${task.status} to ${to}`, plan);
  const tasks = plan.tasks.map((candidate) =>
    candidate.id === taskId
      ? {
          ...candidate,
          status: to,
          attempts: to === "running" ? candidate.attempts + 1 : candidate.attempts,
          updatedAt: now,
        }
      : candidate,
  );
  return { ...plan, tasks: recomputeReadiness(tasks, now) };
}
