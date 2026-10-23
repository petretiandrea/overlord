import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceRunner } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";
import { CodexAgent } from "@overlord/codex";
import type { ExecutionEnvironment } from "@overlord/core";
import type { Project, Recipe } from "@overlord/core";

test("prepares one isolated clone and reuses it", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-runner-"));
  const repository = join(root, "source");
  await mkdir(repository);
  execFileSync("git", ["init", "-b", "main", repository]);
  await writeFile(join(repository, "README.md"), "test\n");
  execFileSync("git", ["-C", repository, "add", "."]);
  execFileSync("git", [
    "-C",
    repository,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "initial",
  ]);
  const project: Project = {
    id: "one",
    repository,
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  const runner = new WorkspaceRunner(
    join(root, "work"),
    new DevContainerEnvironment(join(root, "work")),
    new CodexAgent(),
  );
  await assert.rejects(() => runner.prepare("../escape", project), /Invalid task ID/);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(() => runner.prepare("cancelled", project, cancelled.signal));
  const workspace = await runner.prepare("task-1", project);
  await writeFile(join(workspace, "untracked"), "preserved");
  assert.equal(await runner.prepare("task-1", project), workspace);
  assert.equal(await readFile(join(workspace, "untracked"), "utf8"), "preserved");
  assert.equal(
    execFileSync("git", ["-C", workspace, "branch", "--show-current"], { encoding: "utf8" }).trim(),
    "overlord/task-1",
  );
  execFileSync("git", ["-C", workspace, "checkout", "-b", "codex/linked-pr"]);
  assert.equal(await runner.prepare("task-1", project), workspace);
});

test("runner executes through environment interface", async () => {
  const calls: string[][] = [];
  const environment: ExecutionEnvironment = {
    start: async () => ({
      run: async (args, options) => {
        calls.push(args);
        if (args[1] === "login") return { exitCode: 0, output: "Logged in using ChatGPT" };
        if (args.includes("exec")) {
          options?.onLine?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}',
          );
        }
        return { exitCode: 0, output: "" };
      },
    }),
    stop: async () => {},
  };
  const runner = new WorkspaceRunner("unused", environment, new CodexAgent());
  const recipe: Recipe = {
    version: 1,
    environment: { type: "other", config: "environment.yaml" },
    agent: { type: "codex", executable: "codex" },
    checks: ["npm test"],
    limits: { timeoutMinutes: 1, retainWorkspaceHours: 1 },
  };

  const stages: string[] = [];

  const result = await runner.execute(
    join("unused", "task-1", "repo"),
    recipe,
    "Do work",
    () => {},
    new AbortController().signal,
    undefined,
    (stage) => stages.push(stage),
  );

  assert.equal(result.summary, "Done");
  assert.deepEqual(calls, [
    ["codex", "--version"],
    ["codex", "login", "status"],
    ["codex", "exec", "--json", "--sandbox", "danger-full-access", "Do work"],
    ["sh", "-lc", "npm test"],
  ]);
  assert.deepEqual(stages, [
    "environment.start",
    "environment.ready",
    "agent.start",
    "agent.ready",
    "checks.start",
    "checks.ready",
  ]);

  await assert.rejects(() => runner.dispose("unused"), /Workspace is outside work root/);
});

