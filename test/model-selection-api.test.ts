import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Coordinator, Store, type TaskRunner } from "@overlord/core";
import { createOverlordServer } from "../src/server.js";

test("task API stores explicit model and effort selection", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-model-api-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const store = new Store(join(root, "state.db"));
  const project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  const runner: TaskRunner = {
    async prepare() {
      return workspace;
    },
    async inspectWorkspace() {
      return null;
    },
    async execute() {
      return { summary: "done", checks: [] };
    },
    async stopWorkspace() {},
    async dispose() {},
  };
  const coordinator = new Coordinator([project], store, runner);
  const app = createOverlordServer(coordinator, store, { apiToken: "admin" });
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const url = `http://127.0.0.1:${address.port}/tasks`;
    const headers = { authorization: "Bearer admin", "content-type": "application/json" };
    const invalid = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId: "sample",
        prompt: "Work",
        agentSelection: { provider: "unknown" },
      }),
    });
    assert.equal(invalid.status, 400);
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId: "sample",
        prompt: "Work",
        agentSelection: { provider: "codex", model: "default", effort: "high" },
      }),
    });
    assert.equal(response.status, 202);
    const task = (await response.json()) as { agentSelection: unknown };
    assert.deepEqual(task.agentSelection, { provider: "codex", model: "default", effort: "high" });
  } finally {
    await app.close();
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
