import { memoryStores } from "./fixtures/memory.js";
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

function fixture(lease = new AgentLoginLease("codex", { name: "Codex" })) {
  const now = Date.now();
  const source = new MemoryIngestionRepository();
  new IngestEvent(memoryStores(source), config(), randomUUID).execute(event());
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
  const resources = new EnvironmentService({
    stores: memoryStores(repository),
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (value) => value,
    clock: () => now,
  });
  const scheduler = new ExecutionScheduler({
    stores: memoryStores(repository),
    resources,
    runtimes: new Map([
      ["codex", runtimes.codex],
      ["claude", runtimes.claude],
    ]),
    publishers: new Map(),
    instructions: { load: async () => "instructions" },
    newId: randomUUID,
    config: { ...structuredClone(defaultExecutionConfig), maxConcurrent: 3, leaseMs: 5000 },
    clock: () => now,
    loginLeases: [lease],
  });
  const close = async () => {
    await scheduler.close();
    await resources.close();
  };
  return { repository, works, runtimes, resources, scheduler, lease, close };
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
    assert.equal(waiting.decision, "waiting for Codex login");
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

test("a stopped run keeps its environment and the lease until the runtime has cleaned up", async () => {
  const f = fixture();
  const cleanup = Promise.withResolvers<void>();
  let cleaning = false;
  let destroyed = false;
  const abortAllocation = f.resources.abortAllocation.bind(f.resources);
  f.resources.abortAllocation = (id, signal) => {
    destroyed ||= id === f.runtimes.codex.calls[0]?.request.executionId;
    return abortAllocation(id, signal);
  };
  // Like a runtime reading the refreshed login back in its `finally`.
  f.runtimes.codex.run = async (_request, signal) => {
    try {
      return await new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    } finally {
      cleaning = true;
      await cleanup.promise;
    }
  };
  try {
    await f.scheduler.tick();
    await until(() => f.runtimes.codex.calls.length === 1);
    const { executionId } = f.runtimes.codex.calls[0].request;
    const closing = f.scheduler.close();
    await until(() => cleaning);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(destroyed, false, "compute must outlive the runtime cleanup");
    assert.equal(f.lease.status().heldBy, executionId);
    cleanup.resolve();
    await closing;
    assert.equal(destroyed, true);
    assert.equal(f.lease.status().heldBy, null);
  } finally {
    cleanup.resolve();
    await f.close();
  }
});

test("an expired execution is taken over only when the login lease is free", async () => {
  const f = fixture();
  f.lease.acquire("someone-else");
  try {
    await f.scheduler.tick(); // claude runs; both Codex executions stay queued behind the lease
    await f.scheduler.drain();
    const [stale] = f.repository.listExecutions("work-0");
    // The controller died while this one ran: running, lease long expired.
    stale.status = "running";
    stale.lease = { owner: "dead-controller", expiresAt: new Date(0).toISOString() };
    f.repository.saveExecution(stale);

    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtimes.codex.calls.length, 0, "the lease is held by another execution");
    assert.equal(f.lease.status().heldBy, "someone-else");
    const untouched = f.repository.getExecution(stale.id)!;
    assert.equal(untouched.status, "running", "not taken over while the login is in use");
    assert.equal(untouched.lease?.owner, "dead-controller");

    f.lease.release("someone-else");
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.notEqual(
      f.repository.getExecution(stale.id)!.lease?.owner,
      "dead-controller",
      "taken over once the lease is free",
    );
    assert.equal(f.lease.status().state, "active");
  } finally {
    await f.close();
  }
});
