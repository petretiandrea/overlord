import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExternalAction } from "@overlord/core/domain";
import type { ConversationUpdate } from "@overlord/core/application";
import { LinearClient, LinearExecutionPublisher, LinearStore } from "@overlord/linear";
import { planSteps } from "@overlord/core/application";
import { WorkStatusSync, askForStep } from "../src/work/status-sync.js";

const work = {
  id: "work",
  integrationId: "linear:org",
  status: "in_progress",
  resource: { provider: "linear", type: "issue", id: "issue" },
} as never;

const task = (id: string, status: string, title = id) =>
  ({ id, title, status, dependsOn: [] }) as never;

function setup(options: {
  tasks?: ReturnType<typeof task>[];
  awaiting?: { step: "plan" | "requirements" | "publish"; revision?: number }[];
  executions?: unknown[];
  work?: object;
}) {
  const state = {
    tasks: options.tasks ?? [],
    awaiting: options.awaiting ?? [],
    executions: options.executions ?? [],
    now: 1_000_000,
  };
  const sent: (ConversationUpdate & { workId: string; id: string })[] = [];
  const sync = new WorkStatusSync({
    openWorks: () => [(options.work ?? work) as never],
    plan: () => ({ workId: "work", revision: 1, tasks: state.tasks }) as never,
    awaiting: () => state.awaiting,
    executions: () => state.executions as never,
    supports: () => true,
    send: async (workId, update) => {
      sent.push({ ...update, workId, id: update.key });
    },
    enabled: () => true,
    now: () => state.now,
  });
  return { state, sent, sync };
}

test("the plan is published once and again only when a Task changes", async () => {
  const { state, sent, sync } = setup({ tasks: [task("a", "ready"), task("b", "pending")] });
  assert.equal(await sync.tick(), 1);
  assert.equal(await sync.tick(), 0);
  assert.equal(sent[0].kind, "session.plan");
  assert.deepEqual(JSON.parse(sent[0].attributes.steps), [
    { content: "a", status: "pending" },
    { content: "b", status: "pending" },
  ]);
  state.tasks = [task("a", "running"), task("b", "pending")];
  assert.equal(await sync.tick(), 1);
  assert.equal(JSON.parse(sent[1].attributes.steps)[0].status, "inProgress");
  assert.notEqual(sent[0].id, sent[1].id);
});

test("a failed Task is not shown as running", () => {
  const steps = planSteps({
    workId: "work",
    revision: 1,
    tasks: [task("a", "failed", "Build"), task("b", "done"), task("c", "skipped")],
  });
  assert.deepEqual(
    steps.map((step) => step.status),
    ["canceled", "completed", "canceled"],
  );
  assert.match(steps[0].content, /failed, waiting for a retry/);
});

test("a step that needs the owner is asked once, after the agent's turn has ended", async () => {
  const running = { id: "e1", status: "running", createdAt: new Date(1_000_000).toISOString() };
  const { state, sent, sync } = setup({
    tasks: [task("a", "ready")],
    awaiting: [{ step: "plan", revision: 3 }],
    executions: [running],
  });
  await sync.tick();
  assert.deepEqual(
    sent.map((action) => action.kind),
    ["session.plan"],
    "nothing is asked while the agent still works",
  );
  state.executions = [
    { ...running, status: "succeeded", finishedAt: new Date(state.now - 5_000).toISOString() },
  ];
  await sync.tick();
  assert.equal(sent.length, 1, "the last message is still being delivered");
  state.now += 30_000;
  await sync.tick();
  const ask = sent.at(-1)!;
  assert.equal(ask.kind, "session.ask");
  assert.equal(ask.id, "ask:work:plan:3");
  assert.deepEqual(JSON.parse(ask.attributes.options), [
    { label: "Approve the plan", value: "/approve plan" },
    { label: "Reject the plan", value: "/reject plan" },
  ]);
  await sync.tick();
  assert.equal(sent.filter((action) => action.kind === "session.ask").length, 1);
});

