import { openStores, type TestStores } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import {
  EnvironmentService,
  ExecutionScheduler,
  IngestEvent,
  stopWork,
} from "@overlord/core/application";
import { defaultExecutionConfig, type ScheduledExecution } from "@overlord/core/domain";
import { config, event } from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime } from "./fixtures/executions.js";

test("two SQLite workers claim one execution; restart preserves outputs, instructions and consumed input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-exec-v3-"));
  const path = join(directory, "state.db");
  let one = openStores(path);
  const two = openStores(path);
  const backend = new FakeBackend();
  const workspaces = new FakeWorkspaces();
  const runtime = new FakeRuntime();
  const resourceOne = new EnvironmentService({
    stores: one,
    backends: new Map([["compute-x", backend]]),
    workspaces,
    newId: randomUUID,
    hash: (value) => value,
  });
  const resourceTwo = new EnvironmentService({
    stores: two,
    backends: new Map([["compute-x", backend]]),
    workspaces,
    newId: randomUUID,
    hash: (value) => value,
  });
  let instructionLoads = 0;
  const make = (repository: TestStores, resources: EnvironmentService) =>
    new ExecutionScheduler({
      stores: repository,
      resources,
      runtimes: new Map([["runtime-x", runtime]]),
      publishers: new Map(),
      instructions: {
        async load() {
          instructionLoads++;
          return "Pinned instructions";
        },
      },
      newId: randomUUID,
      config: { ...structuredClone(defaultExecutionConfig), leaseMs: 1000 },
    });
  let schedulerOne = make(one, resourceOne);
  const schedulerTwo = make(two, resourceTwo);
  try {
    const workId = new IngestEvent(one, config(), randomUUID).execute(event()).record.workId!;
    await Promise.all([schedulerOne.tick(), schedulerTwo.tick()]);
    await Promise.all([schedulerOne.drain(), schedulerTwo.drain()]);
    assert.equal(runtime.calls.length, 1);
    assert.equal(one.executions.listExecutions().length, 1);
    assert.equal(two.sessions.getExecutionSession(workId).consumedThrough, 1);
    await schedulerOne.close();
    one.close();
    one = openStores(path);
    schedulerOne = make(one, resourceTwo);
    new IngestEvent(one, config(), randomUUID).execute(
      event({
        id: "follow",
        providerEventId: "follow",
        eventType: "input.received",
        input: "follow-up",
      }),
    );
    await schedulerOne.tick();
    await schedulerOne.drain();
    assert.equal(runtime.calls.length, 2);
    assert.equal(runtime.calls[1].mode, "resume");
    assert.equal(instructionLoads, 1);
    assert.equal(
      one.sessions.getExecutionSession(workId).instructionsSnapshot,
      "Pinned instructions",
    );
    assert.deepEqual(
      one.executions.listExecutions().map((execution) => execution.status),
      ["succeeded", "succeeded"],
    );
  } finally {
    await schedulerOne.close();
    await schedulerTwo.close();
    await resourceOne.close();
    await resourceTwo.close();
    one.close();
    two.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("durable stop event does not append task text or create another Work", () => {
  const repository = openStores(":memory:");
  try {
    const settings = config();
    settings.integrations[0].eventTypes = [
      ...settings.integrations[0].eventTypes,
      "work.cancel.requested",
    ];
    const intake = new IngestEvent(repository, settings, randomUUID, {
      workControl: {
        cancelWork: (workId) => stopWork(repository, workId, "canceled"),
      },
    });
    const initial = intake.execute(event());
    const canceled = intake.execute(
      event({
        id: "stop",
        providerEventId: "stop",
        eventType: "work.cancel.requested",
        intent: "cancel",
      }),
    );
    assert.equal(canceled.record.workId, initial.record.workId);
    assert.equal(repository.works.listInputs(initial.record.workId!).length, 1);
    assert.equal(repository.works.getWork(initial.record.workId!)?.status, "canceled");
    assert.equal(
      intake.execute(
        event({
          id: "retry-stop",
          providerEventId: "stop",
          eventType: "work.cancel.requested",
          intent: "cancel",
        }),
      ).duplicate,
      true,
    );
  } finally {
    repository.close();
  }
});

test("pending executions are unique per Work and Task: serial without Tasks, parallel across Tasks", () => {
  const repository = openStores(":memory:");
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const sessionId = repository.sessions.getExecutionSession(workId).id;
    const pending = (id: string, taskId?: string): ScheduledExecution => ({
      id,
      workId,
      sessionId,
      taskId,
      attempt: 1,
      inputWatermark: 1,
      environmentInstanceId: null,
      status: "queued",
      lease: null,
      createdAt: new Date(0).toISOString(),
      availableAt: 0,
      finishedAt: null,
      output: null,
      error: null,
      failureClass: null,
      cancelRequested: false,
      continuity: null,
      decision: null,
    });
    repository.executions.insertExecution(pending("plain-1"));
    assert.throws(() => repository.executions.insertExecution(pending("plain-2")), /UNIQUE/);
    repository.executions.insertExecution(pending("api-1", "api"));
    repository.executions.insertExecution(pending("db-1", "db"));
    assert.throws(() => repository.executions.insertExecution(pending("api-2", "api")), /UNIQUE/);
    repository.executions.saveExecution({ ...pending("api-1", "api"), status: "succeeded" });
    repository.executions.insertExecution(pending("api-2", "api"));
    assert.equal(repository.executions.getExecution("api-2")?.taskId, "api");
  } finally {
    repository.close();
  }
});

test("each Task has its own session; without a Task id the Work's session is used", () => {
  const repository = openStores(":memory:");
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const own = repository.sessions.getTaskSession(workId);
    assert.equal(own.id, repository.sessions.getExecutionSession(workId).id);
    const api = repository.sessions.getTaskSession(workId, "api");
    assert.deepEqual(
      [api.id, api.workId, api.runtime, api.handle, api.consumedThrough, api.instructionsSnapshot],
      [`${workId}:api`, workId, own.runtime, null, 0, null],
    );
    api.handle = { namespace: "codex", value: "thread-1" };
    api.consumedThrough = 3;
    repository.sessions.saveTaskSession(api, "api");
    const db = repository.sessions.getTaskSession(workId, "db");
    assert.equal(db.handle, null);
    assert.equal(db.consumedThrough, 0);
    assert.deepEqual(repository.sessions.getTaskSession(workId, "api").handle, {
      namespace: "codex",
      value: "thread-1",
    });
    assert.equal(repository.sessions.getExecutionSession(workId).handle, own.handle);
    assert.throws(
      () => repository.sessions.saveTaskSession({ ...api, id: "other" }, "api"),
      /Task session not found/,
    );
  } finally {
    repository.close();
  }
});
