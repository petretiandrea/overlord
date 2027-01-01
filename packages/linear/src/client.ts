import { createHmac, timingSafeEqual } from "node:crypto";
import { AgentActivitySignal, LinearClient as SdkLinearClient } from "@linear/sdk";
import { issueContextQuery, parseIssueContext, renderIssueContext } from "./context.js";

export interface LinearAgentEvent {
  action: "created" | "prompted" | "stop";
  sessionId: string;
  issueId?: string;
  prompt?: string;
  teamId?: string;
  projectId?: string;
  organizationId?: string;
  deliveryId?: string;
}

export interface LinearProjectCommentMention {
  organizationId: string;
  projectId: string;
  commentId: string;
  threadId: string;
  body: string;
}

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
const string = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** Verify Linear-Signature against unmodified webhook bytes. */
export function verifyWebhook(raw: Buffer, signature: string, secret: string): boolean {
  if (!/^[\da-f]{64}$/i.test(signature) || !secret) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

/** Return actionable AgentSessionEvent data; ignore unrelated or malformed webhooks. */
export function parseAgentEvent(payload: unknown): LinearAgentEvent | null {
  const event = object(payload);
  if (event.type !== "AgentSessionEvent") return null;
  const session = object(event.agentSession);
  const issue = object(session.issue);
  const activity = object(event.agentActivity);
  const action = event.action;
  const sessionId = string(session.id);
  if (!sessionId || (action !== "created" && action !== "prompted")) return null;
  const normalizedAction = action === "prompted" && activity.signal === "stop" ? "stop" : action;
  const result: LinearAgentEvent = { action: normalizedAction, sessionId };
  const issueId = string(issue.id) ?? string(session.issueId);
  const prompt =
    action === "created"
      ? string(event.promptContext)
      : (string(object(activity.content).body) ?? string(activity.body));
  const teamId = string(object(issue.team).id) ?? string(issue.teamId);
  const projectId = string(object(issue.project).id) ?? string(issue.projectId);
  const organizationId = string(event.organizationId) ?? string(object(event.organization).id);
  const deliveryId = string(event.deliveryId);
  if (issueId) result.issueId = issueId;
  if (prompt) result.prompt = prompt;
  if (teamId) result.teamId = teamId;
  if (projectId) result.projectId = projectId;
  if (organizationId) result.organizationId = organizationId;
  if (deliveryId) result.deliveryId = deliveryId;
  return result;
}

export interface LinearIssueStateChange {
  issueId: string;
  organizationId: string;
  /** Linear's workflow state category the issue moved to. */
  stateType: "completed" | "canceled";
  deliveryId?: string;
}

/** An issue moved to a completed or canceled state; any other Issue webhook is ignored. */
export function parseIssueStateChange(payload: unknown): LinearIssueStateChange | null {
  const event = object(payload);
  if (event.type !== "Issue" || event.action !== "update") return null;
  if (!("stateId" in object(event.updatedFrom))) return null;
  const data = object(event.data);
  const issueId = string(data.id);
  const organizationId = string(event.organizationId);
  const stateType = string(object(data.state).type);
  if (!issueId || !organizationId || (stateType !== "completed" && stateType !== "canceled"))
    return null;
  const deliveryId = string(event.deliveryId) ?? string(event.webhookId);
  return { issueId, organizationId, stateType, ...(deliveryId && { deliveryId }) };
}

export function parseProjectCommentMention(payload: unknown): LinearProjectCommentMention | null {
  const event = object(payload);
  if (event.type !== "AppUserNotification" || event.action !== "projectCommentMention") return null;
  const notification = object(event.notification);
  const comment = object(notification.comment);
  const organizationId = string(event.organizationId);
  const projectId = string(notification.projectId) ?? string(object(notification.project).id);
  const commentId = string(notification.commentId) ?? string(comment.id);
  const threadId = string(notification.parentCommentId) ?? commentId;
  const body = string(comment.body);
  return organizationId && projectId && commentId && threadId && body
    ? { organizationId, projectId, commentId, threadId, body }
    : null;
}

export type LinearActivityType = "thought" | "action" | "elicitation" | "response" | "error";
export interface LinearActivityOptions {
  /** A UUID to create the activity with, so it can be looked up and is never created twice. */
  id?: string;
  /** The tool an `action` names (for example "npm test"). */
  action?: string;
  /** Shown until the next activity replaces it; only `thought` and `action` can be. */
  ephemeral?: boolean;
  /** Choices Linear shows as buttons under an `elicitation`; picking one arrives as a normal prompt. */
  select?: readonly { label: string; value: string }[];
}
export interface LinearPlanStep {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}
export interface LinearExternalUrl {
  label: string;
  url: string;
}
export interface LinearIssue {
  id: string;
  identifier: string;
  branchName?: string;
  title: string;
  description: string | null;
  url: string;
  team: { id: string };
  project: { id: string; name?: string } | null;
}
export interface LinearSession {
  id: string;
  issue: LinearIssue | null;
}

/** Narrow adapter around official SDK; callers never depend on SDK models. */
export class LinearClient {
  constructor(
    private readonly accessToken: string,
    private readonly testClient?: SdkLinearClient,
  ) {}

  private sdk(): SdkLinearClient {
    return (
      this.testClient ??
      new SdkLinearClient({ accessToken: this.accessToken, signal: AbortSignal.timeout(10_000) })
    );
  }

  async graphql(query: string, variables: Record<string, unknown> = {}): Promise<unknown> {
    return this.sdk().client.request(query, variables);
  }

  /**
   * One activity of the agent session. Linear derives the session's state from the last one: a `thought` or
   * `action` keeps it working, an `elicitation` makes it wait for the person, a `response` completes it.
   * An `action` names the tool (`options.action`) and puts what it works on in `body`.
   */
  async createActivity(
    sessionId: string,
    type: LinearActivityType,
    body: string,
    options: LinearActivityOptions = {},
  ): Promise<void> {
    const result = await this.sdk().createAgentActivity({
      ...(options.id && { id: options.id }),
      agentSessionId: sessionId,
      content:
        type === "action"
          ? { type, action: options.action ?? "Working", parameter: body }
          : { type, body },
      ...(options.ephemeral && (type === "thought" || type === "action") && { ephemeral: true }),
      ...(options.select && {
        signal: AgentActivitySignal.Select,
        signalMetadata: { options: options.select },
      }),
    });
    if (!result.success) throw new Error("Linear agentActivityCreate failed");
  }

  /** The agent's plan as Linear shows it on the session; each call replaces the whole plan. */
  async setSessionPlan(sessionId: string, steps: readonly LinearPlanStep[]): Promise<void> {
    const result = await this.sdk().updateAgentSession(sessionId, {
      plan: steps.map((step) => ({ content: step.content, status: step.status })),
    });
    if (!result.success) throw new Error("Linear agentSessionUpdate failed");
  }

  /**
   * What Linear asks of an agent that starts on an issue: the issue moves to the team's first started state
   * unless it is already started or finished, and the agent becomes its delegate when nobody is. Idempotent.
   */
  async startWork(issueId: string): Promise<{ moved: boolean; delegated: boolean }> {
    const sdk = this.sdk();
    const issue = await sdk.issue(issueId);
    const state = await issue.state;
    const delegate = await issue.delegate;
    const update: { stateId?: string; delegateId?: string } = {};
    if (!state || !["started", "completed", "canceled"].includes(state.type)) {
      const started = await sdk.workflowStates({
        filter: { team: { id: { eq: issue.teamId } }, type: { eq: "started" } },
        first: 50,
      });
      const first = [...started.nodes].sort((a, b) => a.position - b.position)[0];
      if (first) update.stateId = first.id;
    }
    if (!delegate) {
      const viewer = await sdk.viewer;
      if (viewer?.id) update.delegateId = viewer.id;
    }
    if (!update.stateId && !update.delegateId) return { moved: false, delegated: false };
    const result = await sdk.updateIssue(issueId, update);
    if (!result.success) throw new Error("Linear issueUpdate failed");
    return { moved: !!update.stateId, delegated: !!update.delegateId };
  }

  async addSessionExternalUrl(sessionId: string, external: LinearExternalUrl): Promise<void> {
    const url = new URL(external.url);
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("Public credential-free HTTPS URL required for agent session");
    const sdk = this.sdk();
    const session = await sdk.agentSession(sessionId);
    const existing: unknown = session.externalUrls;
    if (
      Array.isArray(existing) &&
      existing.some((item) => item && typeof item === "object" && item.url === url.href)
    )
      return;
    const result = await sdk.updateAgentSession(sessionId, {
      addedExternalUrls: [{ label: external.label, url: url.href }],
    });
    if (!result.success) throw new Error("Linear agentSessionUpdate failed");
  }

  /**
   * Text with what surrounds an issue (parent, sub-issues, relations, documents, links), for the
   * Work's first message. Never throws: context is a convenience, and a failure just yields "".
   */
  async getIssueContext(issueId: string): Promise<string> {
    try {
      const context = parseIssueContext(await this.graphql(issueContextQuery, { id: issueId }));
      return context ? renderIssueContext(context) : "";
    } catch {
      return "";
    }
  }

  async getSession(sessionId: string): Promise<LinearSession> {
    const session = await this.sdk().agentSession(sessionId);
    const issue = await session.issue;
    const project = issue?.projectId ? await issue.project : null;
    return {
      id: session.id,
      issue: issue
        ? {
            id: issue.id,
            identifier: issue.identifier,
            branchName: issue.branchName,
            title: issue.title,
            description: issue.description ?? null,
            url: issue.url,
            team: { id: issue.teamId ?? "" },
            project: issue.projectId
              ? { id: issue.projectId, ...(project?.name ? { name: project.name } : {}) }
              : null,
          }
        : null,
    };
  }

  async hasAgentActivity(id: string): Promise<boolean> {
    const activities = await this.sdk().agentActivities({ filter: { id: { eq: id } }, first: 1 });
    return activities.nodes.length > 0;
  }

  async findIssueComment(id: string): Promise<{ issueId: string; body: string } | null> {
    const comments = await this.sdk().comments({ filter: { id: { eq: id } }, first: 1 });
    const comment = comments.nodes[0];
    if (!comment) return null;
    const issue = await comment.issue;
    return { issueId: issue?.id ?? "", body: comment.body };
  }
  async getIssue(id: string) {
    const issue = await this.sdk().issue(id);
    const state = await issue.state;
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description ?? "",
      url: issue.url,
      teamId: issue.teamId,
      state: state ? { id: state.id, name: state.name, type: state.type } : null,
    };
  }
  async listIssueComments(id: string, cursor?: string) {
    const issue = await this.sdk().issue(id);
    const result = await issue.comments({ first: 50, ...(cursor ? { after: cursor } : {}) });
    return {
      comments: result.nodes.map((comment) => ({
        id: comment.id,
        body: comment.body,
        url: comment.url,
        createdAt: comment.createdAt,
      })),
      pageInfo: result.pageInfo,
    };
  }
  async listIssueStates(id: string) {
    const issue = await this.sdk().issue(id);
    const states = await this.sdk().workflowStates({
      filter: { team: { id: { eq: issue.teamId } } },
      first: 100,
    });
    return states.nodes.map((state) => ({ id: state.id, name: state.name, type: state.type }));
  }
  async updateWorkIssue(
    id: string,
    input: { title?: string; description?: string; stateId?: string },
  ) {
    if (
      input.stateId &&
      !(await this.listIssueStates(id)).some((state) => state.id === input.stateId)
    )
      throw new Error("Linear state does not belong to issue team");
    const result = await this.sdk().updateIssue(id, input);
    if (!result.success) throw new Error("Linear issueUpdate failed");
  }
  async attachIssueUrl(id: string, title: string, url: string) {
    const issue = await this.sdk().issue(id);
    const existing = await issue.attachments({ filter: { url: { eq: url } }, first: 1 });
    if (existing.nodes.length) return;
    const result = await this.sdk().createAttachment({ issueId: id, title, url });
    if (!result.success) throw new Error("Linear attachmentCreate failed");
  }
  async createIssueCommentWithId(id: string, issueId: string, body: string): Promise<void> {
    const result = await this.sdk().createComment({ id, issueId, body });
    if (!result.success) throw new Error("Linear commentCreate failed");
  }

  async createProjectComment(
    projectId: string,
    parentId: string,
    body: string,
    commentId: string,
  ): Promise<void> {
    try {
      const result = await this.sdk().createComment({ id: commentId, projectId, parentId, body });
      if (!result.success) throw new Error("Linear project commentCreate failed");
    } catch (error) {
      const existing = await this.sdk()
        .comment({ id: commentId })
        .catch(() => null);
      if (!existing || existing.id !== commentId) throw error;
    }
  }

  async getOrganizationId(): Promise<string> {
    const organization = await this.sdk().organization;
    if (!organization?.id) throw new Error("Linear organization missing");
    return organization.id;
  }

  async getOrganizationName(): Promise<string> {
    const organization = await this.sdk().organization;
    if (!organization?.name) throw new Error("Linear organization name missing");
    return organization.name;
  }

  async getCatalog(): Promise<{
    teams: { id: string; key: string; name: string }[];
    projects: { id: string; name: string }[];
  }> {
    const [teams, projects] = await Promise.all([this.sdk().teams(), this.sdk().projects()]);
    return {
      teams: teams.nodes.map((team) => ({ id: team.id, key: team.key, name: team.name })),
      projects: projects.nodes.map((project) => ({ id: project.id, name: project.name })),
    };
  }
}

