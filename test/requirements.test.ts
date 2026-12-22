import assert from "node:assert/strict";
import test from "node:test";
import {
  RequirementError,
  applyPlanOperations,
  flagTasksForRequirement,
  proposeRequirements,
  requirementWarnings,
  updateRequirement,
} from "@overlord/core/domain";

const NOW = "2026-12-22T10:00:00.000Z";
const ids = () => {
  let n = 0;
  return () => `r${++n}`;
};
function fails(code: string, run: () => unknown) {
  assert.throws(run, (error) => error instanceof RequirementError && error.code === code);
}

test("a proposal creates open requirements with stable ids and trims the text", () => {
  const list = proposeRequirements(
    [],
    "w1",
    [
      { text: "  Login redirects to Google  " },
      { text: "Tests and lint pass", source: "checklist" },
    ],
    NOW,
    ids(),
  );
  assert.deepEqual(
    list.map((r) => [r.id, r.status, r.source, r.text]),
    [
      ["r1", "open", "agent", "Login redirects to Google"],
      ["r2", "open", "checklist", "Tests and lint pass"],
    ],
  );
});

test("a new proposal replaces the open ones and keeps done and waived", () => {
  const next = ids();
  let list = proposeRequirements(
    [],
    "w1",
    [{ text: "First thing to do" }, { text: "Second thing" }],
    NOW,
    next,
  );
  list = updateRequirement(list, "r1", { status: "done", evidence: "ran the test" }, "agent", NOW);
  const again = proposeRequirements(list, "w1", [{ text: "Replacement requirement" }], NOW, next);
  assert.deepEqual(
    again.map((r) => [r.id, r.status]),
    [
      ["r1", "done"],
      ["r3", "open"],
    ],
  );
});

test("invalid text and too many requirements are rejected", () => {
  fails("invalid_text", () => proposeRequirements([], "w1", [{ text: "  " }], NOW, ids()));
  fails("invalid_text", () =>
    proposeRequirements([], "w1", [{ text: "x".repeat(1001) }], NOW, ids()),
  );
  fails("too_many", () =>
    proposeRequirements(
      [],
      "w1",
      Array.from({ length: 51 }, () => ({ text: "A requirement" })),
      NOW,
      ids(),
    ),
  );
});

test("an agent needs evidence or a linked check to mark done; waiving is the owner's", () => {
  const list = proposeRequirements(
    [],
    "w1",
    [{ text: "Errors are shown to the user" }],
    NOW,
    ids(),
  );
  fails("evidence_required", () => updateRequirement(list, "r1", { status: "done" }, "agent", NOW));
  fails("owner_required", () => updateRequirement(list, "r1", { status: "waived" }, "agent", NOW));
  const withCheck = updateRequirement(
    list,
    "r1",
    { status: "done", checkRefs: ["v1", "v1"] },
    "agent",
    NOW,
  );
  assert.deepEqual(withCheck[0].checkRefs, ["v1"]);
  assert.equal(withCheck[0].status, "done");
  assert.equal(updateRequirement(list, "r1", { status: "done" }, "owner", NOW)[0].status, "done");
  assert.equal(
    updateRequirement(list, "r1", { status: "waived" }, "owner", NOW)[0].status,
    "waived",
  );
  fails("unknown_requirement", () => updateRequirement(list, "zzz", { text: "x" }, "owner", NOW));
});

test("warnings are advice only", () => {
  const list = proposeRequirements(
    [],
    "w1",
    [{ text: "Works" }, { text: "Login redirects to Google" }],
    NOW,
    ids(),
  );
  const done = updateRequirement(list, "r2", { status: "done", evidence: "manual" }, "agent", NOW);
  const warnings = requirementWarnings(done);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /short/);
  assert.match(warnings[1], /no linked check/);
});

test("a changed requirement flags only the Tasks that serve it, once", () => {
  const plan = applyPlanOperations(
    { workId: "w1", revision: 0, tasks: [] },
    0,
    [
      { op: "add_task", id: "a", title: "A", requirementIds: ["r1"] },
      { op: "add_task", id: "b", title: "B", requirementIds: ["r2"] },
    ],
    NOW,
  );
  const flagged = flagTasksForRequirement(plan, "r1", NOW);
  assert.deepEqual(
    flagged.tasks.map((t) => t.flags),
    [["maybe_stale"], []],
  );
  assert.equal(flagTasksForRequirement(flagged, "r1", NOW), flagged);
  assert.equal(flagTasksForRequirement(plan, "unrelated", NOW), plan);
});
