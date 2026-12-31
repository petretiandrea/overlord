import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";
import { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import {
  EnvironmentError,
  type AutonomyMode,
  type TaskPlan,
  type Work,
} from "@overlord/core/domain";
import { createOverlordServer } from "../src/http/server.js";
import { boardStage } from "@overlord/core/domain";
import { awaitingSteps, describePlan } from "@overlord/core/application";
import { workPlanHttp } from "../src/http/work-plan.js";
import { fixture } from "./fixtures/engine.js";

test("the plan of a Work says whether its current revision still waits for the owner", async () => {
  const f = await fixture();
  const approvals = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-plan-http-")), "a.db"),
    (db) => new SqliteApprovalRepository(db),
  );
  let mode: AutonomyMode = "approve";
  const plan: TaskPlan = {
    workId: "",
    revision: 2,
    tasks: [
      {
        id: "a",
        workId: "",
        title: "Do it",
        status: "pending",
        dependsOn: [],
        notes: "",
        requirementIds: [],
        kind: "plan",
        attempts: 0,
        flags: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: workPlanHttp({
        work: (id) => f.repository.works.getWork(id) ?? undefined,
        plan: (workId) => ({ ...plan, workId }),
        requirements: () => [],
        planMode: () => mode,
        planDecision: (workId, revision) => approvals.find(workId, "plan", undefined, revision),
      }),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const get = (path: string) => fetch(url + path, { headers: { Authorization: "Bearer t" } });
  try {
    const work = await f.service.create({
      prompt: "Plan me",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "plan-http-1",
    });
    assert.equal((await get("/work/nope/plan")).status, 404);
    let body = (await (await get(`/work/${work.id}/plan`)).json()) as {
      awaitingDecision: boolean;
      mode: string;
      plan: TaskPlan;
    };
    assert.equal(body.awaitingDecision, true);
    assert.equal(body.mode, "approve");
    assert.equal(body.plan.tasks.length, 1);

    approvals.record({
      type: "approval.granted",
      workId: work.id,
      step: "plan",
      revision: 1,
      actor: "owner",
      at: "2026-01-01T00:00:00.000Z",
    });
    body = (await (await get(`/work/${work.id}/plan`)).json()) as typeof body;
    assert.equal(body.awaitingDecision, true, "a decision on another revision does not count");

    approvals.record({
      type: "approval.granted",
      workId: work.id,
      step: "plan",
      revision: 2,
      actor: "owner",
      at: "2026-01-01T00:00:00.000Z",
    });
    body = (await (await get(`/work/${work.id}/plan`)).json()) as typeof body;
    assert.equal(body.awaitingDecision, false);

    mode = "auto";
    plan.tasks = [];
    body = (await (await get(`/work/${work.id}/plan`)).json()) as typeof body;
    assert.equal(body.awaitingDecision, false, "an empty plan waits for nothing");
  } finally {
    await server.close();
    await f.close();
  }
});

test("the plan view says when the requirements wait for the owner", async () => {
  const f = await fixture();
  const approvals = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-plan-http-")), "a.db"),
    (db) => new SqliteApprovalRepository(db),
  );
  const requirements = [{ id: "r1", text: "Login works", status: "open" }] as never[];
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: workPlanHttp({
        work: (id) => f.repository.works.getWork(id) ?? undefined,
        plan: (workId) => ({ workId, revision: 0, tasks: [] }),
        requirements: () => requirements,
        planMode: () => "auto",
        planDecision: () => undefined,
        requirementsMode: () => "approve",
        requirementsDecision: (workId, revision) =>
          approvals.find(workId, "requirements", undefined, revision),
      }),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  try {
    const work = await f.service.create({
      prompt: "Reqs",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "plan-http-req",
    });
    const get = async () =>
      (await (
        await fetch(`${url}/work/${work.id}/plan`, { headers: { Authorization: "Bearer t" } })
      ).json()) as { awaitingRequirements: boolean; requirementsRevision: number };
    let body = await get();
    assert.equal(body.awaitingRequirements, true);
    approvals.record({
      type: "approval.granted",
      workId: work.id,
      step: "requirements",
      revision: body.requirementsRevision,
      actor: "owner",
      at: "2026-01-01T00:00:00.000Z",
    });
    body = await get();
    assert.equal(body.awaitingRequirements, false);
  } finally {
    await server.close();
    await f.close();
  }
});

test("publishing is awaited once per Work until the owner decides it", async () => {
  const approvals = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-plan-http-")), "a.db"),
    (db) => new SqliteApprovalRepository(db),
  );
  const options = {
    work: () => undefined,
    plan: (workId: string): TaskPlan => ({ workId, revision: 0, tasks: [] }),
    requirements: () => [],
    planMode: () => "auto" as AutonomyMode,
    planDecision: () => undefined,
    publishMode: () => "approve" as AutonomyMode,
    publishDecision: (workId: string) => approvals.find(workId, "publish"),
  };
  const work = { id: "w1" } as unknown as Work;
  assert.equal(describePlan(options, work).awaitingPublish, true);
  assert.deepEqual(awaitingSteps(options, work), [{ step: "publish" }]);
  approvals.record({
    type: "approval.granted",
    workId: "w1",
    step: "publish",
    actor: "owner",
    at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(describePlan(options, work).awaitingPublish, false);
  assert.deepEqual(awaitingSteps(options, work), []);
  assert.equal(
    describePlan({ ...options, publishMode: () => "auto" as AutonomyMode }, { id: "w2" } as Work)
      .awaitingPublish,
    false,
  );
  approvals.close();
});

test("the owner edits, waives and reopens a requirement; the agent's evidence rule does not apply", async () => {
  const f = await fixture();
  const requirements = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-req-http-")), "r.db"),
    (db) => new SqliteRequirementRepository(db, () => "r1"),
  );
  const flagged: string[] = [];
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: workPlanHttp({
        work: (id) => f.repository.works.getWork(id) ?? undefined,
        plan: (workId): TaskPlan => ({ workId, revision: 0, tasks: [] }),
        requirements: (workId) => requirements.list(workId),
        planMode: () => "auto",
        planDecision: () => undefined,
        updateRequirement: (workId, id, update) => {
          flagged.push(id);
          return requirements.update(workId, id, update, "owner", "2026-01-02T00:00:00.000Z");
        },
      }),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const patch = (path: string, body: unknown) =>
    fetch(url + path, { method: "PATCH", headers, body: JSON.stringify(body) });
  try {
    const work = await f.service.create({
      prompt: "Requirements",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "req-http-1",
    });
    const [first] = requirements.propose(
      work.id,
      [{ text: "WHEN a user logs out THEN the session ends" }],
      "2026-01-01T00:00:00.000Z",
    );
    const path = `/work/${work.id}/requirements/${first.id}`;
    const waived = (await (await patch(path, { status: "waived" })).json()) as {
      requirements: { status: string }[];
    };
    assert.equal(waived.requirements[0].status, "waived");
    const edited = await patch(path, { text: "WHEN a user logs out THEN every session ends" });
    assert.equal(edited.status, 200);
    assert.equal(
      requirements.list(work.id)[0].text,
      "WHEN a user logs out THEN every session ends",
    );
    assert.equal((await patch(path, { status: "open" })).status, 200);
    assert.equal(
      (await patch(path, { status: "done" })).status,
      200,
      "the owner may close it without evidence",
    );
    assert.equal(flagged.length, 4, "every change flags the Tasks that serve it");
    assert.equal((await patch(path, { text: "  " })).status, 422);
    assert.equal((await patch(path, { status: "maybe" })).status, 422);
    assert.equal((await patch(path, { id: "x" })).status, 422);
    assert.equal((await patch(path, {})).status, 422);
    assert.equal(
      (await patch(`/work/${work.id}/requirements/nope`, { status: "open" })).status,
      404,
    );
    assert.equal(
      (await patch(`/work/nope/requirements/${first.id}`, { status: "open" })).status,
      404,
    );
  } finally {
    await server.close();
    requirements.close();
    await f.close();
  }
});

test("retrying a Task goes through the scheduler and its refusals become 404 and 409", async () => {
  const f = await fixture();
  const calls: string[] = [];
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: workPlanHttp({
        work: (id) => f.repository.works.getWork(id) ?? undefined,
        plan: (workId): TaskPlan => ({ workId, revision: 0, tasks: [] }),
        requirements: () => [],
        planMode: () => "auto",
        planDecision: () => undefined,
        retryTask: (workId, taskId) => {
          calls.push(`${workId}:${taskId}`);
          if (taskId === "done") throw new EnvironmentError("conflict", "Only a failed Task");
          if (taskId === "nope") throw new EnvironmentError("not_found", "Task not found");
        },
      }),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const post = (path: string) =>
    fetch(url + path, { method: "POST", headers: { Authorization: "Bearer t" } });
  try {
    const work = await f.service.create({
      prompt: "Retry",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "retry-http-1",
    });
    assert.equal((await post(`/work/${work.id}/tasks/a/retry`)).status, 202);
    assert.equal((await post(`/work/${work.id}/tasks/done/retry`)).status, 409);
    assert.equal((await post(`/work/${work.id}/tasks/nope/retry`)).status, 404);
    assert.equal((await post(`/work/missing/tasks/a/retry`)).status, 404);
    assert.deepEqual(calls, [`${work.id}:a`, `${work.id}:done`, `${work.id}:nope`]);
  } finally {
    await server.close();
    await f.close();
  }
});

test("the Board puts each Work in the column that matches how far its plan got", () => {
  const task = (id: string, status: TaskPlan["tasks"][number]["status"]) => ({
    id,
    workId: "w",
    title: id,
    status,
    dependsOn: [],
    notes: "",
    requirementIds: [],
    kind: "plan" as const,
    attempts: 0,
    flags: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const work = (status: Work["status"], withPr = false) =>
    ({
      id: "w",
      status,
      ...(withPr && { pullRequests: [{ url: "https://x/pull/1", repository: "o/r", number: 1 }] }),
    }) as Work;
  const view = (tasks: TaskPlan["tasks"], awaitingDecision = false) => ({
    plan: { workId: "w", revision: 1, tasks },
    awaitingDecision,
  });
  assert.equal(boardStage(work("open"), view([])), "requirements");
  assert.equal(boardStage(work("open"), view([task("a", "pending")], true)), "plan");
  assert.equal(
    boardStage(work("open"), view([task("a", "pending")])),
    "plan",
    "a plan nobody started is still the plan",
  );
  assert.equal(
    boardStage(work("in_progress"), view([task("a", "done"), task("b", "running")])),
    "running",
  );
  assert.equal(
    boardStage(work("in_progress"), view([task("a", "done")])),
    "running",
    "finished Tasks without a pull request are not waiting for review",
  );
  assert.equal(
    boardStage(work("waiting", true), view([task("a", "done"), task("b", "skipped")])),
    "pull_request",
  );
  assert.equal(boardStage(work("completed", true), view([task("a", "done")])), "done");
  assert.equal(boardStage(work("canceled"), view([])), "done");
});

test("GET /board lists every Work with what waits for the owner", async () => {
  const f = await fixture();
  const approvals = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-board-")), "a.db"),
    (db) => new SqliteApprovalRepository(db),
  );
  const plan: TaskPlan = {
    workId: "",
    revision: 1,
    tasks: [
      {
        id: "a",
        workId: "",
        title: "Do it",
        status: "pending",
        dependsOn: [],
        notes: "",
        requirementIds: [],
        kind: "plan",
        attempts: 0,
        flags: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: workPlanHttp({
        work: (id) => f.repository.works.getWork(id) ?? undefined,
        works: (page, statuses) => f.repository.works.pageWorks(page, statuses),
        plan: (workId) => ({ ...plan, workId }),
        requirements: () => [],
        planMode: () => "approve",
        planDecision: (workId, revision) => approvals.find(workId, "plan", undefined, revision),
      }),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const work = await f.service.create({
      prompt: "Board me",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "board-1",
    });
    const rows = (await (
      await fetch(`http://127.0.0.1:${address.port}/board`, {
        headers: { Authorization: "Bearer t" },
      })
    ).json()) as {
      workId: string;
      stage: string;
      awaiting: string[];
      progress: { total: number };
    }[];
    const row = rows.find((entry) => entry.workId === work.id);
    assert.ok(row);
    assert.equal(row.stage, "plan");
    assert.deepEqual(row.awaiting, ["plan"]);
    assert.equal(row.progress.total, 1);
  } finally {
    await server.close();
    await f.close();
  }
});