test("streams Codex events, runs checks, and cleans labeled container", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-runner-"));
  const bin = join(root, "bin");
  const workspace = join(root, "work", "task-2", "repo");
  await mkdir(bin);
  await mkdir(join(workspace, ".devcontainer"), { recursive: true });
  await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  const id = "a".repeat(64);
  await writeFile(
    join(bin, "devcontainer"),
    `#!/bin/sh
case "$1" in
  up) case "$*" in *"--config ${join(workspace, ".devcontainer", "devcontainer.json")}"*"--id-label overlord.task=task-2"*) ;; *) exit 9 ;; esac; echo up >> '${join(root, "up-count")}'; echo '{"containerId":"${id}","remoteWorkspaceFolder":"/workspaces/repo"}' ;;
  exec)
    case "$*" in *"--container-id ${id}"*) ;; *) exit 9 ;; esac
    case "$*" in
      *--version*) echo codex-cli ;;
      *"login status"*) echo 'Logged in using ChatGPT' ;;
      *"sh -lc"*) case "$*" in *"exit 7"*) echo check-failed; exit 7 ;; *) echo check-ok ;; esac ;;
      *) echo '{"type":"thread.started","thread_id":"thread-1"}'; echo '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}' ;;
    esac ;;
esac
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
case "$1" in
  inspect) state=$(cat '${join(root, "container-state")}'); case "$state" in missing) echo 'No such object' >&2; exit 1 ;; stopped) echo 'task-2|false' ;; *) echo 'task-2|true' ;; esac ;;
  rm) echo missing > '${join(root, "container-state")}' ;;
esac
`,
    { mode: 0o755 },
  );
  await writeFile(join(root, "container-state"), "running");
  const previousPath = process.env.PATH;
  const previousDevcontainerBin = process.env.DEVCONTAINER_BIN;
  process.env.PATH = `${bin}:${previousPath}`;
  process.env.DEVCONTAINER_BIN = join(bin, "devcontainer");
  try {
    const recipe: Recipe = {
      version: 1,
      environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      agent: { type: "codex", executable: "codex" },
      checks: ["npm test"],
      limits: { timeoutMinutes: 1, retainWorkspaceHours: 1 },
    };
    const events: unknown[] = [];
    const stages: string[] = [];
    const runner = new WorkspaceRunner(
      join(root, "work"),
      new DevContainerEnvironment(join(root, "work")),
      new CodexAgent(),
    );
    const result = await runner.execute(
      workspace,
      recipe,
      "Do work",
      (event) => events.push(event),
      new AbortController().signal,
      undefined,
      (stage) => stages.push(stage),
    );
    assert.equal(result.summary, "Done");
    assert.equal(result.threadId, "thread-1");
    assert.equal(result.checks[0]?.exitCode, 0);
    assert.equal(events.length, 2);
    assert.deepEqual(stages, [
      "environment.start",
      "container.credentials",
      "container.config.ready",
      "container.up",
      "container.ready",
      "environment.ready",
      "agent.start",
      "agent.ready",
      "checks.start",
      "checks.ready",
    ]);
    await assert.rejects(
      () =>
        runner.execute(
          workspace,
          recipe,
          "Do work",
          () => {
            throw new Error("event storage failed");
          },
          new AbortController().signal,
        ),
      /event storage failed/,
    );
    await runner.execute(
      workspace,
      recipe,
      "Follow up",
      () => {},
      new AbortController().signal,
      "thread-1",
    );
    assert.equal((await readFile(join(root, "up-count"), "utf8")).trim(), "up");
    await assert.rejects(
      () =>
        runner.execute(
          workspace,
          { ...recipe, checks: ["exit 7"] },
          "Do work",
          () => {},
          new AbortController().signal,
        ),
      /Check failed \(7\): exit 7/,
    );
    await writeFile(join(root, "container-state"), "stopped");
    await assert.rejects(
      () => runner.execute(workspace, recipe, "Follow up", () => {}, new AbortController().signal),
      /workspace cannot resume/,
    );
    await writeFile(join(root, "container-state"), "missing");
    await assert.rejects(
      () => runner.execute(workspace, recipe, "Follow up", () => {}, new AbortController().signal),
      /workspace cannot resume/,
    );
    assert.equal((await readFile(join(root, "up-count"), "utf8")).trim(), "up");
    await runner.stopWorkspace(workspace);
    await readFile(join(workspace, ".devcontainer", "devcontainer.json"));
    await runner.dispose(workspace);
    await assert.rejects(() => readFile(workspace));
  } finally {
    process.env.PATH = previousPath;
    if (previousDevcontainerBin === undefined) delete process.env.DEVCONTAINER_BIN;
    else process.env.DEVCONTAINER_BIN = previousDevcontainerBin;
  }
});

