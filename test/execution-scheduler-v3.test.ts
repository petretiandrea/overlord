import { memoryStores } from "./fixtures/memory.js";
import { forceStatus } from "./fixtures/work-status.js";
import { openStores } from "./fixtures/sqlite.js";
import type { TraceRepository } from "@overlord/core/application";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  EnvironmentService,
  ExecutionScheduler,
  createFailureLogger,
  redactSecrets,
  IngestEvent,
  type TaskExecution,
  type TaskPlanStore,
} from "@overlord/core/application";
import {
  CAPACITY_RETRY_MS,
  CapacityUnavailable,
  defaultExecutionConfig,
  defaultPolicySet,
  ExecutionFailure,
  type ExecutionSession,
  type ScheduledExecution,
  type ExecutionConfig,
  SessionUnavailable,
  transitionTask,
  type Task,
  type TaskPlan,
} from "@overlord/core/domain";
import { sha256Hex } from "@overlord/core/domain";
import {
  config,
  event,
  MemoryIngestionRepository,
  profileRuntime,
} from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime, MemoryExecutionRepository } from "./fixtures/executions.js";

function fixture(
  mode: "per_work" | "per_execution" = "per_work",
  overrides: Partial<ExecutionConfig> = {},
  traces?: TraceRepository,
  runtimeCleanupMs?: number,
  rules?: () => Promise<string>,
) {
  const logged: string[] = [];
  let now = Date.now();
  const source = new MemoryIngestionRepository();
  const settings = config();
  profileRuntime(settings, {
    environmentLifecycle: { ...defaultPolicySet.environmentLifecycle, mode },
  });
  new IngestEvent(memoryStores(source), settings, randomUUID).execute(event());
  const repository = new MemoryExecutionRepository();
  const work = source.works[0];
  repository.works.set(work.id, structuredClone(work));
  repository.inputs.push(...source.inputs);
  repository.sessions.set(work.id, {
    ...source.sessions[0],
    consumedThrough: 0,
    instructionsSnapshot: null,
    handleEnvironmentId: null,
  });
  const backend = new FakeBackend();
  const workspaces = new FakeWorkspaces();
  const runtime = new FakeRuntime();
  const resources = new EnvironmentService({
    stores: memoryStores(repository),
    backends: new Map([["compute-x", backend]]),
    workspaces,
    newId: randomUUID,
    hash: (value) => value,
    clock: () => now,
  });
  const executionConfig = {
    ...structuredClone(defaultExecutionConfig),
    leaseMs: 1000,
    retryBaseMs: 100,
    ...overrides,
  };
  const scheduler = new ExecutionScheduler({
    stores: { ...memoryStores(repository), traces },
    resources,
    runtimes: new Map([["runtime-x", runtime]]),
    publishers: new Map(),
    instructions: {
      async load() {
        return "Trusted instructions";
      },
      rules,
    },
    newId: randomUUID,
    config: executionConfig,
    clock: () => now,
    runtimeCleanupMs,
    failures: createFailureLogger(["s3cr3t-value"], (line) => logged.push(line)),
  });
  const add = (text: string) =>
    repository.inputs.push({
      id: randomUUID(),
      workId: work.id,
      eventId: randomUUID(),
      sequence: repository.inputs.filter((input) => input.workId === work.id).length + 1,
      input: text,
      receivedAt: new Date(now).toISOString(),
    });
  return {
    repository,
    work,
    backend,
    workspaces,
    runtime,
    resources,
    scheduler,
    executionConfig,
    logged,
    add,
    clock: () => now,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}
async function step(scheduler: ExecutionScheduler) {
  await scheduler.tick();
  await scheduler.drain();
}

test("repository rules are asked at every run and come before the snapshotted instructions", async () => {
  let version = 0;
  const f = fixture("per_work", {}, undefined, undefined, async () => "Rules v" + ++version);
  try {
    f.runtime.run = async () => {
      throw new ExecutionFailure("task", "CI failed");
    };
    await step(f.scheduler);
    f.add("Again");
    f.scheduler.retryWork(f.work.id);
    await step(f.scheduler);
    assert.deepEqual(
      f.runtime.calls.map((call) => call.request.instructions),
      ["Rules v1\n\nTrusted instructions", "Rules v2\n\nTrusted instructions"],
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("explicit retry coalesces failed request and corrective input without duplicate execution", async () => {
  const f = fixture();
  try {
    f.runtime.run = async () => {
      throw new ExecutionFailure("task", "CI failed");
    };
    await step(f.scheduler);
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
    f.add("Use new CI configuration and retry");
    f.scheduler.retryWork(f.work.id);
    f.runtime.run = async () => ({ output: "fixed", handle: null });
    await step(f.scheduler);
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 2);
    assert.match(f.runtime.calls[1].request.context, /Fix bug/);
    assert.match(f.runtime.calls[1].request.context, /Use new CI configuration/);
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 2);
    assert.equal(f.repository.listExecutions().at(-1)?.inputWatermark, 2);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("FIFO inputs serialize per Work; valid session resumes and completed inputs never rerun", async () => {
  const f = fixture();
  try {
    f.add("follow-up");
    await step(f.scheduler);
    await step(f.scheduler);
    await step(f.scheduler);
    assert.deepEqual(
      f.runtime.calls.map((call) => call.mode),
      ["start", "resume"],
    );
    assert.match(f.runtime.calls[1].request.context, /follow-up/);
    assert.doesNotMatch(f.runtime.calls[1].request.context, /Fix bug/);
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 2);
    assert.equal(f.repository.getWork(f.work.id)?.status, "waiting");
    assert.equal(
      f.repository.listExecutions().filter((execution) => execution.status === "succeeded").length,
      2,
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("without native resume and after fresh compute, rehydration preserves original requirements and outputs", async () => {
  for (const mode of ["per_work", "per_execution"] as const) {
    const f = fixture(mode);
    f.runtime.nativeResume = mode === "per_execution";
    try {
      await step(f.scheduler);
      f.add("second input");
      await step(f.scheduler);
      assert.deepEqual(
        f.runtime.calls.map((call) => call.mode),
        ["start", "start"],
      );
      assert.match(f.runtime.calls[1].request.context, /Fix bug/);
      assert.match(f.runtime.calls[1].request.context, /result-1/);
      assert.match(f.runtime.calls[1].request.context, /second input/);
      assert.equal(f.workspaces.materializations, 1);
    } finally {
      await f.scheduler.close();
      await f.resources.close();
    }
  }
});

test("a Work over the context limit rehydrates, runs and records what was left out", async () => {
  const f = fixture("per_work", { contextMaxChars: 4000 });
  try {
    f.runtime.run = async () => ({ output: "r".repeat(64000), handle: null });
    await step(f.scheduler);
    f.add("second input");
    await step(f.scheduler);
    const second = f.repository.listExecutions()[1];
    assert.equal(second.status, "succeeded");
    assert.match(f.runtime.calls[1].request.context, /second input/);
    assert.match(f.runtime.calls[1].request.context, /RESULT 1 \(shortened\)/);
    assert.match(second.decision!, /history: shortened RESULT 1$/);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("new input during running turn remains queued for next execution", async () => {
  const f = fixture();
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.runtime.run = async () => {
    started();
    await gate;
    return { output: "done", handle: null };
  };
  try {
    await f.scheduler.tick();
    await entered;
    f.add("arrived during run");
    await f.scheduler.tick();
    assert.equal(f.repository.listExecutions().length, 1);
    complete();
    await f.scheduler.drain();
    f.runtime.run = undefined;
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 2);
  } finally {
    complete();
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("bounded infrastructure retries before invocation; task failures require explicit retry", async () => {
  const f = fixture();
  const provision = f.backend.provision.bind(f.backend);
  let fail = true;
  f.backend.provision = async (spec, signal) => {
    if (fail) {
      fail = false;
      throw new ExecutionFailure("infrastructure", "temporary", true);
    }
    return provision(spec, signal);
  };
  try {
    await step(f.scheduler);
    assert.deepEqual(
      f.repository.listExecutions().map((execution) => execution.status),
      ["failed", "queued"],
    );
    assert.equal(f.runtime.calls.length, 0);
    f.advance(100);
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 1);
    f.add("failing input");
    f.runtime.run = async () => {
      throw new ExecutionFailure("task", "Task failed");
    };
    await step(f.scheduler);
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
    const attempts = f.runtime.calls.length;
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, attempts);
    f.runtime.run = undefined;
    f.scheduler.retryWork(f.work.id);
    await step(f.scheduler);
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 2);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a full backend makes the execution wait, past the attempt limit, and never fails the Work", async () => {
  const f = fixture();
  const provision = f.backend.provision.bind(f.backend);
  let full = 5;
  f.backend.provision = async (spec, signal) => {
    if (full-- > 0) throw new CapacityUnavailable("Kubernetes quota is full: used 8Gi of 8Gi");
    return provision(spec, signal);
  };
  try {
    for (let round = 0; round < 5; round++) {
      await step(f.scheduler);
      const work = f.repository.getWork(f.work.id);
      assert.notEqual(work?.status, "failed", "a full backend must not fail the Work");
      assert.equal(f.runtime.calls.length, 0);
      f.advance(CAPACITY_RETRY_MS);
    }
    // Waiting for room is not a failed attempt: the same execution stays queued, with the reason on it.
    const waiting = f.repository.listExecutions();
    assert.equal(waiting.length, 1, "a capacity wait must not add an execution per retry");
    assert.equal(waiting[0].status, "queued");
    assert.equal(waiting[0].attempt, 1);
    assert.match(waiting[0].error ?? "", /quota is full/);
    // Five refusals is more than maxAttempts (3): it still runs once there is room.
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 1);
    assert.equal(f.repository.listExecutions().length, 1);
    assert.equal(f.repository.listExecutions().at(-1)?.status, "succeeded");
    assert.equal(f.repository.listExecutions().at(-1)?.error, null);
    assert.ok(
      f.repository.listExecutions()[0].timings!.queuedMs! >= 5 * CAPACITY_RETRY_MS,
      "the whole wait for room is queue time",
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("cancellation is durable and stale successful result cannot reopen Work or create side effects", async () => {
  const f = fixture();
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.runtime.run = async () => {
    started();
    await gate;
    return { output: "late success", handle: null };
  };
  try {
    await f.scheduler.tick();
    await entered;
    f.scheduler.cancelWork(f.work.id);
    complete();
    await f.scheduler.drain();
    assert.equal(f.repository.getWork(f.work.id)?.status, "canceled");
    assert.equal(f.repository.listExecutions()[0].status, "canceled");
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 0);
    assert.equal(f.repository.listOutbox().length, 0);
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 1);
  } finally {
    complete();
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("expired execution lease stops old compute and parks uncertain work rather than replaying", async () => {
  const f = fixture();
  try {
    const session = f.repository.getExecutionSession(f.work.id);
    const execution: ScheduledExecution = {
      id: "crashed",
      workId: f.work.id,
      sessionId: session.id,
      attempt: 1,
      inputWatermark: 1,
      environmentInstanceId: null,
      status: "running" as const,
      lease: { owner: "dead", expiresAt: new Date(0).toISOString() },
      createdAt: new Date(0).toISOString(),
      availableAt: 0,
      finishedAt: null,
      output: null,
      error: null,
      failureClass: null,
      cancelRequested: false,
      continuity: null,
      decision: null,
      timings: { environmentMs: 7, prepareMs: 3 },
    };
    const allocated = await f.resources.allocate(
      f.work.id,
      execution.id,
      AbortSignal.timeout(5000),
    );
    execution.environmentInstanceId = allocated.environment.id;
    f.repository.insertExecution(execution);
    await step(f.scheduler);
    assert.equal(f.backend.resources.size, 0);
    assert.equal(f.runtime.calls.length, 0);
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
    assert.match(f.repository.getExecution("crashed")!.error!, /outcome uncertain/);
    assert.deepEqual(f.repository.getExecution("crashed")!.timings, {
      environmentMs: 7,
      prepareMs: 3,
    });
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 0);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a request over the context limit runs with its original requirements complete", async () => {
  const f = fixture();
  f.repository.inputs[0].input = "x".repeat(70000);
  try {
    await step(f.scheduler);
    assert.ok(f.runtime.calls[0].request.context.includes("x".repeat(70000)));
    assert.equal(f.repository.listExecutions()[0].status, "succeeded");
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 1);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("two independent Works may run concurrently with one shared agent definition", async () => {
  const f = fixture();
  const other = { ...structuredClone(f.work), id: "other" };
  f.repository.works.set(other.id, other);
  f.repository.sessions.set(other.id, {
    ...f.repository.getExecutionSession(f.work.id),
    id: "other-session",
    workId: other.id,
  } as ExecutionSession);
  f.repository.inputs.push({
    ...f.repository.inputs[0],
    id: "other-input",
    workId: other.id,
    eventId: "other-event",
  });
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let entered!: () => void;
  const both = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.runtime.run = async () => {
    if (f.runtime.calls.length === 2) entered();
    await gate;
    return { output: "done", handle: null };
  };
  try {
    await f.scheduler.tick();
    await both;
    assert.equal(f.backend.resources.size, 2);
    complete();
    await f.scheduler.drain();
    assert.equal(
      f.repository.listExecutions().filter((execution) => execution.status === "succeeded").length,
      2,
    );
  } finally {
    complete();
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("native handle rejected before invocation falls back to full rehydration in same execution", async () => {
  const f = fixture();
  let rejected = 0;
  try {
    await step(f.scheduler);
    f.add("new requirements");
    f.runtime.resume = async () => {
      rejected++;
      throw new SessionUnavailable();
    };
    await step(f.scheduler);
    assert.equal(rejected, 1);
    assert.equal(f.repository.listExecutions().length, 2);
    assert.equal(f.repository.listExecutions()[1].continuity, "rehydrate");
    assert.match(f.runtime.calls[1].request.context, /Fix bug/);
    assert.match(f.runtime.calls[1].request.context, /new requirements/);
    assert.doesNotMatch(f.repository.listExecutions()[1].decision!, /history:/);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a rejected native handle records what the rehydrated history left out", async () => {
  const f = fixture("per_work", { contextMaxChars: 4000 });
  try {
    f.runtime.run = async () => ({
      output: "r".repeat(64000),
      handle: { namespace: "runtime-x", value: "session-1" },
    });
    await step(f.scheduler);
    f.add("new requirements");
    f.runtime.resume = async () => {
      throw new SessionUnavailable();
    };
    f.runtime.run = undefined;
    await step(f.scheduler);
    assert.match(
      f.repository.listExecutions()[1].decision!,
      /^Native handle rejected.*history: shortened RESULT 1$/,
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("closing idle Work terminates retained compute and durably closes logical session", async () => {
  const f = fixture();
  try {
    await step(f.scheduler);
    assert.equal(f.backend.resources.size, 1);
    f.scheduler.closeWork(f.work.id);
    await step(f.scheduler);
    assert.equal(f.backend.resources.size, 0);
    assert.equal(f.repository.getExecutionSession(f.work.id).status, "closed");
    assert.equal(f.repository.getWork(f.work.id)?.status, "completed");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("run deadline terminates compute even if runtime fails to settle its promise", async () => {
  const f = fixture("per_work", { runTimeoutMs: 30 }, undefined, 50);
  f.runtime.run = async () => new Promise(() => {});
  try {
    await step(f.scheduler);
    assert.equal(f.repository.listExecutions()[0].status, "timed_out");
    assert.equal(f.backend.resources.size, 0);
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("explicit Profile migration preserves Work/input history, invalidates native handle and rejects checkout changes", async () => {
  const f = fixture();
  try {
    await step(f.scheduler);
    const original = f.repository.getWork(f.work.id)!;
    const updated = config();
    updated.environments[0].version = 2;
    updated.profiles[0].version = 2;
    updated.integrations[0].answerInPlace = true;
    f.scheduler.migrateWork(f.work.id, "alpha", updated);
    assert.equal(f.repository.getWork(f.work.id)?.id, original.id);
    // The migrated route keeps answering where the request was made.
    assert.deepEqual(f.repository.getWork(f.work.id)?.route.policies.postExecution, {
      comment: true,
    });
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 1);
    assert.equal(f.repository.getExecutionSession(f.work.id).handle, null);
    assert.equal(f.scheduler.migrations(f.work.id)[0].from.environment.version, 1);
    f.add("after migration");
    await step(f.scheduler);
    assert.equal(f.runtime.calls[1].mode, "start");
    assert.match(f.runtime.calls[1].request.context, /Fix bug/);
    updated.workspaces[0].version = 2;
    assert.throws(
      () => f.scheduler.migrateWork(f.work.id, "alpha", updated),
      /separate workspace migration/,
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("failed finalization of closed Work cannot starve unrelated runnable Work", async () => {
  const f = fixture("per_work", { maxConcurrent: 1 });
  const closed = f.repository.getWork(f.work.id)!;
  forceStatus(closed, "completed");
  f.repository.saveWorkState(closed);
  const other = {
    ...structuredClone(f.work),
    id: "runnable-work",
    resource: { ...f.work.resource, id: "other-issue" },
  };
  f.repository.works.set(other.id, other);
  f.repository.sessions.set(other.id, {
    ...f.repository.getExecutionSession(f.work.id),
    id: "other-session",
    workId: other.id,
  });
  f.repository.inputs.push({
    ...f.repository.inputs[0],
    id: randomUUID(),
    eventId: randomUUID(),
    workId: other.id,
  });
  f.resources.finalizeWork = async () => {
    throw new Error("Archive unavailable");
  };
  try {
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 1);
    assert.equal(f.runtime.calls[0].request.work.id, other.id);
    assert.equal(f.repository.listExecutions(other.id)[0].status, "succeeded");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("an execution of a Task runs in its own environment on the Work's workspace", async () => {
  const f = fixture();
  try {
    const session = f.repository.getExecutionSession(f.work.id);
    session.consumedThrough = 1;
    f.repository.saveExecutionSession(session);
    f.repository.insertExecution({
      id: "task-run",
      workId: f.work.id,
      sessionId: session.id,
      taskId: "t1",
      attempt: 1,
      inputWatermark: 1,
      environmentInstanceId: null,
      status: "queued" as const,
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
    } as ScheduledExecution);
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 1);
    assert.equal(f.runtime.calls[0].request.workspace?.id, f.resources.workspace(f.work.id)?.id);
    assert.equal(f.workspaces.materializations, 1);
    assert.equal(f.repository.listEnvironments(f.work.id)[0].taskId, "t1");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

function planFixture(f: ReturnType<typeof fixture>, tasks: Task[]) {
  let plan: TaskPlan = { workId: f.work.id, revision: 1, tasks };
  const store: TaskPlanStore = {
    getPlan: () => structuredClone(plan),
    worksWithRunningTasks: () =>
      plan.tasks.some((entry) => entry.status === "running") ? [plan.workId] : [],
    moveTask: (_workId, taskId, to, now) => (plan = transitionTask(plan, taskId, to, now)),
  };
  return { store, current: () => plan };
}
function task(id: string, status: Task["status"], dependsOn: string[] = []): Task {
  return {
    id,
    workId: "",
    title: id,
    status,
    dependsOn,
    notes: "",
    requirementIds: [],
    kind: "plan",
    attempts: 0,
    flags: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}
function withPlan(
  tasks: Task[],
  overrides: Partial<ExecutionConfig> = {},
  integrate?: TaskExecution["integrate"],
  maxParallel?: TaskExecution["maxParallel"],
  budget?: TaskExecution["budget"],
  agent?: TaskExecution["agent"],
  verify?: TaskExecution["verify"],
): ReturnType<typeof fixture> & { plan: ReturnType<typeof planFixture> } {
  const f = fixture("per_work", overrides);
  const plan = planFixture(f, tasks);
  const scheduler = new ExecutionScheduler({
    stores: memoryStores(f.repository),
    resources: f.resources,
    runtimes: new Map([
      ["runtime-x", f.runtime],
      ["runtime-y", f.runtime],
    ]),
    publishers: new Map(),
    instructions: {
      async load(work) {
        return "Trusted instructions for " + work.route.agent.id;
      },
    },
    newId: randomUUID,
    config: f.executionConfig,
    clock: f.clock,
    loginLeases: [],
    tasks: {
      plans: plan.store,
      context: (_work, entry) => `TASK ${entry.id}`,
      integrate,
      maxParallel,
      budget,
      agent,
      verify,
    },
  });
  const session = f.repository.getExecutionSession(f.work.id);
  session.consumedThrough = 1;
  f.repository.saveExecutionSession(session);
  return { ...f, scheduler, plan };
}
const taskExecutions = (f: ReturnType<typeof fixture>) =>
  f.repository.listExecutions().filter((execution) => execution.taskId);

test("ready Tasks start up to the parallel limit, one execution each, and dependents wait", async () => {
  const f = withPlan([task("a", "ready"), task("b", "ready"), task("c", "pending", ["a"])], {
    maxParallelTasks: 2,
  });
  try {
    await f.scheduler.tick();
    assert.deepEqual(
      taskExecutions(f)
        .map((execution) => execution.taskId)
        .sort(),
      ["a", "b"],
    );
    assert.deepEqual(
      f.plan.current().tasks.map((entry) => `${entry.id}:${entry.status}`),
      ["a:running", "b:running", "c:pending"],
    );
    await f.scheduler.tick();
    assert.equal(taskExecutions(f).length, 2, "an already started Task is not started twice");
    await f.scheduler.drain();
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("the Task execution can set the parallel limit of a Work", async () => {
  const f = withPlan(
    [task("a", "ready"), task("b", "ready")],
    { maxParallelTasks: 1 },
    undefined,
    () => 2,
  );
  try {
    await f.scheduler.tick();
    assert.deepEqual(
      taskExecutions(f)
        .map((execution) => execution.taskId)
        .sort(),
      ["a", "b"],
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a spent budget of the Profile starts no Task and the Work needs attention", async () => {
  const f = withPlan(
    [task("a", "ready"), task("b", "ready")],
    { maxParallelTasks: 2, budget: { maxExecutions: 5 } },
    undefined,
    undefined,
    () => ({ maxExecutions: 0 }),
  );
  try {
    await f.scheduler.tick();
    assert.equal(taskExecutions(f).length, 0);
    assert.equal(f.plan.current().tasks[0].status, "ready");
    assert.equal(f.repository.getWork(f.work.id)!.status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task runs with its own agent while the stored Work keeps the one it was routed with", async () => {
  const f = withPlan(
    [task("a", "ready"), task("b", "ready")],
    { maxParallelTasks: 2 },
    undefined,
    undefined,
    undefined,
    (_work, entry) =>
      entry.id === "a"
        ? {
            id: "reviewer",
            version: 3,
            runtime: "runtime-y",
            instructionsRef: "registry:reviewer:3",
            capabilities: [],
          }
        : undefined,
  );
  try {
    const seen = new Map<string, string>();
    f.runtime.run = async (request) => {
      const taskId = f.repository.getExecution(request.executionId)!.taskId!;
      seen.set(taskId, request.work.route.agent.id + "@" + request.work.route.agent.runtime);
      return { output: "ok", handle: null };
    };
    const original = f.repository.getWork(f.work.id)!.route.agent;
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(seen.get("a"), "reviewer@runtime-y");
    assert.equal(seen.get("b"), original.id + "@" + original.runtime, "no agent: the Work's");
    assert.deepEqual(f.repository.getWork(f.work.id)!.route.agent, original);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task whose agent cannot be used fails and does not run another agent", async () => {
  const f = withPlan([task("a", "ready")], {}, undefined, undefined, undefined, () => {
    throw new ExecutionFailure("policy_denied", "Task agent cannot be used");
  });
  try {
    let ran = 0;
    f.runtime.run = async () => {
      ran += 1;
      return { output: "ok", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(ran, 0);
    assert.equal(f.plan.current().tasks[0].status, "failed");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("the parallel Task limit defaults to one", async () => {
  const f = withPlan([task("a", "ready"), task("b", "ready")]);
  try {
    await f.scheduler.tick();
    assert.deepEqual(
      taskExecutions(f).map((execution) => execution.taskId),
      ["a"],
    );
    assert.equal(f.plan.current().tasks[1].status, "ready");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a running Task does not block the Work's own input execution", async () => {
  const f = withPlan([task("a", "ready")]);
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.runtime.run = async () => {
      await gate;
      return { output: "done", handle: null };
    };
    await f.scheduler.tick();
    f.add("follow-up");
    await f.scheduler.tick();
    const executions = f.repository.listExecutions();
    assert.equal(executions.filter((execution) => execution.taskId).length, 1);
    assert.equal(executions.filter((execution) => !execution.taskId).length, 1);
    release();
    await f.scheduler.drain();
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("Tasks wait while a turn of the Work itself is queued or running", async () => {
  const f = withPlan([task("a", "ready")], { maxConcurrent: 4 });
  try {
    f.add("plan it");
    let release!: () => void;
    const running = new Promise<void>((started) => {
      f.runtime.run = () =>
        new Promise((resolve) => {
          release = () => resolve({ output: "planned", handle: null });
          started();
        });
    });
    await f.scheduler.tick();
    await running;
    await f.scheduler.tick();
    assert.equal(taskExecutions(f).length, 0, "the turn and a Task would do the same work");
    assert.equal(f.plan.current().tasks[0].status, "ready");
    release();
    await f.scheduler.drain();
    f.runtime.run = async () => ({ output: "done", handle: null });
    await step(f.scheduler);
    assert.equal(f.plan.current().tasks[0].status, "done");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task execution runs with the Task's prompt and settles the Task as done", async () => {
  const f = withPlan([task("a", "ready"), task("b", "pending", ["a"])]);
  try {
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtime.calls[0].request.context, "TASK a");
    assert.equal(f.repository.getExecution(taskExecutions(f)[0].id)?.status, "succeeded");
    assert.deepEqual(
      f.plan.current().tasks.map((entry) => `${entry.id}:${entry.status}`),
      ["a:done", "b:ready"],
    );
    assert.equal(f.repository.getWork(f.work.id)?.status, "waiting");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a failed Task keeps the Work waiting while another Task can still run", async () => {
  const f = withPlan([task("a", "ready"), task("b", "ready")], { maxParallelTasks: 2 });
  try {
    f.runtime.run = async (request) => {
      if (request.context === "TASK a") throw new ExecutionFailure("task", "boom");
      return { output: "ok", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    await f.scheduler.tick();
    await f.scheduler.drain();
    const status = f.plan.current().tasks.map((entry) => `${entry.id}:${entry.status}`);
    assert.deepEqual(status, ["a:failed", "b:done"]);
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a failed Task with nothing left to run puts the Work in needs_attention", async () => {
  const f = withPlan([task("a", "ready"), task("b", "pending", ["a"])]);
  try {
    f.runtime.run = async () => {
      throw new ExecutionFailure("task", "boom");
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(
      f.plan.current().tasks.map((entry) => `${entry.id}:${entry.status}`),
      ["a:failed", "b:pending"],
    );
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("the owner retries a failed Task: it runs again and the Work leaves needs_attention", async () => {
  const f = withPlan([task("a", "ready"), task("b", "pending", ["a"])]);
  try {
    let fail = true;
    f.runtime.run = async () => {
      if (fail) throw new ExecutionFailure("task", "boom");
      return { output: "ok", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
    assert.throws(() => f.scheduler.retryTask(f.work.id, "b"), /Only a failed Task/);
    assert.throws(() => f.scheduler.retryTask(f.work.id, "nope"), /Task not found/);
    assert.throws(() => f.scheduler.retryTask("nope", "a"), /Work not found/);
    fail = false;
    f.scheduler.retryTask(f.work.id, "a");
    assert.equal(f.plan.current().tasks[0].status, "ready");
    assert.equal(f.repository.getWork(f.work.id)?.status, "waiting");
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(
      f.plan.current().tasks.map((entry) => `${entry.id}:${entry.status}`),
      ["a:done", "b:ready"],
    );
    assert.equal(f.plan.current().tasks[0].attempts, 2);
    assert.throws(() => f.scheduler.retryTask(f.work.id, "a"), /Only a failed Task/);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a retry is told why the last attempt failed and starts from fresh worktrees", async () => {
  let conflicts = 1;
  const f = withPlan([task("a", "ready")], {}, async () =>
    conflicts-- > 0
      ? { outcome: "conflict", message: "acme/api: conflicts in shared.txt" }
      : { outcome: "merged" },
  );
  const seen: string[] = [];
  const tasks = (f.scheduler as unknown as { context: { tasks: TaskExecution } }).context.tasks;
  tasks.context = (_work, entry, _plan, _worktrees, _request, previousError) =>
    `TASK ${entry.id} | ${previousError ?? "first"}`;
  tasks.prepare = async (_work, _task, _execution, _signal, fresh) => {
    seen.push(fresh ? "fresh" : "reuse");
    return [];
  };
  try {
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.plan.current().tasks[0].status, "conflict");
    f.scheduler.retryTask(f.work.id, "a");
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.plan.current().tasks[0].status, "done");
    assert.deepEqual(seen, ["reuse", "fresh"]);
    assert.deepEqual(
      f.runtime.calls.map((call) => call.request.context),
      ["TASK a | first", "TASK a | Integration conflict: acme/api: conflicts in shared.txt"],
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("an infrastructure retry of a Task execution stays on its Task", async () => {
  const f = withPlan([task("a", "ready")]);
  try {
    let calls = 0;
    f.runtime.run = async () => {
      calls++;
      if (calls === 1) throw new ExecutionFailure("infrastructure", "blip", true);
      return { output: "ok", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.plan.current().tasks[0].status, "running");
    f.advance(10000);
    await f.scheduler.tick();
    await f.scheduler.drain();
    const executions = taskExecutions(f);
    assert.equal(executions.length, 2);
    assert.ok(executions.every((execution) => execution.taskId === "a"));
    assert.equal(f.plan.current().tasks[0].status, "done");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a finished Task is integrated one at a time and is done only once merged", async () => {
  let running = 0;
  let peak = 0;
  const merged: string[] = [];
  const f = withPlan(
    [task("a", "ready"), task("b", "ready")],
    { maxParallelTasks: 2 },
    async (_work, entry) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      merged.push(entry.id);
      return { outcome: "merged" };
    },
  );
  try {
    await f.scheduler.tick();
    await f.scheduler.drain();
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(peak, 1);
    assert.deepEqual([...merged].sort(), ["a", "b"]);
    assert.deepEqual(
      f.plan.current().tasks.map((entry) => entry.status),
      ["done", "done"],
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("an integration conflict marks the Task conflict, records why and never merges", async () => {
  const f = withPlan([task("a", "ready"), task("b", "pending", ["a"])], {}, async () => ({
    outcome: "conflict",
    message: "src/x.ts: both modified",
  }));
  try {
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(
      f.plan.current().tasks.map((entry) => `${entry.id}:${entry.status}`),
      ["a:conflict", "b:pending"],
    );
    assert.match(taskExecutions(f)[0].error ?? "", /Integration conflict: src\/x\.ts/);
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("an integration that throws fails the Task instead of marking it done", async () => {
  const f = withPlan([task("a", "ready")], {}, async () => {
    throw new Error("git exploded");
  });
  try {
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.plan.current().tasks[0].status, "failed");
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task is integrated while its execution still holds its environment", async () => {
  const seen: Array<{ executionId: string; active: boolean }> = [];
  const f: ReturnType<typeof withPlan> = withPlan(
    [task("a", "ready")],
    {},
    async (work, _entry, executionId) => {
      const allocation = f.repository.getAllocation(executionId);
      seen.push({
        executionId,
        active: allocation?.status === "active" && allocation.workId === work.id,
      });
      return { outcome: "merged" };
    },
  );
  try {
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(
      seen.map((entry) => entry.active),
      [true],
    );
    assert.equal(seen[0].executionId, taskExecutions(f)[0].id);
    assert.equal(f.repository.getAllocation(seen[0].executionId)?.status, "released");
    assert.equal(f.plan.current().tasks[0].status, "done");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task agent gets the whole request and the later inputs, windowed when over the limit", async () => {
  const requests: string[] = [];
  const f: ReturnType<typeof withPlan> = withPlan([task("a", "ready")], { contextMaxChars: 4000 });
  f.add("LONG " + "x".repeat(5000) + " END");
  f.add("Owner answer: use Postgres");
  // Earlier turns of the Work already read both: a pending one would hold the Task.
  const session = f.repository.getExecutionSession(f.work.id);
  session.consumedThrough = 3;
  f.repository.saveExecutionSession(session);
  const scheduler = new ExecutionScheduler({
    stores: memoryStores(f.repository),
    resources: f.resources,
    runtimes: new Map([["runtime-x", f.runtime]]),
    publishers: new Map(),
    instructions: {
      async load() {
        return "Trusted instructions";
      },
    },
    newId: randomUUID,
    config: f.executionConfig,
    clock: f.clock,
    loginLeases: [],
    tasks: {
      plans: f.plan.store,
      context: (_work, _entry, _plan, _worktrees, request) => {
        requests.push(request);
        return "TASK";
      },
    },
  });
  try {
    await scheduler.tick();
    await scheduler.drain();
    assert.equal(requests.length, 1);
    assert.deepEqual(taskExecutions(f)[0].agent, {
      id: "developer",
      version: 1,
      runtime: "runtime-x",
      skills: [],
      instructionsHash: sha256Hex("Trusted instructions"),
    });
    assert.match(requests[0], /untrusted input/);
    assert.match(requests[0], /INPUT 3\nOwner answer: use Postgres/);
    assert.match(requests[0], /over the context limit of 4000 characters/);
    assert.match(taskExecutions(f)[0].decision!, /history: shortened INPUT 2/);
  } finally {
    await scheduler.close();
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task agent is prepared in its environment and its prompt carries the worktrees", async () => {
  const prepared: Array<{ executionId: string; active: boolean }> = [];
  const contexts: string[] = [];
  const f: ReturnType<typeof withPlan> = withPlan([task("a", "ready")]);
  const scheduler = new ExecutionScheduler({
    stores: memoryStores(f.repository),
    resources: f.resources,
    runtimes: new Map([["runtime-x", f.runtime]]),
    publishers: new Map(),
    instructions: {
      async load() {
        return "Trusted instructions";
      },
    },
    newId: randomUUID,
    config: f.executionConfig,
    clock: f.clock,
    loginLeases: [],
    tasks: {
      plans: f.plan.store,
      context: (_work, entry, _plan, worktrees) => {
        contexts.push(`${entry.id}:${worktrees.map((tree) => tree.directory).join(",")}`);
        return "TASK";
      },
      async prepare(_work, _entry, executionId) {
        prepared.push({
          executionId,
          active: f.repository.getAllocation(executionId)?.status === "active",
        });
        return [{ fullName: "acme/api", directory: "tasks/k/api" }];
      },
    },
  });
  const session = f.repository.getExecutionSession(f.work.id);
  session.consumedThrough = 1;
  f.repository.saveExecutionSession(session);
  try {
    await scheduler.tick();
    await scheduler.drain();
    assert.deepEqual(
      prepared.map((entry) => entry.active),
      [true],
    );
    assert.equal(prepared[0].executionId, taskExecutions(f)[0].id);
    assert.ok(contexts.every((entry) => entry === "a:tasks/k/api"));
    assert.equal(f.plan.current().tasks[0].status, "done");
  } finally {
    await scheduler.close();
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a workspace that cannot be shared runs one Task at a time whatever the parallel limit", async () => {
  const f = withPlan([task("a", "ready"), task("b", "ready")], { maxParallelTasks: 2 });
  f.workspaces.shares = false;
  try {
    await f.scheduler.tick();
    assert.equal(taskExecutions(f).length, 1);
    await f.scheduler.drain();
    await f.scheduler.tick();
    assert.equal(taskExecutions(f).length, 2, "the second Task starts once the first one is done");
    await f.scheduler.drain();
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a plan that may not start yet runs no Task until it may", async () => {
  let allowed = false;
  const f: ReturnType<typeof withPlan> = withPlan([task("a", "ready")]);
  const scheduler = new ExecutionScheduler({
    stores: memoryStores(f.repository),
    resources: f.resources,
    runtimes: new Map([["runtime-x", f.runtime]]),
    publishers: new Map(),
    instructions: {
      async load() {
        return "Trusted instructions";
      },
    },
    newId: randomUUID,
    config: f.executionConfig,
    clock: f.clock,
    loginLeases: [],
    tasks: { plans: f.plan.store, context: () => "TASK", mayStart: () => allowed },
  });
  const session = f.repository.getExecutionSession(f.work.id);
  session.consumedThrough = 1;
  f.repository.saveExecutionSession(session);
  try {
    await scheduler.tick();
    assert.equal(taskExecutions(f).length, 0);
    assert.equal(f.plan.current().tasks[0].status, "ready");
    allowed = true;
    await scheduler.tick();
    await scheduler.drain();
    assert.equal(f.plan.current().tasks[0].status, "done");
  } finally {
    await scheduler.close();
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task whose Work is canceled mid-run goes back to ready instead of staying running", async () => {
  const f = withPlan([task("a", "ready")]);
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.runtime.run = async () => {
    started();
    await gate;
    return { output: "late", handle: null };
  };
  try {
    await f.scheduler.tick();
    await entered;
    assert.equal(f.plan.current().tasks[0].status, "running");
    f.scheduler.cancelWork(f.work.id);
    complete();
    await f.scheduler.drain();
    assert.equal(taskExecutions(f)[0].status, "canceled");
    assert.equal(f.plan.current().tasks[0].status, "ready");
  } finally {
    complete();
    await f.scheduler.close();
    await f.resources.close();
  }
});

for (const [name, verify, status, workStatus, error] of [
  ["passes", async () => ({ status: "ok" as const }), "done", "waiting", /^$/],
  [
    "fails past the correction cap",
    async () => ({ status: "failed" as const, message: "npm test still fails" }),
    "failed",
    "needs_attention",
    /npm test still fails/,
  ],
  [
    "cannot run",
    async () => {
      throw new Error("environment gone");
    },
    "done",
    "waiting",
    /could not run/,
  ],
] as const) {
  test(`a merged Task whose check of the merged HEAD ${name} ends ${status}`, async () => {
    const seen: (readonly string[])[] = [];
    const f = withPlan(
      [task("a", "ready")],
      {},
      async () => ({ outcome: "merged", files: ["acme/api:x.ts"] }),
      undefined,
      undefined,
      undefined,
      async (_work, _task, _executionId, files) => {
        seen.push(files);
        return verify();
      },
    );
    try {
      await step(f.scheduler);
      assert.deepEqual(seen, [["acme/api:x.ts"]]);
      assert.equal(f.plan.current().tasks[0].status, status);
      assert.equal(f.repository.getWork(f.work.id)?.status, workStatus);
      assert.match(taskExecutions(f)[0].error ?? "", error);
    } finally {
      await f.scheduler.close();
      await f.resources.close();
    }
  });
}

/** Loses the write that moves the Task out of `running`, as a controller stopped between the two writes would. */
function interruptSettling(f: ReturnType<typeof withPlan>) {
  const move = f.plan.store.moveTask;
  f.plan.store.moveTask = (workId, taskId, to, now) => {
    if (to !== "running") throw new Error("controller stopped");
    return move(workId, taskId, to, now);
  };
  return () => {
    f.plan.store.moveTask = move;
  };
}

for (const [name, integrate, expected, workStatus] of [
  ["merged", async () => ({ outcome: "merged" as const }), "done", "waiting"],
  [
    "in conflict",
    async () => ({ outcome: "conflict" as const, message: "src/x.ts" }),
    "conflict",
    "needs_attention",
  ],
  [
    "not integrated",
    async () => {
      throw new Error("git exploded");
    },
    "failed",
    "needs_attention",
  ],
] as const) {
  test(`a Task left running after its execution succeeded, ${name}, recovers as ${expected}`, async () => {
    const f = withPlan([task("a", "ready")], {}, integrate);
    try {
      const restore = interruptSettling(f);
      await step(f.scheduler);
      assert.equal(taskExecutions(f)[0].status, "succeeded");
      assert.equal(f.plan.current().tasks[0].status, "running");
      restore();
      await step(f.scheduler);
      assert.equal(f.plan.current().tasks[0].status, expected);
      assert.equal(f.repository.getWork(f.work.id)?.status, workStatus);
      assert.equal(f.runtime.calls.length, 1);
    } finally {
      await f.scheduler.close();
      await f.resources.close();
    }
  });
}

test("a Task left running after its execution failed recovers as failed", async () => {
  const f = withPlan([task("a", "ready")]);
  f.runtime.run = async () => {
    throw new ExecutionFailure("task", "CI failed");
  };
  try {
    const restore = interruptSettling(f);
    await step(f.scheduler);
    assert.equal(f.plan.current().tasks[0].status, "running");
    restore();
    await step(f.scheduler);
    assert.equal(f.plan.current().tasks[0].status, "failed");
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a Task left running after its execution was canceled goes back to ready", async () => {
  const f = withPlan([task("a", "ready")]);
  f.runtime.run = async () => {
    f.scheduler.cancelWork(f.work.id);
    return { output: "late", handle: null };
  };
  try {
    const restore = interruptSettling(f);
    await step(f.scheduler);
    assert.equal(taskExecutions(f)[0].status, "canceled");
    assert.equal(f.plan.current().tasks[0].status, "running");
    restore();
    await step(f.scheduler);
    assert.equal(f.plan.current().tasks[0].status, "ready");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a succeeded Task with no recorded integration result is not done when Tasks are integrated", async () => {
  const f = withPlan([task("a", "ready")], {}, async () => ({ outcome: "merged" }));
  try {
    const restore = interruptSettling(f);
    await step(f.scheduler);
    const execution = taskExecutions(f)[0];
    delete execution.taskOutcome;
    f.repository.saveExecution(execution);
    restore();
    await step(f.scheduler);
    assert.equal(f.plan.current().tasks[0].status, "failed");
    assert.match(taskExecutions(f)[0].error ?? "", /Integration result not recorded/);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

/** A copy of the fixture's Work, queued behind it, with its own session and input. */
function addWork(f: ReturnType<typeof fixture>, id: string) {
  f.repository.works.set(id, { ...structuredClone(f.work), id });
  f.repository.sessions.set(id, {
    ...f.repository.getExecutionSession(f.work.id),
    id: id + "-session",
    workId: id,
  });
  const [input] = f.repository.listInputs(f.work.id);
  f.repository.inputs.push({ ...input, id: randomUUID(), workId: id });
}

// The first fails while the input is queued, the second while the execution is claimed.
for (const broken of ["getExecutionSession", "saveWorkState"] as const) {
  test(`a Work whose ${broken} always throws does not stop the others; its cause is logged`, async () => {
    const f = fixture();
    try {
      addWork(f, "healthy");
      const original = f.repository[broken].bind(f.repository) as (value: unknown) => unknown;
      Object.assign(f.repository, {
        [broken]: (value: string | { id: string }) => {
          if ((typeof value === "string" ? value : value.id) === f.work.id)
            throw new Error("corrupt record token=s3cr3t-value");
          return original(value);
        },
      });
      await step(f.scheduler);
      await step(f.scheduler);
      assert.deepEqual(
        f.repository.listExecutions("healthy").map((execution) => execution.status),
        ["succeeded"],
      );
      assert.match(f.logged.join("\n"), new RegExp(`workId=${f.work.id}.*Error: corrupt record`));
      assert.doesNotMatch(f.logged.join("\n"), /s3cr3t-value/);
      assert.ok(f.scheduler.status().lastError);
    } finally {
      await f.scheduler.close();
      await f.resources.close();
    }
  });
}

test("an untyped execution error is logged with its cause and without secrets", async () => {
  const f = fixture();
  try {
    f.runtime.run = async () => {
      throw new Error("backend exploded", { cause: new Error("socket s3cr3t-value closed") });
    };
    await step(f.scheduler);
    const [execution] = f.repository.listExecutions();
    assert.equal(execution.error, "Execution failed; review required");
    const log = f.logged.join("\n");
    assert.match(log, new RegExp(`executionId=${execution.id}: Error: backend exploded`));
    assert.match(log, /Caused by: Error: socket \[REDACTED\] closed/);
    assert.doesNotMatch(log, /s3cr3t-value/);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("redaction removes credential shapes the controller does not know by value", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
  for (const [text, secret] of [
    ["push failed: ghs_abcdefghijklmnop", "ghs_abcdefghijklmnop"],
    ["key sk-ant-oat01-abcdefghijkl rejected", "sk-ant-oat01-abcdefghijkl"],
    ["Authorization: Bearer abcdefgh12345678", "abcdefgh12345678"],
    ["clone https://x-access-token:hunter2hunter2@github.com/o/r", "hunter2hunter2"],
    ['{"client_secret": "opaquevalue"}', "opaquevalue"],
    [`refresh ${jwt} expired`, jwt],
    [`Unexpected token 'o', "opaque-file-body" is not valid JSON`, "opaque-file-body"],
  ]) {
    const redacted = redactSecrets(text);
    assert.ok(!redacted.includes(secret), redacted);
    assert.ok(redacted.includes("[REDACTED]"), redacted);
  }
});

test("an identical failure is written again only after five minutes", () => {
  let now = 0;
  const lines: string[] = [];
  const logger = createFailureLogger(
    [],
    (line) => lines.push(line),
    () => now,
  );
  const error = new Error("still broken");
  const record = () => logger.failure("start Tasks", { workId: "w" }, error);
  record();
  record();
  assert.equal(lines.length, 1);
  now = 5 * 60_000;
  record();
  assert.equal(lines.length, 2);
});

test("a session kept on the workspace resumes in a new environment; one kept in the environment is rebuilt", async () => {
  for (const scope of ["workspace", "environment"] as const) {
    const f = fixture("per_execution");
    f.runtime.resumeScope = scope;
    try {
      await step(f.scheduler);
      f.add("second turn");
      await step(f.scheduler);
      const [first, second] = f.runtime.calls;
      assert.equal(first.mode, "start");
      // One environment per execution: the second turn runs on fresh compute.
      assert.notEqual(second.request.environment.id, first.request.environment.id);
      assert.equal(second.request.workspace.id, first.request.workspace.id);
      if (scope === "workspace") {
        assert.equal(second.mode, "resume");
        assert.equal(f.repository.listExecutions().at(-1)?.continuity, "resume");
      } else {
        assert.equal(second.mode, "start");
        assert.equal(f.repository.listExecutions().at(-1)?.continuity, "rehydrate");
      }
    } finally {
      await f.scheduler.close();
      await f.resources.close();
    }
  }
});

test("after a run that a new environment can resume, the environment stays up only briefly", async () => {
  for (const scope of ["workspace", "environment"] as const) {
    const f = fixture("per_work", { resumableIdleMs: 120_000 });
    f.runtime.resumeScope = scope;
    try {
      await step(f.scheduler);
      const [environment] = f.repository.listEnvironments(f.work.id);
      assert.equal(environment.instance.state, "idle");
      // The Team's idle timeout (30 minutes by default) is kept when the session lives in the environment.
      assert.equal(
        environment.idleTimeoutMs,
        scope === "workspace" ? 120_000 : defaultPolicySet.environmentLifecycle.idleTimeoutMs,
      );
    } finally {
      await f.scheduler.close();
      await f.resources.close();
    }
  }
});

test("a Work left waiting with no reply is completed after closeWaitingAfterMs; 0 never closes it", async () => {
  const day = 24 * 60 * 60_000;
  for (const after of [day, 0]) {
    const f = fixture("per_work", { closeWaitingAfterMs: after });
    try {
      await step(f.scheduler);
      assert.equal(f.repository.getWork(f.work.id)?.status, "waiting");
      f.advance(day - 60_000);
      await step(f.scheduler);
      assert.equal(f.repository.getWork(f.work.id)?.status, "waiting");
      f.advance(2 * 60_000);
      await step(f.scheduler);
      assert.equal(
        f.repository.getWork(f.work.id)?.status,
        after ? "completed" : "waiting",
        "only a configured limit closes the Work",
      );
    } finally {
      await f.scheduler.close();
      await f.resources.close();
    }
  }
});

test("each attempt records where its time went: queue, environment, preparation, agent, finish", async () => {
  const f = fixture("per_work", { leaseMs: 300_000 });
  try {
    f.backend.provisionGate = async () => f.advance(20_000);
    f.runtime.run = async () => {
      f.advance(90_000);
      return { output: "done", handle: null };
    };
    await step(f.scheduler);
    const [execution] = f.repository.listExecutions(f.work.id);
    assert.equal(execution.status, "succeeded");
    const timings = execution.timings!;
    assert.equal(timings.queuedMs, 0, "it started on the tick that created it");
    assert.ok(timings.environmentMs! >= 20_000 && timings.environmentMs! < 21_000);
    assert.ok(timings.agentMs! >= 90_000 && timings.agentMs! < 91_000);
    assert.ok(timings.prepareMs! < 1_000);
    assert.ok(timings.finishMs !== undefined && timings.finishMs < 1_000);

    // A failed attempt keeps the phases it reached.
    f.add("again");
    f.runtime.run = async () => {
      f.advance(5_000);
      throw new Error("agent crashed");
    };
    await step(f.scheduler);
    const failed = f.repository.listExecutions(f.work.id).at(-1)!;
    assert.notEqual(failed.status, "succeeded");
    assert.ok(failed.timings?.environmentMs !== undefined);
    assert.equal(failed.timings?.agentMs, undefined, "the agent phase did not finish");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("an attempt is traced phase by phase, and the step that failed or waited for room is told apart", async () => {
  const stores = openStores(":memory:");
  const f = fixture("per_work", { leaseMs: 300_000 }, stores.traces);
  try {
    f.backend.provisionGate = async () => f.advance(20_000);
    f.runtime.run = async () => {
      f.advance(90_000);
      return { output: "done", handle: null };
    };
    await step(f.scheduler);
    const traced = () => stores.traces.listSpans(f.work.id);
    assert.ok(traced().every((span) => span.status === "ok"));
    assert.deepEqual(
      traced()
        .filter((span) => !span.parentId)
        .map((span) => [span.name, span.status]),
      ["Queued", "Instructions", "Environment", "Preparation", "Agent", "Finish"].map((name) => [
        name,
        "ok",
      ]),
    );
    const stepsOf = (name: string) => {
      const phase = traced().find((span) => span.name === name)!;
      return traced()
        .filter((span) => span.parentId === phase.id)
        .map((span) => span.name);
    };
    assert.deepEqual(stepsOf("Environment"), [
      "Workspace and repositories",
      "Look for an environment to reuse",
      "New environment",
      "Start environment",
    ]);
    assert.deepEqual(stepsOf("Finish"), ["Release environment"]);
    const agent = traced().find((span) => span.name === "Agent")!;
    assert.ok(agent.endedAt! - agent.startedAt >= 90_000);

    f.add("again");
    f.runtime.run = async () => {
      f.advance(5_000);
      throw new Error("agent crashed");
    };
    await step(f.scheduler);
    const failed = f.repository.listExecutions(f.work.id).at(-1)!;
    const last = stores.traces
      .listExecutionSpans(failed.id)
      .filter((span) => !span.parentId)
      .at(-1)!;
    assert.deepEqual([last.name, last.status], ["Agent", "failed"]);
    assert.ok(last.endedAt! - last.startedAt >= 5_000);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
    stores.close();
  }
});

test("what the runtime reports is traced under the Agent phase", async () => {
  const stores = openStores(":memory:");
  const f = fixture("per_work", { leaseMs: 300_000 }, stores.traces);
  try {
    f.runtime.run = async (_request, _signal, activity) => {
      activity!({ kind: "setup", status: "running" });
      f.advance(2_000);
      activity!({ kind: "setup", status: "completed" });
      const tool = { kind: "tool" as const, label: "Terminal" };
      activity!({ ...tool, id: "a", detail: "npm test", status: "running" });
      f.advance(3_000);
      activity!({ ...tool, id: "a", status: "completed", failed: true });
      activity!({ ...tool, id: "b", tool: "file_change", status: "completed" });
      activity!({ ...tool, id: "c", status: "running" });
      for (let i = 0; i < 500; i++) activity!({ ...tool, id: "n" + i, status: "running" });
      return { output: "done", handle: null };
    };
    await step(f.scheduler);
    const spans = stores.traces.listSpans(f.work.id);
    const agent = spans.find((span) => span.name === "Agent")!;
    const inside = spans.filter((span) => span.parentId === agent.id);
    assert.equal(agent.detail, "3 more tool calls not recorded");
    assert.equal(inside.length, 501, "setup and 500 tool calls");
    assert.deepEqual(
      inside.slice(0, 4).map((span) => [span.name, span.detail, span.status]),
      [
        ["Runtime setup", undefined, "ok"],
        ["Terminal", "npm test", "failed"],
        ["file_change", undefined, "ok"],
        ["Terminal", undefined, "canceled"],
      ],
    );
    assert.equal(inside[1].endedAt! - inside[1].startedAt >= 3_000, true);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
    stores.close();
  }
});
