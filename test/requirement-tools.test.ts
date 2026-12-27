import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { WorkTools } from "../src/work-tools.js";
import { fixture } from "./fixtures/engine.js";

type Result = {
  ok: boolean;
  code?: string;
  requirements: { id: string; status: string }[];
  warnings: string[];
};

test("an agent drafts requirements, links them to Tasks and closes one with evidence", async () => {
  const f = await fixture();
  const file = join(mkdtempSync(join(tmpdir(), "overlord-reqtools-")), "r.db");
  let n = 0;
  const plans = onDatabase(file, (db) => new SqliteTaskRepository(db));
  const requirements = onDatabase(
    file,
    (db) => new SqliteRequirementRepository(db, () => `r${++n}`),
  );
  const tools = new WorkTools(
    f.repository,
    { workspace: () => undefined } as unknown as EnvironmentService,
    () => f.scheduler,
    async () => {
      throw Error("no linear");
    },
    undefined,
    undefined,
    undefined,
    undefined,
    plans,
    requirements,
  );
  const work = await f.service.create({
    prompt: "Add login",
    agentId: "developer",
    workspaceId: "empty",
    environmentId: "docker",
    idempotencyKey: "req-tools-1",
  });
  const seen: unknown[] = [];
  f.runtime.run = async (request) => {
    const call = (name: string, args: Record<string, unknown> = {}) =>
      tools.call(request.executionId, name, args, AbortSignal.timeout(5000));
    const names = tools.list(request.work).map((tool) => tool.name);
    assert.ok(names.includes("propose_requirements") && names.includes("update_requirement"));
    const proposed = (await call("propose_requirements", {
      items: ["WHEN the user clicks login THE SYSTEM SHALL redirect to Google", "Tests pass"],
    })) as Result;
    seen.push(
      proposed.ok,
      proposed.requirements.map((r) => r.id),
      proposed.warnings.length,
    );
    await call("edit_plan", {
      expectedRevision: 0,
      operations: [{ op: "add_task", id: "t1", title: "Login", requirementIds: ["r1"] }],
    });
    const early = (await call("update_requirement", { id: "r1", status: "done" })) as Result;
    seen.push(early.ok, early.code);
    const done = (await call("update_requirement", {
      id: "r1",
      status: "done",
      evidence: "Ran the login flow against the fake provider",
    })) as Result;
    seen.push(done.ok, done.requirements[0].status);
    const progress = (await call("get_work_progress")) as {
      requirements: unknown[];
      tasks: { tasks: { flags: string[] }[] };
    };
    seen.push(progress.requirements.length, progress.tasks.tasks[0].flags);
    await assert.rejects(
      call("update_requirement", { id: "r1", status: "waived" }),
      /Invalid status/,
    );
    await assert.rejects(call("propose_requirements", { items: [] }), /Invalid items/);
    return { output: "drafted", handle: null };
  };
  await f.scheduler.tick();
  await f.scheduler.drain();
  assert.deepEqual(seen, [
    true,
    ["r1", "r2"],
    1,
    false,
    "evidence_required",
    true,
    "done",
    2,
    ["maybe_stale"],
  ]);
  assert.equal(requirements.list(work.id).length, 2);
  plans.close();
  requirements.close();
});
