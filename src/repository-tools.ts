import { randomBytes } from "node:crypto";
import express from "express";
import type { WorkRepositories } from "@overlord/core/application";
import type { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import type { WorkTools } from "./work-tools.js";
import type { RepositoryRecipes } from "./recipes.js";
import type { PlanApproval } from "./approval.js";
import { relayLinearMcp, type LinearMcpBridge } from "./linear-mcp.js";

/** Execution-scoped MCP endpoint. Administrative API token never enters compute. */
export function repositoryTools(
  repository: SqliteExecutionRepository,
  repositories: WorkRepositories,
  url: () => string,
  actions?: Pick<WorkTools, "list" | "call">,
  linear?: LinearMcpBridge,
  github?: {
    available(): boolean;
    issue(repository: string): Promise<{ token: string; expiresAt: number } | null>;
  },
  recipes?: RepositoryRecipes,
  approval?: PlanApproval,
) {
  const tokens = new Map<
    string,
    { executionId: string; controller: AbortController; linearSession: { id?: string } }
  >();
  const issue = (executionId: string) => {
    const endpoint = url() + "/execution-tools";
    const token = randomBytes(32).toString("hex");
    const controller = new AbortController();
    tokens.set(token, { executionId, controller, linearSession: {} });
    const execution = repository.getExecution(executionId);
    const work = execution && repository.getWork(execution.workId);
    return {
      url: endpoint,
      ...(work && linear?.available(work) ? { linearUrl: url() + "/execution-linear" } : {}),
      ...(github?.available()
        ? { githubCredentialsUrl: url() + "/execution-github-credentials" }
        : {}),
      token,
      release: () => {
        controller.abort();
        tokens.delete(token);
      },
    };
  };
  const publicRouter = express.Router(),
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
    {
      name: "push_repository",
      description:
        "Push committed changes in an attached checkout using repository-scoped credentials. Commit with git first, then call create_pull_request when requested.",
      inputSchema: {
        type: "object",
        properties: { checkoutId: { type: "string" } },
        required: ["checkoutId"],
        additionalProperties: false,
      },
    },
  ];
  const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  publicRouter.post(
    "/execution-github-credentials",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      res.setHeader("cache-control", "no-store");
      const grant = tokens.get(req.headers.authorization?.replace(/^Bearer /i, "") ?? "");
      const execution = grant && repository.getExecution(grant.executionId);
      const work = execution && repository.getWork(execution.workId);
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
        repository
          .getWorkspaceInstance(work.id)
          ?.repositories?.find((item) => item.fullName.toLowerCase() === selection.toLowerCase());
      if (work && approval?.blocked(work)) {
        res.status(403).json({ error: approval.blocked(work) });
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
        const current = repository.getExecution(execution.id);
        if (
          !lease ||
          grant.controller.signal.aborted ||
          !current ||
          current.status !== "running" ||
          current.cancelRequested ||
          current.lease?.owner !== execution.lease.owner ||
          Date.parse(current.lease?.expiresAt ?? "") <= Date.now() ||
          repository.getWork(work.id)?.status !== "in_progress" ||
          !github.available()
        )
          throw Error("unavailable");
        res.json({ token: lease.token, expiresAt: lease.expiresAt });
      } catch {
        res.status(502).json({ error: "Repository-scoped GitHub App credential unavailable" });
      }
    },
  );
  publicRouter.all("/execution-linear", express.json({ limit: "1mb" }), async (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer /i, "") ?? "";
    const grant = tokens.get(token);
    const execution = grant && repository.getExecution(grant.executionId);
    const work = execution && repository.getWork(execution.workId);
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
    if (!linear?.available(work)) {
      res.status(403).json({ error: "Linear MCP unavailable for this Work integration" });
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
      await relayLinearMcp(linear, work, grant.linearSession, req, res, signal);
    } catch {
      if (res.headersSent) res.destroy();
      else
        res.status(502).json({
          error:
            "Linear MCP unavailable; check App installation and provider. Inspect provider before retrying writes.",
        });
    }
  });
  publicRouter.post("/execution-tools", express.json({ limit: "64kb" }), async (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer /i, "") ?? "";
    const grant = tokens.get(token),
      executionId = grant?.executionId,
      execution = executionId ? repository.getExecution(executionId) : null;
    if (
      !executionId ||
      !execution ||
      execution.status !== "running" ||
      execution.cancelRequested ||
      !execution.lease ||
      Date.parse(execution.lease.expiresAt) <= Date.now() ||
      repository.getWork(execution.workId)?.status !== "in_progress"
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
      ok({ tools: [...tools, ...(actions?.list(repository.getWork(execution.workId)!) ?? [])] });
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
          if (recipes) {
            const setup = await recipes.setup(executionId, checkout, signal);
            if (setup.status !== "skipped")
              result = { ...checkout, path: "/workspace/" + checkout.directory, setup };
          }
          break;
        }
        case "push_repository":
          {
            const blocked = approval?.blocked(repository.getWork(execution.workId)!);
            if (blocked) throw new Error(blocked);
          }
          if (recipes) {
            const target = repositories
              .list(execution.workId)
              .find((entry) => entry.id === field("checkoutId")!);
            if (target) await recipes.assertVerified(executionId, target, signal);
          }
          result = await repositories.push(executionId, field("checkoutId")!, signal);
          break;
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
  publicRouter.get("/execution-tools", (_req, res) => res.sendStatus(405));
  protectedRouter.get("/repositories", async (req, res) =>
    res.json(
      await repositories.available(typeof req.query.query === "string" ? req.query.query : ""),
    ),
  );
  protectedRouter.get("/work/:id/repositories", (req, res) =>
    res.json(repositories.list(String(req.params.id))),
  );
  return {
    publicRouter,
    protectedRouter,
    issue,
    close: async () => {
      for (const grant of tokens.values()) grant.controller.abort();
      tokens.clear();
    },
  };
}
