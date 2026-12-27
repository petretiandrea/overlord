import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import express, { type ErrorRequestHandler, type Router } from "express";
import { AgentStore } from "@overlord/core";
import {
  EnvironmentError,
  runtimeSettingProblem,
  type RuntimeCatalog,
} from "@overlord/core/domain";
import { z } from "zod";
import { createOidcAuth, type OidcOptions } from "./oidc.js";
import { builtinRuntimes } from "./runtimes.js";
export interface ServerConfig {
  apiToken: string;
  /** When set, browsers can also sign in with OpenID Connect. */
  oidc?: OidcOptions;
  /** When set, execution routes live on a second listener (ADR 0010); the caller listens on it. */
  executionPort?: number;
  /** The registered agent runtimes; the built-in ones when omitted. */
  runtimes?: RuntimeCatalog;
}
export interface HttpExtension {
  beforeDeleteAgent?(id: string): void;
  agentUsage?(id: string): { profiles: number; works: number };
  /** Counters for /health; throw to report the service as unhealthy. */
  health?(): Record<string, number>;
  publicRouter?: Router;
  /** Agent-facing routes (tools, Linear, GitHub credentials), authenticated by the execution token. */
  executionRouter?: Router;
  protectedRouter?: Router;
  close(): Promise<void>;
}
function profileSchema(runtimes: RuntimeCatalog) {
  return z.strictObject({
    name: z.string().trim().min(1).max(100),
    instructions: z.string().max(20000).default(""),
    enabled: z.boolean().default(true),
    skills: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/))
      .max(50)
      .default([]),
    agentSelection: z
      .object({ provider: z.string() })
      .catchall(z.string())
      .superRefine(({ provider, ...settings }, context) => {
        const runtime = runtimes.find(provider);
        if (!runtime) {
          context.addIssue({ code: "custom", path: ["provider"], message: "Unknown engine" });
          return;
        }
        const problem = runtimeSettingProblem(runtime, settings);
        if (problem)
          context.addIssue({
            code: "custom",
            path: [problem.key],
            message:
              problem.reason === "invalid"
                ? `Invalid ${problem.key}`
                : `${problem.key} not supported by ${runtime.name}`,
          });
      })
      .nullable()
      .default(null),
  });
}
export function createOverlordServer(
  store: AgentStore,
  config: ServerConfig,
  extensions: HttpExtension[] = [],
): { server: Server; executionServer?: Server; close: () => Promise<void> } {
  if (!config.apiToken) throw new Error("OVERLORD_API_TOKEN required");
  const schema = profileSchema(config.runtimes ?? builtinRuntimes);
  const app = express();
  const uiRoot = join(import.meta.dirname, "..", "dist", "ui");
  app.use("/assets", express.static(join(uiRoot, "assets"), { immutable: true, maxAge: "1y" }));
  for (const route of ["/", "/app/:page"])
    app.get(route, (_req, res) =>
      res.set("Cache-Control", "no-store").sendFile(join(uiRoot, "index.html")),
    );
  app.get("/health", (_req, res) => {
    try {
      const engine = Object.assign({}, ...extensions.map((extension) => extension.health?.()));
      res.json({ ok: true, engine });
    } catch {
      res.status(503).json({ ok: false });
    }
  });
  const oidc = config.oidc && createOidcAuth(config.oidc);
  app.get("/auth/config", (_req, res) => res.json({ oidc: Boolean(oidc) }));
  if (oidc) app.use(oidc.router);
  for (const extension of extensions) if (extension.publicRouter) app.use(extension.publicRouter);
  const executionApp = config.executionPort === undefined ? undefined : express();
  for (const extension of extensions)
    if (extension.executionRouter) (executionApp ?? app).use(extension.executionRouter);
  if (executionApp)
    // Answer 404 on the main port before the API-token check, so agents see the route is not here.
    for (const extension of extensions)
      for (const layer of (
        extension.executionRouter as unknown as
          { stack: { route?: { path: string } }[] } | undefined
      )?.stack ?? [])
        if (layer.route)
          app.all(layer.route.path, (_req, res) => res.status(404).json({ error: "Not found" }));
  executionApp?.use((_req, res) => res.status(404).json({ error: "Not found" }));
  app.use(express.json({ limit: "1mb" }));
  app.use((req, res, next) => {
    const provided = Buffer.from(req.headers.authorization?.replace(/^Bearer /i, "") ?? "");
    const expected = Buffer.from(config.apiToken);
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      next();
      return;
    }
    if (!oidc?.hasSession(req)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (!oidc.sameOrigin(req)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    next();
  });
  for (const extension of extensions)
    if (extension.protectedRouter) app.use(extension.protectedRouter);
  const usage = (id: string) =>
    extensions.reduce(
      (result, extension) => {
        const next = extension.agentUsage?.(id);
        return {
          profiles: result.profiles + (next?.profiles ?? 0),
          works: result.works + (next?.works ?? 0),
        };
      },
      { profiles: 0, works: 0 },
    );
  const present = (agent: NonNullable<ReturnType<AgentStore["getAgent"]>>) => ({
    ...agent,
    orchestrationProfileCount: usage(agent.id).profiles,
    orchestrationWorkCount: usage(agent.id).works,
  });
  app.get("/agents", (_req, res) => res.json(store.listAgents().map(present)));
  app.get("/agents/:id", (req, res) => {
    const agent = store.getAgent(String(req.params.id));
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    res.json(present(agent));
  });
  for (const method of ["post", "put"] as const)
    app[method](method === "post" ? "/agents" : "/agents/:id", (req, res) => {
      const id = method === "put" ? String((req.params as Record<string, string>).id) : undefined;
      if (id && !store.getAgent(id)) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      const profile = schema.parse(req.body);
      res
        .status(id ? 200 : 201)
        .json(present(store.saveAgent({ ...profile, ...(id ? { id } : {}) })));
    });
  app.delete("/agents/:id", (req, res) => {
    const id = String(req.params.id);
    for (const extension of extensions) extension.beforeDeleteAgent?.(id);
    if (!store.deleteAgent(id)) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    res.json({ deleted: true });
  });
  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    const status =
      error instanceof EnvironmentError
        ? error.code === "not_found"
          ? 404
          : error.code === "conflict"
            ? 409
            : 422
        : error instanceof z.ZodError
          ? 422
          : (error as { status?: number })?.status === 413
            ? 413
            : 400;
    res.status(status).json({
      error:
        error instanceof z.ZodError
          ? error.issues.map((issue) => issue.message).join("; ")
          : error instanceof Error
            ? error.message
            : String(error),
    });
  };
  app.use(errors);
  const server = createServer(app);
  const executionServer = executionApp && createServer(executionApp);
  return {
    server,
    ...(executionServer ? { executionServer } : {}),
    close: async () => {
      for (const listener of executionServer ? [server, executionServer] : [server])
        await new Promise<void>((resolve, reject) =>
          listener.close((error) =>
            error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
              ? reject(error)
              : resolve(),
          ),
        );
      await Promise.all(extensions.map((extension) => extension.close()));
    },
  };
}
