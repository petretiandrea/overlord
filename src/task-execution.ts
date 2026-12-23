import { createHash } from "node:crypto";
import {
  TaskGitIntegration,
  type CheckoutOperations,
  type TaskExecution,
  type TaskPlanStore,
} from "@overlord/core/application";
import { buildTaskPrompt, type Requirement, type WorkspaceInstance } from "@overlord/core/domain";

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
}): TaskExecution {
  const git = new TaskGitIntegration(options.workspace, options.checkouts, taskKey);
  return {
    plans: options.plans,
    context: (work, task, plan, worktrees) =>
      buildTaskPrompt({
        rules: "",
        task,
        plan,
        requirements: options.requirements(work.id),
        notes: [],
        goal: options.goal(work.id),
        worktrees,
      }),
    prepare: (work, task, executionId, signal) => git.prepare(work, task, executionId, signal),
    integrate: (work, task, executionId, signal) => git.integrate(work, task, executionId, signal),
  };
}
