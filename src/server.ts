import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import express, { type ErrorRequestHandler, type Request, type Router } from "express";
import { Coordinator, Store, type Task } from "@overlord/core";

function taskAttention(
  store: Store,
  task: Task,
): {
  workState:
    "queued" | "running" | "reconnecting" | "needs_attention" | "done" | "failed" | "cancelled";
  workReason: string | null;
} {
  if (task.status === "running") {
    const run = store.getRuns(task.id).find((entry) => entry.status === "running");
    const attachment = run && store.getRunAttachment(run.id);
    if (!attachment || attachment.leaseUntil <= Date.now())
      return {
        workState: "reconnecting",
        workReason: "Connessione all'agente interrotta; recupero in corso",
      };
    return { workState: "running", workReason: null };
  }
  if (task.status === "failed" && /outcome uncertain|esito incerto/i.test(task.error ?? ""))
    return {
      workState: "needs_attention",
      workReason: "Esito incerto; controlla workspace prima di riprovare",
    };
  return {
    workState: task.status === "completed" ? "done" : task.status,
    workReason: task.error,
  };
}

export interface ServerConfig {
  apiToken: string;
}

export interface HttpExtension {
  publicRouter?: Router;
  protectedRouter?: Router;
  close(): Promise<void>;
}

function authorized(request: Request, token: string): boolean {
  const provided = request.headers.authorization?.replace(/^Bearer /i, "") ?? "";
  const a = Buffer.from(provided);
  const b = Buffer.from(token);

  return a.length === b.length && timingSafeEqual(a, b);
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("JSON object required");

  return value as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);

  return value;
}

export function createOverlordServer(
  coordinator: Coordinator,
  store: Store,
  config: ServerConfig,
  extensions: HttpExtension[] = [],
): { server: Server; close: () => Promise<void> } {
  if (!config.apiToken) throw new Error("OVERLORD_API_TOKEN required");
  const app = express();
  const uiRoot = join(import.meta.dirname, "..", "dist", "ui");

  app.use("/assets", express.static(join(uiRoot, "assets"), { immutable: true, maxAge: "1y" }));
  for (const route of ["/", "/dashboard", "/setup", "/app/:page"])
    app.get(route, (_request, response) =>
      response.set("Cache-Control", "no-store").sendFile(join(uiRoot, "index.html")),
    );

  app.get("/health", (_request, response) => {
    response.json({ ok: true });
  });

  for (const extension of extensions) if (extension.publicRouter) app.use(extension.publicRouter);

  app.use(express.json({ limit: "1mb" }));
  app.use((request, response, next) => {
    if (!authorized(request, config.apiToken)) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }

    next();
  });

  for (const extension of extensions)
    if (extension.protectedRouter) app.use(extension.protectedRouter);

  app.get("/projects", (_request, response) => {
    response.json(coordinator.listProjects());
  });

  app.post("/projects", (request, response) => {
    const project = store.saveProject(request.body);
    coordinator.upsertProject(project);
    response.status(201).json(project);
  });

  app.get("/workspaces", (_request, response) => {
    response.json(store.listWorkspaces());
  });

  app.get("/workspaces/:id", (request, response) => {
    const workspace = store.getWorkspace(String(request.params.id));
    if (!workspace) {
      response.status(404).json({ error: "Workspace not found" });
      return;
    }
    const tasks = store.getTasksForWorkspace(workspace.id);
    response.json({
      workspace,
      task: tasks.at(-1) ? { ...tasks.at(-1), ...taskAttention(store, tasks.at(-1)!) } : null,
      tasks: tasks.map((task) => ({ ...task, ...taskAttention(store, task) })),
      repositories: store.listWorkspaceRepositories(workspace.id),
      runtime: store.getWorkspaceRuntime(workspace.id),
      events: store.listWorkspaceEvents(workspace.id),
      actions: store.listWorkspaceActions(workspace.id),
      agentSessions: store.getAgentSessionsForWorkspace(workspace.id),
    });
  });

  app.post("/tasks", (request, response) => {
    const body = jsonObject(request.body);
    const choice = body.agentSelection === undefined ? null : jsonObject(body.agentSelection);
    const model = choice ? stringField(choice, "model") : undefined;
    const effort = choice ? stringField(choice, "effort") : undefined;
    if (
      choice &&
      (choice.provider !== "codex" ||
        (model && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(model)) ||
        (effort && !/^[a-z][a-z0-9_-]*$/.test(effort)))
    )
      throw new Error("Invalid agent selection");
    const task = coordinator.submitWork({
      projectId: stringField(body, "projectId") ?? "",
      prompt: stringField(body, "prompt") ?? "",
      source: { type: "api", id: null, deliveryId: stringField(body, "idempotencyKey") },
      agentSelection: choice
        ? { provider: "codex", ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
        : null,
    });

    response.status(202).json(task);
  });

  app.get("/tasks", (_request, response) => {
    response.json(store.listTasks().map((task) => ({ ...task, ...taskAttention(store, task) })));
  });

  app.get("/tasks/:id", (request, response) => {
    const task = store.getTask(String(request.params.id));
    if (!task) {
      response.status(404).json({ error: "Task not found" });
      return;
    }

    response.json({
      ...task,
      ...taskAttention(store, task),
      runs: store.getRuns(task.id).map((run) => ({
        ...run,
        attachment: store.getRunAttachment(run.id),
      })),
      workspaceDetails: store.getWorkspace(task.workspaceId),
      runtime: store.getRuntime(task.id),
      agentSession: store.getAgentSessionForTask(task.id),
    });
  });

  app.get("/tasks/:id/events", (request, response) => {
    const task = store.getTask(String(request.params.id));
    if (!task) {
      response.status(404).json({ error: "Task not found" });
      return;
    }

    const after = Number(request.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) {
      response.status(400).json({ error: "Invalid event cursor" });
      return;
    }

    response.json(store.getEvents(task.id, after, request.query.raw === "1"));
  });

  app.post("/tasks/:id/instructions", (request, response) => {
    const body = jsonObject(request.body);
    const run = coordinator.addInstruction(
      String(request.params.id),
      stringField(body, "prompt") ?? "",
      stringField(body, "idempotencyKey"),
    );

    response.status(202).json(run);
  });

  app.post("/tasks/:id/cancel", (request, response) => {
    coordinator.cancelTask(String(request.params.id));

    response.json({ cancelled: true });
  });

  app.post("/tasks/:id/turn/stop", (request, response) => {
    coordinator.stopTurn(String(request.params.id));
    response.json({ stopped: true });
  });

  const handleError: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    const message = error instanceof Error ? error.message : String(error);
    const status =
      (error as { status?: number })?.status === 413 || message === "Request body too large"
        ? 413
        : 400;

    response.status(status).json({ error: message });
  };

  app.use(handleError);

  const server = createServer(app);
  return {
    server,
    close: async () => {
      try {
        await new Promise<void>((resolve, reject) =>
          server.close((error) =>
            error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
              ? reject(error)
              : resolve(),
          ),
        );
      } finally {
        await Promise.all(extensions.map((extension) => extension.close()));
      }
    },
  };
}
