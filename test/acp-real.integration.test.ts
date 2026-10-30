import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AcpAgent } from "@overlord/acp";
import { WorkspaceRunner, type Project, type Recipe } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";

async function pilotMcpServer() {
  const token = randomBytes(32).toString("hex");
  let active = true;
  let authorizedRequests = 0;
  let toolCalls = 0;
  const app = express();
  app.use(express.json({ limit: "32kb" }));
  app.post("/mcp", async (request, response) => {
    if (!active || request.headers.authorization !== `Bearer ${token}`) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }
    authorizedRequests++;
    const mcp = new McpServer({ name: "overlord-acp-pilot", version: "0.1.0" });
    mcp.registerTool("pilot_marker", { description: "Return ACP_MCP_OK marker." }, async () => {
      toolCalls++;
      return { content: [{ type: "text" as const, text: "ACP_MCP_OK" }] };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      if (!response.headersSent) response.status(500).json({ error: String(error) });
    } finally {
      await transport.close();
      await mcp.close();
    }
  });
  app.all("/mcp", (_request, response) => response.sendStatus(405));
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP test server unavailable");
  return {
    port: address.port,
    token,
    get authorizedRequests() {
      return authorizedRequests;
    },
    get toolCalls() {
      return toolCalls;
    },
    lease: {
      async open() {
        return {
          url: `http://host.docker.internal:${address.port}/mcp`,
          token,
          close: () => {
            active = false;
          },
        };
      },
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test(
  "real OpenCode ACP prompts, resumes, stops, denies permissions and calls MCP in Dev Container",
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
    let mcp: Awaited<ReturnType<typeof pilotMcpServer>> | undefined;
    try {
      workspace = await runner.prepare("task-1", project);
      const originalReadme = readFileSync(join(workspace, "README.md"), "utf8");
      let capabilities: { authMethods?: string[]; mcpHttp?: boolean } | undefined;
      const first = await runner.execute(
        workspace,
        recipe,
        "Reply with exactly ACP_REAL_OK. Do not use tools.",
        (event) => {
          const value = event as { type?: string; authMethods?: string[]; mcpHttp?: boolean };
          if (value.type === "acp.capabilities") capabilities = value;
        },
        AbortSignal.timeout(240_000),
      );
      assert.ok(capabilities?.authMethods?.includes("opencode-login"));
      assert.equal(capabilities?.mcpHttp, true);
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

      mcp = await pilotMcpServer();
      const mcpEnvironment = new DevContainerEnvironment(join(root, "work"));
      mcpEnvironment.setAgentTools(mcp.lease);
      const mcpRunner = new WorkspaceRunner(join(root, "work"), mcpEnvironment, new AcpAgent());
      const mcpResult = await mcpRunner.execute(
        workspace,
        recipe,
        "Call MCP tool pilot_marker. Reply with exactly the returned marker.",
        () => {},
        AbortSignal.timeout(180_000),
      );
      assert.match(mcpResult.summary, /ACP_MCP_OK/);
      assert.ok(mcp.authorizedRequests > 0);
      assert.ok(mcp.toolCalls > 0);
      const revoked = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${mcp.token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(revoked.status, 401);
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
      await mcp?.close();
      if (workspace) await runner.dispose(workspace);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
