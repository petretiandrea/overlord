import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Coordinator } from "@overlord/core";
import type { TaskRunner } from "@overlord/core";
import { Store } from "@overlord/core";
import type { Project, Recipe, RunResult } from "@overlord/core";

async function completed(store: Store, taskId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (store.getTask(taskId)?.status === "completed") return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Task did not complete");
}

test("core runs follow-up with original recipe snapshot, without Linear", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-core-"));
  const workspace = join(root, "repo");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  writeFileSync(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  const recipePath = join(workspace, "overlord.yaml");
  writeFileSync(
    recipePath,
    [
      "version: 1",
      "environment:",
      "  type: devcontainer",
      "  config: .devcontainer/devcontainer.json",
      "agent:",
      "  type: codex",
      "checks: []",
      "limits:",
      "  timeoutMinutes: 1",
      "  retainWorkspaceHours: 1",
    ].join("\n"),
  );
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: false,
  };
  const seen: Recipe[] = [];
  const fakeRunner = {
    prepare: async () => workspace,
    execute: async (
      _path: string,
      recipe: Recipe,
      _prompt: string,
      onEvent: (event: unknown) => void,
      _signal: AbortSignal,
      _threadId?: string,
    ): Promise<RunResult> => {
      seen.push(recipe);
      onEvent({ type: "thread.started", thread_id: "thread-1" });
      return { summary: "done", threadId: "thread-1", checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const store = new Store(join(root, "state.db"));
  const coordinator = new Coordinator([project], store, fakeRunner, async () => null);
  try {
    const task = coordinator.submitTask("sample", "first");
    await completed(store, task.id);
    writeFileSync(recipePath, "version: 999\n");
    coordinator.addInstruction(task.id, "second");
    await completed(store, task.id);
    assert.equal(store.getRuns(task.id).length, 2);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1], seen[0]);
    assert.equal(store.getTask(task.id)?.threadId, "thread-1");
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
