import { pageRequest, sendPage, workStatuses } from "./pagination.js";
import express from "express";
import {
  type EnvironmentService,
  type ExecutionScheduler,
  type InboxRepository,
  type SessionRepository,
  type WorkRepository,
} from "@overlord/core/application";
import { EnvironmentError } from "@overlord/core/domain";
import { orchestrationConfigSchema } from "./orchestration-config.js";
import { withChannelIntegration } from "./channel-events.js";
import type { ConfigurationStore } from "./orchestration-config-store.js";
import { ZodError } from "zod";

/** Authenticated V2 operations; scheduling, remote compute and retention remain opt-in. */
/** One line per failing environment, so the cause is in the controller log and not only a count. */
function logReconciliationErrors(errors: { instanceId: string; reason: string; cause?: string }[]) {
  if (!errors.length) return;
  console.error("V2 environment reconciliation requires retry", errors.length);
  for (const error of errors.slice(0, 10))
    console.error(`  environment ${error.instanceId}: ${error.cause ?? error.reason}`);
}

export interface OrchestrationStores {
  works: Pick<WorkRepository, "getWork" | "pageWorks" | "listInputs">;
  sessions: Pick<SessionRepository, "getSession">;
  inbox: Pick<InboxRepository, "pageEvents">;
}

export function createOrchestrationIntegration(
  stores: OrchestrationStores,
  input: unknown,
  resources?: EnvironmentService,
  scheduler?: ExecutionScheduler,
  configurationStore?: ConfigurationStore,
  agentCatalog?: {
    assertCanDelete(id: string): void;
    usage(id: string): { profiles: number; works: number };
  },
) {
  let settings = orchestrationConfigSchema.parse(input);
  const retentionEnabled = () =>
    (configurationStore?.retention?.() ?? settings.workspaceRetention).enabled;
  const protectedRouter = express.Router();
  const executionEnabled = () => Boolean(scheduler) && scheduler!.config.enabled !== false;
  // Switched off, execution still owns the allocations of what it has not finished.
  const schedulerOwnsAllocations = () =>
    Boolean(scheduler) && (executionEnabled() || scheduler!.activeJobs() > 0);
  const refreshConfiguration = async () => {
    if (configurationStore) {
      settings = await configurationStore.load();
    }
  };
  /** The settings a Work's migration needs: a channel's integration is built in, not saved. */
  const configurationFor = (workId: string) =>
    withChannelIntegration(settings, stores.works.getWork(workId)?.integrationId ?? "");
  protectedRouter.get("/orchestration/configuration", async (_request, response) => {
    await refreshConfiguration();
    response.json({ configuration: settings, editable: Boolean(configurationStore) });
  });
  protectedRouter.get("/orchestration/status", (_request, response) => {
    response.json({
      phase: 4,
      executionEnabled: executionEnabled(),
      environmentManagementEnabled: Boolean(resources),
      ...(scheduler ? { scheduler: scheduler.status() } : {}),
    });
  });
  protectedRouter.get("/orchestration/works", (request, response) => {
    const page = stores.works.pageWorks(pageRequest(request.query), workStatuses(request.query));
    sendPage(response, page, page.items);
  });
  protectedRouter.get("/orchestration/events", (request, response) => {
    const page = stores.inbox.pageEvents(pageRequest(request.query));
    sendPage(response, page, page.items);
  });
  protectedRouter.get("/orchestration/works/:id", (request, response) => {
    const work = stores.works.getWork(String(request.params.id));
    if (!work) {
      response.status(404).json({ error: "Work not found" });
      return;
    }
    response.json({
      work,
      inputs: stores.works.listInputs(work.id),
      session: stores.sessions.getSession(work.id),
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

  protectedRouter.get("/orchestration/environments", (request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    const page = resources.pageEnvironments(pageRequest(request.query));
    sendPage(response, page, page.items);
  });
  protectedRouter.get("/orchestration/scopes", (request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    const page = resources.pageScopes(pageRequest(request.query));
    sendPage(response, page, page.items);
  });
  protectedRouter.get("/orchestration/workspaces", (request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    const page = resources.pageWorkspaceInventory(pageRequest(request.query));
    sendPage(response, page, page.items);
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
    if (!resources || !retentionEnabled()) {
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
  protectedRouter.post("/orchestration/works/:id/free-space", async (request, response) => {
    if (!resources) {
      response.status(503).json({ error: "Environment management disabled" });
      return;
    }
    await resources.freeWorkspace(String(request.params.id), AbortSignal.timeout(120_000));
    response.json({ freed: true });
  });
  protectedRouter.post("/orchestration/works/:id/allocations", async (request, response, next) => {
    if (schedulerOwnsAllocations()) {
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
      if (schedulerOwnsAllocations()) {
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
  protectedRouter.get("/orchestration/executions", (request, response) => {
    if (!scheduler) {
      response.status(503).json({ error: "Execution disabled" });
      return;
    }
    const page = scheduler.pageExecutions(pageRequest(request.query));
    sendPage(response, page, page.items);
  });
  protectedRouter.post("/orchestration/works/:id/migrate", async (request, response, next) => {
    if (!scheduler) {
      response.status(503).json({ error: "Execution disabled" });
      return;
    }
    if (typeof request.body?.profileId !== "string") {
      response.status(400).json({ error: "profileId required" });
      return;
    }
    try {
      await refreshConfiguration();
      const id = String(request.params.id);
      scheduler.migrateWork(id, request.body.profileId, configurationFor(id));
      response.json({ migrated: true });
    } catch (error) {
      next(error);
    }
  });
  protectedRouter.get("/orchestration/outbox", (request, response) => {
    if (!scheduler) {
      response.status(503).json({ error: "Execution disabled" });
      return;
    }
    const page = scheduler.pageOutbox(pageRequest(request.query));
    sendPage(response, page, page.items);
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
          // re-snapshot from the Work's own Profile (migration reopens the Work), else plain retry.
          const work = stores.works.getWork(id);
          if (work && work.status !== "waiting") {
            await refreshConfiguration();
            const current = settings.environments.find(
              (entry) => entry.id === work.route.environment.id,
            );
            if (current && current.version !== work.route.environment.version)
              try {
                scheduler.migrateWork(id, work.route.profileId, configurationFor(id));
                response.status(202).json({ accepted: true });
                return;
              } catch {
                // No matching Profile (e.g. a manual request): fall through to a plain retry.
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
    agentUsage: (id: string) => agentCatalog?.usage(id) ?? { profiles: 0, works: 0 },
    protectedRouter,
    start: async () => {
      if (!resources || timer) return;
      const initial = await resources.reconcile(AbortSignal.timeout(120_000));
      if (retentionEnabled()) await resources.retainClosedWorkspaces(AbortSignal.timeout(120_000));
      logReconciliationErrors(initial.errors);
      let reconciling = false;
      timer = setInterval(() => {
        if (reconciling) return;
        reconciling = true;
        void resources
          .reconcile(AbortSignal.timeout(120_000))
          .then(async (report) => {
            logReconciliationErrors(report.errors);
            if (retentionEnabled())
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
    },
  };
}
