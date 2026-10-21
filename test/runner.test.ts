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

  const result = await runner.execute(
    join("unused", "task-1", "repo"),
    recipe,
    "Do work",
    () => {},
    new AbortController().signal,
  );

  assert.equal(result.summary, "Done");
  assert.deepEqual(calls, [
    ["codex", "--version"],
    ["codex", "login", "status"],
    ["codex", "exec", "--json", "--sandbox", "danger-full-access", "Do work"],
    ["sh", "-lc", "npm test"],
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
    );
    assert.equal(result.summary, "Done");
    assert.equal(result.threadId, "thread-1");
    assert.equal(result.checks[0]?.exitCode, 0);
    assert.equal(events.length, 2);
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
