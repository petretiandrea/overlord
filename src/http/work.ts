import { randomUUID } from "node:crypto";
import express from "express";
import type { EnvironmentService, WorkReconciler } from "@overlord/core/application";
import {
  EnvironmentError,
  type CheckoutDiff,
  type PlanView,
  type Work,
} from "@overlord/core/domain";
import { pageRequest, sendPage, workStatuses } from "./pagination.js";
import type { WorkCommands } from "../work/commands.js";
import type { UnifiedWorkService } from "../work/service.js";
import { qualityView, usageReport, workDetail, workListItem } from "../work/views.js";

/** The Work routes: they translate HTTP to the Work module and back, nothing else. */
export function unifiedWorkHttp(
  service: UnifiedWorkService,
  resources: EnvironmentService,
  planView: (work: Work) => PlanView,
  reconciler?: WorkReconciler,
) {
  const router = express.Router();
  // Reprocessing a request that still has no rule records it again, so the same ticket can appear many times:
  // the list shows the newest record of each resource.
  router.get("/routing/unassigned", (request, response) => {
    const page = service.stores.inbox.pageUnassignedEvents(pageRequest(request.query));
    sendPage(response, page, page.items);
  });
  router.post("/routing/events/:id/retry", async (request, response) => {
    const record = service.stores.inbox.getEvent(String(request.params.id));
    if (!record || record.status !== "unroutable")
      throw new EnvironmentError("not_found", "Request not found among entries without a rule");
    const existing = service.stores.works.findWork(
      record.event.integrationId,
      record.event.resource,
    );
    if (existing) {
      response.json({ workId: existing.id });
      return;
    }
    const result = await service.ingest(
      {
        ...record.event,
        id: randomUUID(),
        providerEventId: "admin-retry:" + randomUUID(),
        receivedAt: new Date().toISOString(),
      },
      JSON.stringify(record.event),
    );
    if (result.record.status !== "routed")
      throw new EnvironmentError("conflict", result.record.reason);
    response.status(202).json(result);
  });
  router.get("/work", (request, response) => {
    const page = service.stores.works.pageWorks(
      pageRequest(request.query),
      workStatuses(request.query),
    );
    sendPage(
      response,
      page,
      page.items.map((work) => workListItem(service.stores, work)),
    );
  });
  router.post("/work", async (request, response) =>
    response.status(202).json(await service.create(request.body)),
  );
  // The totals cover every Work; the per-Work breakdown is paginated.
  router.get("/usage", (request, response) => {
    const page = service.stores.works.pageWorks(pageRequest(request.query));
    sendPage(response, page, usageReport(service.stores, page.items));
  });
  router.get("/usage/quality", (_request, response) => {
    response.json(qualityView(service.stores, planView));
  });
  const detail = (work: Work) => workDetail(service.stores, resources, planView, work);
  router.get("/work/:id", (request, response) => {
    const work = service.stores.works.getWork(String(request.params.id));
    if (!work) {
      response.status(404).json({ error: "Work not found" });
      return;
    }
    response.json(detail(work));
  });
  // The timed steps, apart from the detail: they are many and only read when the trace is open.
  router.get("/work/:id/trace", (request, response) => {
    const id = String(request.params.id);
    if (!service.stores.works.getWork(id))
      throw new EnvironmentError("not_found", "Work not found");
    response.json({ spans: service.stores.traces.listSpans(id) });
  });
  // Server-sent events: pushes the full detail whenever it changes (activity, plan, status).
  router.get("/work/:id/events", (request, response) => {
    const id = String(request.params.id);
    if (!service.stores.works.getWork(id)) {
      response.status(404).json({ error: "Work not found" });
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    let last = "";
    const send = () => {
      const work = service.stores.works.getWork(id);
      if (!work) return;
      const body = JSON.stringify(detail(work));
      if (body === last) return;
      last = body;
      response.write("data: " + body + "\n\n");
    };
    send();
    const timer = setInterval(send, 1000);
    const heartbeat = setInterval(() => response.write(": ping\n\n"), 15000);
    request.on("close", () => {
      clearInterval(timer);
      clearInterval(heartbeat);
    });
  });
  // Read-only diff of the live workspace; only possible while an execution holds the environment.
  router.get("/work/:id/diff", async (request, response) => {
    const id = String(request.params.id);
    if (!service.stores.works.getWork(id))
      throw new EnvironmentError("not_found", "Work not found");
    const running = service.stores.executions
      .listExecutions(id)
      .find((execution) => execution.status === "running");
    const checkouts = (resources.workspace(id)?.repositories ?? []).filter(
      (checkout) => checkout.status === "ready",
    );
    if (!running || !checkouts.length)
      throw new EnvironmentError(
        "conflict",
        "Changes are readable only while the agent works in a repository",
      );
    const signal = AbortSignal.timeout(20000);
    const diffs: CheckoutDiff[] = [];
    for (const checkout of checkouts) {
      const result = await resources.execute(
        id,
        running.id,
        {
          executable: "sh",
          args: [
            "-c",
            "git status --short && git diff --no-color --stat HEAD && git diff --no-color HEAD",
          ],
          cwd: checkout.directory,
          environment: {},
        },
        signal,
      );
      diffs.push({
        checkoutId: checkout.id,
        repository: checkout.fullName,
        branch: checkout.branch,
        diff: result.output.slice(0, 200000),
        truncated: result.output.length > 200000,
      });
    }
    response.json({ diffs });
  });
  router.post("/work/:id/reconcile", async (request, response) => {
    if (!reconciler) {
      response.status(503).json({ error: "Reconciliation not available" });
      return;
    }
    response.json(
      await reconciler.reconcile(String(request.params.id), AbortSignal.timeout(30000)),
    );
  });
  router.get("/workspaces", (request, response) => {
    const page = resources.pageWorkspaceInventory(pageRequest(request.query));
    sendPage(response, page, page.items);
  });
  return router;
}

/** The owner's commands on a Work over HTTP; what each one does is in `WorkCommands`. */
export function workCommandsHttp(commands: WorkCommands) {
  const router = express.Router();
  for (const command of ["cancel", "close", "retry"] as const)
    router.post(`/orchestration/works/:id/${command}`, async (request, response) => {
      await commands[command](String(request.params.id));
      response.status(202).json({ accepted: true });
    });
  router.post("/orchestration/works/:id/migrate", async (request, response) => {
    if (typeof request.body?.profileId !== "string") {
      response.status(422).json({ error: "profileId required" });
      return;
    }
    await commands.migrate(String(request.params.id), request.body.profileId);
    response.json({ migrated: true });
  });
  router.post("/work/:id/turns", async (request, response) => {
    await commands.followUp(
      String(request.params.id),
      request.body?.prompt,
      request.body?.idempotencyKey,
    );
    response.status(202).json({ queued: true });
  });
  return router;
}
