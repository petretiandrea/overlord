import assert from "node:assert/strict";
import test from "node:test";
import {
  InvalidEnvironmentDefinition,
  workSituation,
  type SituationFacts,
  type WorkDetail,
} from "@overlord/core/domain";
import { createOverlordServer } from "../src/http/server.js";
import { unifiedWorkHttp } from "../src/http/work.js";
import { fixture } from "./fixtures/engine.js";
import { FakeBackend } from "./fixtures/environments.js";

const { provision } = FakeBackend.prototype;

type Records = Record<string, unknown>[];
const facts = (given: {
  work?: Record<string, unknown>;
  inputs?: Records;
  executions?: Records;
  outbox?: Records;
  plan?: Record<string, unknown>;
  tasks?: Records;
}) =>
  ({
    work: { status: "waiting", ...given.work },
    inputs: given.inputs ?? [],
    executions: given.executions ?? [],
    outbox: given.outbox ?? [],
    plan: {
      plan: { revision: 1, tasks: given.tasks ?? [] },
      requirements: [],
      requirementsRevision: 0,
      requirementsDecision: null,
      awaitingRequirements: false,
      mode: "approve",
      decision: null,
      awaitingDecision: false,
      publishDecision: null,
      awaitingPublish: false,
      awaitingFeedback: [],
      mayStart: true,
      ...given.plan,
    },
  }) as unknown as SituationFacts;
const succeeded = { status: "succeeded", inputWatermark: 1 };
const task = (status: string, extra = {}) => ({ id: status, title: status, status, ...extra });
const step = (situation: ReturnType<typeof workSituation>, id: string) =>
  situation.steps.find((entry) => entry.id === id)?.state;

test("progress follows the Work from environment to delivery", () => {
  const provisioning = workSituation(facts({ executions: [{ status: "provisioning" }] }));
  assert.equal(provisioning.state.tone, "provisioning");
  assert.equal(step(provisioning, "environment"), "current");
  assert.equal(provisioning.next.who, "nobody");
  assert.match(provisioning.next.text, /first time/);

  const running = workSituation(
    facts({
      executions: [
        {
          status: "running",
          activity: {
            updatedAt: "2026-01-01T00:00:00.000Z",
            tool: { label: "npm test", status: "running" },
          },
        },
        { status: "queued" },
      ],
    }),
  );
  assert.equal(
    running.state.label,
    "Agent working",
    "a queued sibling does not hide a running one",
  );
  assert.equal(running.state.description, "npm test: in progress.");
  assert.equal(running.state.activityAt, "2026-01-01T00:00:00.000Z");
  assert.equal(step(running, "environment"), "done");
  assert.equal(step(running, "agent"), "current");

  const delivering = workSituation(
    facts({ executions: [succeeded], outbox: [{ status: "sending" }] }),
  );
  assert.equal(delivering.state.label, "Sending results");
  assert.equal(delivering.next.who, "nobody");
  assert.equal(step(delivering, "delivery"), "current");

  const done = workSituation(
    facts({
      work: { status: "completed" },
      executions: [succeeded],
      outbox: [{ status: "succeeded" }],
    }),
  );
  assert.equal(done.stage, "done");
  assert.equal(done.state.label, "Work closed");
  assert.equal(done.next.who, "you");
  assert.equal(step(done, "delivery"), "done");
});

test("a failure says what to do, from its recorded reason and not from its wording", () => {
  const failed = workSituation(
    facts({
      work: { status: "failed" },
      executions: [{ status: "failed", error: "Docker environment is unhealthy" }],
    }),
  );
  assert.equal(failed.state.label, "Needs attention");
  assert.equal(failed.next.who, "you");
  assert.equal(failed.next.title, "Read the error and retry");
  assert.match(failed.next.text, /unhealthy/);

  const definition = workSituation(
    facts({
      work: { status: "failed" },
      executions: [{ status: "failed", error: "x", failureReason: "environment_definition" }],
    }),
  );
  assert.equal(definition.next.title, "Fix the environment and retry");

  const delivery = workSituation(
    facts({ executions: [succeeded], outbox: [{ status: "failed" }] }),
  );
  assert.equal(delivery.state.tone, "failed");
  assert.equal(step(delivery, "delivery"), "failed");
  assert.match(delivery.next.title, /delivery/i);

  const overtaken = workSituation(
    facts({
      executions: [succeeded, { status: "queued", inputWatermark: 2 }],
      inputs: [{ sequence: 2 }],
      outbox: [{ status: "pending" }],
    }),
  );
  assert.equal(overtaken.state.label, "Queued", "an earlier delivery does not hide the next turn");
  assert.equal(step(overtaken, "delivery"), "current");
});

