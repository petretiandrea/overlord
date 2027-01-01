import assert from "node:assert/strict";
import test from "node:test";
import { ExecutionFailure, budgetExceeded, sumUsage } from "@overlord/core/domain";
import { unifiedWorkHttp } from "../src/http/work.js";
import { createOverlordServer } from "../src/http/server.js";
import { fixture } from "./fixtures/engine.js";

test("budget math sums usage and names the exceeded limit", () => {
  const usage = { inputTokens: 600, outputTokens: 500, costUsd: 0.5, durationMs: 120000 };
  assert.deepEqual(sumUsage([{ usage }, {}]).executions, 2);
  assert.equal(budgetExceeded(undefined, [{ usage }]), null);
  assert.match(budgetExceeded({ maxTokens: 1000 }, [{ usage }])!, /token/);
  assert.match(budgetExceeded({ maxCostUsd: 0.5 }, [{ usage }])!, /cost/);
  assert.match(budgetExceeded({ maxMinutes: 2 }, [{ usage }])!, /time/);
  assert.match(budgetExceeded({ maxExecutions: 1 }, [{ usage }])!, /executions/);
  assert.equal(budgetExceeded({ maxTokens: 5000, maxCostUsd: 1 }, [{ usage }]), null);
});

test("usage is recorded per execution and the budget stops the next turn", async () => {
  const f = await fixture({ budget: { maxTokens: 1000 } });
  const server = createOverlordServer({ apiToken: "t" }, [
    { protectedRouter: unifiedWorkHttp(f.service, f.resources, f.planView), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  try {
    f.runtime.run = async () => ({
      output: "done",
      handle: null,
      usage: { inputTokens: 900, outputTokens: 200, costUsd: 0.25 },
    });
    const work = await f.service.create({
      prompt: "Costly",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "budget-1",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    const first = f.repository.executions.listExecutions(work.id)[0];
    assert.equal(first.status, "succeeded");
    assert.equal(first.usage?.inputTokens, 900);
    assert.equal(first.usage?.costUsd, 0.25);

    await f.commands.followUp(work.id, "more");
    await f.scheduler.tick();
    await f.scheduler.drain();
    const second = f.repository.executions.listExecutions(work.id).at(-1)!;
    assert.notEqual(second.status, "succeeded");
    assert.match(second.error ?? "", /Work budget exceeded: token/);

    const res = await fetch("http://127.0.0.1:" + address.port + "/usage", {
      headers: { Authorization: "Bearer t" },
    });
    const report = await res.json();
    assert.equal(report.total.inputTokens, 900);
    assert.equal(report.agents[0].costUsd, 0.25);
    assert.equal(report.works[0].id, work.id);

    // The run that reached its runtime recorded what it was given; the refused one did not.
    const quality = await (
      await fetch("http://127.0.0.1:" + address.port + "/usage/quality", {
        headers: { Authorization: "Bearer t" },
      })
    ).json();
    assert.equal(quality.rows.length, 1);
    assert.equal(quality.rows[0].agent, "developer");
    assert.equal(quality.rows[0].executions, 1);
    assert.equal(quality.rows[0].failureRate, 0);
  } finally {
    await server.close();
    await f.close();
  }
});

test("a run that fails after spending counts against the budget", async () => {
  const f = await fixture({ budget: { maxCostUsd: 1 } });
  try {
    f.runtime.run = async () => {
      const failure = new ExecutionFailure("task", "turn failed");
      failure.usage = { inputTokens: 900, outputTokens: 200, costUsd: 2 };
      throw failure;
    };
    const work = await f.service.create({
      prompt: "Costly",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "budget-failed",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    const [first] = f.repository.executions.listExecutions(work.id);
    assert.equal(first.status, "failed");
    assert.equal(first.usage?.costUsd, 2);
    assert.match(
      budgetExceeded({ maxCostUsd: 1 }, f.repository.executions.listExecutions(work.id))!,
      /cost/,
    );
  } finally {
    await f.close();
  }
});
