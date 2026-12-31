import assert from "node:assert/strict";
import test from "node:test";
import {
  ConfiguredPostExecution,
  ExplicitExternalWrites,
  defaultExecutionConfig,
  type ExternalAction,
  type ScheduledExecution,
  type TriggerEvent,
  type Work,
} from "@overlord/core/domain";
import { GitHubIssueReplyPublisher } from "@overlord/github";
import { replyFromConfig } from "../src/providers/replies.js";
import { GitHubIssueIntake, githubReply } from "@overlord/github";
import { SlackReplyPublisher, slackReply } from "@overlord/slack";

const work = (reply = slackReply("C1", "1.5")) =>
  ({
    id: "w1",
    integrationId: "manual",
    resource: { provider: "manual", type: "request", id: "r" },
    status: "in_progress",
    route: { policies: { postExecution: { comment: false, reply } } },
  }) as unknown as Work;
const execution = (extra: Partial<ScheduledExecution> = {}) =>
  ({
    id: "e1",
    status: "succeeded",
    attempt: 1,
    output: "Fatto: PR #3",
    ...extra,
  }) as ScheduledExecution;
const config = { ...defaultExecutionConfig, allowedActions: ["reply.post"] };

test("the final result is planned as a reply to the originating thread and scoped to it", () => {
  const [action] = new ConfiguredPostExecution().plan(work(), execution(), null, () => "a1");
  assert.equal(action.kind, "reply.post");
  assert.equal(action.integrationId, "slack");
  assert.deepEqual(action.target, { provider: "slack", type: "thread", id: "C1:1.5" });
  assert.equal(action.attributes.body, "Fatto: PR #3");
  assert.equal(action.idempotencyKey, "e1:reply");

  const approval = new ExplicitExternalWrites();
  approval.authorize(action, work(), config);
  assert.throws(
    () =>
      approval.authorize({ ...action, target: { ...action.target, id: "C9:1.5" } }, work(), config),
    /scope mismatch/,
    "an agent cannot redirect the reply to another channel",
  );
  assert.throws(
    () => approval.authorize({ ...action, integrationId: "github-reply" }, work(), config),
    /scope mismatch/,
  );
  assert.throws(
    () => approval.authorize(action, work(), { ...config, allowedActions: [] }),
    /not authorized/,
  );

  const [failure] = new ConfiguredPostExecution().plan(
    work(),
    execution({ status: "failed", error: "boom" }),
    null,
    () => "a2",
  );
  assert.equal(failure.attributes.severity, "error");
  assert.match(failure.attributes.body, /boom/);
  assert.deepEqual(
    new ConfiguredPostExecution().plan(
      { ...work(), route: { policies: {} } } as Work,
      execution(),
      null,
      () => "a3",
    ),
    [],
  );
});

test("reply destinations from configuration", () => {
  assert.deepEqual(
    replyFromConfig({ provider: "github", repository: "acme/api", issue: 7 }),
    githubReply("acme/api", 7),
  );
  assert.equal(replyFromConfig({ provider: "slack", channel: "C1" })?.target.id, "C1:");
  assert.equal(replyFromConfig(undefined), undefined);
});

test("Slack replies go to the thread, bad targets are refused", async () => {
  const posted: unknown[][] = [];
  const publisher = new SlackReplyPublisher(
    () => "xoxb",
    async (...args) => void posted.push(args.slice(0, 4)),
  );
  const [action] = new ConfiguredPostExecution().plan(work(), execution(), null, () => "a1");
  await publisher.publish(action, new AbortController().signal);
  assert.deepEqual(posted, [["xoxb", "C1", "1.5", "Fatto: PR #3"]]);
  await assert.rejects(
    publisher.publish(
      { ...action, target: { provider: "slack", type: "thread", id: "not a channel:1" } },
      new AbortController().signal,
    ),
    /target invalid/,
  );
  assert.equal(publisher.deliveryGuarantee, "guarded");
});

test("GitHub replies are idempotent through a hidden marker", async () => {
  const comments: { id: number; body: string; html_url: string }[] = [];
  let posts = 0;
  const fetcher = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts++;
      const body = JSON.parse(String(init.body)) as { body: string };
      comments.push({
        id: comments.length + 1,
        body: body.body,
        html_url: "https://github.com/acme/api/issues/7#c",
      });
      return new Response(
        JSON.stringify({ id: comments.length, html_url: "https://github.com/acme/api/issues/7#c" }),
        { status: 201 },
      );
    }
    assert.match(url, /repos\/acme\/api\/issues\/7\/comments/);
    return new Response(JSON.stringify(comments), { status: 200 });
  }) as unknown as typeof fetch;
  const publisher = new GitHubIssueReplyPublisher(async (repository) => {
    assert.equal(repository, "acme/api");
    return "token";
  }, fetcher);
  const [action] = new ConfiguredPostExecution().plan(
    work(githubReply("acme/api", 7)),
    execution(),
    null,
    () => "a1",
  );
  const signal = new AbortController().signal;
  assert.deepEqual(await publisher.verify(action, signal), { state: "absent" });
  const first = await publisher.publish(action, signal);
  assert.equal(posts, 1);
  assert.match(comments[0].body, /^Fatto: PR #3\n\n<!-- overlord-reply:e1:reply -->$/);
  assert.deepEqual(await publisher.publish(action, signal), first, "a retry finds the comment");
  assert.equal(posts, 1);
  assert.equal((await publisher.verify(action, signal)).state, "delivered");
  await assert.rejects(
    publisher.publish(
      { ...action, target: { provider: "github", type: "issue", id: "../x#1" } } as ExternalAction,
      signal,
    ),
    /target invalid/,
  );
});

test("a GitHub issue request replies on the issue unless the channel turns it off", async () => {
  const created: TriggerEvent[] = [];
  const intake = (reply?: boolean) =>
    new GitHubIssueIntake(
      async (event) => {
        created.push(event);
        return { duplicate: false, record: { event, status: "routed", workId: "w", reason: "" } };
      },
      () => ({
        ...defaultExecutionConfig,
        channels: { github: { allowedUsers: ["alice"], reply } },
      }),
    );
  const payload = {
    action: "created",
    repository: { full_name: "acme/api" },
    sender: { login: "alice", type: "User" },
    issue: { number: 7, title: "T", body: "B", html_url: "u" },
    comment: { body: "/overlord fix" },
  };
  await intake().handle("issue_comment", "d1", payload);
  await intake(false).handle("issue_comment", "d2", payload);
  assert.deepEqual(created[0].reply, githubReply("acme/api", 7));
  assert.equal(created[1].reply, null);
  assert.match(
    created[1].input,
    /gh issue comment/,
    "without auto reply the agent is told to comment",
  );
});
