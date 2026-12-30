import { randomBytes } from "node:crypto";
import type {
  EnvironmentRepository,
  ExecutionRepository,
  WorkRepository,
} from "@overlord/core/application";
import express from "express";
import type { WorkRepositories } from "@overlord/core/application";
import type { Work } from "@overlord/core/domain";
import type { WorkTools } from "./work-tools.js";
import type { EnvironmentChecks } from "./checks.js";
import { relayMcp, type McpResolver } from "./provider-mcp.js";

/** Execution-scoped MCP endpoint. Administrative API token never enters compute. */
export interface RepositoryToolsOptions {
  stores: {
    environments: Pick<EnvironmentRepository, "getWorkspaceInstance">;
    works: Pick<WorkRepository, "getWork">;
    executions: Pick<ExecutionRepository, "getExecution">;
  };
  repositories: WorkRepositories;
  url: () => string;
  actions?: Pick<WorkTools, "list" | "call" | "catalog">;
  mcp?: McpResolver;
  github?: {
    available(): boolean;
    issue(
      repository: string,
    ): Promise<{ token: string; expiresAt: number; revoke?: () => Promise<void> } | null>;
  };
  checks?: EnvironmentChecks;
  publishBlocked?: (work: Work, repository?: string) => string | null;
  /** True when events on the Work's pull requests come back to it (ADR 0021). */
  feedbackSignals?: (work: Work) => boolean;
}

