import assert from "node:assert/strict";
import test from "node:test";
import { TaskGitIntegration } from "@overlord/core/application";
import type { CheckoutOperations } from "@overlord/core/application";
import type { RepositoryCheckout, Task, Work, WorkspaceInstance } from "@overlord/core/domain";

const checkout = (name: string, status: "ready" | "preparing" = "ready"): RepositoryCheckout => ({
  id: name.repeat(16).slice(0, 16),
  repository: "https://github.com/test/" + name,
  fullName: "test/" + name,
  ref: "main",
  directory: "repos/" + name,
  branch: "overlord/work-abc-" + name,
  status,
});
function integration(
  checkouts: RepositoryCheckout[],
  results: Record<string, Awaited<ReturnType<CheckoutOperations["integrate"]>>>,
  calls: string[] = [],
) {
  const operations = {
    async integrate(executionId: string, entry: RepositoryCheckout, task: string) {
      calls.push([executionId, entry.fullName, task].join("|"));
      return results[entry.fullName] ?? { status: "merged" as const, head: "h" };
    },
  } as unknown as CheckoutOperations;
  return new TaskGitIntegration(
    () => ({ repositories: checkouts }) as WorkspaceInstance,
    operations,
    (taskId) => "key-" + taskId,
  );
}
const work = { id: "w" } as Work;
const task = { id: "t1" } as Task;

test("a Task is merged in every ready checkout with its key and execution", async () => {
  const calls: string[] = [];
  const result = await integration(
    [checkout("a"), checkout("b"), checkout("c", "preparing")],
    {},
    calls,
  ).integrate(work, task, "exec-1", AbortSignal.timeout(1000));
  assert.deepEqual(result, { outcome: "merged" });
  assert.deepEqual(calls, ["exec-1|test/a|key-t1", "exec-1|test/b|key-t1"]);
});

test("the first conflicting checkout stops the integration and names its files", async () => {
  const calls: string[] = [];
  const result = await integration(
    [checkout("a"), checkout("b"), checkout("c")],
    { "test/b": { status: "conflict", paths: ["x.ts", "y.ts"] } },
    calls,
  ).integrate(work, task, "exec-1", AbortSignal.timeout(1000));
  assert.deepEqual(result, { outcome: "conflict", message: "test/b: conflicts in x.ts, y.ts" });
  assert.equal(calls.length, 2);
  const dirty = await integration([checkout("a")], {
    "test/a": { status: "conflict", paths: [], reason: "The Task left uncommitted changes" },
  }).integrate(work, task, "exec-1", AbortSignal.timeout(1000));
  assert.deepEqual(dirty, {
    outcome: "conflict",
    message: "test/a: The Task left uncommitted changes",
  });
});

test("a Work without checkouts has nothing to merge", async () => {
  assert.deepEqual(
    await integration([], {}).integrate(work, task, "exec-1", AbortSignal.timeout(1000)),
    { outcome: "merged" },
  );
});

test("a Task gets a worktree in every ready checkout, inside its own environment", async () => {
  const calls: string[] = [];
  const operations = {
    async worktree(executionId: string, entry: RepositoryCheckout, task: string) {
      calls.push([executionId, entry.fullName, task].join("|"));
      return {
        directory: "tasks/" + task + "/" + entry.fullName.split("/")[1],
        branch: "b",
        base: "x",
      };
    },
  } as unknown as CheckoutOperations;
  const integrator = new TaskGitIntegration(
    () => ({ repositories: [checkout("a"), checkout("b", "preparing")] }) as WorkspaceInstance,
    operations,
    (taskId) => "key-" + taskId,
  );
  assert.deepEqual(await integrator.prepare(work, task, "exec-1", AbortSignal.timeout(1000)), [
    { fullName: "test/a", directory: "tasks/key-t1/a" },
  ]);
  assert.deepEqual(calls, ["exec-1|test/a|key-t1"]);
});
