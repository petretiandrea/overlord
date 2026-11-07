import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import type { LinearClient as SdkLinearClient } from "@linear/sdk";
import { activityForEvent, agentActivity } from "../packages/linear/src/activity.js";
import {
  LinearClient,
  authorizationUrl,
  exchangeOAuthCode,
  parseAgentEvent,
  parseProjectCommentMention,
  refreshOAuthToken,
  verifyWebhook,
} from "@overlord/linear";

test("workspace cleanup keeps terminal Linear session status", () => {
  const event = {
    id: 1,
    taskId: "task-1",
    runId: null,
    type: "workspace.archived",
    body: "",
    createdAt: new Date().toISOString(),
  };
  assert.equal(activityForEvent(event, "completed")?.type, "response");
  assert.equal(activityForEvent(event, "failed")?.type, "error");
  assert.equal(activityForEvent(event, "running")?.type, "thought");
});

test("Linear reports MCP tool name without arguments", () => {
  const activity = agentActivity({
    type: "item.started",
    item: {
      type: "mcp_tool_call",
      server: "overlord_runtime",
      tool: "attach_repository",
      arguments: { repository: "secret-owner/private-repo" },
    },
  });
  assert.deepEqual(activity, {
    type: "action",
    body: "Agente usa overlord_runtime.attach_repository",
  });
  assert.doesNotMatch(JSON.stringify(activity), /secret-owner/);
});

test("Linear follow-up hides repeated setup stages but reports Codex resume", () => {
  const event = (type: string, body: string) => ({
    id: 1,
    taskId: "task-1",
    runId: "run-2",
    type,
    body,
    createdAt: new Date().toISOString(),
  });
  for (const stage of [
    "repository.prepare",
    "workspace.reuse",
    "environment.start",
    "container.resume",
    "container.ready",
  ])
    assert.equal(activityForEvent(event("run.progress", stage), "running", true), null);
  assert.equal(activityForEvent(event("run.started", ""), "running", true), null);
  assert.equal(activityForEvent(event("runtime.ready", "container"), "running", true), null);
  assert.deepEqual(activityForEvent(event("run.progress", "agent.start"), "running", true), {
    type: "thought",
    body: "Ripresa conversazione Agente",
  });
  assert.deepEqual(activityForEvent(event("run.completed", "Done"), "completed", true), {
    type: "response",
    body: "Done",
  });
});

test("recoverable Codex command failures do not mark the Linear session as errored", () => {
  for (const exitCode of [1, 127]) {
    const event = {
      id: exitCode,
      taskId: "task-1",
      runId: "run-1",
      type: "agent.event",
      body: JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", exit_code: exitCode },
      }),
      createdAt: new Date().toISOString(),
    };
    assert.deepEqual(activityForEvent(event, "running"), {
      type: "thought",
      body: `Agente esamina un comando non riuscito (exit ${exitCode})`,
      throttle: true,
    });
  }
  assert.equal(
    activityForEvent(
      {
        id: 2,
        taskId: "task-1",
        runId: "run-1",
        type: "run.failed",
        body: "Codex failed",
        createdAt: new Date().toISOString(),
      },
      "failed",
    )?.type,
    "error",
  );
});

test("webhook signature uses exact bytes and rejects malformed signatures", () => {
  const raw = Buffer.from('{"text":"café"}');
  const signature = createHmac("sha256", "secret").update(raw).digest("hex");
  assert.equal(verifyWebhook(raw, signature, "secret"), true);
  assert.equal(verifyWebhook(Buffer.from('{"text":"cafe"}'), signature, "secret"), false);
  assert.equal(verifyWebhook(raw, "xyz", "secret"), false);
  assert.equal(verifyWebhook(raw, signature, ""), false);
});

test("agent events normalize created, prompted and stop", () => {
  const agentSession = {
    id: "session-1",
    issue: {
      id: "issue-1",
      team: { id: "team-1" },
      project: { id: "project-1" },
    },
  };
  assert.deepEqual(
    parseAgentEvent({
      type: "AgentSessionEvent",
      action: "created",
      agentSession,
      promptContext: "Fix bug",
      organizationId: "org-1",
      deliveryId: "delivery-1",
    }),
    {
      action: "created",
      sessionId: "session-1",
      issueId: "issue-1",
      prompt: "Fix bug",
      teamId: "team-1",
      projectId: "project-1",
      organizationId: "org-1",
      deliveryId: "delivery-1",
    },
  );
  assert.deepEqual(
    parseAgentEvent({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession,
      agentActivity: { content: { type: "prompt", body: "More detail" } },
    }),
    {
      action: "prompted",
      sessionId: "session-1",
      issueId: "issue-1",
      prompt: "More detail",
      teamId: "team-1",
      projectId: "project-1",
    },
  );
  assert.equal(
    parseAgentEvent({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession,
      agentActivity: { body: "Stop", signal: "stop" },
    })?.action,
    "stop",
  );
  assert.equal(parseAgentEvent({ type: "Issue", action: "created", agentSession }), null);
  assert.equal(parseAgentEvent({ type: "AgentSessionEvent", action: "created" }), null);
});

