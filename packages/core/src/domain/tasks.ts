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
  /** Short summary of what the Task produced, written by the agent; it feeds dependents (ADR 0020). */
  outcome?: string;
  kind: "plan" | "correction";
  attempts: number;
  /**
   * Set while the Task answers a pull request signal (ADR 0021): it works on the Work's own branch and pushes it,
   * and the `feedback` step gates it instead of the `plan` step. Only signals set it, never a plan edit.
   */
  signal?: TaskSignal;
  /** Correction rounds feedback asked of this Task, counted against the Profile's cap. */
  corrections?: number;
  /** `owner/name:path` of the files this Task's commits changed, recorded when it is integrated. */
  files?: string[];
  /** For example "maybe_stale" when a linked requirement changed. */
  flags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TaskSignal {
  /** `pr:owner/name#number`. */
  pullRequest: string;
  /** When the first signal of this round arrived: the Task waits out the coalescing window from here. */
  since: string;
  /** Grows with every signal added, so an approval covers only what was there when it was given. */
  revision: number;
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
      outcome?: string;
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

/** A running signal Task keeps its mark: it is already working on the Work's branch. */
function dropSignal(task: Task): void {
  if (task.status !== "running") delete task.signal;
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
 * Every planned Task is over, so their merged commits are due for publication. Signal Tasks do not count: they push
 * the pull request's branch themselves.
 */
export function planFinished(plan: TaskPlan): boolean {
  const planned = plan.tasks.filter((task) => !task.signal);
  return planned.length > 0 && planned.every((task) => SATISFIED.has(task.status));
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
      if (operation.outcome !== undefined) task.outcome = operation.outcome;
      if (operation.status !== undefined) task.status = operation.status;
      // A rewritten Task is the agent's plan again, not the signal the owner trusts: `plan` gates it.
      if (operation.title !== undefined || operation.notes !== undefined) dropSignal(task);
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
      dropSignal(task);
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
    // `ready` releases a Task whose execution was stopped before it finished, so reopening the Work runs it again.
    running: ["done", "failed", "conflict", "ready"],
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

const OPERATION_KEYS: Record<PlanOperation["op"], readonly string[]> = {
  add_task: ["op", "id", "title", "dependsOn", "notes", "requirementIds", "agentRef", "kind"],
  update_task: ["op", "id", "title", "notes", "requirementIds", "outcome"],
  remove_task: ["op", "id"],
  set_depends_on: ["op", "id", "dependsOn"],
  set_agent: ["op", "id", "agentRef"],
};

/**
 * Validates untrusted plan operations (from an agent tool call) into typed ones. Strict on shape and sizes;
 * `update_task` cannot set a status here (status moves through the state machine, not the plan edit).
 */
export function parsePlanOperations(input: unknown): PlanOperation[] {
  if (!Array.isArray(input) || !input.length || input.length > 50)
    throw new Error("operations must be a list of 1 to 50 items");
  const text = (value: unknown, max: number, name: string): string => {
    if (typeof value !== "string" || value.length > max) throw new Error(`Invalid ${name}`);
    return value;
  };
  const ids = (value: unknown, name: string): string[] => {
    if (!Array.isArray(value) || value.length > 50) throw new Error(`Invalid ${name}`);
    return value.map((item) => text(item, 80, name));
  };
  const agent = (value: unknown): TaskAgentRef => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid agentRef");
    const { id, version } = value as Record<string, unknown>;
    if (typeof id !== "string" || !id || !Number.isInteger(version))
      throw new Error("Invalid agentRef");
    return { id, version: version as number };
  };
  return input.map((raw): PlanOperation => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid operation");
    const item = raw as Record<string, unknown>;
    const kind = item.op as PlanOperation["op"];
    const allowed = OPERATION_KEYS[kind];
    if (!allowed) throw new Error("Unknown operation");
    if (Object.keys(item).some((key) => !allowed.includes(key)))
      throw new Error(`Unknown field in ${kind}`);
    const id = text(item.id, 80, "id");
    if (!id.trim()) throw new Error("Invalid id");
    switch (kind) {
      case "add_task":
        return {
          op: kind,
          id,
          title: text(item.title, 512, "title"),
          ...(item.dependsOn !== undefined && { dependsOn: ids(item.dependsOn, "dependsOn") }),
          ...(item.notes !== undefined && { notes: text(item.notes, 4000, "notes") }),
          ...(item.requirementIds !== undefined && {
            requirementIds: ids(item.requirementIds, "requirementIds"),
          }),
          ...(item.agentRef !== undefined && { agentRef: agent(item.agentRef) }),
          ...(item.kind !== undefined && {
            kind: item.kind === "correction" ? "correction" : "plan",
          }),
        };
      case "update_task":
        return {
          op: kind,
          id,
          ...(item.title !== undefined && { title: text(item.title, 512, "title") }),
          ...(item.notes !== undefined && { notes: text(item.notes, 4000, "notes") }),
          ...(item.requirementIds !== undefined && {
            requirementIds: ids(item.requirementIds, "requirementIds"),
          }),
          ...(item.outcome !== undefined && { outcome: text(item.outcome, 2000, "outcome") }),
        };
      case "remove_task":
        return { op: kind, id };
      case "set_depends_on":
        return { op: kind, id, dependsOn: ids(item.dependsOn, "dependsOn") };
      default:
        return {
          op: "set_agent",
          id,
          agentRef: item.agentRef === null ? null : agent(item.agentRef),
        };
    }
  });
}

export interface TaskCapacity {
  /** Executions already provisioning or running across all Works. */
  globalRunning: number;
  globalCap: number;
  /** Tasks of this Work already running. */
  workRunning: number;
  maxParallelTasks: number;
  /** Runtimes whose login limits how many executions run at once (ADR 0009), with the slots still free. */
  logins: readonly { runtime: string; free: number; reason: string }[];
  /** The runtime id a Task would use. */
  runtimeOf: (task: Task) => string;
  /** Set when the Work budget is exceeded: nothing starts and the Work needs attention. */
  budgetExceeded?: string | null;
}

export interface TaskStartDecision {
  start: Task[];
  /** Tasks that are ready but wait, with the reason shown to the owner. */
  waiting: { taskId: string; reason: string }[];
  /** Set when the budget stops the Work. */
  needsAttention?: string;
}

/**
 * Which ready Tasks may start now (design v3 section 7). Pure: the scheduler applies the decision.
 * Limits are checked in order for each Task, ready Tasks in plan order; a Task blocked by a limit waits, it
 * does not fail. No more Tasks of a runtime start than its login has free slots.
 */
export function selectTasksToStart(plan: TaskPlan, capacity: TaskCapacity): TaskStartDecision {
  const ready = runnableTasks(plan);
  if (capacity.budgetExceeded)
    return { start: [], waiting: [], needsAttention: capacity.budgetExceeded };
  const start: Task[] = [];
  const waiting: { taskId: string; reason: string }[] = [];
  let globalRunning = capacity.globalRunning;
  let workRunning = capacity.workRunning;
  const free = new Map(capacity.logins.map((login) => [login.runtime, login.free]));
  for (const task of ready) {
    const runtime = capacity.runtimeOf(task);
    const login = capacity.logins.find((entry) => entry.runtime === runtime);
    if (globalRunning >= capacity.globalCap) {
      waiting.push({ taskId: task.id, reason: "global execution cap reached" });
    } else if (workRunning >= capacity.maxParallelTasks) {
      waiting.push({ taskId: task.id, reason: "parallel Task limit of this Work reached" });
    } else if (login && free.get(runtime)! <= 0) {
      waiting.push({ taskId: task.id, reason: login.reason });
    } else {
      start.push(task);
      globalRunning += 1;
      workRunning += 1;
      if (login) free.set(runtime, free.get(runtime)! - 1);
    }
  }
  return { start, waiting };
}
