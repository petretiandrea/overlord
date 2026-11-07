import assert from "node:assert/strict";
import Database from "better-sqlite3";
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
    const task = coordinator.submitTask("sample", "first", "api", null, "model-test", {
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "high",
    });
    await completed(store, task.id);
    writeFileSync(recipePath, "version: 999\n");
    coordinator.addInstruction(task.id, "second");
    await completed(store, task.id);
    assert.equal(store.getRuns(task.id).length, 2);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1], seen[0]);
    assert.equal(seen[0]?.agent.model, "gpt-6.1-sol");
    assert.equal(seen[0]?.agent.effort, "high");
    assert.deepEqual(store.getTask(task.id)?.agentSelection, {
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "high",
    });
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

test("ACP rollout requires project opt-in and allows retry after activation", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-acp-rollout-"));
  const workspace = join(root, "repo");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  writeFileSync(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  writeFileSync(
    join(workspace, "overlord.yaml"),
    "version: 2\nenvironment:\n  type: devcontainer\n  config: .devcontainer/devcontainer.json\nagent:\n  type: acp\n  command: opencode\n  args: [acp]\n  version: 1.19.5\n  model: opencode/beam-free\nchecks: []\nlimits:\n  timeoutMinutes: 1\n  retainWorkspaceHours: 1\n",
  );
  const project: Project = {
    id: "pilot",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  let executions = 0;
  const runner: TaskRunner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async () => {
      executions++;
      return { summary: "done", checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  };
  const previous = process.env.OVERLORD_ACP_PROJECTS;
  delete process.env.OVERLORD_ACP_PROJECTS;
  const store = new Store(join(root, "state.db"));
  const coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask("pilot", "work");
    for (let i = 0; i < 100 && store.getTask(task.id)?.status !== "failed"; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getTask(task.id)?.status, "failed");
    assert.match(store.getTask(task.id)?.error ?? "", /ACP disabled for project pilot/);
    assert.equal(executions, 0);
    process.env.OVERLORD_ACP_PROJECTS = "other,pilot";
    coordinator.addInstruction(task.id, "retry");
    await completed(store, task.id);
    assert.equal(executions, 1);
    writeFileSync(
      join(workspace, "overlord.yaml"),
      "version: 2\nenvironment:\n  type: devcontainer\n  config: .devcontainer/devcontainer.json\nagent:\n  type: acp\n  command: opencode\n  args: [acp]\nchecks: []\nlimits:\n  timeoutMinutes: 1\n  retainWorkspaceHours: 1\n",
    );
    const unpinned = coordinator.submitTask("pilot", "unpinned");
    for (let i = 0; i < 100 && store.getTask(unpinned.id)?.status !== "failed"; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(
      store.getTask(unpinned.id)?.error ?? "",
      /ACP rollout requires agent.version and agent.model pins/,
    );
    assert.equal(executions, 1);
  } finally {
    await coordinator.stop();
    store.close();
    if (previous === undefined) delete process.env.OVERLORD_ACP_PROJECTS;
    else process.env.OVERLORD_ACP_PROJECTS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("host read-only rollout requires project allowlist before execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-host-rollout-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  writeFileSync(
    join(workspace, "overlord.yaml"),
    "version: 2\nenvironment:\n  type: host-readonly\nagent:\n  type: codex\nchecks: []\nlimits:\n  timeoutMinutes: 1\n  retainWorkspaceHours: 1\n",
  );
  const project: Project = {
    id: "trusted",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  let executions = 0;
  const runner: TaskRunner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async () => {
      executions++;
      return { summary: "done", checks: [] };
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  };
  const previous = process.env.OVERLORD_HOST_READONLY_PROJECTS;
  delete process.env.OVERLORD_HOST_READONLY_PROJECTS;
  const store = new Store(join(root, "state.db"));
  const coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask("trusted", "work");
    for (let i = 0; i < 100 && store.getTask(task.id)?.status !== "failed"; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(
      store.getTask(task.id)?.error ?? "",
      /Host read-only disabled for project trusted/,
    );
    assert.equal(executions, 0);
    process.env.OVERLORD_HOST_READONLY_PROJECTS = "trusted";
    coordinator.addInstruction(task.id, "retry");
    await completed(store, task.id);
    assert.equal(executions, 1);
    const executionRequest = coordinator.submitTask(
      "trusted",
      "Run project tests",
      "api",
      null,
      "project-execution-request",
      null,
      null,
      null,
      "project-execution",
    );
    for (let i = 0; i < 100 && store.getTask(executionRequest.id)?.status !== "failed"; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getTask(executionRequest.id)?.requiredEnvironment, "project-execution");
    assert.match(
      store.getTask(executionRequest.id)?.error ?? "",
      /Project execution request requires a container runtime/,
    );
    assert.equal(executions, 1);
  } finally {
    await coordinator.stop();
    store.close();
    if (previous === undefined) delete process.env.OVERLORD_HOST_READONLY_PROJECTS;
    else process.env.OVERLORD_HOST_READONLY_PROJECTS = previous;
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

test("stopping active turn preserves task follow-up and workspace runtime", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-stop-turn-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const store = new Store(join(root, "state.db"));
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  let stopCalls = 0;
  let running = false;
  const runner: TaskRunner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => null,
    execute: async (_path, _recipe, _prompt, _onEvent, signal) => {
      running = true;
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("Agent aborted")), { once: true }),
      );
      return { summary: "", checks: [] };
    },
    stopWorkspace: async () => {
      stopCalls++;
    },
    dispose: async () => {},
  };
  const coordinator = new Coordinator([project], store, runner);
  try {
    coordinator.start();
    const task = coordinator.submitTask("sample", "inspect");
    for (let i = 0; i < 100 && !running; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(running, true);
    coordinator.stopTurn(task.id);
    for (let i = 0; i < 100 && store.getTask(task.id)?.status === "running"; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(store.getTask(task.id)?.status, "failed");
    assert.equal(store.getAgentSessionForTask(task.id)?.status, "interrupted");
    assert.equal(stopCalls, 0);
    assert.equal(store.addInstruction(task.id, "follow-up", "follow-up").status, "queued");
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("idle runtime suspends while shared worktree remains available", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-idle-runtime-"));
  const path = join(root, "state.db");
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const store = new Store(path);
  const project: Project = {
    id: "app",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 2,
  };
  let suspends = 0;
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => ({ provider: "devcontainer", id: "container-1" }),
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
      onProgress?.("environment.start");
      onRuntime?.({ provider: "devcontainer", id: "container-1" });
      return { summary: "done", checks: [] };
    },
    suspendWorkspace: async () => {
      suspends++;
    },
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  let coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask(
      "app",
      "work",
      "linear",
      "session-1",
      "delivery-1",
      null,
      "linear:org:issue",
    );
    await completed(store, task.id);
    const db = new Database(path);
    db.prepare("UPDATE workspaces SET updated_at=? WHERE id=?").run(
      new Date(Date.now() - 16 * 60_000).toISOString(),
      task.workspaceId,
    );
    db.close();
    await coordinator.stop();
    coordinator = new Coordinator([project], store, runner);
    coordinator.start();
    for (let i = 0; i < 100 && store.getRuntime(task.id)?.status !== "suspended"; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getRuntime(task.id)?.status, "suspended");
    assert.equal(suspends, 1);
    const next = coordinator.submitTask(
      "app",
      "next",
      "linear",
      "session-2",
      "delivery-2",
      null,
      "linear:org:issue",
    );
    await completed(store, next.id);
    assert.equal(next.workspaceId, task.workspaceId);
    assert.equal(store.getRuntime(next.id)?.status, "ready");
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid recipe created by agent does not fail unrelated run", async () => {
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
    for (
      let attempt = 0;
      attempt < 100 && store.getTask(task.id)?.status !== "completed";
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.getTask(task.id)?.status, "completed");
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Linear-only task completes without PR while reported PRs become artifacts", async () => {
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
  };
  let prompt = "";
  let summary = "Updated Linear issue";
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
    const task = coordinator.submitTask(
      "sample",
      "Write a note on the Linear issue",
      "linear",
      "session-1",
    );
    await completed(store, task.id);
    assert.equal(prompt, "Write a note on the Linear issue");
    assert.equal(store.getTask(task.id)?.error, null);
    summary = "Updated title: https://github.com/example/repo/pull/1";
    coordinator.addInstruction(task.id, "Retry");
    await completed(store, task.id);
    assert.equal(
      store.getEvents(task.id).find((event) => event.type === "artifact.pr")?.body,
      "https://github.com/example/repo/pull/1",
    );
    summary = "https://github.com/example/repo/pull/1 https://github.com/example/repo/pull/2";
    coordinator.addInstruction(task.id, "Check another PR");
    await completed(store, task.id);
    assert.equal(store.getTask(task.id)?.error, null);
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
    assert.equal(store.getRuntime(task.id)?.status, "stopped");
    assert.match(
      store.getEvents(task.id).find((event) => event.type === "runtime.failed")?.body ?? "",
      /postCreateCommand/,
    );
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

test("failed runtime stop preserves workspace until retention expires", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-cleanup-retention-"));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const path = join(root, "state.db");
  const store = new Store(path);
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
  store.finishRun(run.id, "failed", null, "Docker unavailable");
  assert.equal(store.claimWorkspaceCleanup(store.getTask(task.id)!, "devcontainer"), true);
  store.setRuntime(task.id, "devcontainer", "cleanup_failed", "abc123", "Docker unavailable");
  let disposals = 0;
  const runner = {
    prepare: async () => workspace,
    execute: async (): Promise<RunResult> => ({ summary: "done", checks: [] }),
    stopWorkspace: async () => {},
    dispose: async () => {
      disposals++;
    },
  } satisfies TaskRunner;
  const coordinator = new Coordinator([], store, runner);
  const maintenance = coordinator as unknown as { cleanup(): Promise<void> };
  try {
    await maintenance.cleanup();
    assert.equal(disposals, 0);
    assert.equal(store.getTask(task.id)?.workspace, workspace);
    assert.equal(store.getRuntime(task.id)?.status, "cleanup_failed");
    assert.equal(store.getWorkspace(task.workspaceId)?.status, "ready");

    const db = new Database(path);
    try {
      db.prepare("UPDATE tasks SET updated_at=? WHERE id=?").run(
        new Date(Date.now() - 49 * 3_600_000).toISOString(),
        task.id,
      );
    } finally {
      db.close();
    }
    await maintenance.cleanup();
    assert.equal(disposals, 1);
    assert.equal(store.getTask(task.id)?.workspace, null);
    assert.equal(store.getRuntime(task.id)?.status, "stopped");
  } finally {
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

test("startup reattaches active Run without duplicating replayed agent events", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-run-reattach-"));
  const store = new Store(join(root, "state.db"));
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  const task = store.createTask("sample", "Build", "api", null, "reattach");
  const run = store.claimRun(new Map([["sample", 1]]))!;
  const workspace = join(root, task.id, "repo");
  mkdirSync(workspace, { recursive: true });
  store.setWorkspace(task.id, workspace);
  store.setRecipe(task.id, {
    version: 1,
    environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 1, retainWorkspaceHours: 48 },
  });
  store.setRuntime(task.id, "devcontainer", "ready", "container-1");
  const previous = { type: "item.completed", item: { type: "agent_message", text: "First" } };
  const next = { type: "item.completed", item: { type: "agent_message", text: "Second" } };
  store.addEvent(task.id, run.id, "agent.event", JSON.stringify(previous));
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => ({ provider: "docker", id: "container-1" }),
    hasRun: async (_workspace: string, id: string) => id === run.id,
    execute: async (
      _workspace: string,
      _recipe: Recipe,
      _prompt: string,
      onEvent: (event: unknown) => void,
    ): Promise<RunResult> => {
      onEvent(previous);
      onEvent(next);
      return { summary: "Done", checks: [] };
    },
    finishRun: async () => {},
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner);
  try {
    coordinator.start();
    await completed(store, task.id);
    const events = store.getEvents(task.id).filter((event) => event.type === "agent.event");
    assert.deepEqual(
      events.map((event) => JSON.parse(event.body)),
      [previous, next],
    );
  } finally {
    await coordinator.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup resumes Run stream at committed byte offset", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-run-offset-"));
  const store = new Store(join(root, "state.db"));
  const project: Project = {
    id: "sample",
    repository: "unused",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  const task = store.createTask("sample", "Build", "api", null, "offset-recovery");
  const run = store.claimRun(new Map([["sample", 1]]))!;
  const workspace = join(root, task.id, "repo");
  mkdirSync(workspace, { recursive: true });
  store.setWorkspace(task.id, workspace);
  store.setRecipe(task.id, {
    version: 1,
    environment: { type: "docker-default" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 1, retainWorkspaceHours: 48 },
  });
  store.setRuntime(task.id, "docker", "ready", "container-1");
  const previous = { type: "item.completed", item: { type: "agent_message", text: "First" } };
  const next = { type: "item.completed", item: { type: "agent_message", text: "Second" } };
  store.claimRunAttachment(run.id, "old", 60_000);
  store.commitRunLine(run.id, "old", 42, () =>
    store.addEvent(task.id, run.id, "agent.event", JSON.stringify(previous)),
  );
  store.releaseRunAttachment(run.id, "old");
  let observedOffset = -1;
  const runner = {
    prepare: async () => workspace,
    inspectWorkspace: async () => ({ provider: "docker", id: "container-1" }),
    hasRun: async () => true,
    execute: async (...args: Parameters<TaskRunner["execute"]>): Promise<RunResult> => {
      observedOffset = args[11] ?? -1;
      args[3](next, 85);
      return { summary: "Done", checks: [] };
    },
    finishRun: async () => {},
    stopWorkspace: async () => {},
    dispose: async () => {},
  } satisfies TaskRunner;
  const coordinator = new Coordinator([project], store, runner);
  try {
    coordinator.start();
    await completed(store, task.id);
    assert.equal(observedOffset, 42);
    assert.equal(store.getRunAttachment(run.id)?.consumedBytes, 85);
    assert.deepEqual(
      store
        .getEvents(task.id)
        .filter((event) => event.type === "agent.event")
        .map((event) => JSON.parse(event.body)),
      [previous, next],
    );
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
