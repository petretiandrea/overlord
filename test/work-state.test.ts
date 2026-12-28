import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ATTENTION_WORK_STATUSES,
  CLOSED_WORK_STATUSES,
  OPEN_WORK_STATUSES,
  WORK_TRANSITIONS,
  transitionWork,
  type Work,
  type WorkStatus,
} from "@overlord/core/domain";

const NOW = "2026-01-02T00:00:00.000Z";
const EARLIER = "2026-01-01T00:00:00.000Z";

// Written out, not derived from WORK_TRANSITIONS: a change to the table has to be made twice on purpose.
const allowed: Record<WorkStatus, WorkStatus[]> = {
  open: ["in_progress", "waiting", "needs_attention", "failed", "completed", "canceled"],
  in_progress: ["waiting", "needs_attention", "failed", "completed", "canceled"],
  waiting: ["in_progress", "needs_attention", "failed", "completed", "canceled"],
  failed: ["waiting", "needs_attention", "completed", "canceled"],
  needs_attention: ["waiting", "completed", "canceled"],
  completed: ["waiting"],
  canceled: ["waiting"],
};
const statuses = Object.keys(allowed) as WorkStatus[];

const work = (status: WorkStatus, closedAt?: string | null) =>
  ({ id: "work", status, closedAt }) as Work;

test("a Work moves only along the transition table", () => {
  for (const from of statuses)
    for (const to of statuses) {
      if (from === to) continue;
      const before = work(from);
      if (allowed[from].includes(to)) assert.equal(transitionWork(before, to, NOW).status, to);
      else
        assert.throws(
          () => transitionWork(before, to, NOW),
          { code: "conflict", message: `Cannot move a ${from} Work to ${to}` },
          `${from} -> ${to}`,
        );
      assert.equal(before.status, from, "the given Work is not changed");
    }
});

test("staying in a status is not a transition", () => {
  for (const status of statuses) {
    const before = work(status, EARLIER);
    assert.equal(transitionWork(before, status, NOW), before);
  }
});

test("closing records when, reopening clears it", () => {
  for (const to of CLOSED_WORK_STATUSES)
    assert.equal(transitionWork(work("waiting"), to, NOW).closedAt, NOW);
  for (const from of CLOSED_WORK_STATUSES)
    assert.equal(transitionWork(work(from, EARLIER), "waiting", NOW).closedAt, null);
  assert.equal(transitionWork(work("open"), "in_progress", NOW).closedAt, undefined);
});

test("every status is exactly one of open, waiting for attention or closed", () => {
  const grouped = [...OPEN_WORK_STATUSES, ...ATTENTION_WORK_STATUSES, ...CLOSED_WORK_STATUSES];
  assert.deepEqual([...grouped].sort(), [...statuses].sort());
  assert.deepEqual(Object.keys(WORK_TRANSITIONS).sort(), [...statuses].sort());
});
