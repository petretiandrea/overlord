import { openStores } from "./fixtures/sqlite.js";
import type { TraceRepository } from "@overlord/core/application";
import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  EnvironmentService,
  ExecutionScheduler,
  IngestEvent,
  type ExternalActionPublisher,
} from "@overlord/core/application";
import {
  defaultExecutionConfig,
  EnvironmentError,
  ExecutionFailure,
  ExplicitExternalWrites,
  type ExternalAction,
} from "@overlord/core/domain";
import {
  config,
  event,
  MemoryIngestionRepository,
  profileRuntime,
} from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime, MemoryExecutionRepository } from "./fixtures/executions.js";

function fixture(publisher: ExternalActionPublisher, allow = true, traces?: TraceRepository) {
  let now = Date.now();
  const intake = new MemoryIngestionRepository();
  const settings = config();
  profileRuntime(settings, { postExecution: { comment: true } });
  new IngestEvent(memoryStores(intake), settings, randomUUID).execute(event());
  const work = intake.works[0];
  const repository = new MemoryExecutionRepository();
  repository.works.set(work.id, work);
  repository.inputs.push(...intake.inputs);
  repository.sessions.set(work.id, {
    ...intake.sessions[0],
    consumedThrough: 0,
    instructionsSnapshot: null,
    handleEnvironmentId: null,
  });
  const runtime = new FakeRuntime(),
    workspaces = new FakeWorkspaces();
  const resources = new EnvironmentService({
    stores: memoryStores(repository),
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces,
    newId: randomUUID,
    hash: (value) => value,
    clock: () => now,
  });
  const scheduler = new ExecutionScheduler({
    stores: { ...memoryStores(repository), traces },
    resources,
    runtimes: new Map([["runtime-x", runtime]]),
    publishers: new Map([["main", publisher]]),
    instructions: {
      async load() {
        return "Instructions";
      },
    },
    newId: randomUUID,
    config: {
      ...structuredClone(defaultExecutionConfig),
      allowedActions: allow ? ["resource.comment"] : [],
      leaseMs: 1000,
    },
    clock: () => now,
  });
  return {
    work,
    repository,
    resources,
    scheduler,
    runtime,
    workspaces,
    advance: () => {
      now += 10000;
    },
  };
}
test("a delivery after the run is traced, with whether it succeeded", async () => {
  const stores = openStores(":memory:");
  let fail = true;
  const f = fixture(
    {
      deliveryGuarantee: "idempotent",
      supports: () => true,
      async publish() {
        if (fail) throw new Error("tracker down");
        return { externalId: "1" };
      },
    },
    true,
    stores.traces,
  );
  try {
    await step(f.scheduler); // the run
    await step(f.scheduler); // the first delivery
    fail = false;
    f.advance();
    await step(f.scheduler);
    assert.deepEqual(
      stores.traces
        .listSpans(f.work.id)
        .filter((span) => span.kind === "publish")
        .map((span) => [span.name, span.detail, span.status]),
      [
        ["Publish: resource comment", "main", "failed"],
        ["Publish: resource comment", "main", "ok"],
      ],
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
    stores.close();
  }
});

async function step(scheduler: ExecutionScheduler) {
  await scheduler.tick();
  await scheduler.drain();
}

test("public progress persists and publishes while runtime waits, deduplicated before final response", async () => {
  const delivered: string[] = [];
  let notify!: (event: import("@overlord/core/domain").RuntimeActivity) => void;
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const f = fixture({
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish(action) {
      delivered.push(action.attributes.body);
    },
  });
  f.runtime.start = async (_request, _signal, sink) => {
    notify = sink!;
    started();
    await waiting;
    return { output: "Done", handle: null };
  };
  try {
    await f.scheduler.tick();
    await ready;
    notify({ kind: "message", id: "m1", text: "Checking CI", forward: false });
    const message = { kind: "message", id: "m1", text: "Checking CI", forward: true } as const;
    notify(message);
    notify(message);
    // Let immediate publisher run before runtime completes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(delivered, ["Checking CI"]);
    assert.equal(f.repository.listExecutions()[0].activity?.messages.length, 1);
    finish();
    await f.scheduler.drain();
    await step(f.scheduler);
    assert.deepEqual(delivered, ["Checking CI", "Done"]);
    notify({ kind: "message", id: "late", text: "Stale callback", forward: true });
    assert.equal(f.repository.listExecutions()[0].activity?.messages.length, 1);
  } finally {
    finish();
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("a delivery the provider delayed waits until it says, not seconds", async () => {
  let attempts = 0;
  let retryAt = 0;
  const f = fixture({
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish() {
      if (attempts++) return;
      const failure = new ExecutionFailure("infrastructure", "rate limited", true);
      failure.retryAt = retryAt = Date.now() + 45000;
      throw failure;
    },
  });
  try {
    await step(f.scheduler); // the run
    await step(f.scheduler); // the refused delivery
    const record = () => f.repository.listOutbox()[0];
    assert.equal(record().status, "pending");
    assert.equal(record().availableAt, retryAt);
    assert.match(record().error!, /retry after/i);
    f.advance(); // 10s: past the usual backoff, before the provider's time
    await step(f.scheduler);
    assert.equal(attempts, 1);
    for (let i = 0; i < 4; i++) f.advance();
    await step(f.scheduler);
    assert.equal(attempts, 2);
    assert.equal(record().status, "succeeded");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("only exhausted retries enqueue one durable failure notification, never intermediate attempts", async () => {
  const delivered: string[] = [];
  const f = fixture({
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish(action) {
      delivered.push(action.attributes.body);
    },
  });
  f.runtime.run = async () => {
    throw new ExecutionFailure("infrastructure", "GitHub App API failed (403)", true);
  };
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      await step(f.scheduler);
      assert.equal(f.repository.listOutbox().length, attempt < 3 ? 0 : 1);
      f.advance();
    }
    const failed = f.repository.listExecutions().at(-1)!;
    const notification = f.repository.listOutbox()[0];
    assert.equal(notification.action.idempotencyKey, failed.id + ":failure");
    assert.equal(notification.action.attributes.severity, "error");
    assert.match(notification.action.attributes.body, /GitHub App API failed \(403\)/);
    assert.match(notification.action.attributes.body, /Attempt 3/);
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 0);
    await step(f.scheduler);
    await step(f.scheduler);
    assert.equal(delivered.length, 1);
    assert.equal(f.repository.listOutbox()[0].status, "succeeded");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("pre-runtime workspace denial notifies origin even before workspace exists", async () => {
  let delivered = 0;
  const f = fixture({
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish(action) {
      assert.match(action.attributes.body, /Workspace inaccessible/);
      delivered++;
    },
  });
  f.workspaces.materialize = async () => {
    throw new EnvironmentError("policy_denied", "Workspace inaccessible");
  };
  try {
    await step(f.scheduler);
    assert.equal(f.runtime.calls.length, 0);
    assert.equal(f.resources.workspace(f.work.id), null);
    assert.equal(f.repository.listOutbox().length, 1);
    await step(f.scheduler);
    assert.equal(delivered, 1);
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("timeout sends final error notification; explicit cancellation does not report failure", async () => {
  const publisher: ExternalActionPublisher = {
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish() {},
  };
  const timed = fixture(publisher);
  timed.scheduler.config.runTimeoutMs = 20;
  timed.runtime.run = async (_request, signal) =>
    new Promise((_resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  try {
    await step(timed.scheduler);
    assert.equal(timed.repository.listExecutions()[0].status, "timed_out");
    assert.match(timed.repository.listOutbox()[0].action.attributes.body, /maximum time reached/);
  } finally {
    await timed.scheduler.close();
    await timed.resources.close();
  }
  const stopped = fixture(publisher);
  stopped.runtime.run = async () => {
    stopped.scheduler.cancelWork(stopped.work.id);
    throw new ExecutionFailure("runtime", "Canceled");
  };
  try {
    await step(stopped.scheduler);
    assert.equal(stopped.repository.listOutbox().length, 0);
    assert.equal(stopped.repository.getWork(stopped.work.id)?.status, "canceled");
  } finally {
    await stopped.scheduler.close();
    await stopped.resources.close();
  }
});

test("execution completion atomically records output, input watermark and one external intent", async () => {
  const delivered = new Set<string>();
  const publisher: ExternalActionPublisher = {
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish(action) {
      delivered.add(action.idempotencyKey);
    },
  };
  const f = fixture(publisher);
  try {
    await step(f.scheduler);
    const execution = f.repository.listExecutions()[0];
    const intent = f.repository.listOutbox()[0];
    assert.equal(execution.status, "succeeded");
    assert.equal(f.repository.getExecutionSession(f.work.id).consumedThrough, 1);
    assert.equal(intent.status, "pending");
    await step(f.scheduler);
    await step(f.scheduler);
    assert.equal(delivered.size, 1);
    assert.equal(f.repository.listOutbox().length, 1);
    assert.equal(f.repository.listOutbox()[0].status, "succeeded");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("approval denies external write while preserving successful execution result", async () => {
  let calls = 0;
  const publisher: ExternalActionPublisher = {
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish() {
      calls++;
    },
  };
  const f = fixture(publisher, false);
  try {
    await step(f.scheduler);
    await step(f.scheduler);
    assert.equal(calls, 0);
    assert.equal(f.repository.listExecutions()[0].status, "succeeded");
    assert.equal(f.repository.getWork(f.work.id)?.status, "needs_attention");
    assert.equal(f.repository.listOutbox()[0].status, "failed");
    assert.throws(
      () => f.scheduler.retryAction(f.repository.listOutbox()[0].action.id),
      /not authorized/,
    );
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("idempotent publisher retries lost response without duplicate effects", async () => {
  const effects = new Set<string>();
  let calls = 0;
  const publisher: ExternalActionPublisher = {
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish(action) {
      calls++;
      effects.add(action.idempotencyKey);
      if (calls === 1) throw new Error("response lost after write");
    },
  };
  const f = fixture(publisher);
  try {
    await step(f.scheduler);
    await step(f.scheduler);
    assert.equal(f.repository.listOutbox()[0].status, "pending");
    f.advance();
    await step(f.scheduler);
    assert.equal(calls, 2);
    assert.equal(effects.size, 1);
    assert.equal(f.repository.listOutbox()[0].status, "succeeded");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("guarded delivery failure and expired sending lease require review instead of automatic resend", async () => {
  let calls = 0;
  const publisher: ExternalActionPublisher = {
    deliveryGuarantee: "guarded",
    supports: () => true,
    async publish() {
      calls++;
      throw new Error("unknown outcome");
    },
  };
  const f = fixture(publisher);
  try {
    await step(f.scheduler);
    await step(f.scheduler);
    f.advance();
    await step(f.scheduler);
    assert.equal(calls, 1);
    assert.equal(f.repository.listOutbox()[0].status, "needs_attention");
    const record = f.repository.listOutbox()[0];
    record.status = "sending";
    record.lease = { owner: "dead", expiresAt: new Date(0).toISOString() };
    f.repository.saveOutbox(record);
    await step(f.scheduler);
    assert.equal(calls, 1);
    assert.equal(f.repository.listOutbox()[0].status, "needs_attention");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

test("stale completion cannot overwrite delivery status after another worker takes claim", async () => {
  const publisher: ExternalActionPublisher = {
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish() {},
  };
  const f = fixture(publisher);
  try {
    await step(f.scheduler);
    const record = f.repository.listOutbox()[0];
    const claimed = f.repository.claimOutbox("first", Date.now(), Date.now() + 1000)!;
    claimed.lease = { owner: "second", expiresAt: new Date(Date.now() + 10000).toISOString() };
    f.repository.saveOutbox(claimed);
    assert.equal(
      f.repository.withOutboxClaim(record.action.id, "first", Date.now(), () => {
        throw new Error("Must not run");
      }),
      false,
    );
    assert.equal(f.repository.listOutbox()[0].status, "sending");
  } finally {
    await f.scheduler.close();
    await f.resources.close();
  }
});

const update = (kind: string) => ({ kind, key: kind + ":key", attributes: { body: "hello" } });

test("a queued conversation update is delivered once, with a receipt, however often it is queued", async () => {
  const delivered: string[] = [];
  const f = fixture({
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish(action) {
      delivered.push(action.idempotencyKey);
      return { externalId: "receipt" };
    },
  });
  const comment = update("resource.comment");
  f.scheduler.queueToConversation(f.work.id, comment);
  f.scheduler.queueToConversation(f.work.id, comment);
  await step(f.scheduler);
  await step(f.scheduler);
  f.scheduler.queueToConversation(f.work.id, comment);
  const records = f.scheduler
    .outbox(f.work.id)
    .filter((r) => r.action.idempotencyKey === comment.key);
  assert.equal(records.length, 1);
  assert.equal(records[0].receipt?.externalId, "receipt");
  assert.equal(delivered.filter((key) => key === comment.key).length, 1);
});

test("a status update needs the comment permission and leaves no outbox record", async () => {
  const delivered: string[] = [];
  const publisher: ExternalActionPublisher = {
    deliveryGuarantee: "guarded",
    supports: () => true,
    async publish(action) {
      delivered.push(action.kind);
    },
  };
  const denied = fixture(publisher, false);
  await assert.rejects(
    denied.scheduler.tellConversation(denied.work.id, update("session.status"), 1000),
    /not authorized/,
  );
  assert.throws(
    () => denied.scheduler.queueToConversation(denied.work.id, update("resource.comment")),
    /not authorized/,
  );
  assert.deepEqual(denied.scheduler.outbox(denied.work.id), []);
  assert.deepEqual(delivered, []);

  const f = fixture(publisher);
  await f.scheduler.tellConversation(f.work.id, update("session.status"), 1000);
  assert.deepEqual(delivered, ["session.status"]);
  assert.deepEqual(f.scheduler.outbox(f.work.id), []);
});

test("an update for a conversation is addressed to the Work's own resource", async () => {
  const published: ExternalAction[] = [];
  const f = fixture({
    deliveryGuarantee: "guarded",
    supports: () => true,
    async publish(action) {
      published.push(action);
    },
  });
  await f.scheduler.tellConversation(f.work.id, update("session.status"), 1000);
  f.scheduler.queueToConversation(f.work.id, update("resource.comment"));
  const [queued] = f.scheduler.outbox(f.work.id);
  for (const action of [published[0], queued.action]) {
    assert.equal(action.workId, f.work.id);
    assert.equal(action.integrationId, f.work.integrationId);
    assert.equal(action.target.id, f.work.resource.id);
    assert.equal(action.target.provider, f.work.resource.provider);
  }
  // The policy still refuses any other target, such as one built elsewhere.
  assert.throws(
    () =>
      new ExplicitExternalWrites().authorize(
        { ...queued.action, target: { ...queued.action.target, id: "another" } },
        f.work,
        { ...defaultExecutionConfig, allowedActions: ["resource.comment"] },
      ),
    /scope mismatch/,
  );
});