test("the agent's question is asked once its turn is over, with its answers as choices", async () => {
  const finished = {
    id: "e1",
    status: "succeeded",
    createdAt: new Date(900_000).toISOString(),
    finishedAt: new Date(990_000).toISOString(),
  };
  const asked = {
    ...(work as object),
    status: "waiting",
    question: {
      text: "Which database should the import use?",
      options: ["Postgres", "SQLite"],
      executionId: "e1",
      askedAt: "2026-12-29T10:00:00.000Z",
    },
  };
  const { state, sent, sync } = setup({ work: asked, executions: [finished] });
  await sync.tick();
  assert.equal(sent.length, 0, "the agent's last message is still being delivered");
  state.now += 30_000;
  await sync.tick();
  await sync.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "session.ask");
  assert.equal(sent[0].id, "question:work:2026-12-29T10:00:00.000Z");
  assert.equal(sent[0].attributes.body, "Which database should the import use?");
  assert.deepEqual(JSON.parse(sent[0].attributes.options), [
    { label: "Postgres", value: "Postgres" },
    { label: "SQLite", value: "SQLite" },
  ]);
  // A step waiting for approval is asked first; the question waits for it.
  const both = setup({ work: asked, executions: [finished], awaiting: [{ step: "publish" }] });
  both.state.now += 30_000;
  await both.sync.tick();
  assert.deepEqual(
    both.sent.map((action) => action.id),
    ["ask:work:publish:"],
  );
});

test("the choices are the commands the approval handler understands", async () => {
  const { parseApprovalCommand } = await import("@overlord/core/domain");
  for (const step of ["plan", "requirements", "publish"] as const) {
    const [approve, reject] = askForStep({ step }, { workId: "w", revision: 1, tasks: [] }).options;
    assert.deepEqual(parseApprovalCommand(approve.value), { decision: "approve", step });
    assert.deepEqual(parseApprovalCommand(reject.value), { decision: "reject", step });
  }
});

test("a quiet run gets a sign of life and a running tool is named", async () => {
  const run = (activity: object) => ({
    id: "e1",
    status: "running",
    createdAt: new Date(1_000_000 - 20 * 60_000).toISOString(),
    activity,
  });
  const { state, sent, sync } = setup({
    executions: [run({ updatedAt: new Date(1_000_000 - 9 * 60_000).toISOString(), messages: [] })],
  });
  await sync.tick();
  assert.equal(sent.at(-1)!.kind, "session.status");
  assert.equal(sent.at(-1)!.attributes.body, "Still working on it.");
  const count = sent.length;
  await sync.tick();
  assert.equal(sent.length, count, "once per quiet period");
  state.now += 60_000;
  state.executions = [
    run({
      updatedAt: new Date(state.now).toISOString(),
      tool: { label: "Terminal", detail: "npm test --silent", status: "running" },
      messages: [],
    }),
  ];
  await sync.tick();
  assert.equal(sent.at(-1)!.attributes.tool, "Terminal");
  assert.equal(sent.at(-1)!.attributes.body, "npm test --silent");
  state.now += 60_000;
  state.executions = [
    run({
      updatedAt: new Date(state.now).toISOString(),
      tool: { label: "Agent tool", status: "running" },
      messages: [],
    }),
  ];
  await sync.tick();
  assert.deepEqual(sent.at(-1)!.attributes, { body: "Agent tool" }, "the name is not repeated");
});