export type LinearAgentClient = Pick<
  LinearClient,
  "getSession" | "getOrganizationId" | "getCatalog" | "getOrganizationName"
>;

export interface LinearOAuthOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}
export interface LinearOAuthTokens {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string | string[];
}

/** Caller must generate and validate unpredictable OAuth state. */
export function authorizationUrl(
  options: Pick<LinearOAuthOptions, "clientId" | "redirectUri"> & {
    state: string;
    scopes: string[];
  },
): string {
  const url = new URL("https://linear.app/oauth/authorize");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", options.scopes.join(","));
  url.searchParams.set("state", options.state);
  url.searchParams.set("actor", "app");
  return url.href;
}

async function oauthToken(
  params: URLSearchParams,
  request: typeof fetch,
): Promise<LinearOAuthTokens> {
  const response = await request("https://api.linear.app/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: params,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Linear OAuth HTTP ${response.status}`);
  const tokens = (await response.json()) as LinearOAuthTokens;
  if (!tokens.access_token || !tokens.refresh_token)
    throw new Error("Linear OAuth: missing tokens");
  return tokens;
}

export function exchangeOAuthCode(
  options: LinearOAuthOptions & { code: string },
  request: typeof fetch = fetch,
): Promise<LinearOAuthTokens> {
  return oauthToken(
    new URLSearchParams({
      code: options.code,
      client_id: options.clientId,
      client_secret: options.clientSecret,
      redirect_uri: options.redirectUri,
      grant_type: "authorization_code",
    }),
    request,
  );
}

export function refreshOAuthToken(
  options: Pick<LinearOAuthOptions, "clientId" | "clientSecret"> & { refreshToken: string },
  request: typeof fetch = fetch,
): Promise<LinearOAuthTokens> {
  return oauthToken(
    new URLSearchParams({
      refresh_token: options.refreshToken,
      client_id: options.clientId,
      client_secret: options.clientSecret,
      grant_type: "refresh_token",
    }),
    request,
  );
}