test("Dev Container supplies repository App token to agent without command-line secret", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-container-app-"));
  const bin = join(root, "bin");
  const workspace = join(root, "work", "task-3", "repo");
  await mkdir(bin);
  await mkdir(join(workspace, ".devcontainer"), { recursive: true });
  await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  execFileSync("git", ["init", workspace]);
  execFileSync("git", [
    "-C",
    workspace,
    "remote",
    "add",
    "origin",
    "https://github.com/acme/repo.git",
  ]);
  const id = "b".repeat(64);
  await writeFile(
    join(bin, "devcontainer"),
    `#!/bin/sh
case "$1" in
  up) echo '{"containerId":"${id}","remoteWorkspaceFolder":"/workspaces/repo"}' ;;
  exec) case "$*" in *"id -u"*) echo 1000 ;; *) echo "$*" > '${join(root, "agent-args")}' ;; esac ;;
esac
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
case "$1" in
  exec) case "$*" in *overlord-github-token*) cat > '${join(root, "token-input")}' ;; *overlord-git-askpass*) cat > '${join(root, "askpass-input")}' ;; esac ;;
esac
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  const previousBin = process.env.DEVCONTAINER_BIN;
  process.env.PATH = `${bin}:${previousPath}`;
  process.env.DEVCONTAINER_BIN = join(bin, "devcontainer");
  try {
    const environment = new DevContainerEnvironment(join(root, "work"), undefined, {
      async environment(repository) {
        assert.equal(repository, "https://github.com/acme/repo.git");
        return { GH_TOKEN: "installation-token" };
      },
    });
    const session = await environment.start(
      workspace,
      { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      new AbortController().signal,
    );
    await session.run(["codex", "--version"]);
    assert.equal(await readFile(join(root, "token-input"), "utf8"), "installation-token");
    assert.match(await readFile(join(root, "askpass-input"), "utf8"), /x-access-token/);
    const args = await readFile(join(root, "agent-args"), "utf8");
    assert.match(args, /GH_TOKEN/);
    assert.match(args, /git@github\.com:/);
    assert.match(args, /ssh:\/\/git@github\.com\//);
    assert.match(args, /GIT_ASKPASS/);
    assert.doesNotMatch(args, /installation-token/);
  } finally {
    process.env.PATH = previousPath;
    if (previousBin === undefined) delete process.env.DEVCONTAINER_BIN;
    else process.env.DEVCONTAINER_BIN = previousBin;
  }
});

test("failed project Dev Container starts recovery without project lifecycle hooks", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-container-recovery-"));
  const bin = join(root, "bin");
  const workspace = join(root, "work", "task-4", "repo");
  await mkdir(bin);
  await mkdir(join(workspace, ".devcontainer"), { recursive: true });
  await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  const id = "c".repeat(64);
  await writeFile(
    join(bin, "devcontainer"),
    `#!/bin/sh
case "$1" in
  up) case "$*" in
    *"--config ${join(workspace, ".devcontainer", "devcontainer.json")}"*) echo 'postCreateCommand from devcontainer.json failed.' >&2; exit 1 ;;
    *"--config ${join(root, "work", "task-4", "devcontainer.json")}"*) echo "$*" > '${join(root, "recovery-args")}'; echo '{"containerId":"${id}","remoteWorkspaceFolder":"/workspaces/repo"}' ;;
  esac ;;
  exec) echo recovered ;;
esac
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  const previousBin = process.env.DEVCONTAINER_BIN;
  process.env.PATH = `${bin}:${previousPath}`;
  process.env.DEVCONTAINER_BIN = join(bin, "devcontainer");
  try {
    const stages: string[] = [];
    const environment = new DevContainerEnvironment(join(root, "work"));
    const session = await environment.start(
      workspace,
      { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      new AbortController().signal,
      (stage) => stages.push(stage),
    );
    assert.match(session.startupWarning ?? "", /postCreateCommand/);
    assert.ok(stages.includes("container.fallback"));
    assert.match(
      await readFile(join(root, "recovery-args"), "utf8"),
      /--remove-existing-container/,
    );
  } finally {
    process.env.PATH = previousPath;
    if (previousBin === undefined) delete process.env.DEVCONTAINER_BIN;
    else process.env.DEVCONTAINER_BIN = previousBin;
  }
});

test("untracked container from failed setup goes straight to recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-container-orphan-"));
  const bin = join(root, "bin");
  const workspace = join(root, "work", "task-5", "repo");
  await mkdir(bin);
  await mkdir(join(workspace, ".devcontainer"), { recursive: true });
  await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
  const id = "d".repeat(64);
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
case "$1" in
  ps) echo ${id} ;;
esac
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(bin, "devcontainer"),
    `#!/bin/sh
case "$1" in
  up) case "$*" in
    *"--config ${join(workspace, ".devcontainer", "devcontainer.json")}"*) echo 'custom up must not run' >&2; exit 9 ;;
    *"--config ${join(root, "work", "task-5", "devcontainer.json")}"*) echo '{"containerId":"${id}","remoteWorkspaceFolder":"/workspaces/repo"}' ;;
  esac ;;
esac
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  const previousBin = process.env.DEVCONTAINER_BIN;
  process.env.PATH = `${bin}:${previousPath}`;
  process.env.DEVCONTAINER_BIN = join(bin, "devcontainer");
  try {
    const environment = new DevContainerEnvironment(join(root, "work"));
    const session = await environment.start(
      workspace,
      { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      new AbortController().signal,
    );
    assert.match(session.startupWarning ?? "", /untracked container/);
  } finally {
    process.env.PATH = previousPath;
    if (previousBin === undefined) delete process.env.DEVCONTAINER_BIN;
    else process.env.DEVCONTAINER_BIN = previousBin;
  }
});
