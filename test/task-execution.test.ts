import assert from "node:assert/strict";
import test from "node:test";
import type { CheckoutOperations } from "@overlord/core/application";
import type { RepositoryCheckout, Requirement, Task, TaskPlan, Work } from "@overlord/core/domain";
import { createTaskExecution, taskKey } from "../src/task-execution.js";

const task = (id: string, extra: Partial<Task> = {}): Task =>
  ({
    id,
    workId: "w1",
    title: "Title " + id,
    status: "ready",
    dependsOn: [],
    notes: "",
    requirementIds: ["r1"],
    flags: [],
    ...extra,
  }) as Task;
const plan = { workId: "w1", revision: 1, tasks: [task("t1"), task("t2")] } as TaskPlan;
const work = { id: "w1" } as Work;
const checkout = {
  id: "1".repeat(16),
  repository: "https://github.com/acme/api.git",
  fullName: "acme/api",
  ref: "main",
  directory: "repos/api-1",
  branch: "overlord/work-abc-1",
  status: "ready",
} as RepositoryCheckout;

test("a Task key is 16 hex characters, stable per Task and different between Tasks", () => {
  assert.match(taskKey("t1"), /^[a-f0-9]{16}$/);
  assert.equal(taskKey("t1"), taskKey("t1"));
  assert.notEqual(taskKey("t1"), taskKey("t2"));
  assert.match(taskKey("../../evil\n"), /^[a-f0-9]{16}$/);
});

test("the Task prompt carries the goal, the linked requirements and the worktrees, without rules", () => {
  const execution = createTaskExecution({
    plans: {} as never,
    requirements: () =>
      [{ id: "r1", status: "approved", text: "Login redirects to Google" }] as Requirement[],
    goal: () => "Add Google login",
    workspace: () => null,
    checkouts: {} as CheckoutOperations,
  });
  const prompt = execution.context(work, plan.tasks[0], plan, [
    { fullName: "acme/api", directory: "tasks/k/api-1" },
  ]);
  assert.match(prompt, /^## Your task: Title t1/);
  assert.match(prompt, /Goal: Add Google login/);
  assert.match(prompt, /- r1 \[approved\] Login redirects to Google/);
  assert.match(prompt, /- acme\/api: tasks\/k\/api-1/);
});

test("prepare and integrate run git with the Task key inside the given execution", async () => {
  const calls: string[] = [];
  const checkouts = {
    async worktree(executionId: string, _entry: RepositoryCheckout, key: string) {
      calls.push(`worktree|${executionId}|${key}`);
      return { directory: "tasks/" + key + "/api-1", branch: "b", base: "x" };
    },
    async integrate(executionId: string, _entry: RepositoryCheckout, key: string) {
      calls.push(`integrate|${executionId}|${key}`);
      return { status: "merged" as const, head: "h" };
    },
  } as unknown as CheckoutOperations;
  const execution = createTaskExecution({
    plans: {} as never,
    requirements: () => [],
    goal: () => "",
    workspace: () => ({ repositories: [checkout] }) as never,
    checkouts,
  });
  const signal = AbortSignal.timeout(1000);
  const trees = await execution.prepare!(work, plan.tasks[0], "exec-9", signal);
  assert.deepEqual(trees, [{ fullName: "acme/api", directory: `tasks/${taskKey("t1")}/api-1` }]);
  assert.deepEqual(await execution.integrate!(work, plan.tasks[0], "exec-9", signal), {
    outcome: "merged",
  });
  assert.deepEqual(calls, [
    `worktree|exec-9|${taskKey("t1")}`,
    `integrate|exec-9|${taskKey("t1")}`,
  ]);
});
