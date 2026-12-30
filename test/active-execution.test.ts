import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import express from "express";
import { activeExecution, WorkRepositories } from "@overlord/core/application";
import type { ScheduledExecution as Execution, Work } from "@overlord/core/domain";
import { OutboxDelivery } from "../packages/core/dist/application/outbox.js";
import { repositoryTools } from "../src/repository-tools.js";

const now = Date.parse("2026-01-01T12:00:00.000Z");
const running = {
  id: "execution",
  workId: "work",
  status: "running",
  cancelRequested: false,
  lease: { owner: "controller", expiresAt: "2026-01-01T12:00:00.001Z" },
} as unknown as Execution;
const inProgress = { id: "work", status: "in_progress" } as unknown as Work;

const stores = (execution: Execution | null, work: Work | null) => ({
  executions: { getExecution: () => execution },
  works: { getWork: () => work },
});
const lookup = (execution: Execution | null, work: Work | null) =>
  activeExecution(stores(execution, work), "execution", () => now);

test("a running execution with a live lease on a Work in progress is active", () => {
  assert.deepEqual(lookup(running, inProgress), { execution: running, work: inProgress });
});

const refused: [string, Partial<Execution> | null, Partial<Work> | null][] = [
  ["there is no such execution", null, {}],
  ["it is no longer running", { status: "succeeded" }, {}],
  ["its cancellation was asked", { cancelRequested: true }, {}],
  ["it holds no lease", { lease: null }, {}],
  [
    "its lease expires right now",
    { lease: { owner: "controller", expiresAt: "2026-01-01T12:00:00.000Z" } },
    {},
  ],
  ["there is no such Work", {}, null],
  ["its Work is not in progress", {}, { status: "waiting" }],
];
for (const [name, execution, work] of refused)
  test(`an execution is not active when ${name}`, () => {
    assert.equal(
      lookup(
        execution && ({ ...running, ...execution } as Execution),
        work && ({ ...inProgress, ...work } as Work),
      ),
      null,
    );
  });

// Each door keeps its own refusal. The tools endpoint and WorkTools are covered in repository-tools.test.ts.

test("checkout refuses an execution that is not active", async () => {
  const repositories = new WorkRepositories(
    stores({ ...running, cancelRequested: true }, inProgress),
    null as never,
    null as never,
    null as never,
    String,
  );
  await assert.rejects(
    repositories.checkout("execution", "acme/backend", undefined, AbortSignal.timeout(1000)),
    { name: "EnvironmentError", message: "Active uncanceled execution required" },
  );
});

test("an external action says whether the execution or its Work is no longer active", async () => {
  const perform = (execution: Execution, work: Work) =>
    new OutboxDelivery({
      stores: { ...stores(execution, work), uow: { transaction: (run: () => unknown) => run() } },
      clock: () => now,
      newId: () => "id",
    } as never).perform("execution", {} as never, AbortSignal.timeout(1000));
  const ended = { ...running, status: "succeeded" } as Execution;
  const waiting = { ...inProgress, status: "waiting" } as Work;
  await assert.rejects(perform(ended, inProgress), /Active execution required for tools/);
  await assert.rejects(perform(ended, waiting), /Active execution required for tools/);
  await assert.rejects(perform(running, waiting), /Active Work required for tools/);
});

test("GitHub credentials and the MCP relay are refused once the execution is not active", async () => {
  const later = { owner: "controller", expiresAt: "2999-01-01T00:00:00.000Z" };
  let execution = { ...running, lease: later } as Execution;
  let meanwhile: Partial<Execution> = {};
  const tools = repositoryTools({
    stores: {
      executions: { getExecution: () => execution },
      works: { getWork: () => inProgress },
      environments: {
        getWorkspaceInstance: () => ({
          repositories: [{ fullName: "acme/backend", repository: "acme/backend" }],
        }),
      },
    } as never,
    repositories: null as never,
    mcp: () => undefined,
    url: () => "http://controller",
    github: {
      available: () => true,
      async issue() {
        execution = { ...execution, ...meanwhile };
        return { token: "fixture-app-token", expiresAt: 0 };
      },
    },
  });
  const server = createServer(express().use(tools.executionRouter));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const grant = tools.issue("execution");
  const status = async (change: Partial<Execution>) => {
    execution = { ...running, lease: later } as Execution;
    meanwhile = change;
    const response = await fetch(url + "/execution-github-credentials", {
      method: "POST",
      headers: { Authorization: "Bearer " + grant.token, "Content-Type": "application/json" },
      body: JSON.stringify({ repository: "acme/backend" }),
    });
    return response.status;
  };
  try {
    assert.equal(await status({}), 200);
    assert.equal(await status({ cancelRequested: true }), 502);
    assert.equal(await status({ lease: { ...later, owner: "another controller" } }), 502);

    // The token is still recognised; only the execution stopped being active.
    execution = { ...running, lease: later, cancelRequested: true } as Execution;
    for (const path of ["/execution-github-credentials", "/execution-mcp/linear"]) {
      const response = await fetch(url + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + grant.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 401, path);
    }
  } finally {
    grant.release();
    server.close();
  }
});
