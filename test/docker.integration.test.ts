import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkspaceRunner } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";
import { CodexChatGptCredentials } from "@overlord/codex";
import { CodexAgent } from "@overlord/codex";
import type { Project, Recipe } from "@overlord/core";

test(
  "real Dev Container runs Codex process inside Docker",
  { skip: process.env.RUN_DOCKER_INTEGRATION !== "1" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-docker-"));
    const source = join(root, "source");
    const authFile = join(root, "auth.json");
    writeFileSync(authFile, "test-login", { mode: 0o600 });
    const skillDir = join(root, "data", "codex-home", "skills", "test-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: test-skill\ndescription: Test\n---\nUse this skill.\n",
    );
    mkdirSync(join(source, ".devcontainer"), { recursive: true });
    writeFileSync(
      join(source, ".gitattributes"),
      ".devcontainer/fake-codex text eol=lf\n.devcontainer/fake-gh text eol=lf\n",
    );
    writeFileSync(
      join(source, ".devcontainer", "devcontainer.json"),
      JSON.stringify({
        image: "node:24-bookworm-slim",
        postCreateCommand:
          "apt-get update -qq && apt-get install -y -qq git >/dev/null && install -m 755 .devcontainer/fake-codex /usr/local/bin/codex && install -m 755 .devcontainer/fake-gh /usr/local/bin/gh",
      }),
    );
    writeFileSync(
      join(source, ".devcontainer", "fake-codex"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo fake-codex; exit 0; fi',
        'if [ "$1" = "login" ]; then test "$(cat "$CODEX_HOME/auth.json")" = test-login || exit 1; echo "Logged in using ChatGPT"; exit 0; fi',
        'test -z "${GH_TOKEN:-}" || exit 1',
        'test -x "$GIT_ASKPASS" || exit 1',
        'test "$("$GIT_ASKPASS" Password)" = test-github-token || exit 1',
        'test "$(git rev-parse --is-inside-work-tree)" = true || exit 1',
        'test "$(git branch --show-current)" = overlord/task-1 || exit 1',
        'test -f "$HOME/.agents/skills/test-skill/SKILL.md" || exit 1',
        "gh auth status || exit 1",
        "git var GIT_AUTHOR_IDENT | grep -F '12345+overlord-test[bot]@users.noreply.github.com' || exit 1",
        'echo \'{"type":"thread.started","thread_id":"fake-thread"}\'',
        'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\'',
        "touch result.txt",
        "printf '%s' \"${OPENAI_API_KEY:-}\" > auth.txt",
      ].join("\n"),
    );
    writeFileSync(
      join(source, ".devcontainer", "fake-gh"),
      '#!/bin/sh\ntest "$GH_TOKEN" = test-github-token\n',
    );
    execFileSync("git", ["init", "-b", "main", source]);
    execFileSync("git", ["-C", source, "add", "-A"]);
    execFileSync("git", [
      "-C",
      source,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "init",
    ]);
    const project: Project = {
      id: "sample",
      repository: source,
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };
    const recipe: Recipe = {
      version: 1,
      environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      agent: { type: "codex", executable: "codex" },
      checks: ['test -f result.txt && test -z "${OPENAI_API_KEY:-}"'],
      limits: { timeoutMinutes: 5, retainWorkspaceHours: 1 },
    };
    const runner = new WorkspaceRunner(
      join(root, "work"),
      new DevContainerEnvironment(
        join(root, "work"),
        new CodexChatGptCredentials(join(root, "data"), authFile),
        {
          environment: async () => ({ GH_TOKEN: "test-github-token" }),
          lease: async () => ({
            token: "test-github-token",
            expiresAt: Infinity,
            gitIdentity: {
              name: "overlord-test[bot]",
              email: "12345+overlord-test[bot]@users.noreply.github.com",
            },
          }),
        },
      ),
      new CodexAgent(),
    );
    let workspace = "";
    try {
      workspace = await runner.prepare("task-1", project);
      const events: unknown[] = [];
      const result = await runner.execute(
        workspace,
        recipe,
        "do work",
        (event) => events.push(event),
        new AbortController().signal,
        undefined,
      );
      assert.equal(result.summary, "done");
      assert.equal(result.threadId, "fake-thread");
      assert.equal(result.checks[0].exitCode, 0);
      assert.equal(readFileSync(join(workspace, "result.txt"), "utf8"), "");
      assert.equal(readFileSync(join(workspace, "auth.txt"), "utf8"), "");
      assert.equal(
        readFileSync(join(root, "data", "codex-home", "auth.json"), "utf8"),
        "test-login",
      );
      assert.equal(events.length, 2);
      writeFileSync(join(workspace, ".devcontainer", "devcontainer.json"), "{ invalid on purpose");
      const followup = await runner.execute(
        workspace,
        recipe,
        "follow-up",
        () => {},
        new AbortController().signal,
        result.threadId,
      );
      assert.equal(followup.summary, "done");
      await runner.suspendWorkspace(workspace);
      const resumed = await runner.execute(
        workspace,
        recipe,
        "resumed",
        () => {},
        new AbortController().signal,
        result.threadId,
      );
      assert.equal(resumed.summary, "done");
    } finally {
      if (workspace) await runner.dispose(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "real failed postCreateCommand fails without alternate container",
  { skip: process.env.RUN_DOCKER_INTEGRATION !== "1" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-docker-recovery-"));
    const workspace = join(root, "work", "task-1", "repo");
    mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
    writeFileSync(
      join(workspace, ".devcontainer", "devcontainer.json"),
      JSON.stringify({ image: "node:24-bookworm-slim", postCreateCommand: "exit 17" }),
    );
    const environment = new DevContainerEnvironment(join(root, "work"));
    try {
      await assert.rejects(
        () =>
          environment.start(
            workspace,
            { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
            AbortSignal.timeout(5 * 60_000),
          ),
        /postCreateCommand|exit 17/,
      );
      await environment.stop(workspace);
      writeFileSync(
        join(workspace, ".devcontainer", "devcontainer.json"),
        JSON.stringify({ image: "node:24-bookworm-slim", postCreateCommand: "true" }),
      );
      const retried = await environment.start(
        workspace,
        { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
        AbortSignal.timeout(5 * 60_000),
      );
      assert.equal(retried.resource?.provider, "devcontainer");
      assert.equal((await retried.run(["node", "--version"])).exitCode, 0);
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
