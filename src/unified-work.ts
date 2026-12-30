import { pageRequest, sendPage, workStatuses } from "./pagination.js";
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import { z } from "zod";
import {
  IngestEvent,
  stopWork,
  type EnvironmentService,
  type ExecutionRepository,
  type InboxRepository,
  type IngestionStores,
  type OutboxRepository,
  TraceRepository,
  type SessionRepository,
  type StopWorkStores,
  type WorkRepository,
  type ExecutionScheduler,
  type WorkReconciler,
} from "@overlord/core/application";
import {
  defaultPolicySet,
  diagnoseRecovery,
  sumUsage,
  EnvironmentError,
  repositoryName,
  integrationMatches,
  isOpenWork,
  type IntakeRule,
  type Profile,
  type TriggerEvent,
  type Work,
  type PolicySet,
} from "@overlord/core/domain";
import { BackendCatalog, providerOf } from "./backend-catalog.js";
import { withChannelIntegration } from "./channel-events.js";
import type { ConfigurationStore } from "./orchestration-config-store.js";
import {
  repositoriesIn,
  withToolchains,
  withToolchainVariant,
  type DetectedToolchain,
} from "./toolchain.js";

const createWorkRequest = z.strictObject({
  prompt: z.string().trim().min(1).max(100000),
  agentId: z.string().min(1),
  environmentId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  idempotencyKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .optional(),
  repositoryHints: z.array(z.string().trim().min(1).max(512)).max(20).optional(),
});

type LoadedConfig = Awaited<ReturnType<ConfigurationStore["load"]>>;

/** Which toolchains the given GitHub repositories (`owner/name`) ask for; never throws. */
export type ToolchainDetector = (repositories: string[]) => Promise<DetectedToolchain[]>;

/** Intake, manual Works and the console's read side. */
export type UnifiedWorkStores = IngestionStores &
  StopWorkStores & {
    works: Pick<WorkRepository, "getWork" | "pageWorks" | "listInputs">;
    sessions: Pick<SessionRepository, "getExecutionSession">;
    inbox: Pick<InboxRepository, "savePayload" | "getEvent" | "pageUnassignedEvents">;
    executions: Pick<ExecutionRepository, "listExecutions" | "usageByAgent">;
    outbox: Pick<OutboxRepository, "listOutbox">;
    traces: Pick<TraceRepository, "listSpans">;
  };

