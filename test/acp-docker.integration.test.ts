import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkspaceRunner, type Project, type Recipe } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";
import { AcpAgent } from "@overlord/acp";

test(
  "ACP turn and follow-up run through Dev Container stdio",
  { skip: process.env.RUN_DOCKER_INTEGRATION !== "1", timeout: 180_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-acp-docker-"));
    const source = join(root, "source");
    mkdirSync(join(source, ".devcontainer"), { recursive: true });
    writeFileSync(
      join(source, ".devcontainer", "devcontainer.json"),
      JSON.stringify({ image: "node:20" }),
    );
    writeFileSync(
      join(source, "acp-server.cjs"),
      [
        "let pending = '';",
        "process.stdin.on('data', chunk => {",
        "  pending += chunk.toString();",
        "  let end;",
        "  while ((end = pending.indexOf('\\n')) >= 0) {",
        "    const line = pending.slice(0, end); pending = pending.slice(end + 1);",
        "    const frame = JSON.parse(line);",
        "    const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');",
        "    if (frame.method === 'initialize') send({id:frame.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});",
        "    if (frame.method === 'session/new') send({id:frame.id,result:{sessionId:'docker-acp-session'}});",
        "    if (frame.method === 'session/load') send({id:frame.id,result:{}});",
        "    if (frame.method === 'session/prompt') {",
        "      send({method:'session/update',params:{sessionId:'docker-acp-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:frame.params.prompt[0].text}}}});",
        "      send({id:frame.id,result:{stopReason:'end_turn'}});",
        "    }",
        "  }",
        "});",
      ].join("\n"),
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
      id: "acp-test",
      repository: source,
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };
    const recipe: Recipe = {
      version: 2,
      environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
      agent: { type: "acp", command: "node", args: ["acp-server.cjs"] },
      checks: [],
      limits: { timeoutMinutes: 3, retainWorkspaceHours: 1 },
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
        "first",
        () => {},
        new AbortController().signal,
      );
      assert.equal(first.summary, "first");
      assert.equal(first.threadId, "docker-acp-session");
      const second = await runner.execute(
        workspace,
        recipe,
        "second",
        () => {},
        new AbortController().signal,
        first.threadId,
      );
      assert.equal(second.summary, "second");
    } catch (error) {
      console.error("ACP Docker integration failed before cleanup", error);
      throw error;
    } finally {
      if (workspace)
        await runner
          .dispose(workspace)
          .catch((error: unknown) => console.error("ACP Docker integration cleanup failed", error));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
