import { randomBytes, randomUUID } from "node:crypto";
import {
  Coordinator,
  Store,
  decideEnvironmentRequest,
  extractRepositoryHint,
  type AgentSelection,
  type ConversationPlatform,
  type ConversationTurnResult,
  type RepositoryResolver,
} from "@overlord/core";
import {
  authorizationUrl,
  exchangeOAuthCode,
  LinearClient,
  parseAgentEvent,
  parseProjectCommentMention,
  refreshOAuthToken,
  type LinearAgentClient,
} from "./client.js";
import type { LinearProjectMapping } from "./config.js";
import { LinearStore } from "./store.js";
import { routeIssue } from "./routing.js";
import { activityForEvent, agentActivity } from "./activity.js";
import { linearInitialPrompt, linearWorkRequest } from "./work-request.js";

export interface LinearConfig {
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  models?: string[];
  efforts?: string[];
}

interface Webhook {
  deliveryId: string;
  payload: string;
}

function repositoryHint(
  issue: { description: string | null; linkedPullRequests: string[] } | null,
  prompt: string | undefined,
): string | null {
  const direct = extractRepositoryHint(issue?.description ?? "");
  if (direct) return `repo: ${direct}`;
  const parent = prompt?.match(
    /<parent-issue\b[^>]*>[\s\S]*?<description>([\s\S]*?)<\/description>[\s\S]*?<\/parent-issue>/i,
  )?.[1];
  const inherited = parent?.match(/\brepo\s*:\s*([^\s<\])]+)/i)?.[1];
  if (inherited) return `repo: ${inherited}`;
  const linked = new Set(
    (issue?.linkedPullRequests ?? [])
      .map((url) => {
        try {
          return new URL(url).pathname.split("/").slice(1, 3).join("/");
        } catch {
          return "";
        }
      })
      .filter(Boolean),
  );
  return linked.size === 1 ? `repo: ${[...linked][0]}` : null;
}

