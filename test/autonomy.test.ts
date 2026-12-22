import assert from "node:assert/strict";
import test from "node:test";
import {
  AutonomyError,
  DEFAULT_AUTONOMY,
  approvalKey,
  decideStep,
  resolveMode,
  shouldRemind,
  validateAutonomy,
  type ApprovalEvent,
} from "@overlord/core/domain";

const event = (type: ApprovalEvent["type"], note?: string): ApprovalEvent => ({
  type,
  workId: "w1",
  step: "plan",
  revision: 2,
  actor: "owner",
  note,
  at: "2026-12-22T10:00:00.000Z",
});

test("defaults ask for requirements and plan, run execution and publish, and never auto-merge", () => {
  assert.equal(DEFAULT_AUTONOMY.requirements, "approve");
  assert.equal(DEFAULT_AUTONOMY.plan, "approve");
  assert.equal(DEFAULT_AUTONOMY.execution, "auto");
  assert.equal(DEFAULT_AUTONOMY.publish, "auto");
  assert.equal(DEFAULT_AUTONOMY.feedback, "auto");
  assert.equal(DEFAULT_AUTONOMY.merge, "approve");
});

test("validation rejects unknown steps and modes and merge in auto", () => {
  assert.deepEqual(validateAutonomy(undefined), {});
  assert.deepEqual(validateAutonomy({ plan: "auto", merge: "off" }), {
    plan: "auto",
    merge: "off",
  });
  assert.throws(() => validateAutonomy({ merge: "auto" }), AutonomyError);
  assert.throws(() => validateAutonomy({ deploy: "auto" }), /Unknown step/);
  assert.throws(() => validateAutonomy({ plan: "yes" }), /Invalid mode/);
  assert.throws(() => validateAutonomy([]), AutonomyError);
});

test("a repository override wins over the Profile, which wins over the defaults", () => {
  assert.equal(resolveMode("plan", {}), "approve");
  assert.equal(resolveMode("plan", { plan: "auto" }), "auto");
  assert.equal(resolveMode("pr", { pr: "auto" }, { pr: "approve" }), "approve");
  assert.equal(resolveMode("execution", { plan: "auto" }, { pr: "approve" }), "auto");
});

test("a step proceeds, skips or waits by its mode; silence is never consent", () => {
  assert.deepEqual(decideStep("auto"), { action: "proceed" });
  assert.deepEqual(decideStep("off"), { action: "skip" });
  assert.deepEqual(decideStep("approve"), { action: "wait" });
  assert.deepEqual(decideStep("approve", event("approval.granted")), { action: "proceed" });
  assert.deepEqual(decideStep("approve", event("approval.rejected", "too broad")), {
    action: "rejected",
    note: "too broad",
  });
  assert.deepEqual(decideStep("auto", event("approval.rejected")), { action: "proceed" });
});

test("the approval key identifies one decision per Work, step, target and revision", () => {
  const base = event("approval.granted");
  assert.equal(approvalKey(base), approvalKey(event("approval.rejected")));
  assert.notEqual(approvalKey(base), approvalKey({ ...base, revision: 3 }));
  assert.notEqual(approvalKey(base), approvalKey({ ...base, target: "t1" }));
  assert.notEqual(approvalKey(base), approvalKey({ ...base, step: "requirements" }));
});

test("reminders: once after the delay, then at most daily", () => {
  const hour = 60 * 60 * 1000;
  const state = { waitingSince: 0 };
  assert.equal(shouldRemind(state, 23 * hour, 24 * hour), false);
  assert.equal(shouldRemind(state, 24 * hour, 24 * hour), true);
  const reminded = { waitingSince: 0, lastReminderAt: 24 * hour };
  assert.equal(shouldRemind(reminded, 47 * hour, 24 * hour), false);
  assert.equal(shouldRemind(reminded, 48 * hour, 24 * hour), true);
});
