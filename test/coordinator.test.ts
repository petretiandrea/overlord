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
  const prompts: string[] = [];
  const fakeRunner = {
    prepare: async () => workspace,
    execute: async (
      _path: string,
      recipe: Recipe,
      prompt: string,
      onEvent: (event: unknown) => void,
      _signal: AbortSignal,
      _threadId?: string,
    ): Promise<RunResult> => {
      seen.push(recipe);
      prompts.push(prompt);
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
    assert.deepEqual(prompts, ["first", "second"]);
    assert.equal(store.getTask(task.id)?.threadId, "thread-1");
    assert.deepEqual(
      store
        .getEvents(task.id)
        .filter((event) => event.type === "run.progress")
        .map((event) => event.body),
      [
        "repository.prepare",
        "repository.ready",
        "recipe.ready",
        "repository.prepare",
        "repository.ready",
        "recipe.ready",
      ],
    );
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("retry includes original task when first run failed before Codex session", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-context-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const store = new Store(join(root, "state.db"));
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: false,
  };
  const task = store.createTask(project.id, "Fix issue", "linear", "session-1", "initial");
  const limits = new Map([[project.id, 1]]);
  const first = store.claimRun(limits)!;
  store.setWorkspace(task.id, workspace);
  store.finishRun(first.id, "failed", null, "Dev Container failed");

  const prompts: string[] = [];
  const runner = {
    prepare: async () => workspace,
    execute: async (
      _workspace: string,
      _recipe: Recipe,
      prompt: string,
      onEvent: (event: unknown) => void,
    ): Promise<RunResult> => {
      prompts.push(prompt);
      onEvent({ type: "thread.started", thread_id: "thread-1" });
      return { summary: "done", threadId: "thread-1", checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner, async () => null);
  try {
    coordinator.addInstruction(task.id, "riprova", "retry");
    await completed(store, task.id);
    coordinator.addInstruction(task.id, "aggiungi test", "follow-up");
    await completed(store, task.id);

    assert.deepEqual(prompts, [
      "Original task:\nFix issue\n\nCurrent instruction:\nriprova",
      "aggiungi test",
    ]);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid recipe created by agent blocks publishing and fails run", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-recipe-publish-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const store = new Store(join(root, "state.db"));
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: true,
  };
  let published = false;
  const runner = {
    prepare: async () => workspace,
    execute: async (): Promise<RunResult> => {
      writeFileSync(join(workspace, "overlord.yaml"), "environmentRecipes: []\n");
      return { summary: "done", checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner, async () => {
    published = true;
    return null;
  });
  try {
    const task = coordinator.submitTask("sample", "Create recipe");
    for (let attempt = 0; attempt < 100 && store.getTask(task.id)?.status !== "failed"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getTask(task.id)?.status, "failed");
    assert.equal(published, false);
    assert.match(store.getTask(task.id)?.error ?? "", /environmentRecipes/);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent owns PR edits and missing PR fails run", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-agent-pr-"));
  const workspace = join(root, "repo");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  writeFileSync(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  writeFileSync(
    join(workspace, "overlord.yaml"),
    "version: 1\nenvironment:\n  type: devcontainer\n  config: .devcontainer/devcontainer.json\nagent:\n  type: codex\nchecks: []\nlimits:\n  timeoutMinutes: 1\n  retainWorkspaceHours: 1\n",
  );
  const store = new Store(join(root, "state.db"));
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: true,
  };
  let prompt = "";
  let lookupCount = 0;
  const runner = {
    prepare: async () => workspace,
    execute: async (_workspace: string, _recipe: Recipe, input: string): Promise<RunResult> => {
      prompt = input;
      return { summary: "done", checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner, async () => {
    lookupCount++;
    return null;
  });
  try {
    const task = coordinator.submitTask("sample", "Change PR title");
    for (let attempt = 0; attempt < 100 && store.getTask(task.id)?.status !== "failed"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(prompt, /For PR title\/body follow-ups, use gh pr edit/);
    assert.equal(lookupCount, 1);
    assert.match(store.getTask(task.id)?.error ?? "", /Agent did not publish a pull request/);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
