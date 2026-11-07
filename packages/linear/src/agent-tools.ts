import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { basename, dirname, join } from "node:path";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { Store } from "@overlord/core";
import type { LinearAdapter } from "./adapter.js";

interface Lease {
  sessionId: string;
  issueId: string;
  teamId: string;
  expiresAt?: number;
}

/** Task-scoped MCP endpoint. Installation credentials never enter the container. */
export class LinearAgentTools {
  private readonly leases = new Map<string, Lease>();
  private server?: Server;
  private port?: number;
  private starting?: Promise<void>;

  constructor(
    private readonly store: Store,
    private readonly adapter: () => LinearAdapter | null,
    private readonly dataDir?: string,
    private readonly listenPort = 0,
  ) {}

  async recoverLeases(): Promise<void> {
    if (!this.dataDir) return;
    const directory = join(this.dataDir, "capability-leases");
    const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files.filter((name) => /^linear-[A-Za-z0-9_-]+\.json$/.test(name))) {
      try {
        const saved = JSON.parse(await readFile(join(directory, file), "utf8")) as Lease & {
          token: string;
        };
        if (saved.expiresAt && saved.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(saved.token))
          this.leases.set(saved.token, saved);
        else await rm(join(directory, file), { force: true });
      } catch (error) {
        console.error("Linear capability lease recovery failed", file, error);
      }
    }
    if (this.leases.size) await this.listen();
  }

  async open(
    workspace: string,
    taskId?: string,
    runId?: string,
  ): Promise<
    | { name: string; bearerTokenEnvVar: string; url: string; token: string; close(): void }
    | undefined
  > {
    const task = taskId
      ? this.store.getTask(taskId)
      : this.store.getTaskForWorkspace(basename(dirname(workspace)));
    if (taskId && task && task.workspaceId !== basename(dirname(workspace)))
      throw new Error("Agent task does not belong to workspace");
    if (task?.sourceType !== "linear" || !task.sourceId) return;
    return this.openSession(task.sourceId, runId);
  }

  async openSession(
    sessionId: string,
    runId?: string,
  ): Promise<{
    name: string;
    bearerTokenEnvVar: string;
    url: string;
    token: string;
    close(): void;
  }> {
    const adapter = this.adapter();
    if (!adapter) throw new Error("Linear integration unavailable for agent tools");
    const session = await (await adapter.agentToolClient(sessionId)).getSession(sessionId);
    if (!session.issue?.team.id)
      throw new Error("Linear issue or team unavailable for agent tools");

    await this.listen();
    const path =
      runId && this.dataDir && /^[A-Za-z0-9_-]{1,128}$/.test(runId)
        ? join(this.dataDir, "capability-leases", `linear-${runId}.json`)
        : undefined;
    const saved = path
      ? await readFile(path, "utf8").then(
          (value) => JSON.parse(value) as Lease & { token: string },
          () => null,
        )
      : null;
    const token =
      saved?.sessionId === sessionId &&
      saved.expiresAt &&
      saved.expiresAt > Date.now() &&
      /^[a-f0-9]{64}$/.test(saved.token)
        ? saved.token
        : randomBytes(32).toString("hex");
    const lease: Lease = {
      sessionId,
      issueId: session.issue.id,
      teamId: session.issue.team.id,
      expiresAt: Date.now() + 2 * 60 * 60_000,
    };
    this.leases.set(token, lease);
    if (path) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, JSON.stringify({ ...lease, token }), { mode: 0o600 });
    }
    return {
      name: "overlord_linear",
      bearerTokenEnvVar: "OVERLORD_LINEAR_TOOL_TOKEN",
      url: `http://host.docker.internal:${this.port}/mcp`,
      token,
      close: () => {
        this.leases.delete(token);
        if (path)
          void rm(path, { force: true }).catch((error) =>
            console.error("Linear lease cleanup failed", error),
          );
      },
    };
  }

  async close(): Promise<void> {
    this.leases.clear();
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
    this.port = undefined;
  }

  private async listen(): Promise<void> {
    if (this.server) return;
    if (this.starting) return this.starting;
    this.starting = this.startServer();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startServer(): Promise<void> {
    const app = express();
    app.use(express.json({ limit: "32kb" }));
    app.post("/mcp", async (request, response) => {
      const token = request.headers.authorization?.replace(/^Bearer /i, "") ?? "";
      const lease = this.leases.get(token);
      if (!lease) {
        response.status(401).json({ error: "Unauthorized" });
        return;
      }
      const adapter = this.adapter();
      if (!adapter) {
        response.status(503).json({ error: "Linear unavailable" });
        return;
      }

      const mcp = this.createMcp(adapter, lease);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await mcp.connect(transport);
        await transport.handleRequest(request, response, request.body);
      } catch (error) {
        console.error("Linear agent tool failed", error);
        if (!response.headersSent) response.status(500).json({ error: "Linear agent tool failed" });
      } finally {
        await transport.close();
        await mcp.close();
      }
    });
    app.all("/mcp", (_request, response) => response.sendStatus(405));

    const server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.listenPort, "0.0.0.0", resolve);
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Linear tool server unavailable");
    this.port = address.port;
  }

  private createMcp(adapter: LinearAdapter, lease: Lease): McpServer {
    const mcp = new McpServer({ name: "overlord-linear", version: "0.1.0" });
    const output = (value: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value) }],
    });
    const client = () => adapter.agentToolClient(lease.sessionId);

    mcp.registerTool(
      "get_current_issue",
      { description: "Read the Linear issue linked to this agent session." },
      async () => {
        const linear = await client();
        const session = await linear.getSession(lease.sessionId);
        return output({
          issue: session.issue,
          availableStatuses: await linear.teamStatuses(lease.teamId),
        });
      },
    );
    mcp.registerTool(
      "linear_graphql",
      {
        description:
          "Run a Linear GraphQL query or mutation using the connected installation. Use this for Linear actions beyond the current issue or team.",
        inputSchema: {
          query: z.string().trim().min(1).max(20_000),
          variables: z.record(z.string(), z.unknown()).optional(),
        },
      },
      async ({ query, variables }) =>
        output(await (await client()).graphql(query, variables ?? {})),
    );
    mcp.registerTool(
      "create_issue",
      {
        description:
          "Create a Linear issue in the current team. Set asSubissue to link it below the current issue.",
        inputSchema: {
          title: z.string().trim().min(1).max(255),
          description: z.string().max(20_000),
          asSubissue: z.boolean().optional(),
        },
      },
      async ({ title, description, asSubissue }) =>
        output(
          await (
            await client()
          ).createIssue(lease.teamId, title, description, asSubissue ? lease.issueId : undefined),
        ),
    );
    mcp.registerTool(
      "update_current_issue",
      {
        description:
          "Update title, description, or status of the current Linear issue. Status must match a team status name.",
        inputSchema: {
          title: z.string().trim().min(1).max(255).optional(),
          description: z.string().max(20_000).optional(),
          status: z.string().trim().min(1).max(100).optional(),
        },
      },
      async ({ title, description, status }) => {
        if (title === undefined && description === undefined && status === undefined)
          throw new Error("title, description, or status required");
        const linear = await client();
        const matches = status
          ? (await linear.teamStatuses(lease.teamId)).filter(
              (item) => item.name.toLowerCase() === status.toLowerCase(),
            )
          : [];
        if (status && matches.length !== 1)
          throw new Error(`Unknown or ambiguous Linear status: ${status}`);
        return output(
          await linear.updateIssue(lease.issueId, {
            title,
            description,
            ...(matches[0] ? { stateId: matches[0].id } : {}),
          }),
        );
      },
    );
    mcp.registerTool(
      "add_current_issue_comment",
      {
        description:
          "Add an explicit comment to the current Linear issue. Routine agent replies are posted automatically.",
        inputSchema: { body: z.string().trim().min(1).max(20_000) },
      },
      async ({ body }) => {
        await (await client()).addIssueComment(lease.issueId, body);
        return output({ ok: true });
      },
    );
    return mcp;
  }
}