export class UnifiedWorkService {
  private readonly scheduler?: ExecutionScheduler;
  private readonly detectToolchains?: ToolchainDetector;
  private readonly backends: BackendCatalog;
  constructor(
    readonly stores: UnifiedWorkStores,
    readonly configuration: ConfigurationStore,
    options: {
      scheduler?: ExecutionScheduler;
      detectToolchains?: ToolchainDetector;
      backends?: BackendCatalog;
    } = {},
  ) {
    this.scheduler = options.scheduler;
    this.detectToolchains = options.detectToolchains;
    this.backends = options.backends ?? new BackendCatalog();
  }
  /**
   * The configuration with each Docker environment extended by the toolchains the request's
   * repositories ask for. The Work snapshots the result, so its image is the one it needs.
   */
  private async withToolchains(
    config: LoadedConfig,
    text: string[],
    hints: string[],
  ): Promise<LoadedConfig> {
    if (!this.detectToolchains || config.execution.detectToolchains === false) return config;
    const repositories = repositoriesIn(text, hints);
    if (!repositories.length) return config;
    const detected = await Promise.race([
      this.detectToolchains(repositories).catch(() => []),
      new Promise<DetectedToolchain[]>((resolve) => setTimeout(() => resolve([]), 10_000)),
    ]);
    if (!detected.length) return config;
    return {
      ...config,
      environments: config.environments.map((environment) =>
        this.backends.requiresBlueprint(environment.backend) && environment.blueprint
          ? {
              ...environment,
              blueprint: this.backends.get(environment.backend)?.toolchainVariants
                ? withToolchainVariant(
                    environment.blueprint,
                    detected,
                    this.backends.get(environment.backend)!.toolchainVariants!.agentImage,
                  )
                : withToolchains(environment.blueprint, detected),
            }
          : environment,
      ),
    };
  }
  /** `alongside` runs in the event's transaction, only when it is new and routed. */
  async ingest(event: TriggerEvent, raw: string, alongside?: () => void) {
    let settings = withChannelIntegration(await this.configuration.load(), event.integrationId);
    // Only a new Work picks its image; an existing one keeps the environment it was created with.
    if (!this.stores.works.findWork(event.integrationId, event.resource))
      settings = await this.withToolchains(
        settings,
        [event.input, event.resource.title ?? ""],
        [
          ...(event.repositoryHints ?? []),
          ...settings.intakeRules
            .filter((rule) => integrationMatches(rule.integrationId, event.integrationId))
            .flatMap((rule) => rule.repositoryHints ?? []),
        ],
      );
    return this.stores.uow.transaction(() => {
      this.stores.inbox.savePayload(event.payloadRef, raw);
      const result = new IngestEvent(this.stores, settings, randomUUID, {
        workControl: {
          cancelWork: (id) =>
            this.scheduler ? this.scheduler.cancelWork(id) : stopWork(this.stores, id, "canceled"),
          reopenWork: this.scheduler ? (id) => this.scheduler!.retryWork(id) : undefined,
          requestClose: (id) =>
            this.scheduler
              ? this.scheduler.requestClose(id)
              : stopWork(this.stores, id, "completed"),
        },
      }).execute(event);
      if (!result.duplicate && result.record.status === "routed") alongside?.();
      return result;
    });
  }
  /**
   * A pull request signal (ADR 0021): an event on the Work's own resource, taken by intake like any other. It
   * reopens the Work and adds no input; what has to be done is in the plan, written by `alongside`.
   */
  async signal(
    id: string,
    signal: { delivery: string; text: string; context: Record<string, string> },
    alongside: () => void,
  ) {
    const work = this.stores.works.getWork(id);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    const event = this.event(
      work.integrationId,
      work.resource.provider,
      work.resource.type,
      work.resource.id,
      "input.received",
      signal.text,
      signal.delivery,
    );
    event.intent = "signal";
    event.context = signal.context;
    return this.ingest(event, signal.text, alongside);
  }
  async create(request: unknown) {
    const parsed = createWorkRequest.safeParse(request);
    if (!parsed.success)
      throw new EnvironmentError(
        "policy_denied",
        "Invalid Work request: " +
          parsed.error.issues.map((issue) => issue.path.join(".") + " " + issue.message).join("; "),
      );
    const input = parsed.data;
    const config = await this.configuration.load();
    if (!config.integrations.some((entry) => entry.id === "manual" && entry.provider === "manual"))
      throw new EnvironmentError("policy_denied", "Manual entry not configured");
    const environment = config.environments.find((entry) => entry.id === input.environmentId);
    const workspace = config.workspaces.find((entry) =>
      input.workspaceId
        ? entry.id === input.workspaceId
        : environment !== undefined &&
          providerOf(entry) === this.backends.workspaceProviderOf(environment.backend),
    );
    const agent = config.agents.find((entry) => entry.id === input.agentId);
    if (!workspace || !environment || !agent)
      throw new EnvironmentError(
        "policy_denied",
        "Select a configured agent, workspace and environment",
      );
    if (providerOf(workspace) !== this.backends.workspaceProviderOf(environment.backend))
      throw new EnvironmentError("policy_denied", "Workspace and backend do not match");
    const preset = input.profileId
      ? config.profiles.find((entry) => entry.id === input.profileId)
      : undefined;
    if (input.profileId && !preset)
      throw new EnvironmentError("not_found", "Profile not available");
    const policies: PolicySet = {
      ...structuredClone(defaultPolicySet),
      ...structuredClone(preset?.runtime ?? {}),
      postExecution: { comment: false },
    };
    if (
      input.repositoryHints &&
      (!Array.isArray(input.repositoryHints) ||
        input.repositoryHints.length > 20 ||
        input.repositoryHints.some(
          (hint) => typeof hint !== "string" || !hint.trim() || hint.length > 512,
        ))
    )
      throw new EnvironmentError("policy_denied", "Invalid reference repositories");
    // The owner chose the environment: a repository that requires another one is refused, not switched silently.
    for (const hint of input.repositoryHints ?? []) {
      const required = preset?.repositories?.[repositoryName(hint)]?.environment;
      if (required && required !== environment.id)
        throw new EnvironmentError(
          "policy_denied",
          `Repository ${repositoryName(hint)} requires the ${required} environment in this Profile`,
        );
    }
    const resourceId = input.idempotencyKey ?? randomUUID();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(resourceId))
      throw new EnvironmentError("policy_denied", "Invalid idempotency key");
    // A manual start has no Intake rule: it picks a Profile directly (ADR 0017) or runs under a plain one, with
    // the agent and environment the owner chose and the policies resolved above.
    const profile: Profile = {
      ...(preset ?? {
        id: "manual",
        version: 1,
        name: "Manual",
        autonomy: {},
        allowedAgents: [],
      }),
      coordinator: agent.id,
      defaultEnvironment: environment.id,
      runtime: policies,
    };
    const rule: IntakeRule = {
      id: `manual:${resourceId}`,
      version: 1,
      enabled: true,
      integrationId: "manual",
      match: {},
      priority: 0,
      profileId: profile.id,
      repositoryHints: input.repositoryHints ?? [],
    };
    const event = this.event(
      "manual",
      "manual",
      "request",
      resourceId,
      "work.requested",
      input.prompt.trim(),
      resourceId,
    );
    event.resource.title = input.prompt.split("\n")[0].slice(0, 140);
    const routed = await this.withToolchains(config, [input.prompt], input.repositoryHints ?? []);
    const result = this.stores.uow.transaction(() => {
      const existing = this.stores.works.findWork("manual", event.resource);
      if (existing) {
        const first = this.stores.works.listInputs(existing.id)[0];
        if (
          first?.input !== input.prompt.trim() ||
          existing.route.agent.id !== agent.id ||
          existing.route.workspace.id !== workspace.id ||
          existing.route.environment.id !== environment.id ||
          JSON.stringify(existing.route.repositoryHints ?? []) !==
            JSON.stringify(input.repositoryHints ?? []) ||
          JSON.stringify(existing.route.policies.postExecution) !==
            JSON.stringify(policies.postExecution)
        )
          throw new EnvironmentError(
            "conflict",
            "Idempotency key already used with a different request",
          );
      }
      this.stores.inbox.savePayload(event.payloadRef, input.prompt);
      return new IngestEvent(
        this.stores,
        { ...routed, workspaces: [workspace], profiles: [profile], intakeRules: [rule] },
        randomUUID,
      ).execute(event);
    });
    if (!result.record.workId || result.record.status !== "routed")
      throw new EnvironmentError("policy_denied", result.record.reason);
    return this.stores.works.getWork(result.record.workId)!;
  }
  /** Reopens a parked or closed Work without asking its agent for a turn. */
  reopen(id: string) {
    const work = this.stores.works.getWork(id);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    if (!isOpenWork(work)) this.scheduler?.retryWork(id);
  }
  async followUp(id: string, prompt: string, key: string = randomUUID()) {
    const work = this.stores.works.getWork(id);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    if (!prompt?.trim() || prompt.length > 100000)
      throw new EnvironmentError("policy_denied", "Request required, at most 100000 characters");
    const event = this.event(
      work.integrationId,
      work.resource.provider,
      work.resource.type,
      work.resource.id,
      "input.received",
      prompt.trim(),
      key,
    );
    event.intent = "reopen";
    const result = await this.ingest(event, prompt);
    if (result.record.status !== "routed")
      throw new EnvironmentError("conflict", result.record.reason);
    return result;
  }
  cancelResource(integrationId: string, issueId: string) {
    const work = this.stores.works.findWork(integrationId, {
      provider: "linear",
      type: "issue",
      id: issueId,
    });
    if (work) stopWork(this.stores, work.id, "canceled");
  }
  private event(
    integrationId: string,
    provider: string,
    type: string,
    resourceId: string,
    eventType: string,
    input: string,
    delivery: string,
  ): TriggerEvent {
    const now = new Date().toISOString();
    return {
      schemaVersion: 1,
      id: randomUUID(),
      integrationId,
      provider,
      providerEventId: delivery,
      eventType,
      resource: { provider, type, id: resourceId },
      actor: { id: "administrator" },
      occurredAt: now,
      receivedAt: now,
      payloadRef: `sha256:${createHash("sha256").update(input).digest("hex")}`,
      context: { trigger: "manual" },
      input,
    };
  }
}

