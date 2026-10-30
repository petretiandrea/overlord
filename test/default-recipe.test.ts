import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Coordinator, resolveRecipe, Store, type Project, type TaskRunner } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";
import { LinearStore } from "@overlord/linear";

test(
  "missing recipe uses generated Dev Container outside repository",
  {
    skip: process.platform === "win32" && "POSIX executable mock",
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "overlord-default-"));
    const workspace = join(root, "work", "task-1", "repo");
    const project: Project = {
      id: "example",
      repository: "https://example.com/repo.git",
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };
    const previousBin = process.env.DEVCONTAINER_BIN;
    try {
      await mkdir(workspace, { recursive: true });
      const resolved = await resolveRecipe(workspace, project);
      assert.equal(resolved.usedDefault, true);
      assert.equal(resolved.recipe.environment.type, "devcontainer-default");

      const bin = join(root, "devcontainer-mock");
      await writeFile(
        bin,
        '#!/bin/sh\nprintf \'{"containerId":"aaaaaaaaaaaa","remoteWorkspaceFolder":"/workspaces/repo"}\\n\'\n',
        { mode: 0o755 },
      );
      process.env.DEVCONTAINER_BIN = bin;
      const environment = new DevContainerEnvironment(join(root, "work"));
      await environment.start(workspace, resolved.recipe.environment, new AbortController().signal);

      const generated = JSON.parse(
        await readFile(join(root, "work", "task-1", "devcontainer.json"), "utf8"),
      ) as { build: { dockerfile: string; context: string } };
      assert.deepEqual(generated.build, { dockerfile: "Dockerfile", context: "." });
      const dockerfile = await readFile(join(root, "work", "task-1", "Dockerfile"), "utf8");
      assert.equal(
        dockerfile,
        await readFile(
          new URL("../packages/devcontainer/default/Dockerfile", import.meta.url),
          "utf8",
        ),
      );
      assert.match(dockerfile, /^FROM node:24-bookworm-slim/m);
      assert.match(dockerfile, /apt-get install.*git.*gh/);
      assert.match(dockerfile, /npm install -g @openai\/codex/);
      await assert.rejects(readFile(join(workspace, "overlord.yaml"), "utf8"), /ENOENT/);
    } finally {
      if (previousBin === undefined) delete process.env.DEVCONTAINER_BIN;
      else process.env.DEVCONTAINER_BIN = previousBin;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("default recipe warning reaches Linear delivery queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-warning-"));
  const workspace = join(root, "repo");
  const project: Project = {
    id: "example",
    repository: "https://example.com/repo.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  await mkdir(workspace);
  const database = join(root, "state.db");
  const store = new Store(database);
  const linearStore = new LinearStore(database);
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
  try {
    coordinator.start();
    const task = coordinator.submitTask("example", "Inspect", "linear", "session-1");
    for (let attempt = 0; attempt < 100; attempt++) {
      if (store.getEvents(task.id).some((event) => event.type === "run.completed")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const warning = store.getEvents(task.id).find((event) => event.type === "run.warning");
    assert.match(warning?.body ?? "", /overlord\.yaml assente/);
    assert.ok(linearStore.pendingLinearEvents().some((event) => event.id === warning?.id));
  } finally {
    await coordinator.stop();
    linearStore.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid repository recipe warns agent without changing task", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-repair-"));
  const workspace = join(root, "repo");
  await mkdir(join(workspace, ".devcontainer"), { recursive: true });
  await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  await writeFile(join(workspace, "overlord.yaml"), "environmentRecipes: []\n");
  const project: Project = {
    id: "example",
    repository: "https://example.com/repo.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  const database = join(root, "state.db");
  const store = new Store(database);
  const linearStore = new LinearStore(database);
  let prompt = "";
  const runner: TaskRunner = {
    async prepare() {
      return workspace;
    },
    async inspectWorkspace() {
      return null;
    },
    async execute(_workspace, _recipe, text) {
      prompt = text;
      await writeFile(
        join(workspace, "overlord.yaml"),
        "version: 1\nenvironment:\n  type: devcontainer\n  config: .devcontainer/devcontainer.json\nagent:\n  type: codex\nchecks: []\nlimits:\n  timeoutMinutes: 90\n  retainWorkspaceHours: 48\n",
      );
      return { summary: "fixed https://github.com/example/repo/pull/1", checks: [] };
    },
    async stopWorkspace() {},
    async dispose() {},
  };
  const coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask("example", "Fix recipe", "linear", "session-1");
    for (
      let attempt = 0;
      attempt < 100 && store.getTask(task.id)?.status !== "completed";
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(store.getTask(task.id)?.status, "completed");
    assert.equal(
      store.getEvents(task.id).find((event) => event.type === "artifact.pr")?.body,
      "https://github.com/example/repo/pull/1",
    );
    assert.equal(prompt, "Fix recipe");
    const warning = store.getEvents(task.id).find((event) => event.type === "run.warning");
    assert.match(warning?.body ?? "", /non valido/);
    assert.ok(linearStore.pendingLinearEvents().some((event) => event.id === warning?.id));
  } finally {
    await coordinator.stop();
    linearStore.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a repaired recipe replaces the fallback container in the same workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-fallback-reuse-"));
  const workspace = join(root, "repo");
  await mkdir(join(workspace, ".devcontainer"), { recursive: true });
  await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  const project: Project = {
    id: "example",
    repository: "https://example.com/repo.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  const store = new Store(join(root, "state.db"));
  const seen: { workspace: string; environment: string }[] = [];
  const stopped: string[] = [];
  const runner: TaskRunner = {
    async prepare() {
      return workspace;
    },
    async inspectWorkspace() {
      return null;
    },
    async execute(path, recipe) {
      seen.push({ workspace: path, environment: recipe.environment.type });
      return { summary: "done", checks: [] };
    },
    async stopWorkspace(path) {
      stopped.push(path);
    },
    async dispose() {},
  };
  const coordinator = new Coordinator([project], store, runner);
  try {
    const task = coordinator.submitTask("example", "Inspect");
    for (let attempt = 0; attempt < 100 && seen.length < 1; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(seen[0]?.environment, "devcontainer-default");

    await writeFile(
      join(workspace, "overlord.yaml"),
      "version: 1\nenvironment:\n  type: devcontainer\n  config: .devcontainer/devcontainer.json\nagent:\n  type: codex\nchecks: []\nlimits:\n  timeoutMinutes: 90\n  retainWorkspaceHours: 48\n",
    );
    coordinator.addInstruction(task.id, "Use the project recipe");
    for (let attempt = 0; attempt < 100 && seen.length < 2; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(seen, [
      { workspace, environment: "devcontainer-default" },
      { workspace, environment: "devcontainer" },
    ]);
    assert.deepEqual(stopped, [workspace]);
    assert.equal(store.getRecipe(task.id)?.environment.type, "devcontainer");
  } finally {
    await coordinator.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
