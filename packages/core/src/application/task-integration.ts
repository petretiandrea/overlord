import type { Task, Work } from "../domain/index.js";
import type { WorkspaceInstance } from "../domain/index.js";
import type { CheckoutOperations } from "./repositories.js";
import type { TaskIntegrationResult } from "./scheduler.js";

/**
 * Brings a finished Task into the Work's branch in every ready checkout of the Work (ADR 0018, 0022). The git runs
 * inside the Task's own environment, never on the controller. The first checkout that cannot be merged stops the
 * integration and is reported; checkouts already merged stay merged.
 */
export class TaskGitIntegration {
  constructor(
    private readonly workspace: (workId: string) => WorkspaceInstance | null,
    private readonly operations: CheckoutOperations,
    private readonly keyOf: (taskId: string) => string,
  ) {}
  async integrate(
    work: Work,
    task: Task,
    executionId: string,
    signal: AbortSignal,
  ): Promise<TaskIntegrationResult> {
    const key = this.keyOf(task.id);
    for (const checkout of this.workspace(work.id)?.repositories ?? []) {
      if (checkout.status !== "ready") continue;
      const result = await this.operations.integrate(executionId, checkout, key, signal);
      if (result.status === "conflict")
        return {
          outcome: "conflict",
          message: `${checkout.fullName}: ${
            result.reason ??
            (result.paths.length ? "conflicts in " + result.paths.join(", ") : "cannot be merged")
          }`,
        };
    }
    return { outcome: "merged" };
  }
}
