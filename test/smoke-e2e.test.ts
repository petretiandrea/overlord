import assert from "node:assert/strict";
import test from "node:test";
import { ExecutionFailure } from "@overlord/core/domain";
import { unifiedWorkHttp } from "../src/unified-work.js";
import { workCommandsHttp } from "../src/work-commands-http.js";
import { routingHttp } from "../src/routing-http.js";
import { createOverlordServer } from "../src/server.js";
import { fixture } from "./fixtures/engine.js";

// Black-box smoke test of the single engine over HTTP with fake runtime/backend.
// Guards the base flow: request → Work → execution → result → resume.
test("smoke: HTTP request runs to completion, resumes after failure, and /health reflects the engine", async () => {
  const f = await fixture();
  const server = createOverlordServer({ apiToken: "smoke" }, [
    {
      protectedRouter: unifiedWorkHttp(f.service, f.resources, f.planView),
      close: async () => {},
    },
    { protectedRouter: workCommandsHttp(f.commands), close: async () => {} },
    {
      protectedRouter: routingHttp(f.configuration, f.repository, undefined, f.backends),
      health: () => ({
        queued: f.repository.executions.listExecutions().filter((e) => e.status === "queued")
          .length,
        running: f.repository.executions.listExecutions().filter((e) => e.status === "running")
          .length,
      }),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer smoke", "Content-Type": "application/json" };
  const detail = async (id: string) =>
    (await (await fetch(url + "/work/" + id, { headers })).json()) as {
      work: { status: string };
      executions: { status: string }[];
    };
  try {
    // /health is public and reports engine counters
    const idle = (await (await fetch(url + "/health")).json()) as {
      ok: boolean;
      engine: { queued: number; running: number };
    };
    assert.equal(idle.ok, true);
    assert.deepEqual(idle.engine, { queued: 0, running: 0 });

    // 1. request creates Work with a queued input
    const created = await fetch(url + "/work", {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Smoke request",
        agentId: "developer",
        workspaceId: "empty",
        environmentId: "docker",
        idempotencyKey: "smoke-1",
      }),
    });
    assert.equal(created.status, 202);
    const { id } = (await created.json()) as { id: string };

    // 2. scheduler executes it to completion
    f.runtime.run = async () => ({ output: "done", handle: null });
    await f.scheduler.tick();
    await f.scheduler.drain();
    let state = await detail(id);
    assert.equal(state.work.status, "waiting");
    assert.equal(state.executions.length, 1);

    // 3. a failing follow-up leaves the Work recoverable
    f.runtime.run = async () => {
      throw new ExecutionFailure("task", "boom");
    };
    assert.equal(
      (
        await fetch(url + "/work/" + id + "/turns", {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Try again", idempotencyKey: "smoke-2" }),
        })
      ).status,
      202,
    );
    await f.scheduler.tick();
    await f.scheduler.drain();
    state = await detail(id);
    assert.ok(["failed", "needs_attention"].includes(state.work.status), state.work.status);

    // 4. a new input resumes the same Work and completes
    f.runtime.run = async () => ({ output: "recovered", handle: null });
    await fetch(url + "/work/" + id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Retry", idempotencyKey: "smoke-3" }),
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    state = await detail(id);
    assert.equal(state.work.status, "waiting");
    const works = (await (await fetch(url + "/work", { headers })).json()) as { id: string }[];
    assert.equal(works.filter((w) => w.id === id).length, 1);
  } finally {
    await server.close();
    await f.close();
  }
});

test("smoke: drain stops new executions, reports idle, and resume runs the queued work", async () => {
  const f = await fixture();
  const server = createOverlordServer({ apiToken: "smoke" }, [
    {
      protectedRouter: routingHttp(f.configuration, f.repository, f.scheduler, f.backends),
      close: async () => {},
    },
    {
      protectedRouter: unifiedWorkHttp(f.service, f.resources, f.planView),
      close: async () => {},
    },
    { protectedRouter: workCommandsHttp(f.commands), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer smoke", "Content-Type": "application/json" };
  const post = (path: string, body: unknown = {}) =>
    fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const drained = (await (await post("/engine/drain")).json()) as {
      draining: boolean;
      active: number;
    };
    assert.deepEqual(drained, { draining: true, active: 0 });
    const created = await post("/work", {
      prompt: "Queued while draining",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "drain-1",
    });
    assert.equal(created.status, 202);
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtime.calls.length, 0);
    const status = (await (await fetch(url + "/engine/status", { headers })).json()) as {
      draining: boolean;
      active: number;
    };
    assert.equal(status.draining, true);
    assert.equal(status.active, 0);
    await post("/engine/resume");
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtime.calls.length, 1);
  } finally {
    await server.close();
    await f.close();
  }
});
