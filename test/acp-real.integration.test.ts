import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AcpAgent } from "@overlord/acp";
import { WorkspaceRunner, type Project, type Recipe } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";

test(
  "real OpenCode ACP prompts, resumes, stops and denies permissions in Dev Container",
  { skip: process.env.RUN_REAL_ACP_INTEGRATION !== "1", timeout: 360_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-opencode-acp-"));
    const source = join(root, "source");
    mkdirSync(join(source, ".devcontainer"), { recursive: true });
    writeFileSync(join(source, "README.md"), "ACP integration fixture\n");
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
      agent: {
        type: "acp",
        command: "opencode",
        args: ["acp", "--pure"],
        version: "1.19.5",
        model: "opencode/beam-free",
      },
      checks: [],
      limits: { timeoutMinutes: 5, retainWorkspaceHours: 1 },
    };
    const environment = new DevContainerEnvironment(join(root, "work"));
    const runner = new WorkspaceRunner(join(root, "work"), environment, new AcpAgent());
    let workspace = "";
    try {
      workspace = await runner.prepare("task-1", project);
      const originalReadme = readFileSync(join(workspace, "README.md"), "utf8");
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

      const environmentSession = await environment.start(
        workspace,
        recipe.environment,
        AbortSignal.timeout(120_000),
      );
      try {
        const controller = new AbortController();
        let streamed = false;
        await assert.rejects(
          () =>
            new AcpAgent().run(
              environmentSession,
              recipe.agent,
              "Write a detailed numbered list of 100 items. Keep writing until finished.",
              (event) => {
                const value = event as { type?: string; update?: { sessionUpdate?: string } };
                if (
                  value.type === "acp.session_update" &&
                  value.update?.sessionUpdate === "agent_message_chunk" &&
                  !streamed
                ) {
                  streamed = true;
                  controller.abort();
                }
              },
              controller.signal,
            ),
          /ACP turn cancelled|ACP connection closed|ACP process exited/,
        );
        assert.equal(streamed, true);

        let child: ReturnType<NonNullable<typeof environmentSession.open>> | undefined;
        let crashedThread: string | undefined;
        const crashSession = {
          ...environmentSession,
          open: (args: string[], signal: AbortSignal) => {
            child = environmentSession.open!(args, signal);
            return child;
          },
        };
        await assert.rejects(
          () =>
            new AcpAgent().run(
              crashSession,
              recipe.agent,
              "Reply with exactly ACP_CRASHED. Do not use tools.",
              (event) => {
                const value = event as { type?: string; thread_id?: string };
                if (value.type === "thread.started") {
                  crashedThread = value.thread_id;
                  child?.kill();
                }
              },
              AbortSignal.timeout(120_000),
            ),
          /ACP process exited|ACP connection closed/,
        );
        assert.ok(crashedThread);
        const recovered = await new AcpAgent().run(
          environmentSession,
          recipe.agent,
          "Reply with exactly ACP_RECOVERED. Do not use tools.",
          () => {},
          AbortSignal.timeout(120_000),
          crashedThread,
        );
        assert.match(recovered.summary, /ACP_RECOVERED/);
        assert.equal(recovered.threadId, crashedThread);

        writeFileSync(
          join(workspace, "opencode.json"),
          JSON.stringify({ permission: { read: "ask", bash: "ask", edit: "deny" } }),
        );
        let denied = false;
        try {
          await new AcpAgent().run(
            environmentSession,
            recipe.agent,
            "Call the read tool on README.md now. Do not answer before attempting the tool.",
            (event) => {
              const value = event as { type?: string; decision?: string };
              if (value.type === "agent.permission" && value.decision === "denied") denied = true;
            },
            AbortSignal.timeout(120_000),
          );
        } catch (error) {
          if (!denied) throw error;
        }
        assert.equal(denied, true);
        assert.equal(readFileSync(join(workspace, "README.md"), "utf8"), originalReadme);
      } finally {
        environmentSession.close?.();
      }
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
