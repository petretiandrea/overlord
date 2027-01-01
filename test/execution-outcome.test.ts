/** What the end of a run writes, asked of the outcome module directly: no scheduler, no tick. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  ExecutionOutcomes,
  IngestEvent,
  claimExecution,
  createFailureLogger,
  type FailedRun,
  type SucceededRun,
} from "@overlord/core/application";
import {
  CapacityUnavailable,
  ExecutionFailure,
  SafeInfrastructureRetry,
  defaultExecutionConfig,
  queuedExecution,
  sumUsage,
} from "@overlord/core/domain";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { config, event } from "./fixtures/orchestration.js";
import { openStores } from "./fixtures/sqlite.js";

const NOW = Date.parse("2026-12-30T10:00:00.000Z");
const AT = new Date(NOW).toISOString();

/** A claimed, running execution on a real database: of the Work, or of the first of the given Tasks. */
async function running(t: TestContext, taskIds: string[] = []) {
  const directory = await mkdtemp(join(tmpdir(), "overlord-outcome-"));
  const path = join(directory, "execution.db");
  const stores = openStores(path);
  const plans = new SqliteTaskRepository(stores.database);
  // A second connection sees only what was committed.
  const reader = openStores(path);
  t.after(async () => {
    reader.close();
    stores.close();
    await rm(directory, { recursive: true, force: true });
  });
  const workId = new IngestEvent(stores, config(), randomUUID).execute(event()).record.workId!;
  const [taskId] = taskIds;
  if (taskIds.length) {
    plans.editPlan(
      workId,
      0,
      taskIds.map((id) => ({ op: "add_task" as const, id, title: id })),
      AT,
    );
    plans.moveTask(workId, taskId, "running", AT);
  }
  const execution = queuedExecution({
    id: "e1",
    workId,
    sessionId: stores.sessions.getTaskSession(workId, taskId).id,
    attempt: 1,
    inputWatermark: 1,
    createdAt: AT,
    availableAt: NOW,
  });
  if (taskId) execution.taskId = taskId;
  stores.executions.insertExecution(execution);
  claimExecution(stores, {
    owner: "me",
    now: NOW,
    until: NOW + 1000,
    capacity: 1,
    expired: false,
  });

  const logged: string[] = [];
  const outcomes = new ExecutionOutcomes({
    stores,
    plans,
    retry: new SafeInfrastructureRetry(),
    config: () => ({ ...defaultExecutionConfig, retryBaseMs: 100 }),
    clock: () => NOW,
    newId: randomUUID,
    workspace: () => null,
    delivery: { enqueue: (work) => work },
    failures: createFailureLogger([], (line) => logged.push(line)),
  });
  const committed = () => ({
    work: reader.works.getWork(workId)!.status,
    executions: reader.executions.listExecutions(workId),
    session: reader.sessions.getTaskSession(workId, taskId),
    workSession: reader.sessions.getExecutionSession(workId),
    tasks: new SqliteTaskRepository(reader.database).getPlan(workId).tasks.map((x) => x.status),
  });
  /** Makes every later write of the table fail inside SQLite, as a full disk would. */
  const breakWrites = (table: string, operation: "INSERT" | "UPDATE") =>
    stores.database.connection.exec(
      `CREATE TRIGGER broken BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
  return { stores, outcomes, workId, committed, breakWrites, logged };
}

const success = (more: Partial<SucceededRun> = {}): SucceededRun => ({
  result: { output: "done", handle: { namespace: "runtime-x", value: "h" } },
  environmentId: "env",
  workspace: null,
  startedAt: NOW,
  timings: {},
  ...more,
});
const failure = (error: unknown, more: Partial<FailedRun> = {}): FailedRun => ({
  error,
  invoked: true,
  recovering: false,
  cleanupFailed: false,
  timedOut: false,
  aborted: false,
  startedAt: NOW - 5000,
  timings: {},
  ...more,
});

test("a successful turn leaves the Work waiting and keeps the session handle", async (t) => {
  const { outcomes, committed } = await running(t);
  assert.equal(outcomes.succeeded("e1", "me", success()), "succeeded");
  const after = committed();
  assert.equal(after.work, "waiting");
  assert.equal(after.executions[0].status, "succeeded");
  assert.equal(after.executions[0].lease, null);
  assert.equal(after.session.status, "idle");
  assert.equal(after.session.consumedThrough, 1);
  assert.equal(after.session.handle?.value, "h");
});

test("a run that lost its claim writes nothing", async (t) => {
  const { outcomes, committed } = await running(t, ["a"]);
  const before = committed();
  assert.equal(outcomes.succeeded("e1", "someone else", success()), null);
  assert.equal(outcomes.failed("e1", "someone else", failure(new Error("x"))), null);
  assert.deepEqual(committed(), before);
});

test("the last Task of a plan is done in the commit of its execution, and owes a publish", async (t) => {
  const { outcomes, committed } = await running(t, ["a"]);
  outcomes.succeeded("e1", "me", success({ integrated: "done" }));
  const after = committed();
  assert.deepEqual(after.tasks, ["done"]);
  assert.equal(after.executions[0].taskOutcome, "done");
  assert.equal(after.workSession.publishPending, true);
});

test("a Task that could not be merged parks the Work only when nothing else can run", async (t) => {
  const alone = await running(t, ["a"]);
  alone.outcomes.succeeded("e1", "me", success({ integrated: "conflict" }));
  assert.deepEqual(alone.committed().tasks, ["conflict"]);
  assert.equal(alone.committed().work, "needs_attention");

  const sibling = await running(t, ["a", "b"]);
  sibling.outcomes.succeeded("e1", "me", success({ integrated: "conflict" }));
  assert.deepEqual(sibling.committed().tasks, ["conflict", "ready"]);
  assert.equal(sibling.committed().work, "waiting");
});

test("a Task that cannot be moved does not undo the outcome of its execution", async (t) => {
  const { outcomes, committed, breakWrites, logged } = await running(t, ["a"]);
  breakWrites("orchestration_tasks", "INSERT");
  assert.equal(outcomes.succeeded("e1", "me", success()), "succeeded");
  assert.equal(committed().executions[0].status, "succeeded");
  assert.deepEqual(committed().tasks, ["running"]);
  assert.match(logged.join("\n"), /disk full/);
});

test("when the Work cannot be written, execution, session and Task are left as they were", async (t) => {
  const { outcomes, committed, breakWrites } = await running(t, ["a"]);
  const before = committed();
  breakWrites("orchestration_works", "UPDATE");
  assert.throws(() => outcomes.succeeded("e1", "me", success()), /disk full/);
  assert.deepEqual(committed(), before);
});

test("a transient failure before the runtime was called queues another attempt", async (t) => {
  const { outcomes, committed } = await running(t, ["a"]);
  const error = new ExecutionFailure("infrastructure", "temporary", true);
  assert.equal(outcomes.failed("e1", "me", failure(error, { invoked: false })), "retrying");
  const after = committed();
  assert.equal(after.work, "waiting");
  assert.deepEqual(after.tasks, ["running"]);
  assert.deepEqual(
    after.executions.map((x) => [x.status, x.attempt, x.taskId, x.availableAt]),
    [
      ["failed", 1, "a", NOW],
      ["queued", 2, "a", NOW + 100],
    ],
  );
});

test("a full backend queues the same execution again without using an attempt", async (t) => {
  const { outcomes, committed } = await running(t);
  const run = failure(new CapacityUnavailable("full"), { invoked: false });
  assert.equal(outcomes.failed("e1", "me", run), "waiting_for_room");
  const after = committed();
  assert.equal(after.work, "waiting");
  assert.equal(after.executions.length, 1);
  assert.equal(after.executions[0].status, "queued");
  assert.equal(after.executions[0].attempt, 1);
  assert.equal(after.executions[0].queuedSince, NOW);
});

test("a failure that is not retried ends the Work or the Task according to what ran", async (t) => {
  for (const [invoked, status] of [
    [true, "needs_attention"],
    [false, "failed"],
  ] as const) {
    const f = await running(t);
    const run = failure(new ExecutionFailure("task", "CI failed"), { invoked });
    assert.equal(f.outcomes.failed("e1", "me", run), "failed");
    assert.equal(f.committed().work, status);
    assert.equal(f.committed().session.status, "interrupted");
  }
  const task = await running(t, ["a"]);
  task.outcomes.failed("e1", "me", failure(new Error("boom")));
  assert.deepEqual(task.committed().tasks, ["failed"]);
  assert.equal(task.committed().work, "needs_attention");
  assert.equal(task.committed().executions[0].error, "Execution failed; review required");
});

test("a canceled run releases its Task and drops the session handle", async (t) => {
  for (const end of ["succeeded", "failed"] as const) {
    const { stores, outcomes, committed } = await running(t, ["a"]);
    const execution = stores.executions.getExecution("e1")!;
    execution.cancelRequested = true;
    stores.executions.saveExecution(execution);
    const outcome =
      end === "succeeded"
        ? outcomes.succeeded("e1", "me", success())
        : outcomes.failed("e1", "me", failure(new Error("aborted")));
    assert.equal(outcome, "stopped");
    assert.equal(committed().executions[0].status, "canceled");
    assert.equal(committed().session.handle, null);
    assert.deepEqual(committed().tasks, ["ready"]);
  }
});

const spent = { inputTokens: 10, cachedInputTokens: 30, outputTokens: 5, costUsd: 0.5 };

test("a failed run keeps what it spent", async (t) => {
  const { outcomes, committed } = await running(t);
  outcomes.failed("e1", "me", failure(new Error("x"), { usage: spent }));
  assert.deepEqual(committed().executions[0].usage, { ...spent, durationMs: 5000 });
});

test("a canceled run keeps what it spent, whether it failed or finished", async (t) => {
  for (const end of ["failed", "succeeded"] as const) {
    const { stores, outcomes, committed } = await running(t);
    const current = stores.executions.getExecution("e1")!;
    stores.executions.saveExecution({ ...current, cancelRequested: true });
    if (end === "failed") outcomes.failed("e1", "me", failure(new Error("x"), { usage: spent }));
    else outcomes.succeeded("e1", "me", success({ result: { ...success().result, usage: spent } }));
    const [execution] = committed().executions;
    assert.equal(execution.status, "canceled");
    assert.equal(execution.usage?.costUsd, 0.5);
  }
});

test("usage by agent follows the agent that ran, and counts runs with no cost", async (t) => {
  const { stores, outcomes, workId } = await running(t);
  const current = stores.executions.getExecution("e1")!;
  current.agent = { id: "reviewer", version: 1, runtime: "r", skills: [], instructionsHash: "h" };
  stores.executions.saveExecution(current);
  const unpriced = { inputTokens: 10, cachedInputTokens: 30, outputTokens: 5 };
  outcomes.failed("e1", "me", failure(new Error("x"), { usage: unpriced }));
  const rows = stores.executions.usageByAgent();
  assert.deepEqual(rows, [
    {
      agent: "reviewer",
      executions: 1,
      inputTokens: 10,
      cachedInputTokens: 30,
      outputTokens: 5,
      costUsd: 0,
      durationMs: 5000,
      unpricedExecutions: 1,
    },
  ]);
  const { executions, ...totals } = sumUsage(stores.executions.listExecutions(workId));
  assert.deepEqual({ agent: "reviewer", executions, ...totals }, rows[0]);
});
