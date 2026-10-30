import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceRunner } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";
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

test(
  "streams Codex events, runs checks, and cleans labeled container",
  {
    skip: process.platform === "win32" && "POSIX executable mocks",
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "overlord-runner-"));
    const bin = join(root, "bin");
    const workspace = join(root, "work", "task-2", "repo");
    await mkdir(bin);
    await mkdir(join(workspace, ".devcontainer"), { recursive: true });
    await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
    const id = "a".repeat(64);
    const orphanId = "b".repeat(64);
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
  ps) if [ -f '${join(root, "orphan-ready")}' ]; then echo '${orphanId}'; fi ;;
  inspect) if [ "$4" = '${orphanId}' ]; then echo 'task-2|true'; else state=$(cat '${join(root, "container-state")}'); case "$state" in missing) echo 'No such object' >&2; exit 1 ;; stopped) echo 'task-2|false' ;; *) echo 'task-2|true' ;; esac; fi ;;
  start) echo running > '${join(root, "container-state")}'; echo start >> '${join(root, "start-count")}' ;;
  stop) echo stopped > '${join(root, "container-state")}'; echo stop >> '${join(root, "stop-count")}' ;;
  rm) echo "$3" >> '${join(root, "removed-containers")}'; if [ "$3" = '${orphanId}' ]; then rm '${join(root, "orphan-ready")}'; else echo missing > '${join(root, "container-state")}' ; fi ;;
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
      const resources: unknown[] = [];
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
        undefined,
        (resource) => resources.push(resource),
      );
      assert.equal(result.summary, "Done");
      assert.equal(result.threadId, "thread-1");
      assert.equal(result.checks[0]?.exitCode, 0);
      assert.equal(events.length, 2);
      assert.deepEqual(resources, [{ provider: "devcontainer", id }]);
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
      await runner.suspendWorkspace(workspace);
      assert.equal((await readFile(join(root, "stop-count"), "utf8")).trim(), "stop");
      await runner.execute(workspace, recipe, "Follow up", () => {}, new AbortController().signal);
      assert.equal((await readFile(join(root, "up-count"), "utf8")).trim().split("\n").length, 1);
      assert.equal((await readFile(join(root, "start-count"), "utf8")).trim(), "start");
      await writeFile(join(root, "container-state"), "missing");
      await runner.execute(workspace, recipe, "Follow up", () => {}, new AbortController().signal);
      assert.equal((await readFile(join(root, "up-count"), "utf8")).trim().split("\n").length, 2);
      await writeFile(join(root, "container-state"), "running");
      await rm(join(root, "work", "task-2", "remote-workspace-folder"));
      await runner.execute(workspace, recipe, "Follow up", () => {}, new AbortController().signal);
      assert.equal((await readFile(join(root, "up-count"), "utf8")).trim().split("\n").length, 3);
      await writeFile(join(root, "container-state"), "running");
      await writeFile(join(root, "orphan-ready"), "");
      await runner.stopWorkspace(workspace);
      assert.deepEqual(
        (await readFile(join(root, "removed-containers"), "utf8")).trim().split("\n"),
        [id, id, orphanId],
      );
      await readFile(join(workspace, ".devcontainer", "devcontainer.json"));
      await runner.dispose(workspace);
      await assert.rejects(() => readFile(workspace));
    } finally {
      process.env.PATH = previousPath;
      if (previousDevcontainerBin === undefined) delete process.env.DEVCONTAINER_BIN;
      else process.env.DEVCONTAINER_BIN = previousDevcontainerBin;
    }
  },
);

test(
  "Dev Container supplies repository App token to agent without command-line secret",
  {
    skip: process.platform === "win32" && "POSIX executable mocks",
  },
  async () => {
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
  exec) case "$*" in *overlord-github-token*) cat > '${join(root, "token-input")}' ;; *overlord-git-askpass*) cat > '${join(root, "askpass-input")}' ;; *overlord-bin/gh*) cat > '${join(root, "gh-wrapper")}' ;; esac ;;
