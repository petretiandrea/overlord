import { testGate } from "./fixtures/step-gate.js";
import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";
import type { AutonomyMode, ReminderState, TaskPlan, Work } from "@overlord/core/domain";
import { ApprovalReminders } from "@overlord/core/application";

const HOUR = 3_600_000;
const work = { id: "w1" } as unknown as Work;
const plan = (revision: number, tasks = 1): TaskPlan => ({
  workId: "w1",
  revision,
  tasks: Array.from({ length: tasks }, (_, index) => ({ id: `t${index}` })) as TaskPlan["tasks"],
});

function setup() {
  const approvals = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-rem-")), "a.db"),
    (db) => new SqliteApprovalRepository(db),
  );
  const sent: string[] = [];
  let now = 1_000_000;
  let mode: AutonomyMode = "approve";
  let current = plan(1);
  let fail = false;
  const reminders = new ApprovalReminders({
    openWorks: () => [work],
    view: (entry) =>
      testGate({ plan: () => current, autonomy: () => ({ plan: mode }), approvals }).describe(
        entry,
      ),
    afterMs: () => 24 * HOUR,
    state: {
      get: (workId, revision) => approvals.reminderState(workId, "plan", revision),
      save: (workId, revision, state: ReminderState) =>
        approvals.saveReminderState(workId, "plan", revision, state),
    },
    remind: (_work, body, key) => {
      if (fail) throw new Error("not authorized");
      sent.push(key + "|" + body);
    },
    now: () => now,
  });
  return {
    approvals,
    reminders,
    sent,
    advance: (ms: number) => (now += ms),
    setMode: (value: AutonomyMode) => (mode = value),
    setPlan: (value: TaskPlan) => (current = value),
    setFail: (value: boolean) => (fail = value),
  };
}

test("a waiting plan is reminded once after the delay, then at most daily", async () => {
  const t = setup();
  assert.equal(t.reminders.tick(), 0, "the first sight only starts the wait");
  t.advance(23 * HOUR);
  assert.equal(t.reminders.tick(), 0, "before the delay nothing is sent");
  t.advance(2 * HOUR);
  assert.equal(t.reminders.tick(), 1);
  t.advance(10 * HOUR);
  assert.equal(t.reminders.tick(), 0, "not again within a day");
  t.advance(15 * HOUR);
  assert.equal(t.reminders.tick(), 1);
  assert.equal(t.sent.length, 2);
  assert.match(t.sent[0], /revision 1/);
  t.approvals.close();
});

test("a decided, empty, automatic or edited plan is not reminded as the old one", async () => {
  const t = setup();
  t.reminders.tick();
  t.advance(25 * HOUR);
  t.approvals.record({
    type: "approval.granted",
    workId: "w1",
    step: "plan",
    revision: 1,
    actor: "owner",
    at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(t.reminders.tick(), 0, "a decision ends the wait");
  t.setPlan(plan(2));
  assert.equal(t.reminders.tick(), 0, "an edited plan starts a new wait");
  t.advance(25 * HOUR);
  assert.equal(t.reminders.tick(), 1);
  t.setPlan(plan(3, 0));
  t.advance(48 * HOUR);
  assert.equal(t.reminders.tick(), 0, "an empty plan waits for nothing");
  t.setPlan(plan(4));
  t.setMode("auto");
  t.reminders.tick();
  t.advance(48 * HOUR);
  assert.equal(t.reminders.tick(), 0, "an automatic plan needs no decision");
  t.approvals.close();
});

test("a reminder that cannot be queued is tried again on the next tick", async () => {
  const t = setup();
  t.reminders.tick();
  t.advance(25 * HOUR);
  t.setFail(true);
  assert.equal(t.reminders.tick(), 0);
  t.setFail(false);
  assert.equal(t.reminders.tick(), 1);
  t.approvals.close();
});

test("a reminder queued before a stop keeps its key, so it is not queued as a new one", () => {
  const t = setup();
  t.reminders.tick();
  t.advance(25 * HOUR);
  t.reminders.tick();
  const first = t.sent[0].split("|")[0];
  assert.equal(first, "reminder:w1:1:first");
  // The stop: queued, but the state was never saved.
  t.approvals.saveReminderState("w1", "plan", 1, { waitingSince: 1_000_000 });
  t.advance(HOUR);
  t.reminders.tick();
  assert.equal(t.sent[1].split("|")[0], first);
  t.approvals.close();
});