test("project comment mentions expose project, thread and body", () => {
  assert.deepEqual(
    parseProjectCommentMention({
      type: "AppUserNotification",
      action: "projectCommentMention",
      organizationId: "org-1",
      notification: {
        project: { id: "project-1" },
        comment: { id: "comment-2", body: "@Overlord inspect this" },
        parentCommentId: "comment-1",
      },
    }),
    {
      organizationId: "org-1",
      projectId: "project-1",
      commentId: "comment-2",
      threadId: "comment-1",
      body: "@Overlord inspect this",
    },
  );
  assert.equal(
    parseProjectCommentMention({ type: "AppUserNotification", action: "issueCommentMention" }),
    null,
  );
});

test("SDK wrapper sends agent activities and appends external URLs", async () => {
  const sent: unknown[] = [];
  const sdk = {
    async createAgentActivity(input: unknown) {
      sent.push(input);
      return { success: true };
    },
    async updateAgentSession(id: string, input: unknown) {
      sent.push({ id, input });
      return { success: true };
    },
    async createIssue(input: unknown) {
      sent.push({ createIssue: input });
      return {
        success: true,
        issue: Promise.resolve({
          id: "issue-2",
          identifier: "ISS-2",
          url: "https://linear.app/ISS-2",
        }),
      };
    },
    async updateIssue(id: string, input: unknown) {
      sent.push({ updateIssue: { id, input } });
      return {
        success: true,
        issue: Promise.resolve({ id, identifier: "ISS-1", url: "https://linear.app/ISS-1" }),
      };
    },
    async createComment(input: unknown) {
      sent.push({ createComment: input });
      return { success: true };
    },
    async agentSession(id: string) {
      return {
        id,
        issue: Promise.resolve({
          id: "issue-1",
          identifier: "ISS-1",
          title: "Fix",
          description: null,
          url: "https://linear.app/issue",
          teamId: "team-1",
          projectId: "project-1",
          async labels() {
            return { nodes: [{ name: "repo:alpha" }] };
          },
          async attachments() {
            return {
              nodes: [
                {
                  sourceType: "github",
                  url: "https://github.com/acme/repo/pull/1012",
                },
              ],
            };
          },
        }),
      };
    },
    async team(id: string) {
      return { id, states: async () => ({ nodes: [{ id: "state-1", name: "In Progress" }] }) };
    },
    organization: Promise.resolve({ id: "org-1" }),
  } as unknown as SdkLinearClient;
  const client = new LinearClient("token", sdk);
  await client.createActivity("s1", "response", "Done");
  await client.createActivity("s1", "action", "Codex esegue verifiche");
  await client.setExternalUrls("s1", [{ label: "PR", url: "https://github.com/x/y/pull/1" }]);
  await client.requestProjectSelection("s1", ["alpha", "beta"]);
  assert.deepEqual(sent[0], { agentSessionId: "s1", content: { type: "response", body: "Done" } });
  assert.deepEqual(sent[1], {
    agentSessionId: "s1",
    content: { type: "action", action: "Agente", parameter: "Codex esegue verifiche" },
  });
  assert.deepEqual(sent[2], {
    id: "s1",
    input: { addedExternalUrls: [{ label: "PR", url: "https://github.com/x/y/pull/1" }] },
  });
  assert.deepEqual(sent[3], {
    agentSessionId: "s1",
    content: { type: "elicitation", body: "Quale progetto Overlord deve gestire questo issue?" },
    signal: "select",
    signalMetadata: { options: [{ value: "alpha" }, { value: "beta" }] },
  });
  assert.equal((await client.getSession("s1")).issue?.team.id, "team-1");
  assert.deepEqual((await client.getSession("s1")).issue?.labels, ["repo:alpha"]);
  assert.deepEqual((await client.getSession("s1")).issue?.linkedPullRequests, [
    "https://github.com/acme/repo/pull/1012",
  ]);
  assert.equal(await client.getOrganizationId(), "org-1");
  assert.deepEqual(await client.teamStatuses("team-1"), [{ id: "state-1", name: "In Progress" }]);
  assert.equal(
    (await client.createIssue("team-1", "Child", "Details", "issue-1")).identifier,
    "ISS-2",
  );
  assert.equal((await client.updateIssue("issue-1", { title: "Renamed" })).identifier, "ISS-1");
  await client.addIssueComment("issue-1", "Note");
  assert.deepEqual(sent.slice(-3), [
    {
      createIssue: {
        teamId: "team-1",
        title: "Child",
        description: "Details",
        parentId: "issue-1",
      },
    },
    { updateIssue: { id: "issue-1", input: { title: "Renamed" } } },
    { createComment: { issueId: "issue-1", body: "Note" } },
  ]);
});

test("OAuth helpers use app actor and form encoded token grants", async () => {
  const url = new URL(
    authorizationUrl({
      clientId: "client",
      redirectUri: "https://example.com/callback",
      state: "state",
      scopes: ["read", "write", "app:assignable"],
    }),
  );
  assert.equal(url.searchParams.get("actor"), "app");
  assert.equal(url.searchParams.get("scope"), "read,write,app:assignable");
  const bodies: string[] = [];
  const request = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return Response.json({
      access_token: "access",
      refresh_token: "refresh",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read",
    });
  }) as typeof fetch;
  await exchangeOAuthCode(
    {
      clientId: "client",
      clientSecret: "secret",
      redirectUri: "https://example.com/callback",
      code: "code",
    },
    request,
  );
  await refreshOAuthToken(
    { clientId: "client", clientSecret: "secret", refreshToken: "refresh" },
    request,
  );
  assert.equal(new URLSearchParams(bodies[0]).get("grant_type"), "authorization_code");
  assert.equal(new URLSearchParams(bodies[1]).get("grant_type"), "refresh_token");
});
