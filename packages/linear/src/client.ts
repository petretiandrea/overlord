import { createHmac, timingSafeEqual } from "node:crypto";
import { AgentActivitySignal, LinearClient as SdkLinearClient } from "@linear/sdk";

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
  labels: string[];
  linkedPullRequests: string[];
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

  async syncAgentLabels(
    models: string[],
    efforts: string[] = ["low", "medium", "high", "xhigh"],
  ): Promise<number> {
    const existing = new Set<string>();
    let after: string | undefined;
    let hasNextPage: boolean;
    do {
      const data = (await this.graphql(
        `query OverlordModelLabels($after: String) {
          issueLabels(first: 250, after: $after) {
            nodes { name }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { after },
      )) as {
        issueLabels: {
          nodes: { name: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
      for (const label of data.issueLabels.nodes) existing.add(label.name);
      hasNextPage = data.issueLabels.pageInfo.hasNextPage;
      if (!hasNextPage) break;
      after = data.issueLabels.pageInfo.endCursor ?? undefined;
      if (!after) throw new Error("Linear label pagination missing cursor");
    } while (hasNextPage);

    let created = 0;
    const names = [
      "overlord:provider/codex",
      "overlord:model/default",
      "overlord:effort/default",
      ...models.map((model) => `overlord:model/${model}`),
      ...efforts.map((effort) => `overlord:effort/${effort}`),
    ];
    for (const name of names) {
      if (existing.has(name)) continue;
      const data = (await this.graphql(
        `mutation OverlordCreateModelLabel($name: String!) {
          issueLabelCreate(input: { name: $name, color: "#5E6AD2" }) { success }
        }`,
        { name },
      )) as { issueLabelCreate: { success: boolean } };
      if (!data.issueLabelCreate.success) throw new Error(`Linear label creation failed: ${name}`);
      existing.add(name);
      created += 1;
    }
    return created;
  }

  async createActivity(sessionId: string, type: LinearActivityType, body: string): Promise<void> {
    const result = await this.sdk().createAgentActivity({
      agentSessionId: sessionId,
      content: type === "action" ? { type, action: "Agente", parameter: body } : { type, body },
    });
    if (!result.success) throw new Error("Linear agentActivityCreate failed");
  }

  async requestProjectSelection(sessionId: string, projectIds: string[]): Promise<void> {
    const result = await this.sdk().createAgentActivity({
      agentSessionId: sessionId,
      content: { type: "elicitation", body: "Quale progetto Overlord deve gestire questo issue?" },
      signal: AgentActivitySignal.Select,
      signalMetadata: { options: projectIds.map((value) => ({ value })) },
    });
    if (!result.success) throw new Error("Linear agentActivityCreate failed");
  }

  async requestRepositorySelection(sessionId: string, repositories: string[]): Promise<void> {
    const result = await this.sdk().createAgentActivity({
      agentSessionId: sessionId,
      content: {
        type: "elicitation",
        body: "Quale repository GitHub devo usare? Seleziona un repository oppure rispondi con repo: owner/name.",
      },
      ...(repositories.length > 0
        ? {
            signal: AgentActivitySignal.Select,
            signalMetadata: { options: repositories.map((value) => ({ value })) },
          }
        : {}),
    });
    if (!result.success) throw new Error("Linear agentActivityCreate failed");
  }

  async setExternalUrls(sessionId: string, urls: LinearExternalUrl[]): Promise<void> {
    const result = await this.sdk().updateAgentSession(sessionId, { addedExternalUrls: urls });
    if (!result.success) throw new Error("Linear agentSessionUpdate failed");
  }

  async getSession(sessionId: string): Promise<LinearSession> {
    const session = await this.sdk().agentSession(sessionId);
    const issue = await session.issue;
    const labels = issue ? await issue.labels() : null;
    const attachments = issue ? await issue.attachments({ first: 100 }) : null;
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
            labels: labels?.nodes.map((label) => label.name) ?? [],
            linkedPullRequests:
              attachments?.nodes
                .filter(
                  (attachment) =>
                    attachment.sourceType === "github" &&
                    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(
                      attachment.url,
                    ),
                )
                .map((attachment) => attachment.url) ?? [],
          }
        : null,
    };
  }

  async createIssue(teamId: string, title: string, description: string, parentId?: string) {
    const result = await this.sdk().createIssue({
      teamId,
      title,
      description,
      ...(parentId ? { parentId } : {}),
    });
    if (!result.success) throw new Error("Linear issueCreate failed");
    const issue = await result.issue;
    if (!issue) throw new Error("Linear issueCreate returned no issue");
    return { id: issue.id, identifier: issue.identifier, url: issue.url };
  }

  async teamStatuses(teamId: string): Promise<{ id: string; name: string }[]> {
    const team = await this.sdk().team(teamId);
    const states = await team.states();
    return states.nodes.map((state) => ({ id: state.id, name: state.name }));
  }

  async updateIssue(
    id: string,
    changes: { title?: string; description?: string; stateId?: string },
  ) {
    const result = await this.sdk().updateIssue(id, changes);
    if (!result.success) throw new Error("Linear issueUpdate failed");
    const issue = await result.issue;
    if (!issue) throw new Error("Linear issueUpdate returned no issue");
    return { id: issue.id, identifier: issue.identifier, url: issue.url };
  }

  async addIssueComment(issueId: string, body: string): Promise<void> {
    const result = await this.sdk().createComment({ issueId, body });
    if (!result.success) throw new Error("Linear commentCreate failed");
  }

  async getProjectTeamIds(projectId: string): Promise<string[]> {
    const project = await this.sdk().project(projectId);
    const teams = await project.teams();
    return teams.nodes.map((team) => team.id);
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

  async createProjectIssue(
    teamId: string,
    projectId: string,
    title: string,
    description: string,
    issueId: string,
  ) {
    try {
      const result = await this.sdk().createIssue({
        id: issueId,
        teamId,
        projectId,
        title,
        description,
      });
      if (!result.success) throw new Error("Linear issueCreate failed");
      const issue = await result.issue;
      if (!issue) throw new Error("Linear issueCreate returned no issue");
      return { id: issue.id, url: issue.url };
    } catch (error) {
      const existing = await this.sdk()
        .issue(issueId)
        .catch(() => null);
      if (!existing || existing.id !== issueId) throw error;
      return { id: existing.id, url: existing.url };
    }
  }

  async createAgentSessionOnIssue(issueId: string): Promise<void> {
    const result = await this.sdk().agentSessionCreateOnIssue({ issueId });
    if (!result.success) throw new Error("Linear agentSessionCreateOnIssue failed");
  }

  async getOrganizationId(): Promise<string> {
    const organization = await this.sdk().organization;
    if (!organization?.id) throw new Error("Linear organization missing");
    return organization.id;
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
  | "createActivity"
  | "setExternalUrls"
  | "getSession"
  | "getOrganizationId"
  | "getCatalog"
  | "requestProjectSelection"
  | "requestRepositorySelection"
  | "getProjectTeamIds"
  | "createProjectComment"
  | "createProjectIssue"
  | "createAgentSessionOnIssue"
> & {
  syncAgentLabels?: LinearClient["syncAgentLabels"];
};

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
