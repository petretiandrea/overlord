import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AcpAgent } from "@overlord/acp";
import { CodexChatGptCredentials } from "@overlord/codex";
import { WorkspaceRunner, type Project, type Recipe } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";

test(
  "real codex-acp authenticates with existing ChatGPT login",
  { skip: process.env.RUN_REAL_ACP_INTEGRATION !== "1", timeout: 360_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-acp-auth-"));
    const source = join(root, "source");
    mkdirSync(join(source, ".devcontainer"), { recursive: true });
    writeFileSync(join(source, "README.md"), "ACP auth fixture\n");
    writeFileSync(
      join(source, ".devcontainer", "Dockerfile"),
      "FROM node:24-bookworm-slim\nRUN apt-get update -qq && apt-get install -y -qq git >/dev/null && npm install -g @zed-industries/codex-acp@0.16.0\n",
    );
    writeFileSync(
      join(source, ".devcontainer", "devcontainer.json"),
      JSON.stringify({ build: { dockerfile: "Dockerfile", context: "." } }),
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
      id: "acp-auth",
      repository: source,
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };
    const recipe: Recipe = {
      version: 2,
      environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      agent: { type: "acp", command: "codex-acp", args: [], authMethod: "chatgpt" },
      checks: [],
      limits: { timeoutMinutes: 3, retainWorkspaceHours: 1 },
    };
    const runner = new WorkspaceRunner(
      join(root, "work"),
      new DevContainerEnvironment(
        join(root, "work"),
        new CodexChatGptCredentials(join(root, "data")),
      ),
      new AcpAgent(),
    );
    let workspace = "";
    const events: { type?: string; thread_id?: string; authMethods?: string[] }[] = [];
    try {
      workspace = await runner.prepare("task-1", project);
      try {
        await runner.execute(
          workspace,
          recipe,
          "Reply with exactly ACP_AUTH_OK. Do not use tools.",
          (event) => events.push(event as (typeof events)[number]),
          AbortSignal.timeout(120_000),
        );
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("ACP session/prompt "))
          throw error;
      }
      const capabilities = events.find((event) => event.type === "acp.capabilities");
      assert.ok(capabilities?.authMethods?.includes("chatgpt"));
      assert.ok(events.some((event) => event.type === "thread.started" && event.thread_id));
    } finally {
      if (workspace) await runner.dispose(workspace);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