esac
`,
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    const previousBin = process.env.DEVCONTAINER_BIN;
    process.env.PATH = `${bin}:${previousPath}`;
    process.env.DEVCONTAINER_BIN = join(bin, "devcontainer");
    try {
      let leases = 0;
      const environment = new DevContainerEnvironment(join(root, "work"), undefined, {
        async environment(repository) {
          assert.equal(repository, "https://github.com/acme/repo.git");
          return { GH_TOKEN: "installation-token" };
        },
        async lease(repository) {
          assert.equal(repository, "https://github.com/acme/repo.git");
          leases++;
          return leases === 1
            ? {
                token: "installation-token",
                expiresAt: Date.now() + 5 * 60_000 + 100,
                gitIdentity: {
                  name: "overlord-test[bot]",
                  email: "12345+overlord-test[bot]@users.noreply.github.com",
                },
              }
            : {
                token: "renewed-token",
                expiresAt: Infinity,
                gitIdentity: {
                  name: "overlord-test[bot]",
                  email: "12345+overlord-test[bot]@users.noreply.github.com",
                },
              };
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
      assert.match(
        await readFile(join(root, "gh-wrapper"), "utf8"),
        /cat \/tmp\/overlord-github-token/,
      );
      const args = await readFile(join(root, "agent-args"), "utf8");
      assert.match(args, /GH_TOKEN/);
      assert.match(args, /git@github\.com:/);
      assert.match(args, /ssh:\/\/git@github\.com\//);
      assert.match(args, /GIT_ASKPASS/);
      assert.match(args, /12345\+overlord-test\[bot\]@users\.noreply\.github\.com/);
      assert.doesNotMatch(args, /overlord@users\.noreply\.github\.com/);
      assert.doesNotMatch(args, /installation-token/);
      await new Promise((resolve) => setTimeout(resolve, 1_150));
      assert.equal(await readFile(join(root, "token-input"), "utf8"), "renewed-token");
      assert.equal(leases, 2);
      session.close?.();
    } finally {
      process.env.PATH = previousPath;
      if (previousBin === undefined) delete process.env.DEVCONTAINER_BIN;
      else process.env.DEVCONTAINER_BIN = previousBin;
    }
  },
);

test(
  "failed project Dev Container records failure without alternate runtime",
  {
    skip: process.platform === "win32" && "POSIX executable mock",
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "overlord-container-recovery-"));
    const bin = join(root, "bin");
    const workspace = join(root, "work", "task-4", "repo");
    await mkdir(bin);
    await mkdir(join(workspace, ".devcontainer"), { recursive: true });
    await writeFile(join(workspace, ".devcontainer", "devcontainer.json"), "{}");
    await writeFile(
      join(bin, "devcontainer"),
      `#!/bin/sh
case "$1" in
  up) case "$*" in
    *"--config ${join(workspace, ".devcontainer", "devcontainer.json")}"*) echo 'postCreateCommand from devcontainer.json failed.' >&2; exit 1 ;;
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
      const stages: string[] = [];
      const environment = new DevContainerEnvironment(join(root, "work"));
      await assert.rejects(
        () =>
          environment.start(
            workspace,
            { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
            new AbortController().signal,
            (stage) => stages.push(stage),
          ),
        /postCreateCommand/,
      );
      assert.ok(stages.includes("container.up"));
      assert.ok(!stages.includes("container.ready"));
      await assert.rejects(() => readFile(join(root, "work", "task-4", "devcontainer.json")));
    } finally {
      process.env.PATH = previousPath;
      if (previousBin === undefined) delete process.env.DEVCONTAINER_BIN;
      else process.env.DEVCONTAINER_BIN = previousBin;
    }
  },
);

test(
  "untracked container is removed before new runtime",
  {
    skip: process.platform === "win32" && "POSIX executable mocks",
  },
  async () => {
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
  ps) if [ -f '${join(root, "orphan")}' ]; then echo ${id}; fi ;;
  inspect) echo 'task-5|true' ;;
  rm) rm '${join(root, "orphan")}'; echo "$3" > '${join(root, "removed")}' ;;
esac
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, "devcontainer"),
      `#!/bin/sh
case "$1" in
  up) case "$*" in
    *"--config ${join(workspace, ".devcontainer", "devcontainer.json")}"*) echo '{"containerId":"${id}","remoteWorkspaceFolder":"/workspaces/repo"}' ;;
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
      await writeFile(join(root, "orphan"), "");
      const environment = new DevContainerEnvironment(join(root, "work"));
      const session = await environment.start(
        workspace,
        { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
        new AbortController().signal,
      );
      assert.equal(session.resource.id, id);
      assert.equal(await readFile(join(root, "removed"), "utf8"), `${id}\n`);
    } finally {
      process.env.PATH = previousPath;
      if (previousBin === undefined) delete process.env.DEVCONTAINER_BIN;
      else process.env.DEVCONTAINER_BIN = previousBin;
    }
  },
);