async function linearFixture() {
  const directory = await mkdtemp(join(tmpdir(), "linear-session-"));
  const store = new LinearStore(join(directory, "state.db"));
  const activities: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const comments: Record<string, unknown>[] = [];
  const issueUpdates: Record<string, unknown>[] = [];
  const sdk = {
    async createAgentActivity(input: Record<string, unknown>) {
      activities.push(input);
      return { success: true };
    },
    async updateAgentSession(id: string, input: Record<string, unknown>) {
      updates.push({ id, input });
      return { success: true };
    },
    async agentSession() {
      return { externalUrls: [] };
    },
    async createComment(input: Record<string, unknown>) {
      comments.push(input);
      return { success: true };
    },
    async updateIssue(id: string, input: Record<string, unknown>) {
      issueUpdates.push({ id, input });
      return { success: true };
    },
  };
  const client = new LinearClient("fixture", sdk as never);
  const publisher = new LinearExecutionPublisher("org", store, async () => client);
  const action = (kind: string, attributes: Record<string, string>, id = kind): ExternalAction => ({
    id,
    workId: "work",
    executionId: "exec",
    integrationId: "linear:org",
    kind,
    target: { provider: "linear", type: "issue", id: "issue" },
    idempotencyKey: id,
    attributes,
  });
  return {
    store,
    activities,
    updates,
    comments,
    issueUpdates,
    client,
    publisher,
    action,
    sdk,
    cleanup: async () => {
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("Linear shows the plan, waits on a question with choices and names the running tool", async () => {
  const f = await linearFixture();
  try {
    f.store.bindLinearSession("session", "org", "issue");
    await f.publisher.publish(
      f.action("session.plan", {
        steps: JSON.stringify([{ content: "Build", status: "pending" }]),
      }),
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(f.updates[0], {
      id: "session",
      input: { plan: [{ content: "Build", status: "pending" }] },
    });
    await f.publisher.publish(
      f.action("session.ask", {
        body: "Approve?",
        options: JSON.stringify([{ label: "Approve the plan", value: "/approve plan" }]),
      }),
      AbortSignal.timeout(1000),
    );
    const { id, ...elicitation } = f.activities[0]!;
    assert.match(String(id), /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/);
    assert.deepEqual(elicitation, {
      agentSessionId: "session",
      content: { type: "elicitation", body: "Approve?" },
      signal: "select",
      signalMetadata: { options: [{ label: "Approve the plan", value: "/approve plan" }] },
    });
    await f.publisher.publish(
      f.action("session.status", { body: "npm test --silent", tool: "npm test" }),
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(f.activities[1], {
      agentSessionId: "session",
      content: { type: "action", action: "npm test", parameter: "npm test --silent" },
      ephemeral: true,
    });
    await f.publisher.publish(
      f.action("session.status", { body: "Still working on it." }, "beat"),
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(f.activities[2], {
      agentSessionId: "session",
      content: { type: "thought", body: "Still working on it." },
      ephemeral: true,
    });
  } finally {
    await f.cleanup();
  }
});

test("a question on a Work with no session is a comment with a stable id", async () => {
  const f = await linearFixture();
  try {
    await f.publisher.publish(
      f.action("session.ask", { body: "Approve?", options: "[]" }, "ask:work:plan:1"),
      AbortSignal.timeout(1000),
    );
    assert.equal(f.activities.length, 0);
    assert.match(
      String(f.comments[0].id),
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(f.comments[0].issueId, "issue");
  } finally {
    await f.cleanup();
  }
});

test("a pull request link is also set on the session, once", async () => {
  const f = await linearFixture();
  try {
    f.store.bindLinearSession("session", "org", "issue");
    const issue = { attachments: async () => ({ nodes: [] }) };
    (f.sdk as Record<string, unknown>).issue = async () => issue;
    (f.sdk as Record<string, unknown>).createAttachment = async () => ({ success: true });
    await f.publisher.publish(
      f.action("resource.link", { title: "Pull request", url: "https://github.com/o/r/pull/1" }),
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(f.updates[0].input, {
      addedExternalUrls: [{ label: "Pull request", url: "https://github.com/o/r/pull/1" }],
    });
  } finally {
    await f.cleanup();
  }
});

test("an issue that starts moves to the first started state and gets the agent as delegate", async () => {
  const f = await linearFixture();
  try {
    const issue = (state: string, delegate: unknown) => ({
      teamId: "team",
      state: Promise.resolve({ id: "s", type: state }),
      delegate: Promise.resolve(delegate),
    });
    let current = issue("unstarted", null);
    Object.assign(f.sdk, {
      issue: async () => current,
      viewer: Promise.resolve({ id: "agent" }),
      async workflowStates(options: unknown) {
        assert.deepEqual(options, {
          filter: { team: { id: { eq: "team" } }, type: { eq: "started" } },
          first: 50,
        });
        return {
          nodes: [
            { id: "later", position: 5 },
            { id: "first", position: 1 },
          ],
        };
      },
    });
    assert.deepEqual(await f.client.startWork("issue"), { moved: true, delegated: true });
    assert.deepEqual(f.issueUpdates[0], {
      id: "issue",
      input: { stateId: "first", delegateId: "agent" },
    });
    current = issue("started", { id: "someone" });
    assert.deepEqual(await f.client.startWork("issue"), { moved: false, delegated: false });
    assert.equal(f.issueUpdates.length, 1, "nothing to change, nothing written");
    current = issue("completed", null);
    assert.deepEqual(await f.client.startWork("issue"), { moved: false, delegated: true });
    assert.deepEqual(f.issueUpdates[1].input, { delegateId: "agent" });
  } finally {
    await f.cleanup();
  }
});
