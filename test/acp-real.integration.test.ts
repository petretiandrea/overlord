import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AcpAgent } from "@overlord/acp";
import { WorkspaceRunner, type Project, type Recipe } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";

test(
  "real OpenCode ACP prompts and resumes through Dev Container",
  { skip: process.env.RUN_REAL_ACP_INTEGRATION !== "1", timeout: 360_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-opencode-acp-"));
    const source = join(root, "source");
    mkdirSync(join(source, ".devcontainer"), { recursive: true });
    writeFileSync(join(source, "README.md"), "ACP integration fixture\n");
    writeFileSync(join(source, "opencode.json"), JSON.stringify({ model: "opencode/beam-free" }));
    writeFileSync(
      join(source, ".devcontainer", "Dockerfile"),
      "FROM node:24-bookworm-slim\nRUN apt-get update -qq && apt-get install -y -qq git >/dev/null && npm install -g opencode-ai@1.19.5\n",
    );
    writeFileSync(
      join(source, ".devcontainer", "devcontainer.json"),
      JSON.stringify({
        build: { dockerfile: "Dockerfile", context: "." },
      }),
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
      id: "real-acp",
      repository: source,
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };
    const recipe: Recipe = {
      version: 2,
      environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      agent: { type: "acp", command: "opencode", args: ["acp", "--pure"] },
      checks: [],
      limits: { timeoutMinutes: 5, retainWorkspaceHours: 1 },
    };
    const runner = new WorkspaceRunner(
      join(root, "work"),
      new DevContainerEnvironment(join(root, "work")),
      new AcpAgent(),
    );
    let workspace = "";
    try {
      workspace = await runner.prepare("task-1", project);
      const first = await runner.execute(
        workspace,
        recipe,
        "Reply with exactly ACP_REAL_OK. Do not use tools.",
        () => {},
        AbortSignal.timeout(240_000),
      );
      assert.match(first.summary, /ACP_REAL_OK/);
      assert.ok(first.threadId);
      const second = await runner.execute(
        workspace,
        recipe,
        "Reply with exactly ACP_FOLLOWUP_OK. Do not use tools.",
        () => {},
        AbortSignal.timeout(240_000),
        first.threadId,
      );
      assert.match(second.summary, /ACP_FOLLOWUP_OK/);
      assert.equal(second.threadId, first.threadId);
    } catch (error) {
      const detail = (error as { providerData?: unknown }).providerData;
      if (detail !== undefined) {
        const safe = JSON.stringify(detail)
          .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
          .replace(/sk-[A-Za-z0-9_-]+/g, "sk-[REDACTED]")
          .slice(0, 1200);
        console.error("ACP provider diagnostic:", safe);
      }
      throw error;
    } finally {
      if (workspace) await runner.dispose(workspace);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
