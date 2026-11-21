import express from "express";
import { type EnvironmentService, type ExecutionScheduler } from "@overlord/core/application";
import { EnvironmentError } from "@overlord/core/domain";
import { SqliteIngestionRepository } from "@overlord/core/adapters/sqlite-ingestion";
import { orchestrationConfigSchema } from "./orchestration-config.js";
import type { BindingConfigurationStore } from "./orchestration-config-store.js";
import { ZodError } from "zod";

/** Authenticated V2 operations; scheduling, remote compute and retention remain opt-in. */
export function createOrchestrationIntegration(
  databasePath: string,
  input: unknown,
  resources?: EnvironmentService,
  scheduler?: ExecutionScheduler,
  persistence?: SqliteIngestionRepository,
  configurationStore?: BindingConfigurationStore,
  agentCatalog?: {
    assertCanDelete(id: string): void;
    usage(id: string): { bindings: number; works: number };
  },
) {
  let settings = orchestrationConfigSchema.parse(input);
  const repository = persistence ?? new SqliteIngestionRepository(databasePath);
  const protectedRouter = express.Router();
  const refreshConfiguration = async () => {
    if (configurationStore) {
      settings = await configurationStore.load();
    }
  };
  protectedRouter.get("/orchestration/configuration", async (_request, response) => {
    await refreshConfiguration();
    response.json({ configuration: settings, editable: Boolean(configurationStore) });
  });
  for (const method of ["put", "delete"] as const) {
    protectedRouter[method]("/orchestration/bindings/:id", async (request, response) => {
      if (!configurationStore) {
        response.status(503).json({ error: "Binding configuration is read-only" });
        return;
      }
      if (
        !Number.isSafeInteger(request.body?.expectedRevision) ||
        request.body.expectedRevision < 1
      ) {
        response.status(400).json({ error: "expectedRevision required" });
        return;
      }
      settings = await configurationStore.update(
        String(request.params.id),
        method === "delete" ? null : request.body.binding,
        request.body.expectedRevision,
      );
      response.json({ configuration: settings, editable: true });
    });
  }

  protectedRouter.get("/orchestration/status", (_request, response) => {
    response.json({
      phase: 4,
      executionEnabled: Boolean(scheduler),
      environmentManagementEnabled: Boolean(resources),
      ...(scheduler ? { scheduler: scheduler.status() } : {}),
    });
  });
  protectedRouter.get("/orchestration/works", (_request, response) =>
    response.json(repository.listWorks()),
  );
  protectedRouter.get("/orchestration/events", (_request, response) =>
    response.json(repository.listEvents()),
  );
  protectedRouter.get("/orchestration/works/:id", (request, response) => {
    const work = repository.getWork(String(request.params.id));
    if (!work) {
      response.status(404).json({ error: "Work not found" });
      return;
    }
    response.json({
      work,
      inputs: repository.listInputs(work.id),
      session: repository.getSession(work.id),
      ...(scheduler
        ? {
            executions: scheduler.executions(work.id),
            outbox: scheduler.outbox(work.id),
            migrations: scheduler.migrations(work.id),
          }
        : {}),
      ...(resources
        ? {
            workspace: resources.workspace(work.id),
            environments: resources.list(work.id),
            environmentAudit: resources.auditLog(work.id),
          }
        : {}),
    });
  });

  protectedRouter.get("/orchestration/environments", (_request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    response.json(resources.list());
  });
  protectedRouter.get("/orchestration/scopes", (_request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    response.json(resources.scopes());
  });
  protectedRouter.get("/orchestration/workspaces", (_request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    response.json(resources.workspaceInventory());
  });
  protectedRouter.post("/orchestration/environments/:id/terminate", async (request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    await resources.terminateEnvironment(
      String(request.params.id),
      AbortSignal.timeout(120_000),
      request.body?.force === true,
    );
    response.json({ terminated: true });
  });
  protectedRouter.post("/orchestration/scopes/release", (request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    const { key, principalId, tenantId } = request.body ?? {};
    if (![key, principalId, tenantId].every((value) => typeof value === "string" && value.trim())) {
      response.status(400).json({ error: "Scope key, principalId and tenantId required" });
      return;
    }
    resources.releaseScope({ key, principalId, tenantId });
    response.json({ released: true });
  });
  protectedRouter.post("/orchestration/works/:id/archive", async (request, response) => {
    if (!resources || !settings.workspaceRetention.enabled) {
      response.status(503).json({ error: "Workspace retention disabled" });
      return;
    }
    response.json(
      await resources.archiveWorkspace(
        String(request.params.id),
        AbortSignal.timeout(120_000),
        true,
      ),
    );
  });
  protectedRouter.post("/orchestration/works/:id/allocations", async (request, response, next) => {
    if (scheduler) {
      response.status(409).json({ error: "Scheduler owns execution allocations" });
      return;
    }
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    const executionId = request.body?.executionId as unknown;
    if (typeof executionId !== "string" || !executionId.trim() || executionId.length > 128) {
      response.status(400).json({ error: "executionId required (max 128 characters)" });
      return;
    }
    try {
      response.json(
        await resources.allocate(
          String(request.params.id),
          executionId,
          AbortSignal.timeout(120_000),
        ),
      );
    } catch (error) {
      if (error instanceof EnvironmentError)
        response
          .status(
            error.code === "not_found"
              ? 404
              : error.code === "conflict"
                ? 409
                : error.code === "infrastructure"
                  ? 503
                  : 422,
          )
          .json({ error: error.message, code: error.code });
      else next(error);
    }
  });
  protectedRouter.post(
    "/orchestration/allocations/:executionId/release",
    async (request, response, next) => {
      if (scheduler) {
        response.status(409).json({ error: "Scheduler owns execution allocations" });
        return;
      }
      if (!resources) {
        response.status(503).json({ error: "Environment management disabled" });
        return;
      }
      try {
        await resources.release(String(request.params.executionId), AbortSignal.timeout(120_000));
        response.json({ released: true });
      } catch (error) {
        if (error instanceof EnvironmentError)
          response
            .status(error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 503)
            .json({ error: error.message, code: error.code });
        else next(error);
      }
    },
  );
  protectedRouter.post("/orchestration/reconcile", async (_request, response, next) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    try {
      response.json(await resources.reconcile(AbortSignal.timeout(120_000)));
    } catch (error) {
      next(error);
    }
  });
  let timer: NodeJS.Timeout | undefined;
  let schedulerTimer: NodeJS.Timeout | undefined;
  protectedRouter.get("/orchestration/executions", (_request, response) => {
    if (!scheduler) {
      response.status(503).json({ error: "Execution disabled" });
      return;
    }
    response.json(scheduler.executions());
  });
  protectedRouter.post("/orchestration/works/:id/migrate", async (request, response, next) => {
    if (!scheduler) {
      response.status(503).json({ error: "Execution disabled" });
      return;
    }
    if (typeof request.body?.bindingId !== "string") {
      response.status(400).json({ error: "bindingId required" });
      return;
    }
    try {
      await refreshConfiguration();
      scheduler.migrateWork(String(request.params.id), request.body.bindingId, settings);
      response.json({ migrated: true });
    } catch (error) {
      next(error);
    }
  });
  protectedRouter.get("/orchestration/outbox", (_request, response) => {
    if (!scheduler) {
      response.status(503).json({ error: "Execution disabled" });
      return;
    }
    response.json(scheduler.outbox());
  });
  for (const command of ["cancel", "close", "retry"] as const)
    protectedRouter.post(`/orchestration/works/:id/${command}`, async (request, response, next) => {
      if (!scheduler) {
        response.status(503).json({ error: "Execution disabled" });
        return;
      }
      try {
        const id = String(request.params.id);
        if (command === "cancel") scheduler.cancelWork(id);
        else if (command === "close") scheduler.closeWork(id);
        else {
          // A retry after the environment was fixed must not replay the stale copy the Work kept:
          // re-snapshot from the Work's own binding (migration reopens the Work), else plain retry.
          const work = repository.getWork(id);
          if (work && work.status !== "waiting") {
            await refreshConfiguration();
            const current = settings.environments.find(
              (entry) => entry.id === work.route.environment.id,
            );
            if (current && current.version !== work.route.environment.version)
              try {
                scheduler.migrateWork(id, work.route.bindingId, settings);
                response.status(202).json({ accepted: true });
                return;
              } catch {
                // No matching binding (e.g. a manual request): fall through to a plain retry.
              }
          }
          scheduler.retryWork(id);
        }
        response.status(202).json({ accepted: true });
      } catch (error) {
        next(error);
      }
    });
  protectedRouter.post("/orchestration/outbox/:id/retry", (request, response, next) => {
    if (!scheduler) {
      response.status(503).json({ error: "Execution disabled" });
      return;
    }
    try {
      scheduler.retryAction(String(request.params.id));
      response.status(202).json({ accepted: true });
    } catch (error) {
      next(error);
    }
  });
  const errors: express.ErrorRequestHandler = (error: unknown, _request, response, next) => {
    if (error instanceof EnvironmentError)
      response
        .status(
          error.code === "not_found"
            ? 404
            : error.code === "conflict"
              ? 409
              : error.code === "infrastructure"
                ? 503
                : 422,
        )
        .json({ error: error.message, code: error.code });
    else if (error instanceof ZodError)
      response
        .status(422)
        .json({ error: "Invalid orchestration configuration", issues: error.issues });
    else next(error);
  };
  protectedRouter.use(errors);
  return {
    beforeDeleteAgent: (id: string) => agentCatalog?.assertCanDelete(id),
    agentUsage: (id: string) => agentCatalog?.usage(id) ?? { bindings: 0, works: 0 },
    protectedRouter,
    start: async () => {
      if (!resources || timer) return;
      const initial = await resources.reconcile(AbortSignal.timeout(120_000));
      if (settings.workspaceRetention.enabled)
        await resources.retainClosedWorkspaces(AbortSignal.timeout(120_000));
      if (initial.errors.length)
        console.error("V2 environment reconciliation requires retry", initial.errors.length);
      let reconciling = false;
      timer = setInterval(() => {
        if (reconciling) return;
        reconciling = true;
        void resources
          .reconcile(AbortSignal.timeout(120_000))
          .then(async (report) => {
            if (report.errors.length)
              console.error("V2 environment reconciliation requires retry", report.errors.length);
            if (settings.workspaceRetention.enabled)
              await resources.retainClosedWorkspaces(AbortSignal.timeout(120_000));
          })
          .catch(() => console.error("V2 environment reconciliation failed"))
          .finally(() => {
            reconciling = false;
          });
      }, 60_000);
      timer.unref();
      if (scheduler) {
        await scheduler.tick();
        schedulerTimer = setInterval(() => {
          void scheduler.tick();
        }, 500);
        schedulerTimer.unref();
      }
    },
    close: async () => {
      if (timer) clearInterval(timer);
      if (schedulerTimer) clearInterval(schedulerTimer);
      await scheduler?.close();
      await resources?.close();
      if (!persistence) repository.close();
    },
  };
}