export function unifiedWorkHttp(
  service: UnifiedWorkService,
  resources: EnvironmentService,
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
      page.items.map((work) => {
        const inputs = service.stores.works.listInputs(work.id);
        const consumed = service.stores.sessions.getExecutionSession(work.id).consumedThrough;
        return {
          ...work,
          title:
            work.resource.title ??
            work.resource.display ??
            inputs[0]?.input.split("\n")[0].slice(0, 140) ??
            work.resource.id,
          executions: service.stores.executions.listExecutions(work.id).length,
          pendingInputs: inputs.filter((input) => input.sequence > consumed).length,
        };
      }),
    );
  });
  router.post("/work", async (request, response) =>
    response.status(202).json(await service.create(request.body)),
  );
  // The totals cover every Work; the per-Work breakdown is paginated.
  router.get("/usage", (request, response) => {
    const page = service.stores.works.pageWorks(pageRequest(request.query));
    const agents = service.stores.executions.usageByAgent();
    sendPage(response, page, {
      total: agents.reduce(
        (sum, agent) => ({
          executions: sum.executions + agent.executions,
          inputTokens: sum.inputTokens + agent.inputTokens,
          outputTokens: sum.outputTokens + agent.outputTokens,
          costUsd: sum.costUsd + agent.costUsd,
          durationMs: sum.durationMs + agent.durationMs,
        }),
        sumUsage([]),
      ),
      agents,
      works: page.items.map((work) => ({
        id: work.id,
        title: work.resource.title ?? work.resource.display ?? work.resource.id,
        status: work.status,
        agent: work.route.agent.id,
        ...sumUsage(service.stores.executions.listExecutions(work.id)),
      })),
    });
  });
  const detail = (work: Work) => ({
    work,
    inputs: service.stores.works.listInputs(work.id),
    session: service.stores.sessions.getExecutionSession(work.id),
    executions: service.stores.executions.listExecutions(work.id),
    outbox: service.stores.outbox.listOutbox(work.id),
    workspace: resources.workspace(work.id),
    environments: resources.list(work.id),
    recovery: diagnoseRecovery({
      work,
      executions: service.stores.executions.listExecutions(work.id),
      outbox: service.stores.outbox.listOutbox(work.id),
      workspace: resources.workspace(work.id),
    }),
  });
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
    const diffs = [];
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
  router.post("/work/:id/turns", async (request, response) => {
    await service.followUp(
      String(request.params.id),
      request.body?.prompt,
      request.body?.idempotencyKey,
    );
    response.status(202).json({ queued: true });
  });
  router.get("/workspaces", (request, response) => {
    const page = resources.pageWorkspaceInventory(pageRequest(request.query));
    sendPage(response, page, page.items);
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof EnvironmentError)
      response
        .status(error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 422)
        .json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
