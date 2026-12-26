import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { LinearClient, LinearExecutionPublisher, LinearStore } from "@overlord/linear";
import type { ExternalAction } from "@overlord/core/domain";

test("session external URL preserves other links and repeated attachment performs no duplicate write", async () => {
  const links = [{ label: "Existing result", url: "https://example.com/result" }];
  const writes: unknown[] = [];
  const client = new LinearClient("fixture", {
    async agentSession(id: string) {
      assert.equal(id, "session");
      return { externalUrls: links };
    },
    async updateAgentSession(
      id: string,
      input: { addedExternalUrls: { label: string; url: string }[] },
    ) {
      assert.equal(id, "session");
      writes.push(input);
      links.push(...input.addedExternalUrls);
      return { success: true };
    },
  } as never);
  const link = {
    label: "Open Overlord",
    url: "https://overlord.example/app/dashboard?work=work-id",
  };
  await client.addSessionExternalUrl("session", link);
  await client.addSessionExternalUrl("session", link);
  assert.deepEqual(writes, [{ addedExternalUrls: [link] }]);
  assert.deepEqual(links, [{ label: "Existing result", url: "https://example.com/result" }, link]);
  await assert.rejects(
    client.addSessionExternalUrl("session", { ...link, url: "https://secret@example.com/work" }),
    /credential-free/,
  );
  assert.equal(writes.length, 1);
});

test("session external URL rejects unsuccessful provider mutation for durable retry", async () => {
  const client = new LinearClient("fixture", {
    async agentSession() {
      return { externalUrls: null };
    },
    async updateAgentSession() {
      return { success: false };
    },
  } as never);
  await assert.rejects(
    client.addSessionExternalUrl("session", {
      label: "Open Overlord",
      url: "https://overlord.example/app/dashboard?work=id",
    }),
    /agentSessionUpdate failed/,
  );
});

test("Linear SDK tools read context, validate team states and attach PR once without ending agent session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "linear-work-tools-"));
  const store = new LinearStore(join(directory, "state.db"));
  const attachments: { id: string; url: string }[] = [];
  const updates: unknown[] = [],
    comments: unknown[] = [];
  const activities: { content: { type: string; body: string } }[] = [];
  const sessionUpdates: unknown[] = [];
  let attachmentWrites = 0;
  const issue = {
    id: "issue",
    identifier: "OVL-1",
    title: "Task",
    description: "Description",
    url: "https://linear.app/org/issue/OVL-1",
    teamId: "team",
    state: Promise.resolve({ id: "todo", name: "Todo", type: "unstarted" }),
    async comments(options: unknown) {
      assert.deepEqual(options, { first: 50, after: "cursor" });
      return {
        nodes: [
          {
            id: "comment",
            body: "Make PR",
            url: "https://linear.app/comment",
            createdAt: new Date(0),
          },
        ],
        pageInfo: { hasNextPage: false },
      };
    },
    async attachments(options: { filter: { url: { eq: string } } }) {
      return { nodes: attachments.filter((entry) => entry.url === options.filter.url.eq) };
    },
  };
  const sdk = {
    async issue(id: string) {
      assert.equal(id, "issue");
      return issue;
    },
    async workflowStates(options: unknown) {
      assert.deepEqual(options, { filter: { team: { id: { eq: "team" } } }, first: 100 });
      return { nodes: [{ id: "doing", name: "In progress", type: "started" }] };
    },
    async updateIssue(id: string, input: unknown) {
      updates.push({ id, input });
      return { success: true };
    },
    async createAttachment(input: { issueId: string; url: string; title: string }) {
      assert.equal(input.issueId, "issue");
      attachmentWrites++;
      attachments.push({ id: "attachment", url: input.url });
      return { success: true };
    },
    async createComment(input: unknown) {
      comments.push(input);
      return { success: true };
    },
    async createAgentActivity(input: { content: { type: string; body: string } }) {
      activities.push(input);
      return { success: true };
    },
    async agentSession() {
      return { externalUrls: [] };
    },
    async updateAgentSession(id: string, input: unknown) {
      sessionUpdates.push({ id, input });
      return { success: true };
    },
  };
  const client = new LinearClient("fixture", sdk as never);
  const publisher = new LinearExecutionPublisher("org", store, async () => client);
  store.bindLinearSession("active-session", "org", "issue");
  const action = (kind: string, attributes: Record<string, string>): ExternalAction => ({
    id: randomUUID(),
    workId: "work",
    executionId: "exec",
    integrationId: "linear:org",
    kind,
    target: { provider: "linear", type: "issue", id: "issue" },
    idempotencyKey: randomUUID(),
    attributes,
  });
  try {
    assert.equal((await client.getIssue("issue")).state?.name, "Todo");
    assert.equal((await client.listIssueComments("issue", "cursor")).comments[0].body, "Make PR");
    await assert.rejects(
      client.updateWorkIssue("issue", { stateId: "other-team-state" }),
      /does not belong/,
    );
    assert.equal(updates.length, 0);
    const update = action("resource.update", { stateId: "doing" });
    await publisher.publish(update, AbortSignal.timeout(1000));
    await publisher.publish(update, AbortSignal.timeout(1000));
    assert.deepEqual(updates, [{ id: "issue", input: { stateId: "doing" } }]);
    const comment = action("resource.comment", { body: "PR ready", delivery: "comment" });
    await publisher.publish(comment, AbortSignal.timeout(1000));
    await publisher.publish(comment, AbortSignal.timeout(1000));
    assert.equal(comments.length, 1);
    assert.equal(activities.length, 0);
    const failure = action("resource.comment", {
      body: "GitHub App identity lookup failed (403)",
      severity: "error",
    });
    await publisher.publish(failure, AbortSignal.timeout(1000));
    await publisher.publish(failure, AbortSignal.timeout(1000));
    assert.equal(activities.length, 1);
    assert.equal(activities[0].content.type, "error");
    const progress = action("resource.comment", { body: "Checking CI", delivery: "progress" });
    await publisher.publish(progress, AbortSignal.timeout(1000));
    await publisher.publish(progress, AbortSignal.timeout(1000));
    const response = action("resource.comment", { body: "CI fixed" });
    await publisher.publish(response, AbortSignal.timeout(1000));
    assert.deepEqual(
      activities.map((activity) => activity.content.type),
      ["error", "thought", "response"],
    );
    const link = action("resource.link", {
      url: "https://github.com/acme/backend/pull/1",
      title: "PR",
    });
    await publisher.publish(link, AbortSignal.timeout(1000));
    await publisher.publish(link, AbortSignal.timeout(1000));
    await publisher.publish(
      { ...link, id: randomUUID(), idempotencyKey: randomUUID() },
      AbortSignal.timeout(1000),
    );
    assert.equal(attachmentWrites, 1);
    assert.deepEqual(sessionUpdates[0], {
      id: "active-session",
      input: {
        addedExternalUrls: [{ label: "PR", url: "https://github.com/acme/backend/pull/1" }],
      },
    });
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
