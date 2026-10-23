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
    inspectWorkspace: async () => null,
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
  const coordinator = new Coordinator([project], store, fakeRunner);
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
    inspectWorkspace: async () => null,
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
  const coordinator = new Coordinator([project], store, runner);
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
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async (): Promise<RunResult> => {
      writeFileSync(join(workspace, "overlord.yaml"), "environmentRecipes: []\n");
      return { summary: "done", checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask("sample", "Create recipe");
    for (let attempt = 0; attempt < 100 && store.getTask(task.id)?.status !== "failed"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getTask(task.id)?.status, "failed");
    assert.match(store.getTask(task.id)?.error ?? "", /environmentRecipes/);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent reports PR URL without host GitHub lookup", async () => {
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
  let summary = "done";
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async (_workspace: string, _recipe: Recipe, input: string): Promise<RunResult> => {
      prompt = input;
      return { summary, checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask("sample", "Change PR title");
    for (let attempt = 0; attempt < 100 && store.getTask(task.id)?.status !== "failed"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(prompt, /For PR title\/body follow-ups, use gh pr edit/);
    assert.match(store.getTask(task.id)?.error ?? "", /did not report a pull request URL/);
    summary = "Updated title: https://github.com/example/repo/pull/1";
    coordinator.addInstruction(task.id, "Retry");
    await completed(store, task.id);
    assert.equal(
      store.getEvents(task.id).find((event) => event.type === "artifact.pr")?.body,
      "https://github.com/example/repo/pull/1",
    );
    summary = "https://github.com/example/repo/pull/1 https://github.com/example/repo/pull/2";
    coordinator.addInstruction(task.id, "Check another PR");
    for (let attempt = 0; attempt < 100 && store.getTask(task.id)?.status !== "failed"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(store.getTask(task.id)?.error ?? "", /multiple pull request URLs/);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed runtime is recorded and cleaned before retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-runtime-retry-"));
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
    publishPullRequest: false,
  };
  let starts = 0;
  let stops = 0;
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async (
      _workspace: string,
      _recipe: Recipe,
      _prompt: string,
      _onEvent: (event: unknown) => void,
      _signal: AbortSignal,
      _threadId?: string,
      onProgress?: (stage: string) => void,
      _startPrompt?: string,
      onRuntime?: (resource: { provider: string; id: string }) => void,
    ): Promise<RunResult> => {
      starts++;
      onProgress?.("environment.start");
      if (starts === 1) throw new Error("postCreateCommand failed");
      onRuntime?.({ provider: "devcontainer", id: "abc123" });
      return { summary: "done", checks: [] };
    },
    stopWorkspace: async () => {
      stops++;
    },
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask("sample", "Fix environment");
    for (let attempt = 0; attempt < 100 && store.getTask(task.id)?.status !== "failed"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getRuntime(task.id)?.status, "failed");
    assert.match(store.getRuntime(task.id)?.error ?? "", /postCreateCommand/);
    coordinator.addInstruction(task.id, "retry");
    await completed(store, task.id);
    assert.equal(stops, 1);
    assert.equal(store.getRuntime(task.id)?.status, "ready");
    assert.equal(store.getRuntime(task.id)?.resourceId, "abc123");
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("restart resumes interrupted workspace cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-cleanup-restart-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const path = join(root, "state.db");
  let store = new Store(path);
  const task = store.createTask("sample", "Done", "api", null, "initial");
  const run = store.claimRun(new Map([["sample", 1]]))!;
  store.setWorkspace(task.id, workspace);
  store.setRecipe(task.id, {
    version: 1,
    environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 1, retainWorkspaceHours: 48 },
  });
  store.setRuntime(task.id, "devcontainer", "ready", "abc123");
  store.finishRun(run.id, "completed", "Done", null);
  assert.equal(store.claimWorkspaceCleanup(store.getTask(task.id)!, "devcontainer"), true);
  assert.equal(store.getTask(task.id)?.workspace, workspace);
  assert.equal(store.getRuntime(task.id)?.status, "stopping");
  assert.throws(() => store.addInstruction(task.id, "retry", "retry"), /cleanup in progress/);
  store.close();

  store = new Store(path);
  let disposed = 0;
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async (): Promise<RunResult> => ({ summary: "done", checks: [] }),
    stopWorkspace: async () => {},
    dispose: async () => {
      disposed++;
    },
  } satisfies TaskRunner;
  const coordinator = new Coordinator([], store, runner);
  try {
    coordinator.start();
    for (
      let attempt = 0;
      attempt < 100 && store.getRuntime(task.id)?.status !== "stopped";
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(disposed, 1);
    assert.equal(store.getRuntime(task.id)?.status, "stopped");
    assert.equal(store.getTask(task.id)?.workspace, null);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup reconciles missing runtime and records inspection failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-runtime-reconcile-"));
  const store = new Store(join(root, "state.db"));
  const recipe: Recipe = {
    version: 1,
    environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 1, retainWorkspaceHours: 48 },
  };
  const missing = store.createTask("sample", "Missing", "api", null, "missing");
  const unavailable = store.createTask("sample", "Unavailable", "api", null, "unavailable");
  for (const task of [missing, unavailable]) {
    const run = store.claimRun(new Map([["sample", 2]]))!;
    const workspace = join(root, task.id, "repo");
    mkdirSync(workspace, { recursive: true });
    store.setWorkspace(task.id, workspace);
    store.setRecipe(task.id, recipe);
    store.setRuntime(task.id, "devcontainer", "ready", "abc123");
    store.finishRun(run.id, "completed", "Done", null);
  }
  let inspected = 0;
  const runner = {
    prepare: async () => join(root, missing.id, "repo"),
    inspectWorkspace: async (workspace: string, _signal?: AbortSignal) => {
      inspected++;
      if (workspace === join(root, missing.id, "repo")) return null;
      throw new Error("Docker unavailable");
    },
    execute: async (): Promise<RunResult> => ({ summary: "done", checks: [] }),
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([], store, runner);
  try {
    coordinator.start();
    for (let attempt = 0; attempt < 100 && inspected < 2; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getRuntime(missing.id)?.status, "stopped");
    assert.equal(store.getRuntime(unavailable.id)?.status, "unverified");
    assert.equal(store.getRuntime(unavailable.id)?.resourceId, "abc123");
    assert.match(store.getRuntime(unavailable.id)?.error ?? "", /Docker unavailable/);
    assert.ok(store.getEvents(missing.id).some((event) => event.type === "runtime.stopped"));
    assert.ok(store.getEvents(unavailable.id).some((event) => event.type === "runtime.unverified"));
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("periodic reconciliation detects stopped idle runtime", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-periodic-runtime-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const store = new Store(join(root, "state.db"));
  const task = store.createTask("sample", "Done", "api", null, "initial");
  const run = store.claimRun(new Map([["sample", 1]]))!;
  store.setWorkspace(task.id, workspace);
  store.setRecipe(task.id, {
    version: 1,
    environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 1, retainWorkspaceHours: 48 },
  });
  store.setRuntime(task.id, "devcontainer", "ready", "abc123");
  store.finishRun(run.id, "completed", "Done", null);
  let running = true;
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => (running ? { provider: "devcontainer", id: "abc123" } : null),
    execute: async (): Promise<RunResult> => ({ summary: "done", checks: [] }),
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([], store, runner);
  try {
    coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(store.getRuntime(task.id)?.status, "ready");
    running = false;
    const maintenance = coordinator as unknown as {
      lastReconcile: number;
      tick(): Promise<void>;
    };
    maintenance.lastReconcile = 0;
    for (
      let attempt = 0;
      attempt < 100 && store.getRuntime(task.id)?.status !== "stopped";
      attempt++
    ) {
      await maintenance.tick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(store.getRuntime(task.id)?.status, "stopped");
    assert.equal(store.getTask(task.id)?.workspace, workspace);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancellation stops runtime, retains clone, and retries failed stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-cancel-runtime-"));
  const workspace = join(root, "repo");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  writeFileSync(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  writeFileSync(
    join(workspace, "overlord.yaml"),
    "version: 1\nenvironment:\n  type: devcontainer\n  config: .devcontainer/devcontainer.json\nagent:\n  type: codex\nchecks: []\nlimits:\n  timeoutMinutes: 1\n  retainWorkspaceHours: 48\n",
  );
  const store = new Store(join(root, "state.db"));
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: false,
  };
  let stops = 0;
  let disposals = 0;
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => ({ provider: "devcontainer", id: "abc123" }),
    execute: async (
      _workspace: string,
      _recipe: Recipe,
      _prompt: string,
      _onEvent: (event: unknown) => void,
      signal: AbortSignal,
      _threadId?: string,
      onProgress?: (stage: string) => void,
      _startPrompt?: string,
      onRuntime?: (resource: { provider: string; id: string }) => void,
    ): Promise<RunResult> => {
      onProgress?.("environment.start");
      onRuntime?.({ provider: "devcontainer", id: "abc123" });
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
    },
    stopWorkspace: async () => {
      stops++;
      if (stops === 1) throw new Error("Docker unavailable");
    },
    dispose: async () => {
      disposals++;
    },
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner);
  try {
    coordinator.start();
    const task = coordinator.submitTask("sample", "Cancel me");
    for (let attempt = 0; attempt < 100 && store.getRuntime(task.id)?.status !== "ready"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getRuntime(task.id)?.status, "ready");
    coordinator.cancelTask(task.id);
    for (
      let attempt = 0;
      attempt < 100 && store.getRuntime(task.id)?.status !== "unverified";
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getTask(task.id)?.status, "cancelled");
    assert.equal(store.getRuntime(task.id)?.status, "unverified");
    assert.equal(store.getTask(task.id)?.workspace, workspace);
    assert.equal(disposals, 0);
    const maintenance = coordinator as unknown as {
      lastReconcile: number;
      tick(): Promise<void>;
    };
    maintenance.lastReconcile = 0;
    for (
      let attempt = 0;
      attempt < 100 && store.getRuntime(task.id)?.status !== "stopped";
      attempt++
    ) {
      await maintenance.tick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(stops, 2);
    assert.equal(store.getRuntime(task.id)?.status, "stopped");
    assert.equal(store.getTask(task.id)?.workspace, workspace);
    assert.equal(disposals, 0);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelling queued follow-up stops retained runtime", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-cancel-queued-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const store = new Store(join(root, "state.db"));
  const task = store.createTask("sample", "Done", "api", null, "initial");
  const run = store.claimRun(new Map([["sample", 1]]))!;
  store.setWorkspace(task.id, workspace);
  store.setRecipe(task.id, {
    version: 1,
    environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 1, retainWorkspaceHours: 48 },
  });
  store.setRuntime(task.id, "devcontainer", "ready", "abc123");
  store.finishRun(run.id, "completed", "Done", null);
  store.addInstruction(task.id, "Follow up", "follow-up");
  let stops = 0;
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async (): Promise<RunResult> => ({ summary: "done", checks: [] }),
    stopWorkspace: async () => {
      stops++;
    },
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([], store, runner);
  try {
    coordinator.cancelTask(task.id);
    for (
      let attempt = 0;
      attempt < 100 && store.getRuntime(task.id)?.status !== "stopped";
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(stops, 1);
    assert.equal(store.getTask(task.id)?.status, "cancelled");
    assert.equal(store.getRuntime(task.id)?.status, "stopped");
    assert.equal(store.getTask(task.id)?.workspace, workspace);
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
