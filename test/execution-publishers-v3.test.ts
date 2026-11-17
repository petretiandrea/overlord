import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { LinearCommentPublisher } from "@overlord/linear";
import { GitHubPullRequestPublisher } from "@overlord/github";
import type { ExternalAction } from "@overlord/core/domain";

const signal = () => AbortSignal.timeout(5000);
function action(kind: string): ExternalAction {
  return {
    id: randomUUID(),
    integrationId: "outbound",
    workId: "work",
    executionId: "execution",
    kind,
    target: { provider: "linear", type: "issue", id: "issue" },
    idempotencyKey: "execution:comment",
    attributes: { body: "result" },
  };
}

test("Linear adapter retries by server-side UUID after write succeeded but response was lost", async () => {
  const comments = new Map<string, { issueId: string; body: string }>();
  let creates = 0;
  const publisher = new LinearCommentPublisher({
    async findIssueComment(id) {
      return comments.get(id) ?? null;
    },
    async createIssueCommentWithId(id, issueId, body) {
      creates++;
      comments.set(id, { issueId, body });
      throw new Error("response lost");
    },
  });
  const intent = action("resource.comment");
  await publisher.publish(intent, signal());
  await publisher.publish(intent, signal());
  assert.equal(creates, 1);
  assert.equal(comments.size, 1);
  await assert.rejects(
    publisher.publish({ ...intent, target: { ...intent.target, id: "other-issue" } }, signal()),
    /identity conflict/,
  );
  await assert.rejects(publisher.publish(action("unsupported"), signal()), /unsupported/);
});

test("GitHub adapter finds committed PR before retrying POST and rejects unrelated PR ownership", async () => {
  const entries: {
    number: number;
    html_url: string;
    body: string;
    state: string;
    head: { ref: string };
    base: { ref: string };
  }[] = [];
  let writes = 0;
  let lookups = 0;
  const request: typeof fetch = async (_url, options) => {
    if (options?.method === "POST") {
      writes++;
      const body = JSON.parse(String(options.body)) as { body: string; head: string; base: string };
      entries.push({
        number: 1,
        html_url: "https://github.com/owner/repo/pull/1",
        body: body.body,
        state: "open",
        head: { ref: body.head },
        base: { ref: body.base },
      });
      throw new Error("network lost after create");
    }
    lookups++;
    return new Response(JSON.stringify(entries), { status: 200 });
  };
  const publisher = new GitHubPullRequestPublisher(async () => "scoped-token", request);
  const intent = {
    ...action("pull_request.ensure"),
    target: { provider: "repository", type: "repository", id: "https://github.com/owner/repo.git" },
    attributes: {
      repository: "https://github.com/owner/repo.git",
      head: "overlord/work",
      base: "main",
      title: "Result",
      body: "done",
    },
  };
  await assert.rejects(publisher.publish(intent, signal()), /idempotent lookup/);
  assert.equal(
    (await publisher.publish(intent, signal())).url,
    "https://github.com/owner/repo/pull/1",
  );
  assert.equal(writes, 1);
  assert.equal(lookups, 2);
  entries[0].body = "Unrelated pull request";
  await assert.rejects(publisher.publish(intent, signal()), /not owned/);
  await assert.rejects(
    publisher.publish(
      {
        ...intent,
        attributes: { ...intent.attributes, repository: "https://other.example/repo.git" },
      },
      signal(),
    ),
    /scope invalid/,
  );
});