test("what waits for the owner is the next move, in the header and in the progress alike", () => {
  const situation = workSituation(
    facts({
      executions: [succeeded],
      tasks: [task("pending")],
      plan: { awaitingDecision: true },
    }),
  );
  assert.equal(situation.stage, "plan");
  assert.deepEqual(situation.awaiting, [{ step: "plan", revision: 1 }]);
  assert.equal(situation.state.label, "Waiting for your decision");
  assert.equal(situation.next.who, "you");
  assert.match(situation.next.title, /plan/i);

  const feedback = workSituation(
    facts({
      executions: [succeeded],
      plan: { awaitingFeedback: [{ taskId: "t", title: "Fix CI", revision: 2 }] },
    }),
  );
  assert.deepEqual(feedback.awaiting, [{ step: "feedback", target: "t", revision: 2 }]);
  assert.equal(feedback.next.who, "you");

  // Publishing can be decided ahead of time: it does not interrupt an agent that is working.
  const ahead = workSituation(
    facts({ executions: [{ status: "running" }], plan: { awaitingPublish: true } }),
  );
  assert.deepEqual(ahead.awaiting, [{ step: "publish" }]);
  assert.equal(ahead.next.who, "nobody");
});

test("a finished turn is the owner's to read, unless something of the Work still waits to start", () => {
  const asked = workSituation(
    facts({ work: { question: { text: "Which database?" } }, executions: [succeeded] }),
  );
  assert.equal(asked.state.label, "Waiting for your reply");
  assert.equal(asked.state.description, "Which database?");
  assert.equal(asked.next.who, "you");

  const answered = workSituation(facts({ executions: [succeeded], inputs: [{ sequence: 2 }] }));
  assert.equal(answered.state.label, "Queued");
  assert.equal(answered.next.who, "nobody");

  const response = workSituation(facts({ executions: [succeeded], inputs: [{ sequence: 1 }] }));
  assert.equal(response.state.label, "Response available");
  assert.equal(response.next.who, "you");

  const approved = workSituation(facts({ executions: [succeeded], tasks: [task("ready")] }));
  assert.equal(approved.state.label, "Queued");
  assert.equal(approved.next.who, "nobody");

  const held = workSituation(
    facts({ executions: [succeeded], tasks: [task("ready")], plan: { mayStart: false } }),
  );
  assert.equal(held.next.who, "you", "nothing starts while the plan or requirements are held");

  const blocked = workSituation(
    facts({ executions: [succeeded], tasks: [task("failed"), task("pending")] }),
  );
  assert.equal(blocked.state.label, "Response available", "a blocked Task is not queued");

  assert.equal(workSituation(facts({ work: { status: "open" } })).state.label, "Queued");
});

test("a decision that blocks is the owner's move even while the agent works", () => {
  const situation = workSituation(
    facts({
      executions: [{ status: "running" }],
      plan: { awaitingFeedback: [{ taskId: "t", title: "Fix CI", revision: 1 }] },
    }),
  );
  assert.equal(situation.state.label, "Agent working");
  assert.equal(situation.next.who, "you");

  // Publishing approved ahead of time is optional: Tasks about to start come first.
  const starting = workSituation(
    facts({ executions: [succeeded], tasks: [task("ready")], plan: { awaitingPublish: true } }),
  );
  assert.equal(starting.state.label, "Queued");
});

test("a failed delivery does not hide that the Work was stopped or asked something", () => {
  const outbox = [{ status: "failed" }];
  const canceled = workSituation(
    facts({ work: { status: "canceled" }, executions: [succeeded], outbox }),
  );
  assert.equal(canceled.state.label, "Work stopped");
  assert.match(canceled.next.title, /delivery/i);

  const asked = workSituation(
    facts({ work: { question: { text: "Which one?" } }, executions: [succeeded], outbox }),
  );
  assert.equal(asked.state.label, "Waiting for your reply");
});

test("the stage, checks and Task counts come with the situation", () => {
  const situation = workSituation(
    facts({
      work: { verifications: [{ status: "passed" }, { status: "failed" }] },
      executions: [{ status: "running" }],
      tasks: [task("done"), task("skipped"), task("failed"), task("running")],
    }),
  );
  assert.equal(situation.stage, "running");
  assert.deepEqual(situation.progress, { total: 4, done: 2, failed: 1 });
  assert.equal(step(situation, "verify"), "failed");
});

test("a backend that rejects the environment's definition is recorded as such on the Work", async () => {
  const f = await fixture();
  const server = createOverlordServer({ apiToken: "t" }, [
    { protectedRouter: unifiedWorkHttp(f.service, f.resources, f.planView), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  try {
    FakeBackend.prototype.provision = async () => {
      throw new InvalidEnvironmentDefinition("policy_denied", "No blueprint");
    };
    const work = await f.service.create({
      prompt: "Build",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    const response = await fetch(`http://127.0.0.1:${address.port}/work/${work.id}`, {
      headers: { Authorization: "Bearer t" },
    });
    const detail = (await response.json()) as WorkDetail;
    assert.equal(detail.executions[0].failureReason, "environment_definition");
    assert.equal(detail.situation.next.title, "Fix the environment and retry");
  } finally {
    FakeBackend.prototype.provision = provision;
    await server.close();
    await f.close();
  }
});
