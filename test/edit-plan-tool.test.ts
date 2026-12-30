import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { parsePlanOperations } from "@overlord/core/domain";
import { WorkTools } from "../src/work-tools.js";
import { fixture } from "./fixtures/engine.js";

test("edit_plan edits the Task plan with compare-and-set and reports a stale revision as data", async () => {
  const f = await fixture();
  const plans = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-plan-")), "p.db"),
    (db) => new SqliteTaskRepository(db),
  );
  const tools = new WorkTools({
    stores: f.repository,
    resources: { workspace: () => undefined } as unknown as EnvironmentService,
    scheduler: () => f.scheduler,
    source: async () => {
      throw Error("no linear");
    },
    plans,
    agents: () => [
      { id: "rev", version: 1, name: "Reviewer", role: "reviewer", runtime: "claude" },
    ],
  });
  const work = await f.service.create({
    prompt: "Plan it",
    agentId: "developer",
    workspaceId: "empty",
    environmentId: "docker",
    idempotencyKey: "edit-plan-1",
  });
  const seen: unknown[] = [];
  f.runtime.run = async (request) => {
    const call = (name: string, args: Record<string, unknown> = {}) =>
      tools.call(request.executionId, name, args, AbortSignal.timeout(5000));
    assert.ok(tools.list(request.work).some((tool) => tool.name === "edit_plan"));
    const first = (await call("edit_plan", {
      expectedRevision: 0,
      operations: [
        { op: "add_task", id: "a", title: "Schema" },
        { op: "add_task", id: "b", title: "API", dependsOn: ["a"] },
      ],
    })) as { ok: boolean; plan: { revision: number; tasks: { id: string; status: string }[] } };
    seen.push(
      first.ok,
      first.plan.revision,
      first.plan.tasks.map((t) => t.status),
    );
    const stale = (await call("edit_plan", {
      expectedRevision: 0,
      operations: [{ op: "add_task", id: "c", title: "C" }],
    })) as { ok: boolean; code: string; plan: { revision: number } };
    seen.push(stale.ok, stale.code, stale.plan.revision);
    const progress = (await call("get_work_progress")) as { tasks: { revision: number } };
    seen.push(progress.tasks.revision);
    assert.deepEqual(
      (progress as unknown as { agents: { id: string }[] }).agents.map((entry) => entry.id),
      ["rev"],
    );
    await assert.rejects(
      call("edit_plan", {
        expectedRevision: 1,
        operations: [{ op: "update_task", id: "a", status: "done" }],
      }),
      /Unknown field/,
    );
    await assert.rejects(call("edit_plan", { expectedRevision: -1, operations: [] }), /Invalid/);
    return { output: "planned", handle: null };
  };
  await f.scheduler.tick();
  await f.scheduler.drain();
  assert.deepEqual(seen, [true, 1, ["ready", "pending"], false, "stale_revision", 1, 1]);
  assert.equal(plans.getPlan(work.id).tasks.length, 2);
  plans.close();
});

test("operations are validated strictly", () => {
  assert.throws(() => parsePlanOperations([]), /1 to 50/);
  assert.throws(() => parsePlanOperations([{ op: "nope", id: "a" }]), /Unknown operation/);
  assert.throws(
    () => parsePlanOperations([{ op: "remove_task", id: "a", extra: 1 }]),
    /Unknown field/,
  );
  assert.throws(
    () => parsePlanOperations([{ op: "add_task", id: "a", title: 5 }]),
    /Invalid title/,
  );
  assert.throws(
    () => parsePlanOperations([{ op: "set_agent", id: "a", agentRef: { id: "x", version: 1.5 } }]),
    /Invalid agentRef/,
  );
  assert.deepEqual(parsePlanOperations([{ op: "set_agent", id: "a", agentRef: null }]), [
    { op: "set_agent", id: "a", agentRef: null },
  ]);
});

test("edit_plan refuses an agent the registry or the Profile does not allow, as data, and changes nothing", async () => {
  const f = await fixture();
  const plans = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-plan-")), "p.db"),
    (db) => new SqliteTaskRepository(db),
  );
  const tools = new WorkTools({
    stores: f.repository,
    resources: { workspace: () => undefined } as unknown as EnvironmentService,
    scheduler: () => f.scheduler,
    source: async () => {
      throw Error("no linear");
    },
    plans,
    agentProblem: (operations) =>
      operations.some((operation) => operation.op === "set_agent" && operation.agentRef)
        ? "Profile p does not allow agent rev"
        : null,
  });
  const work = await f.service.create({
    prompt: "Plan it",
    agentId: "developer",
    workspaceId: "empty",
    environmentId: "docker",
    idempotencyKey: "edit-plan-agent",
  });
  const seen: unknown[] = [];
  f.runtime.run = async (request) => {
    const call = (name: string, args: Record<string, unknown> = {}) =>
      tools.call(request.executionId, name, args, AbortSignal.timeout(5000));
    const refused = (await call("edit_plan", {
      expectedRevision: 0,
      operations: [
        { op: "add_task", id: "a", title: "A" },
        { op: "set_agent", id: "a", agentRef: { id: "rev", version: 1 } },
      ],
    })) as { ok: boolean; code: string; message: string };
    seen.push(refused.ok, refused.code, refused.message);
    return { output: "planned", handle: null };
  };
  await f.scheduler.tick();
  await f.scheduler.drain();
  assert.deepEqual(seen, [false, "agent_not_allowed", "Profile p does not allow agent rev"]);
  assert.equal(plans.getPlan(work.id).tasks.length, 0, "the refused edit stored nothing");
  plans.close();
});
