import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import express, { type ErrorRequestHandler, type Router } from "express";
import { EnvironmentError } from "@overlord/core/domain";
import { z } from "zod";
import { createOidcAuth, type OidcOptions } from "./oidc.js";
/** Time open requests get to finish when the server closes. */
const CLOSE_GRACE_MS = 2000;
export interface ServerConfig {
  apiToken: string;
  /** When set, browsers can also sign in with OpenID Connect. */
  oidc?: OidcOptions;
  /** When set, execution routes live on a second listener (ADR 0010); the caller listens on it. */
  executionPort?: number;
}
export interface HttpExtension {
  /** Counters for /health; throw to report the service as unhealthy. */
  health?(): Record<string, number>;
  publicRouter?: Router;
  /** Agent-facing routes (tools, Linear, GitHub credentials), authenticated by the execution token. */
  executionRouter?: Router;
  protectedRouter?: Router;
  close(): Promise<void>;
}
export function createOverlordServer(
  config: ServerConfig,
  extensions: HttpExtension[] = [],
): { server: Server; executionServer?: Server; close: () => Promise<void> } {
  if (!config.apiToken) throw new Error("OVERLORD_API_TOKEN required");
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
      for (const listener of executionServer ? [server, executionServer] : [server]) {
        // Event streams never end by themselves: what is still open after the grace is cut.
        const cut = setTimeout(() => listener.closeAllConnections(), CLOSE_GRACE_MS);
        await new Promise<void>((resolve, reject) =>
          listener.close((error) =>
            error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
              ? reject(error)
              : resolve(),
          ),
        ).finally(() => clearTimeout(cut));
      }
      await Promise.all(extensions.map((extension) => extension.close()));
    },
  };
}
