import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { defaultExecutionConfig } from "@overlord/core/domain";
import { GitHubIssueIntake, githubWebhookHttp } from "@overlord/github";
import { slackHttp, verifySlackSignature } from "@overlord/slack";
import { createOverlordServer } from "../src/http/server.js";
import { fixture } from "./fixtures/engine.js";
import { forceStatus } from "./fixtures/work-status.js";

const channel = {
  allowedUsers: ["alice", "U123"],
  allowedRepositories: ["acme/backend"],
};

test("GitHub issues and Slack mentions start Work only for allowed users", async () => {
  const f = await fixture({ channels: { github: channel, slack: channel } });
  const posted: string[] = [];
  const server = createOverlordServer({ apiToken: "t" }, [
    githubWebhookHttp(
      [
        new GitHubIssueIntake(
          (event) => f.service.ingest(event, event.input),
          () => f.settings.execution,
        ),
      ],
      () => "gh",
    ),
    slackHttp({
      signingSecret: "sl",
      botToken: "xoxb-test",
      mayPost: () => true,
      config: () => f.settings.execution.channels?.slack,
      ingest: (event) => f.service.ingest(event, event.input),
      post: async (_token, _channel, thread, text) => void posted.push(thread + ":" + text),
    }),
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const github = async (event: string, delivery: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    return (
      await fetch(base + "/github/webhook", {
        method: "POST",
        headers: {
          "x-github-event": event,
          "x-github-delivery": delivery,
          "x-hub-signature-256": "sha256=" + createHmac("sha256", "gh").update(body).digest("hex"),
        },
        body,
      })
    ).json();
  };
  const slack = async (
    payload: unknown,
    signed = true,
    timestamp = String(Math.floor(Date.now() / 1000)),
  ) => {
    const body = JSON.stringify(payload);
    const signature =
      "v0=" +
      createHmac("sha256", signed ? "sl" : "other")
        .update("v0:" + timestamp + ":" + body)
        .digest("hex");
    return fetch(base + "/slack/events", {
      method: "POST",
      headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature },
      body,
    });
  };
  try {
    const issue = {
      number: 5,
      title: "Crash",
      body: "Stack...",
      html_url: "https://github.com/acme/backend/issues/5",
    };
    const repository = { full_name: "acme/backend" };
    const comment = (user: string, body: string, repo = repository) => ({
      action: "created",
      repository: repo,
      sender: { login: user, type: "User" },
      issue,
      comment: { body },
    });

    assert.equal(
      (await github("issue_comment", "g0", comment("mallory", "/overlord fix"))).reason,
      "user not allowed",
    );
    assert.equal(
      (await github("issue_comment", "g1", comment("alice", "thanks"))).reason,
      "not relevant",
    );
    assert.equal(
      (
        await github(
          "issue_comment",
          "g2",
          comment("alice", "/overlord fix", { full_name: "evil/repo" }),
        )
      ).reason,
      "repository not allowed",
    );
    const created = await github(
      "issue_comment",
      "g3",
      comment("Alice", "/overlord fix the crash"),
    );
    assert.equal(created.reason, "queued");
    const work = f.repository.works.getWork(created.workId)!;
    assert.equal(work.route.profileId, "alpha", "the Intake rule chose the Team");
    assert.equal(work.route.ruleId, "github");
    assert.deepEqual(work.resource, {
      provider: "github",
      type: "issue",
      id: "acme/backend#5",
      display: "acme/backend#5",
      title: "Crash",
    });
    assert.deepEqual(work.route.repositoryHints, ["https://github.com/acme/backend.git"]);
    assert.match(
      f.repository.works.listInputs(work.id)[0].input,
      /fix the crash[\s\S]*published automatically/,
    );
    // The delivery id is not signed: a replay with a new one adds no turn.
    await github("issue_comment", "g3-replayed", comment("Alice", "/overlord fix the crash"));
    assert.equal(f.repository.works.listInputs(work.id).length, 1);
    // Redelivery of the same webhook does not duplicate the Work.
    assert.equal(
      (await github("issue_comment", "g3", comment("Alice", "/overlord fix the crash"))).workId,
      work.id,
    );

    const labeled = await github("issues", "g4", {
      action: "labeled",
      label: { name: "overlord" },
      repository,
      sender: { login: "alice", type: "User" },
      issue,
    });
    assert.equal(labeled.workId, work.id);
    // A second comment on the same issue continues the Work, even after it was completed.
    const stored = f.repository.works.getWork(work.id)!;
    forceStatus(stored, "completed");
    stored.closedAt = new Date(Date.now() - 1000).toISOString();
    f.repository.works.saveWorkState(stored);
    const again = await github("issue_comment", "g5", comment("alice", "/overlord add a test"));
    assert.equal(again.workId, work.id);
    assert.notEqual(f.repository.works.getWork(work.id)!.status, "completed");
    assert.equal(f.repository.works.listInputs(work.id).length, 3, "the redelivery added nothing");
    // The console's follow-up works on a channel Work too.
    await f.commands.followUp(work.id, "and document it", "console-1");
    assert.equal(f.repository.works.listInputs(work.id).length, 4);

    // Slack: bad signature, stale timestamp, handshake, disallowed and allowed users.
    assert.equal((await slack({ type: "url_verification", challenge: "c" }, false)).status, 401);
    assert.equal((await slack({}, true, "1000")).status, 401);
    assert.deepEqual(await (await slack({ type: "url_verification", challenge: "c" })).json(), {
      challenge: "c",
    });
    const mention = (user: string) => ({
      type: "event_callback",
      event_id: "Ev" + user,
      event: {
        type: "app_mention",
        user,
        text: "<@BOT> update the docs",
        channel: "C1",
        ts: "1.1",
      },
    });
    assert.equal((await (await slack(mention("U999"))).json()).status, "ignored");
    const ok = await (await slack(mention("U123"))).json();
    assert.equal(ok.status, "queued");
    assert.match(f.repository.works.listInputs(ok.workId)[0].input, /^update the docs/);
    assert.deepEqual(posted, ["1.1:Picked up (Work " + ok.workId + ")."]);
    // Another mention in the thread continues its Work; Slack redelivering it says and adds nothing.
    const inThread = {
      ...mention("U123"),
      event_id: "Ev2",
      event: { ...mention("U123").event, ts: "2.2", thread_ts: "1.1" },
    };
    assert.equal((await (await slack(inThread)).json()).workId, ok.workId);
    await slack(inThread);
    assert.equal(posted.length, 2);
    assert.equal(f.repository.works.listInputs(ok.workId).length, 2);
    const elsewhere = { ...mention("U123"), event_id: "Ev3" };
    elsewhere.event.ts = "3.3";
    assert.notEqual((await (await slack(elsewhere)).json()).workId, ok.workId);
    assert.equal(verifySlackSignature(Buffer.from("x"), "abc", "v0=0", "sl"), false);
    assert.equal(defaultExecutionConfig.channels, undefined);
  } finally {
    await server.close();
    await f.close();
  }
});

test("a channel request without an Intake rule is parked, and the thread is told", async () => {
  const f = await fixture();
  const posted: string[] = [];
  await f.configuration.updateRouting(
    (settings) => void (settings.intakeRules = []),
    (await f.configuration.load()).revision,
  );
  const server = createOverlordServer({ apiToken: "t" }, [
    slackHttp({
      signingSecret: "sl",
      botToken: "xoxb-test",
      mayPost: () => true,
      config: () => ({ allowedUsers: ["U123"] }),
      ingest: (event) => f.service.ingest(event, event.input),
      post: async (_token, _channel, _thread, text) => void posted.push(text),
    }),
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "Ev1",
      event: { type: "app_mention", user: "U123", text: "hello", channel: "C1", ts: "1.1" },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await fetch(`http://127.0.0.1:${address.port}/slack/events`, {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature":
          "v0=" +
          createHmac("sha256", "sl")
            .update("v0:" + timestamp + ":" + body)
            .digest("hex"),
      },
      body,
    });
    assert.deepEqual(await response.json(), {
      status: "ignored",
      reason: "No intake rule matches the event",
    });
    assert.match(posted[0], /^Not started: No intake rule/);
    assert.equal(f.repository.inbox.countUnroutableEvents(), 1);
  } finally {
    await server.close();
    await f.close();
  }
});
