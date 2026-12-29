import assert from "node:assert/strict";
import test from "node:test";
import {
  isTrustedSender,
  planCorrection,
  type FeedbackSignal,
  type TaskPlan,
} from "@overlord/core/domain";

const T0 = "2026-12-22T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const signal = (overrides: Partial<FeedbackSignal> = {}): FeedbackSignal => ({
  repository: "Acme/Backend",
  pullRequest: 7,
  kind: "review",
  sender: { login: "Rev", type: "User", association: "COLLABORATOR" },
  text: "Please rename this",
  delivery: "d1",
  at: T0,
  ...overrides,
});
const empty: TaskPlan = { workId: "w1", revision: 0, tasks: [] };
const ids = () => {
  let n = 0;
  return () => `fix${++n}`;
};

test("CI always counts; bots never do", () => {
  assert.equal(
    isTrustedSender(signal({ kind: "ci_failure", sender: { login: "gha", type: "Bot" } }), {
      owners: [],
    }),
    true,
  );
  assert.equal(
    isTrustedSender(
      signal({ sender: { login: "dependabot", type: "Bot", association: "OWNER" } }),
      { owners: [] },
    ),
    false,
  );
});

test("with owners configured the list is strict and case-insensitive", () => {
  const policy = { owners: ["andrea"] };
  assert.equal(
    isTrustedSender(
      signal({ sender: { login: "Andrea", type: "User", association: "NONE" } }),
      policy,
    ),
    true,
  );
  assert.equal(
    isTrustedSender(
      signal({ sender: { login: "other", type: "User", association: "OWNER" } }),
      policy,
    ),
    false,
  );
});

test("with no owners configured, repository membership decides", () => {
  const trusted = (association?: string) =>
    isTrustedSender(signal({ sender: { login: "x", type: "User", association } }), { owners: [] });
  assert.equal(trusted("OWNER"), true);
  assert.equal(trusted("member"), true);
  assert.equal(trusted("COLLABORATOR"), true);
  assert.equal(trusted("CONTRIBUTOR"), false);
  assert.equal(trusted("NONE"), false);
  assert.equal(trusted(undefined), false);
});

test("a trusted signal creates a correction Task tagged with its PR", () => {
  const result = planCorrection(empty, signal(), { now: T0, newId: ids() });
  assert.equal(result.action, "created");
  // Not a plan edit: an approved plan stays approved.
  assert.equal(result.plan.revision, 0);
  const task = result.plan.tasks[0];
  assert.deepEqual([task.id, task.kind, task.status], ["fix1", "correction", "ready"]);
  assert.equal(task.title, "Address feedback on Acme/Backend#7");
  assert.match(task.notes, /^\[review\] Rev: Please rename this/);
  assert.equal(task.signal?.pullRequest, "pr:acme/backend#7");
  const ci = planCorrection(empty, signal({ kind: "ci_failure", text: "lint failed" }), {
    now: T0,
    newId: ids(),
  });
  assert.equal(ci.plan.tasks[0].title, "Fix failing CI on Acme/Backend#7");
});

test("close signals on the same PR coalesce into the Task that has not started", () => {
  const next = ids();
  const first = planCorrection(empty, signal(), { now: T0, newId: next });
  const second = planCorrection(first.plan, signal({ delivery: "d2", text: "Also the tests" }), {
    now: at(60),
    newId: next,
  });
  assert.equal(second.action, "coalesced");
  assert.equal(second.plan.tasks.length, 1);
  assert.match(second.plan.tasks[0].notes, /rename this[\s\S]*Also the tests/);
  const late = planCorrection(second.plan, signal({ delivery: "d3" }), {
    now: at(60 + 200),
    newId: next,
  });
  assert.equal(late.action, "created");
  assert.equal(late.plan.tasks.length, 2);
  const otherPr = planCorrection(second.plan, signal({ pullRequest: 8, delivery: "d9" }), {
    now: at(61),
    newId: next,
  });
  assert.equal(otherPr.action, "created");
});

test("the same delivery never creates or grows a Task twice", () => {
  const next = ids();
  const first = planCorrection(empty, signal(), { now: T0, newId: next });
  const again = planCorrection(first.plan, signal(), { now: at(5), newId: next });
  assert.equal(again.action, "coalesced");
  assert.equal(again.plan, first.plan);
});

test("a Task that already started is not coalesced into", () => {
  const next = ids();
  const first = planCorrection(empty, signal(), { now: T0, newId: next });
  const running = {
    ...first.plan,
    tasks: first.plan.tasks.map((t) => ({ ...t, status: "running" as const })),
  };
  assert.equal(
    planCorrection(running, signal({ delivery: "d2" }), { now: at(10), newId: next }).action,
    "created",
  );
});

test("the correction cap leaves the plan untouched and says why", () => {
  const next = ids();
  let plan = empty;
  for (let i = 0; i < 2; i++) {
    const r = planCorrection(plan, signal({ pullRequest: i + 1, delivery: `d${i}` }), {
      now: T0,
      newId: next,
      maxCorrections: 2,
    });
    assert.equal(r.action, "created");
    plan = r.plan;
  }
  const capped = planCorrection(plan, signal({ pullRequest: 9, delivery: "d99" }), {
    now: T0,
    newId: next,
    maxCorrections: 2,
  });
  assert.equal(capped.action, "cap_reached");
  assert.equal(capped.plan, plan);
  assert.match((capped as { reason: string }).reason, /2 of 2/);
});
