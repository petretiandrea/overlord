import { createHash } from "node:crypto";
import {
  TaskGitIntegration,
  type CheckoutOperations,
  type TaskExecution,
  type TaskPlanStore,
} from "@overlord/core/application";
import {
  buildTaskPrompt,
  decideStep,
  effectiveProfile,
  type ApprovalEvent,
  type AutonomyMode,
  type Profile,
  type Requirement,
  type Work,
  type WorkBudget,
  type WorkspaceInstance,
} from "@overlord/core/domain";

/** The key a Task has in git: 16 hex characters of its id, so the branch and directory names are always safe. */
export const taskKey = (taskId: string) =>
  createHash("sha256").update(taskId).digest("hex").slice(0, 16);

/**
 * What the scheduler needs to run the Tasks of a plan: the prompt of a Task, its worktrees and its integration
 * into the Work's branch (ADR 0020, 0022). The rules and notes travel as the instructions, not in the prompt.
 */
export function createTaskExecution(options: {
  plans: TaskPlanStore;
  requirements: (workId: string) => readonly Requirement[];
  /** What was asked of the Work, one line. */
  goal: (workId: string) => string;
  workspace: (workId: string) => WorkspaceInstance | null;
  checkouts: CheckoutOperations;
  /** How the `plan` step is run for this Work (ADR 0016). */
  planMode: (work: Work) => AutonomyMode;
  /** The decision recorded for this exact plan revision, if any. */
  planDecision: (workId: string, revision: number) => ApprovalEvent | undefined;
  /**
   * How the `requirements` step is run (ADR 0016). With `approve`, a Work that has requirements does not start its
   * plan until the owner approved them; absent means the requirements gate nothing.
   */
  requirementsMode?: (work: Work) => AutonomyMode;
  /** The decision recorded for exactly this set of requirements (`requirementsRevision`), if any. */
  requirementsDecision?: (workId: string, revision: number) => ApprovalEvent | undefined;
  /** How the `feedback` step is run (ADR 0021), and the decision on one round of one signal Task. */
  feedbackMode?: (work: Work) => AutonomyMode;
  feedbackDecision?: (
    workId: string,
    taskId: string,
    revision: number,
  ) => ApprovalEvent | undefined;
  /** Tasks of this Work that may run at once; absent means the execution config's limit. */
  parallelism?: (work: Work) => number | undefined;
  /** The budget of the Work's Profile; absent means the execution config's budget. */
  budget?: (work: Work) => WorkBudget | undefined;
  /** The agent a Task runs with; absent means the Work's agent. */
  agent?: TaskExecution["agent"];
}): TaskExecution {
  const git = new TaskGitIntegration(options.workspace, options.checkouts, taskKey);
  return {
    plans: options.plans,
    // Silence is never consent: a plan that needs approval waits for a decision on its current revision, so any
    // edit of the plan asks again.
    mayStart: (work, plan) =>
      requirementsSettled(options, work) &&
      decideStep(options.planMode(work), options.planDecision(work.id, plan.revision)).action ===
        "proceed",
    feedbackGate: (work, task) => {
      if (!task.signal) return "wait";
      const action = decideStep(
        options.feedbackMode?.(work) ?? "auto",
        options.feedbackDecision?.(work.id, task.id, task.signal.revision),
      ).action;
      return action === "proceed" ? "start" : action === "wait" ? "wait" : "skip";
    },
    maxParallel: options.parallelism,
    budget: options.budget,
    agent: options.agent,
    context: (work, task, plan, worktrees) =>
      buildTaskPrompt({
        rules: "",
        task,
        plan,
        requirements: options.requirements(work.id),
        notes: [],
        goal: options.goal(work.id),
        approvalNote: task.signal ? undefined : options.planDecision(work.id, plan.revision)?.note,
        worktrees,
      }),
    // A signal Task works on the Work's branch itself, to push it: no worktree and nothing to merge.
    prepare: async (work, task, executionId, signal) =>
      task.signal ? [] : git.prepare(work, task, executionId, signal),
    integrate: async (work, task, executionId, signal) =>
      task.signal ? { outcome: "merged" } : git.integrate(work, task, executionId, signal),
  };
}

/**
 * The policies of the Profile a Work started under, read at their latest version so the owner can change a step's
 * mode or the parallelism of a running Work (ADR 0017). A Work whose Profile is not stored (a manual start under
 * the plain Profile) gets the defaults. Name a repository to apply its override (`publish`, `pr`).
 */
export function liveProfilePolicies(
  profiles: { getProfile(id: string): Profile | undefined },
  work: Work,
  repository?: string,
) {
  const profile = profiles.getProfile(work.route.profileId);
  return profile ? effectiveProfile(profile, repository) : undefined;
}

/** False while the requirements of the Work wait for the owner (or were rejected); true when none, or decided, or skipped. */
export function requirementsSettled(
  options: Pick<
    Parameters<typeof createTaskExecution>[0],
    "requirements" | "requirementsMode" | "requirementsDecision"
  >,
  work: Work,
): boolean {
  if (!options.requirementsMode) return true;
  const requirements = options.requirements(work.id);
  if (requirements.length === 0) return true;
  const action = decideStep(
    options.requirementsMode(work),
    options.requirementsDecision?.(work.id, requirementsRevision(requirements)),
  ).action;
  return action === "proceed" || action === "skip";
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
