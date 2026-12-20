import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  AgentLoginLease,
  EnvironmentService,
  ExecutionScheduler,
  IngestEvent,
} from "@overlord/core/application";
import { defaultExecutionConfig } from "@overlord/core/domain";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime, MemoryExecutionRepository } from "./fixtures/executions.js";

function fixture(lease = new AgentLoginLease("codex")) {
  const now = Date.now();
  const source = new MemoryIngestionRepository();
  new IngestEvent(source, config(), randomUUID).execute(event());
  const repository = new MemoryExecutionRepository();
  const base = source.works[0];
  const works = ["codex", "codex", "claude"].map((runtime, index) => {
    const work = structuredClone(base);
    work.id = `work-${index}`;
    work.resource = { ...base.resource, id: `issue-${index}` };
    work.route.agent.runtime = runtime;
    repository.works.set(work.id, work);
    repository.sessions.set(work.id, {
      ...source.sessions[0],
      id: `session-${index}`,
      workId: work.id,
      consumedThrough: 0,
      instructionsSnapshot: null,
      handleEnvironmentId: null,
    });
    repository.inputs.push({
      ...source.inputs[0],
      id: randomUUID(),
      eventId: randomUUID(),
      workId: work.id,
    });
    return work;
  });
  const runtimes = { codex: new FakeRuntime(), claude: new FakeRuntime() };
  const resources = new EnvironmentService(
    repository,
    new Map([["compute-x", new FakeBackend()]]),
    new FakeWorkspaces(),
    randomUUID,
    (value) => value,
    () => now,
  );
  const scheduler = new ExecutionScheduler(
    repository,
    resources,
    new Map([
      ["codex", runtimes.codex],
      ["claude", runtimes.claude],
    ]),
    new Map(),
    { load: async () => "instructions" },
    randomUUID,
    { ...structuredClone(defaultExecutionConfig), maxConcurrent: 3, leaseMs: 5000 },
    () => now,
    undefined,
    [lease],
  );
  const close = async () => {
    await scheduler.close();
    await resources.close();
  };
  return { repository, works, runtimes, scheduler, lease, close };
}
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(condition(), "condition not reached");
};

test("only one Codex execution holds the login lease; the other waits visibly while Claude runs", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.runtimes.codex.run = async () => {
    await gate.promise;
    return { output: "ok", handle: null };
  };
  try {
    await f.scheduler.tick();
    await until(() => f.runtimes.codex.calls.length === 1 && f.runtimes.claude.calls.length === 1);
    const [first, second] = f.works.slice(0, 2).map((w) => f.repository.listExecutions(w.id)[0]);
    const waiting = [first, second].find((e) => e.status === "queued")!;
    assert.ok(waiting, "one Codex execution stays queued");
    assert.equal(waiting.decision, "in attesa del login Codex");
    assert.equal(f.lease.status().state, "in_use");
    assert.equal(f.lease.status().heldBy, f.runtimes.codex.calls[0].request.executionId);

    gate.resolve();
    await f.scheduler.drain();
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtimes.codex.calls.length, 2);
    assert.equal(f.lease.status().state, "active");
    assert.ok(f.repository.listExecutions().every((e) => e.status === "succeeded"));
  } finally {
    gate.resolve();
    await f.close();
  }
});

test("the lease is released when the execution fails", async () => {
  const f = fixture();
  f.runtimes.codex.run = async () => {
    throw new Error("boom");
  };
  try {
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.lease.status().state, "active");
    assert.equal(f.lease.status().heldBy, null);
  } finally {
    await f.close();
  }
});
