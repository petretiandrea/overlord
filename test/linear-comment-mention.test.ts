import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConversationCoordinator, Coordinator, Store } from "@overlord/core";
import { LinearAdapter, LinearStore, type LinearAgentClient } from "@overlord/linear";

function mention(commentId: string, parentCommentId?: string) {
  return JSON.stringify({
    type: "AppUserNotification",
    action: "projectCommentMention",
    organizationId: "org-1",
    notification: {
      projectId: "linear-project",
      commentId,
      ...(parentCommentId ? { parentCommentId } : {}),
      comment: { id: commentId, body: `@Overlord ${commentId}` },
    },
  });
}

test("project mentions reuse conversation context and reply in comment thread", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-comment-"));
  const store = new Store(join(directory, "state.db"));
  const linearStore = new LinearStore(join(directory, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  const coordinator = new Coordinator(
    [
      {
        id: "repo",
        repository: "https://github.com/acme/repo.git",
        baseBranch: "main",
        recipePath: "overlord.yaml",
        maxConcurrentRuns: 1,
      },
    ],
    store,
    {
      async prepare() {
        throw new Error("Unexpected container");
      },
      async inspectWorkspace() {
        return null;
      },
      async execute() {
        throw new Error("Unexpected container");
      },
      async stopWorkspace() {},
      async dispose() {},
    },
  );
  await coordinator.stop();
  const requests: { threadId?: string }[] = [];
  const replies: { parentId: string; body: string; id: string }[] = [];
  const client = {
    async createProjectComment(_projectId: string, parentId: string, body: string, id: string) {
      replies.push({ parentId, body, id });
    },
  } as unknown as LinearAgentClient;
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    [{ projectId: "repo", linearProjectId: "linear-project" }],
    {},
    undefined,
    () => client,
    undefined,
    new ConversationCoordinator(store, {
      async runTurn(request) {
        requests.push({ threadId: request.threadId });
        return { reply: `Answer ${requests.length}`, threadId: "codex-thread" };
      },
    }),
  );
  try {
    assert.equal(adapter.receiveWebhook("delivery-1", mention("comment-1")), true);
    for (let attempt = 0; attempt < 50 && replies.length < 1; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(adapter.receiveWebhook("delivery-2", mention("comment-2", "comment-1")), true);
    assert.equal(adapter.receiveWebhook("delivery-3", mention("comment-1")), true);
    await adapter.close();
    assert.deepEqual(requests, [{ threadId: undefined }, { threadId: "codex-thread" }]);
    assert.deepEqual(
      replies.map(({ parentId, body }) => ({ parentId, body })),
      [
        { parentId: "comment-1", body: "Answer 1" },
        { parentId: "comment-2", body: "Answer 2" },
        { parentId: "comment-1", body: "Answer 1" },
      ],
    );
    assert.equal(replies[0].id, replies[2].id);
    assert.equal(adapter.receiveWebhook("delivery-1", mention("comment-1")), false);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("workspace request creates issue and native agent session", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-comment-escalate-"));
  const store = new Store(join(directory, "state.db"));
  const linearStore = new LinearStore(join(directory, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  const coordinator = new Coordinator(
    [
      {
        id: "repo",
        repository: "https://github.com/acme/repo.git",
        baseBranch: "main",
        recipePath: "overlord.yaml",
        maxConcurrentRuns: 1,
      },
    ],
    store,
    {
      async prepare() {
        throw new Error("Unexpected container");
      },
      async inspectWorkspace() {
        return null;
      },
      async execute() {
        throw new Error("Unexpected container");
      },
      async stopWorkspace() {},
      async dispose() {},
    },
  );
  await coordinator.stop();
  const calls: string[] = [];
  const client = {
    async getProjectTeamIds() {
      return ["team-1"];
    },
    async createProjectIssue(
      _teamId: string,
      _projectId: string,
      _title: string,
      _description: string,
      issueId: string,
    ) {
      calls.push("issue");
      return { id: issueId, url: "https://linear.app/acme/issue/ABC-1" };
    },
    async createAgentSessionOnIssue() {
      calls.push("session");
    },
    async createProjectComment() {
      calls.push("reply");
    },
  } as unknown as LinearAgentClient;
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    [{ projectId: "repo", linearProjectId: "linear-project" }],
    {},
    undefined,
    () => client,
    undefined,
    new ConversationCoordinator(store, {
      async runTurn() {
        return {
          reply: "Need tests",
          workspaceRequest: { title: "Investigate", description: "Run checks" },
        };
      },
    }),
  );
  try {
    adapter.receiveWebhook("delivery-1", mention("comment-1"));
    await adapter.close();
    assert.deepEqual(calls, ["issue", "session", "reply"]);
    assert.equal(linearStore.getCommentMention("comment-1")?.sessionStarted, true);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
