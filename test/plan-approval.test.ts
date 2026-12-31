import { testGate } from "./fixtures/step-gate.js";
import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import { stepBlocked, type AutonomyMode, type Work } from "@overlord/core/domain";
import { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";
import { stepDecisionsHttp } from "../src/http/step-decisions.js";
import { WorkTools } from "../src/work/tools.js";
import { createOverlordServer } from "../src/http/server.js";
import { fixture } from "./fixtures/engine.js";

const checkout = {
  id: "c1",
  repository: "https://github.com/acme/backend.git",
  fullName: "acme/backend",
  ref: "main",
  directory: "repos/backend-c1",
  branch: "overlord/work-x-c1",
  status: "ready" as const,
  initialHead: "a".repeat(40),
  publishedHead: "b".repeat(40),
};

test("publishing waits for the owner's decision on the publish step, then resumes the agent", async () => {
  const f = await fixture();
  let mode: AutonomyMode = "approve";
  const approvals = onDatabase(":memory:", (db) => new SqliteApprovalRepository(db));
  const blocked = (work: Work) => stepBlocked("publish", mode, approvals.find(work.id, "publish"));
  const tools = new WorkTools({
    stores: f.repository,
    resources: { workspace: () => ({ repositories: [checkout] }) } as unknown as EnvironmentService,
    scheduler: () => f.scheduler,
    source: async () => {
      throw Error("no linear");
    },
    publishBlocked: blocked,
  });
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: stepDecisionsHttp(
        testGate({ approvals, work: f.commands }),
        f.repository.works,
      ),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const post = (path: string, body: unknown) =>
    fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const work = await f.service.create({
      prompt: "Needs approval",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "approval-1",
    });
    const open = (request: { executionId: string }) =>
      tools.call(
        request.executionId,
        "create_pull_request",
        { checkoutId: "c1", title: "T", body: "B" },
        AbortSignal.timeout(5000),
      );
    f.runtime.run = async (request) => {
      assert.ok(
        !tools.list(request.work).some((tool) => tool.name === "request_plan_approval"),
        "the agent no longer asks through a tool",
      );
      await assert.rejects(open(request), /publish step needs the owner's approval/);
      return { output: "waiting for approval", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();

    assert.equal(
      (await post(`/work/${work.id}/decisions`, { step: "publish", decision: "maybe" })).status,
      422,
    );
    // Reject: publication stays blocked and the agent is told why.
    assert.equal(
      (
        await post(`/work/${work.id}/decisions`, {
          step: "publish",
          decision: "reject",
          note: "Too broad",
        })
      ).status,
      202,
    );
    assert.match(blocked(f.repository.works.getWork(work.id)!)!, /rejected: Too broad/);
    assert.equal(
      (await post(`/work/${work.id}/decisions`, { step: "publish", decision: "approve" })).status,
      200,
      "a decided step is not decided twice",
    );
    assert.match(
      f.repository.works.listInputs(work.id).at(-1)!.input,
      /rejected\. Reason: Too broad/,
    );

    // A new work approves it; the next turn is no longer blocked by policy.
    const other = await f.service.create({
      prompt: "Other",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "approval-2",
    });
    assert.equal(
      (await post(`/work/${other.id}/decisions`, { step: "publish", decision: "approve" })).status,
      202,
    );
    assert.equal(blocked(f.repository.works.getWork(other.id)!), null);

    mode = "auto";
    assert.equal(blocked({ ...f.repository.works.getWork(work.id)! }), null);
    mode = "off";
    assert.match(blocked(f.repository.works.getWork(work.id)!)!, /turned off/);
  } finally {
    await server.close();
    approvals.close();
    await f.close();
  }
});

test("create_pull_request stops at a pr step that is off or waits for approval", async () => {
  const f = await fixture();
  let reason: string | null = "The pr step needs the owner's approval: say so and end the turn.";
  const tools = new WorkTools({
    stores: f.repository,
    resources: { workspace: () => ({ repositories: [checkout] }) } as unknown as EnvironmentService,
    scheduler: () => f.scheduler,
    source: async () => {
      throw Error("no linear");
    },
    prBlocked: () => reason,
  });
  try {
    await f.service.create({
      prompt: "Open a PR",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "pr-gate-1",
    });
    const seen: string[] = [];
    f.runtime.run = async (request) => {
      const open = () =>
        tools.call(
          request.executionId,
          "create_pull_request",
          { checkoutId: "c1", title: "T", body: "B" },
          AbortSignal.timeout(5000),
        );
      await assert.rejects(open(), (error: Error) => {
        seen.push(error.message);
        return /pr step/.test(error.message);
      });
      reason = null;
      await assert.rejects(open(), (error: Error) => {
        seen.push(error.message);
        return !/pr step/.test(error.message);
      });
      return { output: "done", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(seen.length, 2);
  } finally {
    await f.close();
  }
});
