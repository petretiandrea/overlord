import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import type { AutonomyMode } from "@overlord/core/domain";
import { PlanApproval } from "../src/approval.js";
import { WorkTools } from "../src/work-tools.js";
import { unifiedWorkHttp } from "../src/unified-work.js";
import { createOverlordServer } from "../src/server.js";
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

test("plan approval blocks publication until a human approves, then resumes the agent", async () => {
  const f = await fixture();
  let mode: AutonomyMode = "approve";
  const approval = new PlanApproval(() => mode);
  const tools = new WorkTools(
    f.repository,
    { workspace: () => ({ repositories: [checkout] }) } as unknown as EnvironmentService,
    () => f.scheduler,
    async () => {
      throw Error("no linear");
    },
    undefined,
    approval,
  );
  const server = createOverlordServer(f.store, { apiToken: "t" }, [
    { protectedRouter: unifiedWorkHttp(f.service, f.resources), close: async () => {} },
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
    const seen: string[] = [];
    f.runtime.run = async (request) => {
      const call = (name: string, args: Record<string, unknown> = {}) =>
        tools.call(request.executionId, name, args, AbortSignal.timeout(5000));
      const names = tools.list(request.work).map((tool) => tool.name);
      seen.push(names.includes("request_plan_approval") ? "tool" : "no-tool");
      if (request.work.approval?.status === "approved") {
        // After approval publication is no longer blocked by policy.
        await assert.rejects(
          call("create_pull_request", { checkoutId: "c1", title: "T", body: "B" }),
          (error: Error) => !/approvazione|approva/i.test(error.message),
        );
        return { output: "published", handle: null };
      }
      // No plan yet: approval cannot be requested.
      await assert.rejects(
        call("request_plan_approval", { summary: "s" }),
        /update_work_plan first/,
      );
      await call("update_work_plan", {
        steps: [{ title: "Change X", status: "pending" }],
      });
      await call("request_plan_approval", { summary: "Plan: change X" });
      // Pending: PR creation is denied by policy.
      await assert.rejects(
        call("create_pull_request", { checkoutId: "c1", title: "T", body: "B" }),
        /in attesa di approvazione/,
      );
      return { output: "waiting for approval", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    let stored = f.repository.getWork(work.id)!;
    assert.equal(stored.approval?.status, "pending");
    assert.equal(stored.approval?.planRevision, 1);

    // Invalid and early decisions are refused.
    assert.equal((await post(`/work/${work.id}/approval`, { decision: "maybe" })).status, 422);
    const runsBefore = f.repository.listExecutions(work.id).length;

    // Reject: next turn must revise and ask again.
    assert.equal(
      (await post(`/work/${work.id}/approval`, { decision: "reject", note: "Too broad" })).status,
      202,
    );
    stored = f.repository.getWork(work.id)!;
    assert.equal(stored.approval?.status, "rejected");
    assert.match(approval.blocked(stored)!, /rejected/);
    assert.equal(
      (await post(`/work/${work.id}/approval`, { decision: "approve" })).status,
      409,
      "a decided approval cannot be decided twice",
    );
    assert.ok(
      f.repository.listInputs(work.id).at(-1)!.input.includes("Plan rejected. Reason: Too broad"),
    );

    // Agent asks again; user approves; the follow-up turn proceeds.
    f.runtime.run = async (request) => {
      await tools.call(
        request.executionId,
        "request_plan_approval",
        { summary: "Smaller plan" },
        AbortSignal.timeout(5000),
      );
      return { output: "asked again", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.repository.getWork(work.id)!.approval?.status, "pending");
    assert.equal((await post(`/work/${work.id}/approval`, { decision: "approve" })).status, 202);
    assert.equal(approval.blocked(f.repository.getWork(work.id)!), null);
    f.runtime.run = async (request) => {
      assert.equal(request.work.approval?.status, "approved");
      return { output: "published", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.ok(f.repository.listExecutions(work.id).length > runsBefore);
    assert.equal(f.repository.getWork(work.id)!.status, "waiting");

    // Disabled policy: no tool, nothing blocked.
    mode = "auto";
    assert.ok(
      !tools.list(f.repository.getWork(work.id)!).some((t) => t.name === "request_plan_approval"),
    );
    assert.equal(
      approval.blocked({
        ...f.repository.getWork(work.id)!,
        approval: undefined,
      }),
      null,
    );
    mode = "off";
    assert.match(
      approval.blocked({ ...f.repository.getWork(work.id)!, approval: undefined })!,
      /turned off/,
    );
    assert.deepEqual(seen.slice(0, 1), ["tool"]);
  } finally {
    await server.close();
    await f.close();
  }
});

test("create_pull_request stops at a pr step that is off or waits for approval", async () => {
  const f = await fixture();
  let reason: string | null = "The pr step needs the owner's approval: say so and end the turn.";
  const tools = new WorkTools(
    f.repository,
    { workspace: () => ({ repositories: [checkout] }) } as unknown as EnvironmentService,
    () => f.scheduler,
    async () => {
      throw Error("no linear");
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => reason,
  );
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