export function repositoryTools({
  stores,
  repositories,
  url,
  actions,
  mcp,
  github,
  checks,
  publishBlocked,
  feedbackSignals,
}: RepositoryToolsOptions) {
  const tokens = new Map<
    string,
    {
      executionId: string;
      controller: AbortController;
      mcpSession: { id?: string };
      revokers: (() => Promise<void>)[];
    }
  >();
  const issue = (executionId: string) => {
    const endpoint = url() + "/execution-tools";
    const token = randomBytes(32).toString("hex");
    const controller = new AbortController();
    const grant: {
      executionId: string;
      controller: AbortController;
      mcpSession: { id?: string };
      revokers: (() => Promise<void>)[];
    } = { executionId, controller, mcpSession: {}, revokers: [] };
    tokens.set(token, grant);
    const execution = stores.executions.getExecution(executionId);
    const work = execution && stores.works.getWork(execution.workId);
    const server = work && mcp?.(work);
    return {
      url: endpoint,
      ...(server
        ? {
            mcpServers: [
              {
                name: server.name,
                url: url() + "/execution-mcp/" + server.name,
                instructions: server.instructions,
              },
            ],
          }
        : {}),
      ...(github?.available()
        ? { githubCredentialsUrl: url() + "/execution-github-credentials" }
        : {}),
      feedbackSignals: work ? (feedbackSignals?.(work) ?? false) : false,
      toolNames: work ? (actions?.list(work).map((tool) => tool.name) ?? []) : [],
      token,
      release: () => {
        controller.abort();
        tokens.delete(token);
        // Agent-held GitHub tokens die with the execution instead of lingering for an hour.
        for (const revoke of grant.revokers.splice(0)) void revoke();
      },
    };
  };
  const executionRouter = express.Router(),
    protectedRouter = express.Router();
  const tools = [
    {
      name: "list_repositories",
      description:
        "Find GitHub repositories accessible to this installation. Listing does not clone them.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        additionalProperties: false,
      },
    },
    {
      name: "list_checkouts",
      description: "List repositories already attached to this work, with paths and branches.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "checkout_repository",
      description:
        "Attach an accessible repository to this work. ref is an EXISTING upstream base branch, not the new work branch to create; omit ref to use repository default. Create new publication branches with native Git after checkout. Accept owner/name, exact repository name, or GitHub clone URL. Ambiguous names require clarification. Failed preparation can be retried with corrected base. Multiple repositories are supported.",
      inputSchema: {
        type: "object",
        properties: { repository: { type: "string" }, ref: { type: "string" } },
        required: ["repository"],
        additionalProperties: false,
      },
    },
  ];
  const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  executionRouter.post(
    "/execution-github-credentials",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      res.setHeader("cache-control", "no-store");
      const grant = tokens.get(req.headers.authorization?.replace(/^Bearer /i, "") ?? "");
      const execution = grant && stores.executions.getExecution(grant.executionId);
      const work = execution && stores.works.getWork(execution.workId);
      if (
        !grant ||
        !execution ||
        execution.status !== "running" ||
        execution.cancelRequested ||
        !execution.lease ||
        Date.parse(execution.lease.expiresAt) <= Date.now() ||
        work?.status !== "in_progress"
      ) {
        res.status(401).json({ error: "Execution tool authorization expired" });
        return;
      }
      const selection = req.body?.repository;
      const checkout =
        typeof selection === "string" &&
        stores.environments
          .getWorkspaceInstance(work.id)
          ?.repositories?.find((item) => item.fullName.toLowerCase() === selection.toLowerCase());
      const blocked = publishBlocked?.(work, checkout ? checkout.fullName : undefined);
      if (blocked) {
        res.status(403).json({ error: blocked });
        return;
      }
      if (!github?.available() || !checkout) {
        res.status(403).json({
          error: "GitHub credentials require an attached repository and explicit permissions",
        });
        return;
      }
      try {
        const lease = await github.issue(checkout.repository);
        const current = stores.executions.getExecution(execution.id);
        if (
          !lease ||
          grant.controller.signal.aborted ||
          !current ||
          current.status !== "running" ||
          current.cancelRequested ||
          current.lease?.owner !== execution.lease.owner ||
          Date.parse(current.lease?.expiresAt ?? "") <= Date.now() ||
          stores.works.getWork(work.id)?.status !== "in_progress" ||
          !github.available()
        )
          throw Error("unavailable");
        if (lease.revoke) grant.revokers.push(lease.revoke);
        res.json({ token: lease.token, expiresAt: lease.expiresAt });
      } catch {
        res.status(502).json({ error: "Repository-scoped GitHub App credential unavailable" });
      }
    },
  );
  executionRouter.all("/execution-mcp/:name", express.json({ limit: "1mb" }), async (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer /i, "") ?? "";
    const grant = tokens.get(token);
    const execution = grant && stores.executions.getExecution(grant.executionId);
    const work = execution && stores.works.getWork(execution.workId);
    if (
      !grant ||
      !execution ||
      execution.status !== "running" ||
      execution.cancelRequested ||
      !execution.lease ||
      Date.parse(execution.lease.expiresAt) <= Date.now() ||
      work?.status !== "in_progress"
    ) {
      res.status(401).json({ error: "Execution tool authorization expired" });
      return;
    }
    const server = mcp?.(work);
    if (!server || server.name !== req.params.name) {
      res.status(403).json({ error: "MCP server unavailable for this Work integration" });
      return;
    }
    if (!["POST", "GET", "DELETE"].includes(req.method)) {
      res.sendStatus(405);
      return;
    }
    const canceled = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) canceled.abort();
    });
    const signal = AbortSignal.any([
      grant.controller.signal,
      canceled.signal,
      AbortSignal.timeout(120000),
    ]);
    try {
      await relayMcp(server, grant.mcpSession, req, res, signal);
    } catch {
      if (res.headersSent) res.destroy();
      else
        res.status(502).json({
          error:
            server.label +
            " MCP unavailable; check App installation and provider. Inspect provider before retrying writes.",
        });
    }
  });
  executionRouter.post("/execution-tools", express.json({ limit: "64kb" }), async (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer /i, "") ?? "";
    const grant = tokens.get(token),
      executionId = grant?.executionId,
      execution = executionId ? stores.executions.getExecution(executionId) : null;
    if (
      !executionId ||
      !execution ||
      execution.status !== "running" ||
      execution.cancelRequested ||
      !execution.lease ||
      Date.parse(execution.lease.expiresAt) <= Date.now() ||
      stores.works.getWork(execution.workId)?.status !== "in_progress"
    ) {
      res.status(401).json({ error: "Execution tool authorization expired" });
      return;
    }
    const body = req.body as {
      id?: string | number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (body.id === undefined) {
      res.sendStatus(202);
      return;
    }
    const ok = (result: unknown) => res.json({ jsonrpc: "2.0", id: body.id, result });
    if (body.method === "initialize") {
      ok({
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "overlord", version: "1.0.0" },
      });
      return;
    }
    if (body.method === "ping") {
      ok({});
      return;
    }
    if (body.method === "tools/list") {
      ok({ tools: [...tools, ...(actions?.list(stores.works.getWork(execution.workId)!) ?? [])] });
      return;
    }
    if (body.method !== "tools/call") {
      res.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: "Method not found" },
      });
      return;
    }
    const args = body.params?.arguments ?? {};
    const field = (name: string, required = true) => {
      const value = args[name];
      if (value === undefined && !required) return undefined;
      if (typeof value !== "string" || !value.trim() || value.length > 512)
        throw new Error("Invalid " + name);
      return value;
    };
    const canceled = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) canceled.abort();
    });
    const signal = AbortSignal.any([
      grant!.controller.signal,
      canceled.signal,
      AbortSignal.timeout(120000),
    ]);
    try {
      let result: unknown;
      switch (body.params?.name) {
        case "list_repositories":
          result = await repositories.available(field("query", false));
          break;
        case "list_checkouts":
          result = repositories.list(execution.workId);
          break;
        case "checkout_repository": {
          const checkout = await repositories.checkout(
            executionId,
            field("repository")!,
            field("ref", false),
            signal,
          );
          result = { ...checkout, path: "/workspace/" + checkout.directory };
          if (checks) {
            const setup = await checks.setup(executionId, checkout, signal);
            if (setup.status !== "skipped")
              result = { ...checkout, path: "/workspace/" + checkout.directory, setup };
          }
          break;
        }
        default:
          if (!actions || !body.params?.name) throw new Error("Unknown tool");
          result = await actions.call(executionId, body.params.name, args, signal);
      }
      ok(text(result));
    } catch (error) {
      ok({
        ...text({ error: error instanceof Error ? error.message : "Repository operation failed" }),
        isError: true,
      });
    }
  });
  executionRouter.get("/execution-tools", (_req, res) => res.sendStatus(405));
  protectedRouter.get("/execution-tool-catalog", (_req, res) =>
    res.json({ tools: [...tools, ...(actions?.catalog() ?? [])] }),
  );
  protectedRouter.get("/repositories", async (req, res) =>
    res.json(
      await repositories.available(typeof req.query.query === "string" ? req.query.query : ""),
    ),
  );
  protectedRouter.get("/work/:id/repositories", (req, res) =>
    res.json(repositories.list(String(req.params.id))),
  );
  return {
    executionRouter,
    protectedRouter,
    issue,
    close: async () => {
      for (const grant of tokens.values()) grant.controller.abort();
      tokens.clear();
    },
  };
}
