import assert from "node:assert/strict";
import test from "node:test";
import { stepBlocked } from "@overlord/core/domain";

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
