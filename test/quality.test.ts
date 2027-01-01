import assert from "node:assert/strict";
import test from "node:test";
import {
  qualityReport,
  queuedExecution,
  type ScheduledExecution,
  type Task,
  type Work,
  type WorkInput,
  type WorkPullRequest,
} from "@overlord/core/domain";

const at = (hour: number) => `2026-01-01T${String(hour).padStart(2, "0")}:00:00.000Z`;

const pr = (number: number, more: Partial<WorkPullRequest> = {}): WorkPullRequest => ({
  url: `https://github.com/acme/app/pull/${number}`,
  repository: "acme/app",
  number,
  openedAt: at(2),
  ...more,
});

const work = (id: string, pullRequests: WorkPullRequest[]) =>
  ({
    id,
    pullRequests,
    route: { agent: { id: "dev", version: 2, settings: { model: "m1" } } },
  }) as unknown as Work;

function run(id: string, workId: string, more: Partial<ScheduledExecution> = {}) {
  return {
    ...queuedExecution({
      id,
      workId,
      sessionId: "s",
      attempt: 1,
      inputWatermark: 1,
      createdAt: at(1),
      availableAt: 0,
    }),
    status: "succeeded" as const,
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 2, durationMs: 1 },
    agent: {
      id: "dev",
      version: 2,
      runtime: "claude",
      model: "m1",
      skills: [{ id: "tdd", version: 3 }],
      instructionsHash: "h",
    },
    ...more,
  };
}

const report = (
  works: Work[],
  executions: ScheduledExecution[],
  inputs: Record<string, number[]> = {},
  tasks: Record<string, number> = {},
) =>
  qualityReport({
    works,
    executions,
    inputs: (id) =>
      (inputs[id] ?? []).map((hour) => ({ id: id + hour, receivedAt: at(hour) }) as WorkInput),
    tasks: (id) => (tasks[id] ? [{ corrections: tasks[id] } as Task] : []),
  });

test("merged PRs count as unaided only when nobody stepped in while they were open", () => {
  const merged = { outcome: { state: "merged" as const, at: at(5) } };
  const [row] = report(
    [
      // The request, before the PR, and a thank-you after the merge correct nothing.
      work("clean", [pr(1, merged)]),
      work("replied", [pr(2, merged)]),
      work("pushed", [pr(3, { ...merged, humanCorrection: true })]),
      work("rejected", [pr(4, { outcome: { state: "closed", at: at(5) } })]),
    ],
    ["clean", "replied", "pushed", "rejected"].map((id) => run(id, id)),
    { clean: [1, 6], replied: [1, 3] },
    { pushed: 2 },
  );
  assert.deepEqual(
    [row.pullRequests, row.merged, row.mergedWithoutCorrection, row.closedUnmerged],
    [4, 3, 1, 1],
  );
  assert.equal(row.correctionRounds, 3 / 4);
  // The closed PR's cost is paid by the merged ones.
  assert.equal(row.costUsd, 8);
  assert.equal(row.costPerMergedPr, 8 / 3);
  assert.deepEqual(row.skills, ["tdd@3"]);
});

test("an open PR keeps its Work's cost out, and a PR without an opening time is left out", () => {
  const [row] = report(
    [work("open", [pr(1)]), work("old", [pr(2, { openedAt: undefined })])],
    [run("a", "open"), run("b", "old")],
  );
  assert.deepEqual([row.pullRequests, row.costUsd, row.costPerMergedPr], [1, 0, null]);
});

test("attempts, failures and conflicts are per execution, and a changed skill is a new row", () => {
  const rows = report(
    [work("w", [])],
    [
      run("1", "w", { taskId: "t1", status: "failed" }),
      run("2", "w", { taskId: "t1", attempt: 2 }),
      run("3", "w", { taskId: "t2", taskOutcome: "conflict" }),
      run("4", "w", { taskId: "t3", taskOutcome: "failed" }),
      run("5", "w", { status: "canceled" }),
      run("6", "w", { agent: undefined, status: "failed" }),
      run("7", "w", { agent: { ...run("x", "w").agent, skills: [{ id: "tdd", version: 4 }] } }),
    ],
  );
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].executions, rows[0].tasks, rows[0].attemptsPerTask], [5, 3, 4 / 3]);
  assert.deepEqual([rows[0].failureRate, rows[0].conflictRate], [0.5, 0.25]);
  assert.deepEqual(rows[1].skills, ["tdd@4"]);
});
