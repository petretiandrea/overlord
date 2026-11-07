import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceRunner } from "@overlord/core";
import { CodexAgent } from "@overlord/codex";
import type { ExecutionEnvironment } from "@overlord/core";
import type { Project, Recipe } from "@overlord/core";

test("prepares isolated checkouts and reuses each workspace", async () => {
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
  const environment: ExecutionEnvironment = {
    inspect: async () => null,
    start: async () => {
      throw new Error("Runtime not used in this test");
    },
    stop: async () => {},
  };
  const runner = new WorkspaceRunner(join(root, "work"), environment, new CodexAgent());
  await assert.rejects(() => runner.prepare("../escape", project), /Invalid workspace ID/);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(() => runner.prepare("cancelled", project, cancelled.signal));
  const stages: string[] = [];
  const [workspace, second] = await Promise.all([
    runner.prepare("task-1", project, undefined, undefined, (stage) => stages.push(stage)),
    runner.prepare("task-2", project, undefined, undefined, (stage) => stages.push(stage)),
  ]);
  assert.equal(
    stages.filter((stage) => stage === "repository.clone").length,
    process.platform === "win32" ? 2 : 1,
  );
  assert.equal(
    stages.filter((stage) => stage === "repository.fetch").length,
    process.platform === "win32" ? 0 : 2,
  );
  assert.equal(stages.filter((stage) => stage === "workspace.create").length, 2);
  assert.equal((await stat(join(workspace, ".git"))).isDirectory(), process.platform === "win32");
  assert.equal((await stat(join(second, ".git"))).isDirectory(), process.platform === "win32");
  await writeFile(join(workspace, "untracked"), "preserved");
  assert.equal(
    await runner.prepare("task-1", project, undefined, undefined, (stage) => stages.push(stage)),
    workspace,
  );
  assert.equal(stages.at(-1), "workspace.reuse");
  assert.equal(await readFile(join(workspace, "untracked"), "utf8"), "preserved");
  await assert.rejects(() => stat(join(second, "untracked")), { code: "ENOENT" });
  assert.equal(
    execFileSync("git", ["-C", workspace, "branch", "--show-current"], { encoding: "utf8" }).trim(),
    "overlord/task-1",
  );
  execFileSync("git", ["-C", workspace, "checkout", "-b", "codex/linked-pr"]);
  assert.equal(await runner.prepare("task-1", project), workspace);
  await runner.dispose(workspace);
  await assert.rejects(() => stat(workspace), { code: "ENOENT" });
  assert.equal((await stat(second)).isDirectory(), true);
  const branch = ["-C", second, "show-ref", "--verify", "--quiet", "refs/heads/codex/linked-pr"];
  if (process.platform === "win32")
    assert.throws(() => execFileSync("git", branch, { stdio: "ignore" }));
  else assert.equal(execFileSync("git", branch).length, 0);
  await runner.dispose(second);
});

test("runner executes through environment interface", async () => {
  const calls: string[][] = [];
  let environmentTaskId: string | undefined;
  const environment: ExecutionEnvironment = {
    inspect: async () => null,
    start: async (_workspace, _config, _signal, _onProgress, taskId) => {
      environmentTaskId = taskId;
      return {
        resource: { provider: "fake", id: "runtime-1" },
        sandbox: "container" as const,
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
      };
    },
    stop: async () => {},
  };
  const runner = new WorkspaceRunner("unused", environment, new CodexAgent());
  const recipe: Recipe = {
    version: 1,
    environment: { type: "devcontainer", config: "environment.yaml" },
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
    undefined,
    undefined,
    "task-1",
  );

  assert.equal(result.summary, "Done");
  assert.equal(environmentTaskId, "task-1");
  assert.deepEqual(calls.slice(0, 2), [
    ["codex", "--version"],
    ["codex", "login", "status"],
  ]);
  assert.deepEqual(calls[2].slice(0, 5), [
    "codex",
    "exec",
    "--json",
    "--sandbox",
    "danger-full-access",
  ]);
  assert.match(calls[2].at(-1) ?? "", /already provisioned this project environment/);
  assert.match(calls[2].at(-1) ?? "", /Do work$/);
  assert.deepEqual(calls[3], ["sh", "-lc", "npm test"]);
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
