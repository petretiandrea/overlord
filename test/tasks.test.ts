import assert from "node:assert/strict";
import test from "node:test";
import {
  PlanError,
  applyPlanOperations,
  blockedByFailure,
  hasCycle,
  runnableTasks,
  transitionTask,
  type PlanOperation,
  type TaskPlan,
} from "@overlord/core/domain";

const NOW = "2026-12-22T10:00:00.000Z";
const empty: TaskPlan = { workId: "w1", revision: 0, tasks: [] };

function plan(operations: PlanOperation[], from: TaskPlan = empty): TaskPlan {
  return applyPlanOperations(from, from.revision, operations, NOW);
}
function fails(code: string, run: () => unknown) {
  assert.throws(run, (error) => error instanceof PlanError && error.code === code);
}

test("adding tasks bumps the revision and tasks without dependencies are ready", () => {
  const result = plan([
    { op: "add_task", id: "a", title: "  Schema  " },
    { op: "add_task", id: "b", title: "API", dependsOn: ["a"] },
  ]);
  assert.equal(result.revision, 1);
  assert.equal(result.tasks[0].title, "Schema");
  assert.deepEqual(
    result.tasks.map((t) => [t.id, t.status]),
    [
      ["a", "ready"],
      ["b", "pending"],
    ],
  );
  assert.deepEqual(
    runnableTasks(result).map((t) => t.id),
    ["a"],
  );
});

test("a stale revision is rejected with the current plan and changes nothing", () => {
  const current = plan([{ op: "add_task", id: "a", title: "A" }]);
  assert.throws(
    () => applyPlanOperations(current, 0, [{ op: "add_task", id: "b", title: "B" }], NOW),
    (error) =>
      error instanceof PlanError && error.code === "stale_revision" && error.plan === current,
  );
  assert.equal(current.tasks.length, 1);
});

test("a batch is atomic: one bad operation leaves the plan untouched", () => {
  const current = plan([{ op: "add_task", id: "a", title: "A" }]);
  fails("unknown_dependency", () =>
    plan(
      [
        { op: "add_task", id: "b", title: "B" },
        { op: "add_task", id: "c", title: "C", dependsOn: ["nope"] },
      ],
      current,
    ),
  );
  assert.equal(current.tasks.length, 1);
  assert.equal(current.revision, 1);
});

test("duplicate ids, empty titles and unknown tasks are rejected", () => {
  const current = plan([{ op: "add_task", id: "a", title: "A" }]);
  fails("duplicate_task", () => plan([{ op: "add_task", id: "a", title: "again" }], current));
  fails("invalid_title", () => plan([{ op: "add_task", id: "x", title: "  " }], current));
  fails("unknown_task", () => plan([{ op: "update_task", id: "zzz", title: "T" }], current));
});

test("dependency cycles are rejected", () => {
  const current = plan([
    { op: "add_task", id: "a", title: "A" },
    { op: "add_task", id: "b", title: "B", dependsOn: ["a"] },
  ]);
  fails("dependency_cycle", () =>
    plan([{ op: "set_depends_on", id: "a", dependsOn: ["b"] }], current),
  );
  fails("dependency_cycle", () =>
    plan([{ op: "set_depends_on", id: "a", dependsOn: ["a"] }], current),
  );
  assert.equal(hasCycle(current.tasks), false);
});

test("a task that others depend on, or a running task, cannot be removed", () => {
  const current = plan([
    { op: "add_task", id: "a", title: "A" },
    { op: "add_task", id: "b", title: "B", dependsOn: ["a"] },
  ]);
  fails("has_dependents", () => plan([{ op: "remove_task", id: "a" }], current));
  const running = transitionTask(current, "a", "running", NOW);
  fails("task_running", () => plan([{ op: "remove_task", id: "a" }], running));
  const removed = plan([{ op: "remove_task", id: "b" }], current);
  assert.deepEqual(
    removed.tasks.map((t) => t.id),
    ["a"],
  );
});

test("done and skipped dependencies unblock dependents; failed and conflict block them", () => {
  let current = plan([
    { op: "add_task", id: "a", title: "A" },
    { op: "add_task", id: "b", title: "B", dependsOn: ["a"] },
    { op: "add_task", id: "c", title: "C", dependsOn: ["a"] },
  ]);
  current = transitionTask(current, "a", "running", NOW);
  assert.equal(current.tasks[0].attempts, 1);
  const failed = transitionTask(current, "a", "failed", NOW);
  assert.equal(blockedByFailure(failed), true);
  assert.deepEqual(runnableTasks(failed), []);
  const conflict = transitionTask(current, "a", "conflict", NOW);
  assert.equal(blockedByFailure(conflict), true);
  const done = transitionTask(current, "a", "done", NOW);
  assert.deepEqual(
    runnableTasks(done).map((t) => t.id),
    ["b", "c"],
  );
  const skipped = transitionTask(failed, "a", "skipped", NOW);
  assert.deepEqual(
    runnableTasks(skipped).map((t) => t.id),
    ["b", "c"],
  );
  assert.equal(blockedByFailure(skipped), false);
});

test("a retry returns a failed task to ready; illegal transitions are rejected", () => {
  let current = plan([{ op: "add_task", id: "a", title: "A" }]);
  current = transitionTask(current, "a", "running", NOW);
  current = transitionTask(current, "a", "failed", NOW);
  current = transitionTask(current, "a", "ready", NOW);
  assert.equal(current.tasks[0].status, "ready");
  fails("invalid_transition", () => transitionTask(current, "a", "done", NOW));
  const done = transitionTask(transitionTask(current, "a", "running", NOW), "a", "done", NOW);
  fails("invalid_transition", () => transitionTask(done, "a", "ready", NOW));
});

test("agent assignment and dependency edits are plan operations", () => {
  const current = plan([
    { op: "add_task", id: "a", title: "A" },
    { op: "add_task", id: "b", title: "B" },
  ]);
  const assigned = plan(
    [
      { op: "set_agent", id: "b", agentRef: { id: "reviewer", version: 2 } },
      { op: "set_depends_on", id: "b", dependsOn: ["a"] },
    ],
    current,
  );
  assert.deepEqual(assigned.tasks[1].agentRef, { id: "reviewer", version: 2 });
  assert.equal(assigned.tasks[1].status, "pending");
  const cleared = plan([{ op: "set_agent", id: "b", agentRef: null }], assigned);
  assert.equal(cleared.tasks[1].agentRef, undefined);
});
