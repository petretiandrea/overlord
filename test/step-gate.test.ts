import assert from "node:assert/strict";
import test from "node:test";
import {
  stepBlocked,
  type ApprovalEvent,
  type AutonomyStep,
  type Work,
} from "@overlord/core/domain";
import { testGate } from "./fixtures/step-gate.js";

test("a step runs by itself, never, or only with an approval recorded for it", () => {
  assert.equal(stepBlocked("pr", "auto", undefined), null);
  assert.match(stepBlocked("pr", "off", undefined)!, /turned off/);
  assert.match(stepBlocked("pr", "approve", undefined)!, /needs the owner's approval/);
  assert.equal(stepBlocked("pr", "approve", { type: "approval.granted" }), null);
  assert.match(
    stepBlocked("pr", "approve", { type: "approval.rejected", note: "not yet" })!,
    /rejected: not yet/,
  );
  assert.match(
    stepBlocked("pr", "off", { type: "approval.granted" })!,
    /turned off/,
    "an approval cannot turn on a step that is off",
  );
});

const work = { id: "w1" } as unknown as Work;
const event = (step: AutonomyStep, type: ApprovalEvent["type"], note?: string): ApprovalEvent => ({
  type,
  workId: "w1",
  step,
  actor: "owner",
  ...(note && { note }),
  at: "2026-01-01T00:00:00.000Z",
});

test("a recorded decision continues the Work as its step asks, and a repeat does nothing", async () => {
  const decided = new Set<string>();
  const done: string[] = [];
  const gate = testGate({
    approvals: {
      find: () => undefined,
      record: (entry) => {
        const recorded = !decided.has(entry.step);
        decided.add(entry.step);
        return { event: entry, recorded };
      },
      list: () => [],
    },
    work: {
      followUp: async (_id, prompt, key) => {
        done.push(key + " " + prompt);
      },
      reopen: () => done.push("reopen"),
    },
  });
  await gate.decide(event("feedback", "approval.granted"), "a");
  assert.deepEqual(done, [], "the scheduler starts or skips the signal Task by itself");
  await gate.decide(event("plan", "approval.granted"), "b");
  await gate.decide(event("plan", "approval.rejected"), "c");
  assert.deepEqual(done.splice(0), ["reopen"], "an approved plan needs no turn");
  await gate.decide(event("requirements", "approval.rejected", "shorter"), "d");
  assert.deepEqual(done, [
    'd Step "requirements" rejected. Reason: shorter Revise it and ask for approval again.',
  ]);
});

test("publishing is blocked per repository by the same mode the owner is asked about", () => {
  const gate = testGate({
    autonomy: (_work, repository) => ({ publish: repository === "a/b" ? "approve" : "auto" }),
    repositories: () => ["a/b", "a/c"],
  });
  assert.equal(gate.blocked("publish", work, "a/c"), null);
  assert.match(gate.blocked("publish", work, "a/b")!, /^a\/b: The publish step needs/);
  assert.deepEqual(gate.awaiting(work), [{ step: "publish" }]);
});
