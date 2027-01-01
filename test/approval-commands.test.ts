import { testGate } from "./fixtures/step-gate.js";
import { partial } from "./fixtures/partial.js";
import assert from "node:assert/strict";
import test from "node:test";
import { LinearAdapter, type LinearAgentClient } from "@overlord/linear";
import type { ApprovalEvent, Work } from "@overlord/core/domain";
import { approvalCommandHandler } from "../src/approval/commands.js";
import { parseApprovalCommand } from "@overlord/core/domain";
import { createLinearIntake } from "@overlord/linear";
import { fixture } from "./fixtures/engine.js";

test("only /approve and /reject at the start are commands", () => {
  assert.deepEqual(parseApprovalCommand("/approve"), { decision: "approve" });
  assert.deepEqual(parseApprovalCommand("  /Reject plan too risky "), {
    decision: "reject",
    step: "plan",
    note: "too risky",
  });
  assert.deepEqual(parseApprovalCommand("/approve requirements"), {
    decision: "approve",
    step: "requirements",
  });
  assert.deepEqual(parseApprovalCommand("/approve looks good, ship it"), {
    decision: "approve",
    note: "looks good, ship it",
  });
  assert.deepEqual(parseApprovalCommand("/approve publish"), {
    decision: "approve",
    step: "publish",
  });
  assert.equal(parseApprovalCommand("please /approve this"), null);
  assert.equal(parseApprovalCommand("/approved"), null);
  assert.equal(parseApprovalCommand("approve"), null);
});

function handler(
  overrides: {
    approvers?: string[];
    awaiting?: { step: "plan" | "requirements"; revision: number }[];
  } = {},
) {
  const recorded: ApprovalEvent[] = [];
  const turns: string[] = [];
  const reopened: string[] = [];
  const work = { id: "w1" } as unknown as Work;
  const gate = testGate({
    approvals: {
      find: () => undefined,
      record: (event) => {
        const again = recorded.some((entry) => entry.step === event.step);
        if (!again) recorded.push(event);
        return { event, recorded: !again };
      },
      list: () => recorded,
    },
    work: {
      followUp: async (_id, prompt) => {
        turns.push(prompt);
      },
      reopen: (id) => reopened.push(id),
    },
  });
  const handle = approvalCommandHandler({
    findWork: (_integration, resource) => (resource.id === "issue" ? work : undefined),
    approvers: () => overrides.approvers ?? ["ana"],
    gate: {
      awaiting: () => overrides.awaiting ?? [{ step: "plan", revision: 3 }],
      decide: (event, key) => gate.decide(event, key),
    },
    now: () => new Date("2026-12-23T10:00:00.000Z"),
  });
  const ask = (actorId: string | undefined, text: string, resourceId = "issue") =>
    handle({
      integrationId: "linear:org",
      resource: { provider: "linear", type: "issue", id: resourceId },
      ...(actorId && { actorId }),
      command: parseApprovalCommand(text)!,
    });
  return { ask, recorded, turns, reopened };
}

test("an approver's command records the decision once; others cannot decide", async () => {
  const t = handler();
  assert.match((await t.ask(undefined, "/approve")).message, /not listed as an approver/);
  assert.match((await t.ask("bob", "/approve")).message, /not listed as an approver/);
  assert.match((await t.ask("ana", "/approve", "other")).message, /No Work of Overlord/);
  assert.equal(t.recorded.length, 0, "nothing was decided by a stranger");
  assert.equal((await t.ask("ana", "/approve ok")).message, "Approved the plan.");
  assert.equal(t.recorded[0].type, "approval.granted");
  assert.equal(t.recorded[0].step, "plan");
  assert.equal(t.recorded[0].revision, 3, "the revision that waits, not a guess");
  assert.equal(t.recorded[0].actor, "ana");
  assert.equal(t.recorded[0].note, "ok");
  assert.deepEqual(t.reopened, ["w1"], "an approved plan is run by the scheduler");
  assert.match((await t.ask("ana", "/reject")).message, /already decided/);
  assert.equal(t.turns.length, 0, "neither the approval nor a repeat starts a turn");
  assert.equal(t.reopened.length, 1);
});

test("a command names the step that waits, requirements first, or says nothing waits", async () => {
  const both = handler({
    awaiting: [
      { step: "requirements", revision: 11 },
      { step: "plan", revision: 2 },
    ],
  });
  await both.ask("ana", "/reject needs more detail");
  assert.equal(both.recorded[0].step, "requirements");
  assert.equal(both.recorded[0].type, "approval.rejected");
  assert.match(both.turns[0], /rejected/);
  assert.match((await both.ask("ana", "/approve plan")).message, /Approved the plan/);
  const none = handler({ awaiting: [] });
  assert.match((await none.ask("ana", "/approve")).message, /Nothing waits/);
  assert.match((await none.ask("ana", "/approve plan")).message, /plan step is not waiting/);
});

test("a Linear session message that is a command is decided, never given to the agent", async () => {
  const f = await fixture();
  let adapter: LinearAdapter | undefined;
  try {
    const requests: unknown[] = [];
    const activities: string[] = [];
    f.linearStore.saveCredential("org", "fixture", null, null);
    const bridge = createLinearIntake(
      f.linearHost(async (request) => {
        requests.push(request);
        return { message: "Approved the plan." };
      }),
      f.linearStore,
    );
    adapter = new LinearAdapter(
      f.linearStore,
      { clientId: "f", clientSecret: "f", redirectUri: "https://example.com/cb" },
      bridge,
      undefined,
      () =>
        partial<LinearAgentClient>({
          async getSession() {
            return {
              id: "session",
              issue: {
                id: "issue",
                identifier: "OVL-1",
                url: "https://linear.app/team/issue/OVL-1",
                title: "Fix",
                description: "Fix",
                team: { id: "team" },
                project: null,
              },
            };
          },
        }),
    );
    const live = adapter;
    live.executionClient = async () =>
      partial<Awaited<ReturnType<LinearAdapter["executionClient"]>>>({
        async createActivity(_session: string, _type: string, body: string) {
          activities.push(body);
        },
        async addSessionExternalUrl() {},
      });
    const prompted = (body: string, id: string) => ({
      type: "AgentSessionEvent",
      action: "prompted",
      organizationId: "org",
      actor: { id: "ana" },
      agentSession: { id: "session", issue: { id: "issue" } },
      agentActivity: { content: { body } },
      deliveryId: id,
    });
    const before = f.repository.works.listWorks().length;
    await bridge.ingest(prompted("/approve plan ok", "d1"), "d1", live);
    assert.deepEqual(requests, [
      {
        integrationId: "linear:org",
        resource: { provider: "linear", type: "issue", id: "issue" },
        actorId: "ana",
        command: { decision: "approve", step: "plan", note: "ok" },
      },
    ]);
    assert.equal(f.repository.works.listWorks().length, before, "a command starts no Work");
    assert.deepEqual(
      activities.filter((text) => text === "Approved the plan."),
      activities.length ? ["Approved the plan."] : [],
    );
  } finally {
    await adapter?.close();
    await f.close();
  }
});
