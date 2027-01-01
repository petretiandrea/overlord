import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { EnvironmentService, ExecutionScheduler, IngestEvent } from "@overlord/core/application";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { ExecutionFailure, type PlanOperation } from "@overlord/core/domain";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime } from "./fixtures/executions.js";
import { config, event } from "./fixtures/orchestration.js";
import { openStores } from "./fixtures/sqlite.js";

const TWO_TASKS: PlanOperation[] = [
  { op: "add_task", id: "a", title: "Build the API" },
  { op: "add_task", id: "b", title: "Build the page", dependsOn: ["a"] },
];

/** A Work on a real database whose first turn writes the plan, as a coordinator does. */
async function planned(t: TestContext, operations: PlanOperation[] = TWO_TASKS) {
  const directory = await mkdtemp(join(tmpdir(), "overlord-publish-"));
  const stores = openStores(join(directory, "execution.db"));
  const plans = new SqliteTaskRepository(stores.database);
  const workId = new IngestEvent(stores, config(), randomUUID).execute(event()).record.workId!;
  const runtime = new FakeRuntime();
  /** What each run was told, in order: `TASK <id>` for a Task, the whole context for a turn of the Work. */
  const prompts: string[] = [];
  const failing = new Set<string>();
  runtime.run = async (request) => {
    prompts.push(request.context);
    if (prompts.length === 1) plans.editPlan(workId, 0, operations, new Date().toISOString());
    if ([...failing].some((text) => request.context.includes(text)))
      throw new ExecutionFailure("task", "boom");
    return { output: `output ${prompts.length}`, handle: null };
  };
  const resources = new EnvironmentService({
    stores,
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (value) => value,
  });
  const scheduler = new ExecutionScheduler({
    stores,
    resources,
    runtimes: new Map([["runtime-x", runtime]]),
    publishers: new Map(),
    instructions: {
      async load() {
        return "";
      },
    },
    newId: randomUUID,
    tasks: { plans, context: (_work, task) => `TASK ${task.id}` },
  });
  t.after(async () => {
    await scheduler.close();
    await resources.close();
    stores.close();
    await rm(directory, { recursive: true, force: true });
  });
  /** Ticks until a tick starts nothing new. */
  const settle = async () => {
    for (let before = -1; before !== prompts.length;) {
      before = prompts.length;
      await scheduler.tick();
      await scheduler.drain();
    }
  };
  const turns = () => prompts.filter((prompt) => !prompt.startsWith("TASK "));
  return { stores, plans, runtime, scheduler, workId, prompts, failing, settle, turns };
}

const PUBLISH = /every Task of the plan is finished/;

test("after the last Task of a plan, one turn of the Work is asked to publish", async (t) => {
  const f = await planned(t);
  await f.settle();
  assert.deepEqual(f.prompts.slice(1, 3), ["TASK a", "TASK b"]);
  assert.equal(f.prompts.length, 4, "the planning turn, two Tasks and one publishing turn");
  const last = f.prompts[3];
  assert.match(last, PUBLISH);
  assert.match(last, /- Build the API \(done\): no summary recorded/);
  assert.match(last, /- Build the page \(done\)/);
  assert.equal(f.stores.works.getWork(f.workId)!.status, "waiting");
  await f.settle();
  assert.equal(f.prompts.length, 4, "it is asked once");
});

test("a failed publishing turn is asked again when the owner retries the Work", async (t) => {
  const f = await planned(t);
  f.failing.add("every Task of the plan is finished");
  await f.settle();
  assert.equal(f.stores.works.getWork(f.workId)!.status, "needs_attention");
  f.failing.clear();
  f.scheduler.retryWork(f.workId);
  await f.settle();
  assert.equal(f.turns().length, 3);
  assert.match(f.turns()[2], PUBLISH);
  assert.equal(f.stores.works.getWork(f.workId)!.status, "waiting");
});

test("a plan with a failed Task publishes only once the retried Task is done", async (t) => {
  const f = await planned(t);
  f.failing.add("TASK b");
  await f.settle();
  assert.equal(f.turns().length, 1);
  f.failing.clear();
  f.scheduler.retryTask(f.workId, "b");
  await f.settle();
  assert.equal(f.turns().length, 2);
  assert.match(f.turns()[1], PUBLISH);
});

test("an input that arrives while the last Task runs does not take the place of the publishing turn", async (t) => {
  const f = await planned(t, [{ op: "add_task", id: "a", title: "Build the API" }]);
  const run = f.runtime.run;
  f.runtime.run = async (request, signal) => {
    // The owner writes while the Task works: the turn for it starts before the plan has finished.
    if (request.context === "TASK a") {
      new IngestEvent(f.stores, config(), randomUUID).execute(
        event({
          id: "event-2",
          providerEventId: "delivery-2",
          eventType: "input.received",
          input: "Also log it",
        }),
      );
      await f.scheduler.tick();
      // The Task ends only once that turn has its prompt.
      while (f.turns().length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return run!(request, signal);
  };
  await f.settle();
  assert.equal(f.turns().length, 3);
  assert.match(f.turns()[1], /Also log it/);
  assert.doesNotMatch(f.turns()[1], PUBLISH);
  assert.match(f.turns()[2], PUBLISH);
});

test("a signal Task pushes its own branch, so no turn is asked to publish after it", async (t) => {
  const f = await planned(t, [{ op: "add_task", id: "a", title: "Answer the review" }]);
  const run = f.runtime.run;
  f.runtime.run = async (request, signal) => {
    const result = await run!(request, signal);
    if (f.prompts.length === 1) {
      const plan = f.plans.getPlan(f.workId);
      const signal = {
        pullRequest: "pr:acme/api#1",
        since: "2026-01-01T00:00:00.000Z",
        revision: 1,
      };
      f.plans.savePlan(
        { ...plan, tasks: plan.tasks.map((task) => ({ ...task, signal })) },
        plan.revision,
        new Date().toISOString(),
      );
    }
    return result;
  };
  await f.settle();
  assert.deepEqual(f.prompts.slice(1), ["TASK a"]);
});