/** Owns Linear credentials, webhook inbox, and event outbox. Core remains Linear-free. */
export class LinearAdapter {
  private readonly oauthStates = new Map<string, number>();
  private readonly processing = new Set<string>();
  private readonly activeWebhooks = new Set<Promise<void>>();
  private readonly sessionTails = new Map<string, Promise<void>>();
  private readonly lastGenericActionAt = new Map<string, number>();
  private staticOrganizationId: Promise<string> | undefined;
  private delivering = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly coordinator: Coordinator,
    private readonly store: Store,
    private readonly linearStore: LinearStore,
    private mappings: LinearProjectMapping[],
    private readonly config: LinearConfig,
    private readonly request: typeof fetch = fetch,
    private readonly makeClient: (token: string) => LinearAgentClient = (token) =>
      new LinearClient(token),
    private readonly repositoryResolver?: RepositoryResolver,
    private readonly conversationPlatform?: ConversationPlatform,
  ) {
    this.unsubscribe = coordinator.onEvent(() => void this.deliverEvents());
    this.timer = setInterval(() => {
      this.processWebhooks();
      void this.deliverEvents();
    }, 1000);

    this.processWebhooks();
    void this.deliverEvents();
  }

  receiveWebhook(deliveryId: string, payload: string): boolean {
    const inserted = this.linearStore.receiveWebhook(deliveryId, payload);
    if (!inserted) return false;

    const event = parseAgentEvent(JSON.parse(payload));
    if (event?.action === "stop" && event.organizationId) {
      const boundOrganization = this.linearStore.getLinearOrganization(event.sessionId);
      if (!boundOrganization || boundOrganization === event.organizationId) {
        this.linearStore.stopLinearSession(event.sessionId);
        this.linearStore.deletePendingRoute(event.sessionId);
        const task = this.store.getTaskBySource("linear", event.sessionId);
        if (task) this.coordinator.cancelTask(task.id);
      }
    }

    this.enqueueWebhook({ deliveryId, payload });
    return true;
  }

  installationUrl(): string {
    if (!this.config.clientId || !this.config.redirectUri)
      throw new Error("Linear OAuth not configured");

    const state = randomBytes(24).toString("hex");
    this.oauthStates.set(state, Date.now());

    return authorizationUrl({
      clientId: this.config.clientId,
      redirectUri: this.config.redirectUri,
      state,
      scopes: ["read", "write", "app:assignable", "app:mentionable"],
    });
  }

  installedOrganizations(): string[] {
    return this.linearStore.installedOrganizations();
  }

  replaceMappings(mappings: LinearProjectMapping[]): void {
    this.mappings = mappings;
  }

  async catalog(): Promise<Awaited<ReturnType<LinearAgentClient["getCatalog"]>>> {
    const organizations = this.linearStore.installedOrganizations();
    if (organizations.length === 0 && this.config.accessToken)
      return (await this.client()).getCatalog();
    if (organizations.length !== 1)
      throw new Error("Exactly one Linear installation required to list teams and projects");
    return (await this.client(organizations[0])).getCatalog();
  }

  async syncAgentLabels(organizationId?: string): Promise<number> {
    const organizations = organizationId
      ? [organizationId]
      : this.linearStore.installedOrganizations();
    if (organizations.length === 0 && this.config.accessToken) {
      const client = await this.client();
      if (!client.syncAgentLabels) throw new Error("Linear client cannot sync agent labels");
      return client.syncAgentLabels(this.config.models ?? [], this.config.efforts);
    }
    let created = 0;
    for (const organizationId of organizations) {
      const client = await this.client(organizationId);
      if (!client.syncAgentLabels) throw new Error("Linear client cannot sync agent labels");
      created += await client.syncAgentLabels(this.config.models ?? [], this.config.efforts);
    }
    return created;
  }

  private selectionForLabels(labels: string[] = []): AgentSelection | null {
    const values = (kind: string) =>
      labels
        .filter((label) => label.startsWith(`overlord:${kind}/`))
        .map((label) => label.slice(`overlord:${kind}/`.length));
    const providers = values("provider");
    const models = values("model");
    const efforts = values("effort");
    if (providers.length > 1 || models.length > 1 || efforts.length > 1)
      throw new Error("Seleziona una sola label per provider, model ed effort.");
    if (providers[0] && providers[0] !== "codex")
      throw new Error(`Provider non supportato: ${providers[0]}`);
    if (models[0] && models[0] !== "default" && !this.config.models?.includes(models[0]))
      throw new Error(`Modello non configurato: ${models[0]}`);
    if (
      efforts[0] &&
      efforts[0] !== "default" &&
      !this.config.efforts?.includes(efforts[0]) &&
      !(!this.config.efforts && ["low", "medium", "high", "xhigh"].includes(efforts[0]))
    )
      throw new Error(`Effort non supportato: ${efforts[0]}`);
    if (!providers.length && !models.length && !efforts.length) return null;
    return {
      provider: "codex",
      ...(models[0] ? { model: models[0] } : {}),
      ...(efforts[0] ? { effort: efforts[0] } : {}),
    };
  }

  async completeInstallation(state: string, code: string): Promise<string> {
    const created = this.oauthStates.get(state);
    this.oauthStates.delete(state);
    if (!created || Date.now() - created > 10 * 60_000) throw new Error("Invalid OAuth state");
    if (!code || !this.config.clientId || !this.config.clientSecret || !this.config.redirectUri)
      throw new Error("Invalid OAuth callback");

    const tokens = await exchangeOAuthCode(
      {
        clientId: this.config.clientId,
        clientSecret: this.config.clientSecret,
        redirectUri: this.config.redirectUri,
        code,
      },
      this.request,
    );

    const organizationId = await this.makeClient(tokens.access_token).getOrganizationId();
    this.linearStore.saveCredential(
      organizationId,
      tokens.access_token,
      tokens.refresh_token,
      Date.now() + tokens.expires_in * 1000,
    );

    await this.syncAgentLabels(organizationId);

    return organizationId;
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe();

    await Promise.allSettled([...this.activeWebhooks]);
    while (this.delivering) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  async agentToolClient(sessionId: string): Promise<LinearClient> {
    const organizationId = this.linearStore.getLinearOrganization(sessionId);
    if (!organizationId || this.linearStore.isLinearSessionStopped(sessionId))
      throw new Error("Linear agent session unavailable");
    return new LinearClient(await this.accessToken(organizationId));
  }

  private async client(organizationId?: string): Promise<LinearAgentClient> {
    return this.makeClient(await this.accessToken(organizationId));
  }

  private async accessToken(organizationId?: string): Promise<string> {
    const credential = organizationId ? this.linearStore.getCredential(organizationId) : null;
    if (!credential) {
      if (!this.config.accessToken) throw new Error("Linear installation token missing");

      const client = this.makeClient(this.config.accessToken);
      if (organizationId) {
        this.staticOrganizationId ??= client.getOrganizationId().catch((error) => {
          this.staticOrganizationId = undefined;
          throw error;
        });
        if ((await this.staticOrganizationId) !== organizationId)
          throw new Error("Linear installation belongs to another organization");
      }

      return this.config.accessToken;
    }

    if (credential.expiresAt && credential.expiresAt < Date.now() + 60_000) {
      if (!credential.refreshToken || !this.config.clientId || !this.config.clientSecret)
        throw new Error("Linear token expired");
      const refreshed = await refreshOAuthToken(
        {
          clientId: this.config.clientId,
          clientSecret: this.config.clientSecret,
          refreshToken: credential.refreshToken,
        },
        this.request,
      );
      this.linearStore.saveCredential(
        organizationId!,
        refreshed.access_token,
        refreshed.refresh_token,
        Date.now() + refreshed.expires_in * 1000,
      );

      return refreshed.access_token;
    }

    return credential.accessToken;
  }

  private enqueueWebhook(item: Webhook): void {
    if (this.processing.has(item.deliveryId)) return;
    this.processing.add(item.deliveryId);

    const payload = JSON.parse(item.payload);
    const mention = parseProjectCommentMention(payload);
    const sessionId =
      parseAgentEvent(payload)?.sessionId ??
      (mention ? `comment:${mention.organizationId}:${mention.threadId}` : item.deliveryId);
    const previous = this.sessionTails.get(sessionId);
    const work = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.processWebhook(item))
      .finally(() => {
        this.processing.delete(item.deliveryId);
        this.activeWebhooks.delete(work);
        if (this.sessionTails.get(sessionId) === work) this.sessionTails.delete(sessionId);
      });

    this.activeWebhooks.add(work);
    this.sessionTails.set(sessionId, work);
  }

  private processWebhooks(): void {
    for (const item of this.linearStore.pendingWebhooks()) this.enqueueWebhook(item);
  }

  private async processWebhook(item: Webhook): Promise<void> {
    try {
      const payload = JSON.parse(item.payload);
      const mention = parseProjectCommentMention(payload);
      if (mention) {
        await this.processProjectCommentMention(mention);
        this.linearStore.markWebhookDone(item.deliveryId);
        return;
      }
      const event = parseAgentEvent(payload);
      if (!event) {
        this.linearStore.markWebhookDone(item.deliveryId);
        return;
      }
      if (!event.organizationId) throw new Error("Linear webhook missing organizationId");

      const boundOrganization = this.linearStore.getLinearOrganization(event.sessionId);
      if (boundOrganization && boundOrganization !== event.organizationId)
        throw new Error("Linear session belongs to another organization");

      const task = this.store.getTaskBySource("linear", event.sessionId);
      if (event.action === "stop") {
        this.linearStore.stopLinearSession(event.sessionId);
        this.linearStore.deletePendingRoute(event.sessionId);
        if (task) this.coordinator.cancelTask(task.id);
      }

      const client = await this.client(event.organizationId);
      this.linearStore.bindLinearSession(event.sessionId, event.organizationId);

      if (event.action === "created") {
        await client.createActivity(
          event.sessionId,
          "thought",
          "Request received; resolving project",
        );
        if (!task && !this.linearStore.isLinearSessionStopped(event.sessionId)) {
          const session = await client.getSession(event.sessionId);
          const issue = session.issue;
          let selection: AgentSelection | null;
          try {
            selection = this.selectionForLabels(issue?.labels);
          } catch (error) {
            await client.createActivity(event.sessionId, "error", String(error));
            this.linearStore.markWebhookDone(item.deliveryId);
            return;
          }
          const teamId = event.teamId ?? issue?.team.id;
          const projectId = event.projectId ?? issue?.project?.id;
          const issueId = event.issueId ?? issue?.id;
          const cached = issueId
            ? this.linearStore.getIssueRoute(event.organizationId, issueId)
            : null;
          const cachedProject =
            cached && this.coordinator.listProjects().some((project) => project.id === cached)
              ? cached
              : null;
          const hint = repositoryHint(issue, event.prompt);
          const resolved =
            hint || !cachedProject
              ? await this.repositoryResolver?.resolve(
                  hint ?? [issue?.description, issue?.title].filter(Boolean).join("\n"),
                )
              : undefined;
          const projects = this.coordinator.listProjects();
          let selected =
            resolved !== undefined
              ? resolved
              : (cachedProject ?? routeIssue(issue, teamId, projectId, projects, this.mappings));
          if (!selected && resolved === undefined && issue?.project?.name) {
            selected =
              (await this.repositoryResolver?.resolve(
                `repo: ${issue.project.name.trim().replace(/\s+/g, "-")}`,
              )) ?? null;
          }

          const prompt = linearInitialPrompt(event.prompt, issue);

          const previousWorkspace =
            selected && issueId
              ? this.store.getWorkspaceByAffinity(
                  selected,
                  `linear:${event.organizationId}:${issueId}`,
                )
              : null;
          const previousTask = previousWorkspace
            ? this.store.getTaskForWorkspace(previousWorkspace.id)
            : null;
          if (selected && previousWorkspace?.path && previousTask) {
            this.coordinator.submitWork(
              linearWorkRequest({
                projectId: selected,
                prompt,
                organizationId: event.organizationId,
                sessionId: event.sessionId,
                deliveryId: item.deliveryId,
                issueId: issueId ?? null,
                issue: issue ?? null,
                agentSelection: selection,
                requiredEnvironment: previousTask.requiredEnvironment === "project-execution",
              }),
            );
            this.linearStore.markWebhookDone(item.deliveryId);
            return;
          }

          if (
            this.conversationPlatform &&
            !this.linearStore.hasEnvironmentRequestIssue(issueId ?? "") &&
            (!hint || selected)
          ) {
            await this.runIssueConversation(
              client,
              event.organizationId,
              event.sessionId,
              issue,
              prompt,
              item.deliveryId,
              selection,
              selected ?? undefined,
            );
            if (selected && issueId)
              this.linearStore.saveIssueRoute(event.organizationId, issueId, selected);
            this.linearStore.markWebhookDone(item.deliveryId);
            return;
          }

          if (!selected) {
            if (
              resolved === null ||
              (issue?.project?.name &&
                !this.mappings.some((mapping) => mapping.linearProjectId === projectId))
            ) {
              this.linearStore.savePendingRoute(
                event.sessionId,
                issueId ?? null,
                prompt,
                "repository",
              );
              await client.requestRepositorySelection(
                event.sessionId,
                (await this.repositoryResolver?.candidates()) ?? [],
              );
            } else if (projects.length === 0) {
              this.linearStore.savePendingRoute(
                event.sessionId,
                issueId ?? null,
                prompt,
                "repository",
              );
              await client.requestRepositorySelection(
                event.sessionId,
                (await this.repositoryResolver?.candidates()) ?? [],
              );
            } else {
              this.linearStore.savePendingRoute(event.sessionId, issueId ?? null, prompt);
              await client.requestProjectSelection(
                event.sessionId,
                projects.map((project) => project.id),
              );
            }
            this.linearStore.markWebhookDone(item.deliveryId);
            return;
          }

          if (!this.linearStore.isLinearSessionStopped(event.sessionId)) {
            this.coordinator.submitWork(
              linearWorkRequest({
                projectId: selected,
                prompt,
                organizationId: event.organizationId,
                sessionId: event.sessionId,
                deliveryId: item.deliveryId,
                issueId: issueId ?? null,
                issue: issue ?? null,
                agentSelection: selection,
                requiredEnvironment: Boolean(
                  issueId && this.linearStore.hasEnvironmentRequestIssue(issueId),
                ),
              }),
            );
            if (issueId) this.linearStore.saveIssueRoute(event.organizationId, issueId, selected);
          }
        }
      } else {
        const pending = this.linearStore.getPendingRoute(event.sessionId);
        const conversationKey = `linear:${event.organizationId}:${event.sessionId}`;
        if (
          !task &&
          !pending &&
          event.action === "prompted" &&
          event.prompt &&
          this.conversationPlatform &&
          this.store.getConversationWorkspace(conversationKey)
        ) {
          if (!this.linearStore.isLinearSessionStopped(event.sessionId)) {
            const session = await client.getSession(event.sessionId);
            const answer = event.prompt.trim();
            const hint =
              extractRepositoryHint(event.prompt) ??
              (/^[\w.-]+\/[\w.-]+$/.test(answer) ? answer : undefined);
            const selected = hint
              ? await this.repositoryResolver?.resolve(`repo: ${hint}`)
              : this.store.getConversationWorkspace(conversationKey)?.projectId;
            if (hint && !selected) {
              await client.requestRepositorySelection(
                event.sessionId,
                (await this.repositoryResolver?.candidates()) ?? [],
              );
            } else {
              await this.runIssueConversation(
                client,
                event.organizationId,
                event.sessionId,
                session.issue,
                event.prompt,
                item.deliveryId,
                this.selectionForLabels(session.issue?.labels),
                selected ?? undefined,
              );
            }
          }
          this.linearStore.markWebhookDone(item.deliveryId);
          return;
        }
        if (event.action === "prompted" && pending && !task) {
          let selection: AgentSelection | null;
          let issue: Awaited<ReturnType<LinearClient["getSession"]>>["issue"];
          try {
            issue = (await client.getSession(event.sessionId)).issue;
            selection = this.selectionForLabels(issue?.labels);
          } catch (error) {
            await client.createActivity(event.sessionId, "error", String(error));
            this.linearStore.markWebhookDone(item.deliveryId);
            return;
          }
          if (
            pending.kind === "repository" &&
            this.conversationPlatform &&
            event.prompt &&
            !extractRepositoryHint(event.prompt) &&
            !/^[\w.-]+\/[\w.-]+$/.test(event.prompt.trim())
          ) {
            await this.runIssueConversation(
              client,
              event.organizationId,
              event.sessionId,
              issue,
              `${pending.prompt}\n\n${event.prompt}`,
              item.deliveryId,
              selection,
            );
            this.linearStore.deletePendingRoute(event.sessionId);
            this.linearStore.markWebhookDone(item.deliveryId);
            return;
          }
          const projects = this.coordinator.listProjects();
          const selected =
            pending.kind === "repository"
              ? await this.repositoryResolver?.resolve(
                  `repo: ${event.prompt?.trim().replace(/^repo\s*:\s*/i, "") ?? ""}`,
                )
              : projects.find((project) => project.id === event.prompt?.trim())?.id;
          if (!selected) {
            if (pending.kind === "repository")
              await client.requestRepositorySelection(
                event.sessionId,
                (await this.repositoryResolver?.candidates()) ?? [],
              );
            else
              await client.requestProjectSelection(
                event.sessionId,
                projects.map((project) => project.id),
              );
          } else if (!this.linearStore.isLinearSessionStopped(event.sessionId)) {
            if (
              this.conversationPlatform &&
              !this.linearStore.hasEnvironmentRequestIssue(pending.issueId ?? "")
            )
              await this.runIssueConversation(
                client,
                event.organizationId,
                event.sessionId,
                issue,
                pending.prompt,
                item.deliveryId,
                selection,
                selected,
              );
            else
              this.coordinator.submitWork(
                linearWorkRequest({
                  projectId: selected,
                  prompt: pending.prompt,
                  organizationId: event.organizationId,
                  sessionId: event.sessionId,
                  deliveryId: item.deliveryId,
                  issueId: pending.issueId,
                  issue: issue ?? null,
                  agentSelection: selection,
                  requiredEnvironment: Boolean(
                    pending.issueId && this.linearStore.hasEnvironmentRequestIssue(pending.issueId),
                  ),
                }),
              );
            if (pending.issueId)
              this.linearStore.saveIssueRoute(event.organizationId, pending.issueId, selected);
            this.linearStore.deletePendingRoute(event.sessionId);
            await client.createActivity(
              event.sessionId,
              "thought",
              `Repository selected: ${selected}`,
            );
          }
          this.linearStore.markWebhookDone(item.deliveryId);
          return;
        }
        if (pending && task) {
          this.linearStore.deletePendingRoute(event.sessionId);
          this.linearStore.markWebhookDone(item.deliveryId);
          return;
        }
        if (!task && event.action !== "stop") {
          if (this.linearStore.isLinearSessionStopped(event.sessionId)) {
            this.linearStore.markWebhookDone(item.deliveryId);
            return;
          }
          throw new Error("Overlord task not yet created for session");
        }

        if (event.action === "stop") {
          await client.createActivity(event.sessionId, "response", "Stopped");
        } else if (task && event.prompt) {
          const session = await client.getSession(event.sessionId);
          let instruction = [
            event.prompt,
            ...(session.issue?.linkedPullRequests ?? []).map((url) => `Linked PR: ${url}`),
          ].join("\n\n");
          let freshWorkspace =
            ["completed", "failed"].includes(task.status) &&
            !task.workspace &&
            this.store.getWorkspace(task.workspaceId)?.status === "planned";
          const hint = repositoryHint(session.issue, task.prompt);
          if (hint && this.repositoryResolver) {
            const selected = await this.repositoryResolver.resolve(hint);
            if (!selected) {
              await client.createActivity(
                event.sessionId,
                "error",
                `Repository unavailable: ${hint}`,
              );
              this.linearStore.markWebhookDone(item.deliveryId);
              return;
            }
            if (selected !== task.projectId) {
              const project = this.coordinator.listProjects().find((item) => item.id === selected);
              if (!project) throw new Error(`Unknown project: ${selected}`);
              this.store.retargetTask(
                task.id,
                selected,
                project.baseBranch,
                `linear:${event.organizationId}:${session.issue?.id ?? event.issueId}`,
                session.issue?.branchName ||
                  session.issue?.identifier.toLowerCase() ||
                  `overlord/${task.id}`,
              );
              if (session.issue?.id)
                this.linearStore.saveIssueRoute(event.organizationId, session.issue.id, selected);
              freshWorkspace = true;
              await client.createActivity(
                event.sessionId,
                "thought",
                `Repository corrected: ${selected}`,
              );
            }
          }
          if (freshWorkspace)
            instruction = [
              "Repository routing corrected. Inspect the current repository and linked pull requests before acting.",
              task.prompt,
              instruction,
            ].join("\n\n");
          const resuming =
            task.status === "cancelled" || this.linearStore.isLinearSessionStopped(event.sessionId);
          this.coordinator.addInstruction(task.id, instruction, item.deliveryId, resuming);
          if (resuming) this.linearStore.resumeLinearSession(event.sessionId);
          await client.createActivity(event.sessionId, "thought", "Richiesta ricevuta");
        }
      }

      this.linearStore.markWebhookDone(item.deliveryId);
    } catch (error) {
      console.error("Linear webhook processing failed", item.deliveryId, error);
      this.linearStore.deferWebhook(item.deliveryId);
    }
  }

  private async runIssueConversation(
    client: LinearAgentClient,
    organizationId: string,
    sessionId: string,
    issue: Awaited<ReturnType<LinearAgentClient["getSession"]>>["issue"],
    prompt: string,
    deliveryId: string,
    selection: AgentSelection | null,
    projectId?: string,
  ): Promise<void> {
    if (!this.conversationPlatform) throw new Error("Conversational agent unavailable");
    const project = projectId
      ? this.coordinator.listProjects().find((entry) => entry.id === projectId)
      : undefined;
    const sessionKey = `linear:${organizationId}:${sessionId}`;
    let pendingActivities = Promise.resolve();
    let lastGenericActivityAt = 0;
    const result = await this.conversationPlatform
      .runTurn(
        sessionKey,
        {
          source: { type: "linear", id: sessionId },
          agentSelection: selection,
          ...(project
            ? {
                projectId: project.id,
                repository: project.repository,
                baseBranch: project.baseBranch,
                branchName: issue?.branchName || issue?.identifier.toLowerCase(),
              }
            : {}),
          prompt,
        },
        `linear:${organizationId}:${deliveryId}`,
        (event) => {
          const activity = agentActivity(event);
          if (!activity) return;
          if (activity.throttle) {
            if (Date.now() - lastGenericActivityAt < 15_000) return;
            lastGenericActivityAt = Date.now();
          }
          pendingActivities = pendingActivities
            .then(() => client.createActivity(sessionId, activity.type, activity.body))
            .catch((error: unknown) => console.error("Linear conversation activity failed", error));
        },
      )
      .finally(async () => {
        await pendingActivities;
      });
    const environmentRequest =
      result.environmentRequest ??
      (result.workspaceRequest
        ? { kind: "project-execution" as const, ...result.workspaceRequest }
        : undefined);
    await client.createActivity(sessionId, "response", result.reply);
    if (!environmentRequest) return;
    if (!project) {
      await client.requestRepositorySelection(
        sessionId,
        (await this.repositoryResolver?.candidates()) ?? [],
      );
      return;
    }
    const workspace = this.store.getConversationWorkspace(sessionKey);
    if (workspace?.path && issue?.id)
      this.store.promoteConversationWorkspace(sessionKey, `linear:${organizationId}:${issue.id}`);
    this.coordinator.submitWork(
      linearWorkRequest({
        projectId: project.id,
        prompt: linearInitialPrompt(
          `${environmentRequest.title}\n\n${environmentRequest.description}`,
          issue,
        ),
        organizationId,
        sessionId,
        deliveryId,
        issueId: issue?.id ?? null,
        issue: issue ?? null,
        agentSelection: selection,
        requiredEnvironment: true,
      }),
    );
  }

  private async processProjectCommentMention(
    mention: NonNullable<ReturnType<typeof parseProjectCommentMention>>,
  ): Promise<void> {
    const client = await this.client(mention.organizationId);
    let saved = this.linearStore.getCommentMention(mention.commentId);
    if (!saved) {
      const mapping = this.mappings.find((entry) => entry.linearProjectId === mention.projectId);
      const project = this.coordinator
        .listProjects()
        .find((entry) => entry.id === mapping?.projectId);
      const result: ConversationTurnResult = this.conversationPlatform
        ? await this.conversationPlatform.runTurn(
            `linear:${mention.organizationId}:${mention.threadId}`,
            {
              ...(project
                ? {
                    projectId: project.id,
                    repository: project.repository,
                    baseBranch: project.baseBranch,
                  }
                : {}),
              prompt: mention.body,
            },
            `linear:${mention.organizationId}:${mention.commentId}`,
          )
        : { reply: "Agente conversazionale non configurato." };
      const environmentRequest =
        result.environmentRequest ??
        (result.workspaceRequest
          ? { kind: "project-execution" as const, ...result.workspaceRequest }
          : undefined);
      const teams =
        environmentRequest && project ? await client.getProjectTeamIds(mention.projectId) : [];
      const decision = environmentRequest
        ? decideEnvironmentRequest(environmentRequest, {
            repositoryAvailable: Boolean(project),
            handoffAvailable: teams.length === 1,
          })
        : null;
      const canEscalate = decision?.approved === true;
      const reply =
        environmentRequest && !canEscalate
          ? `${result.reply}\n\nNon posso avviare l'ambiente di progetto: serve un repository associato e un solo team nel progetto Linear.`
          : result.reply;
      this.linearStore.saveCommentMention(
        mention.commentId,
        reply,
        randomUUID(),
        canEscalate ? randomUUID() : null,
        canEscalate ? environmentRequest!.title : null,
        canEscalate ? environmentRequest!.description : null,
      );
      saved = this.linearStore.getCommentMention(mention.commentId)!;
    }
    let reply = saved.reply;
    if (saved.issueId && saved.issueTitle && saved.issueDescription) {
      const teams = await client.getProjectTeamIds(mention.projectId);
      if (teams.length !== 1) throw new Error("Project team changed during workspace escalation");
      const issue = await client.createProjectIssue(
        teams[0],
        mention.projectId,
        saved.issueTitle,
        `${saved.issueDescription}\n\nRequested from project comment ${mention.commentId}.`,
        saved.issueId,
      );
      const conversationKey = `linear:${mention.organizationId}:${mention.threadId}`;
      if (this.store.getConversationWorkspace(conversationKey))
        this.store.promoteConversationWorkspace(
          conversationKey,
          `linear:${mention.organizationId}:${issue.id}`,
        );
      if (!saved.sessionStarted) {
        await client.createAgentSessionOnIssue(issue.id);
        this.linearStore.markCommentSessionStarted(mention.commentId);
      }
      reply = `${reply}\n\nHo aperto ${issue.url} e richiesto il lavoro nell'ambiente configurato dal progetto.`;
    }
    await client.createProjectComment(mention.projectId, mention.commentId, reply, saved.replyId);
  }

  private async deliverEvents(): Promise<void> {
    if (this.delivering) return;
    this.delivering = true;
    try {
      for (const event of this.linearStore.pendingLinearEvents()) {
        const task = this.store.getTask(event.taskId);
        const afterStop = [
          "workspace.cleaning",
          "workspace.archived",
          "runtime.stopped",
          "runtime.stop_failed",
          "runtime.cleanup_failed",
        ].includes(event.type);
        if (!task?.sourceId || (task.status === "cancelled" && !afterStop)) {
          this.linearStore.markLinearDelivered(event.id);
          continue;
        }
        const firstRunId = event.runId ? this.store.getRuns(task.id)[0]?.id : null;
        const activity = activityForEvent(
          event,
          task.status,
          Boolean(event.runId && firstRunId && event.runId !== firstRunId),
        );
        if (event.type !== "artifact.pr" && !activity) {
          this.linearStore.markLinearDelivered(event.id);
          continue;
        }
        if (
          activity?.throttle &&
          Date.now() - (this.lastGenericActionAt.get(task.id) ?? 0) < 15_000
        ) {
          this.linearStore.markLinearDelivered(event.id);
          continue;
        }

        try {
          const client = await this.client(
            this.linearStore.getLinearOrganization(task.sourceId) ?? undefined,
          );
          if (this.store.getTask(task.id)?.status === "cancelled" && !afterStop) {
            this.linearStore.markLinearDelivered(event.id);
            continue;
          }

          if (event.type === "artifact.pr")
            await client.setExternalUrls(task.sourceId, [
              { label: "Pull request", url: event.body },
            ]);
          else if (activity) {
            const body = activity.body.replace(/\[([^\]]+)\]\(\/workspaces\/[^)]+\)/g, "$1");
            await client.createActivity(task.sourceId, activity.type, body);
            if (activity.throttle) this.lastGenericActionAt.set(task.id, Date.now());
          }

          this.linearStore.markLinearDelivered(event.id);
        } catch (error) {
          console.error("Linear event delivery failed", event.id, error);
          this.linearStore.deferLinearEvent(event.id);
        }
      }
    } finally {
      this.delivering = false;
    }
  }
}
