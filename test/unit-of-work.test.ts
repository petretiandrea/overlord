import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { EnvironmentService, ExecutionScheduler, IngestEvent } from "@overlord/core/application";
import { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { updateRequirementAndFlag } from "../src/work/requirement-update.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime } from "./fixtures/executions.js";
import { config, event } from "./fixtures/orchestration.js";
import { openStores } from "./fixtures/sqlite.js";

const NOW = "2026-12-27T10:00:00.000Z";

/** A Work waiting for attention because its only Task failed, on a real database file. */
async function failedTask(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "overlord-uow-"));
  const path = join(directory, "execution.db");
  const stores = openStores(path);
  const plans = new SqliteTaskRepository(stores.database);
  const requirements = new SqliteRequirementRepository(stores.database, () => "r1");
  // A second connection sees only what was committed.
  const reader = openStores(path);
  t.after(async () => {
    reader.close();
    stores.close();
    await rm(directory, { recursive: true, force: true });
  });
  const workId = new IngestEvent(stores, config(), randomUUID).execute(event()).record.workId!;
  requirements.propose(workId, [{ text: "Login works" }], NOW);
  plans.editPlan(workId, 0, [{ op: "add_task", id: "a", title: "A", requirementIds: ["r1"] }], NOW);
  plans.moveTask(workId, "a", "running", NOW);
  plans.moveTask(workId, "a", "failed", NOW);
  stores.works.saveWorkState({ ...stores.works.getWork(workId)!, status: "needs_attention" });

  const committed = () => ({
    work: reader.works.getWork(workId)!.status,
    task: new SqliteTaskRepository(reader.database).getPlan(workId).tasks[0],
    requirement: new SqliteRequirementRepository(reader.database, randomUUID).list(workId)[0],
  });
  /** Makes every later write of the table fail inside SQLite, as a full disk would. */
  const breakWrites = (table: string, operation: "INSERT" | "UPDATE") =>
    stores.database.connection.exec(
      `CREATE TRIGGER broken BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
  const scheduler = new ExecutionScheduler({
    stores,
    resources: new EnvironmentService({
      stores,
      backends: new Map([["fake", new FakeBackend()]]),
      workspaces: new FakeWorkspaces(),
      newId: randomUUID,
      hash: (value) => value,
    }),
    runtimes: new Map([["runtime-x", new FakeRuntime()]]),
    publishers: new Map(),
    instructions: {
      async load() {
        return "";
      },
    },
    newId: randomUUID,
    tasks: { plans, context: () => "" },
  });
  return { stores, plans, requirements, scheduler, workId, committed, breakWrites };
}

test("retrying a Task reopens its Work in the same commit", async (t) => {
  const { scheduler, workId, committed } = await failedTask(t);
  scheduler.retryTask(workId, "a");
  assert.equal(committed().work, "waiting");
  assert.equal(committed().task.status, "ready");
});

test("when the Work cannot be written, the Task stays failed", async (t) => {
  const { scheduler, workId, committed, breakWrites } = await failedTask(t);
  breakWrites("orchestration_works", "UPDATE");
  assert.throws(() => scheduler.retryTask(workId, "a"), /disk full/);
  assert.equal(committed().work, "needs_attention");
  assert.equal(committed().task.status, "failed");
});

test("when the plan cannot be written, the requirement is left as it was", async (t) => {
  const { stores, plans, requirements, workId, committed, breakWrites } = await failedTask(t);
  breakWrites("orchestration_tasks", "INSERT");
  assert.throws(
    () =>
      updateRequirementAndFlag(
        { uow: stores.uow, requirements, plans },
        workId,
        "r1",
        { text: "Login works with Google" },
        "owner",
        NOW,
      ),
    /disk full/,
  );
  assert.equal(committed().requirement.text, "Login works");
  assert.deepEqual(committed().task.flags, []);
});

test("writes of several repositories roll back together", async (t) => {
  const { stores, plans, workId, committed } = await failedTask(t);
  assert.throws(
    () =>
      stores.uow.transaction(() => {
        stores.works.saveWorkState({ ...stores.works.getWork(workId)!, status: "waiting" });
        plans.moveTask(workId, "a", "ready", NOW);
        throw new Error("stop");
      }),
    /stop/,
  );
  assert.equal(committed().work, "needs_attention");
  assert.equal(committed().task.status, "failed");
});
