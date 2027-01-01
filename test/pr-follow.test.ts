import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { defaultExecutionConfig } from "@overlord/core/domain";
import { githubWebhookHttp, PullRequestFollower, verifySignature } from "@overlord/github";
import { createOverlordServer } from "../src/http/server.js";
import { fixture } from "./fixtures/engine.js";

test("PR review and failed CI reopen the work through the webhook; bots and unrelated PRs do not", async () => {
  const f = await fixture();
  const secret = "s3cret";
  const plans = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-prf-")), "p.db"),
    (db) => new SqliteTaskRepository(db),
  );
  const follower = new PullRequestFollower(
    f.repository,
    (id, event, alongside) => f.service.signal(id, event, alongside),
    () => ({ ...defaultExecutionConfig }),
    { plans },
  );
  const server = createOverlordServer({ apiToken: "t" }, [
    githubWebhookHttp([follower], () => secret),
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/github/webhook";
  const send = async (event: string, delivery: string, payload: unknown, sign = secret) => {
    const body = JSON.stringify(payload);
    return fetch(url, {
      method: "POST",
      headers: {
        "x-github-event": event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": "sha256=" + createHmac("sha256", sign).update(body).digest("hex"),
      },
      body,
    });
  };
  try {
    const work = await f.service.create({
      prompt: "Fix it",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "pr-follow-1",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    const stored = f.repository.works.getWork(work.id)!;
    stored.pullRequests = [
      {
        url: "https://github.com/acme/backend/pull/7",
        repository: "acme/backend",
        number: 7,
      },
    ];
    f.repository.works.saveWorkState(stored);
    const repository = { full_name: "Acme/Backend" };
    const human = { login: "rev", type: "User" };

    assert.equal((await send("ping", "d0", {}, "wrong")).status, 401);
    assert.equal(verifySignature(Buffer.from("x"), "sha256=00", secret), false);

    const submitted = {
      action: "submitted",
      repository,
      sender: human,
      pull_request: { number: 7, html_url: "https://github.com/acme/backend/pull/7" },
      review: { state: "changes_requested", body: "Rename foo", author_association: "MEMBER" },
    };
    const review = await (await send("pull_request_review", "d1", submitted)).json();
    assert.equal(review.status, "followed");
    assert.match(plans.getPlan(work.id).tasks.at(-1)!.notes, /Rename foo/);

    // The delivery id is not signed: a replay with a new one changes nothing.
    const planned = plans.getPlan(work.id);
    await send("pull_request_review", "d1-replayed", submitted);
    assert.deepEqual(plans.getPlan(work.id), planned);

    // Bot comments and unrelated PRs never wake the agent.
    for (const [event, payload] of [
      [
        "issue_comment",
        {
          action: "created",
          repository,
          sender: { login: "b", type: "Bot" },
          issue: { number: 7, pull_request: {} },
          comment: { body: "x" },
        },
      ],
      [
        "issue_comment",
        {
          action: "created",
          repository,
          sender: human,
          issue: { number: 99, pull_request: {} },
          comment: { body: "x" },
        },
      ],
      [
        "check_run",
        {
          action: "completed",
          repository,
          sender: human,
          check_run: { name: "ci", conclusion: "success", pull_requests: [{ number: 7 }] },
        },
      ],
    ] as const)
      assert.equal(
        (await (await send(event, "ignored-" + event, payload)).json()).status,
        "ignored",
      );

    const ci = await (
      await send("check_run", "d2", {
        action: "completed",
        repository,
        sender: human,
        check_run: {
          name: "ci",
          conclusion: "failure",
          html_url: "https://github.com/acme/backend/runs/1",
          output: { title: "Tests failed", summary: "2 failing" },
          pull_requests: [{ number: 7 }],
        },
      })
    ).json();
    assert.equal(ci.status, "followed");
    assert.match(plans.getPlan(work.id).tasks.at(-1)!.notes, /CI failed[\s\S]*2 failing/);
    assert.equal(f.repository.works.listInputs(work.id).length, 1);
  } finally {
    plans.close();
    await server.close();
    await f.close();
  }
});

test("the GitHub webhook answers 503 until a secret is set, then accepts deliveries signed with it", async () => {
  let secret: string | undefined;
  const handled: string[] = [];
  const server = createOverlordServer({ apiToken: "t" }, [
    githubWebhookHttp(
      [
        {
          handle: async (event) => {
            handled.push(event);
            return { status: "ignored", reason: "test" };
          },
        },
      ],
      () => secret,
    ),
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const send = (sign: string) => {
    const body = JSON.stringify({ zen: "ok" });
    return fetch("http://127.0.0.1:" + address.port + "/github/webhook", {
      method: "POST",
      headers: {
        "x-github-event": "ping",
        "x-github-delivery": "d1",
        "x-hub-signature-256": "sha256=" + createHmac("sha256", sign).update(body).digest("hex"),
      },
      body,
    });
  };
  try {
    assert.equal((await send("anything")).status, 503);
    secret = "set-from-console";
    assert.equal((await send("wrong")).status, 401);
    assert.equal((await send("set-from-console")).status, 200);
    assert.deepEqual(handled, ["ping"]);
  } finally {
    await server.close();
  }
});

test("a PR's own events record how it ended and a person's push, and start nothing", async () => {
  const f = await fixture();
  const plans = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-prf-")), "p.db"),
    (db) => new SqliteTaskRepository(db),
  );
  const follower = new PullRequestFollower(
    f.repository,
    (id, event, alongside) => f.service.signal(id, event, alongside),
    () => ({ ...defaultExecutionConfig }),
    { plans },
  );
  const work = await f.service.create({
    prompt: "Fix it",
    agentId: "developer",
    workspaceId: "empty",
    environmentId: "docker",
    idempotencyKey: "pr-outcome-1",
  });
  const pullRequest = { repository: "acme/backend", number: 7 };
  f.repository.works.saveWorkState({
    ...f.repository.works.getWork(work.id)!,
    pullRequests: [{ url: "https://github.com/acme/backend/pull/7", ...pullRequest }],
  });
  const send = (action: string, sender: string, merged = false) =>
    follower.handle("pull_request", action + sender, {
      action,
      repository: { full_name: "Acme/Backend" },
      sender: { login: sender, type: sender },
      pull_request: { number: 7, merged },
    });
  const recorded = () => f.repository.works.getWork(work.id)!.pullRequests![0];

  await send("synchronize", "Bot");
  assert.equal(recorded().humanCorrection, undefined);
  await send("synchronize", "User");
  assert.equal(recorded().humanCorrection, true);
  await send("closed", "User");
  assert.equal(recorded().outcome?.state, "closed");
  await send("reopened", "User");
  assert.equal(recorded().outcome, undefined);
  await send("closed", "Bot", true);
  assert.equal(recorded().outcome?.state, "merged");
  assert.equal(plans.getPlan(work.id).tasks.length, 0);
});

test("the Work closes when its last pull request ends, and that PR's signals are dropped", async () => {
  const f = await fixture();
  const plans = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-prc-")), "p.db"),
    (db) => new SqliteTaskRepository(db),
  );
  const follower = new PullRequestFollower(
    f.repository,
    (id, event, alongside) => f.service.signal(id, event, alongside),
    () => ({ ...defaultExecutionConfig }),
    { plans, requestClose: (id) => f.scheduler.requestClose(id) },
  );
  try {
    const work = await f.service.create({
      prompt: "Fix it",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "pr-close-1",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    f.repository.works.saveWorkState({
      ...f.repository.works.getWork(work.id)!,
      pullRequests: [7, 8].map((number) => ({
        url: `https://github.com/acme/backend/pull/${number}`,
        repository: "acme/backend",
        number,
      })),
    });
    const repository = { full_name: "acme/backend" };
    const sender = { login: "rev", type: "User" };
    const comment = (delivery: string) =>
      follower.handle("issue_comment", delivery, {
        action: "created",
        repository,
        sender,
        issue: { number: 7, pull_request: {} },
        comment: { body: "Please rename", author_association: "OWNER" },
      });
    const close = (number: number, merged: boolean) =>
      follower.handle("pull_request", `close-${number}`, {
        action: "closed",
        repository,
        sender,
        pull_request: { number, merged },
      });
    const status = () => f.repository.works.getWork(work.id)!.status;

    assert.equal((await comment("c1")).status, "followed");
    await close(7, true);
    assert.equal(plans.getPlan(work.id).tasks.at(-1)!.status, "skipped");
    assert.notEqual(status(), "completed");
    await close(8, false);
    assert.equal(status(), "completed");

    assert.equal((await comment("c2")).reason, "pull request is merged or closed");
    assert.equal(status(), "completed");
    // A redelivery does not close a Work resumed since.
    f.scheduler.retryWork(work.id);
    await close(8, false);
    assert.notEqual(status(), "completed");
  } finally {
    plans.close();
    await f.close();
  }
});

test("a long review and the end of a failed job's log reach the Task whole", async () => {
  const f = await fixture();
  const plans = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-prl-")), "p.db"),
    (db) => new SqliteTaskRepository(db),
  );
  const jobs: number[] = [];
  const follower = new PullRequestFollower(
    f.repository,
    (id, event, alongside) => f.service.signal(id, event, alongside),
    () => ({ ...defaultExecutionConfig }),
    {
      plans,
      jobLog: async (_repository, jobId) => {
        jobs.push(jobId);
        const stamp = "2027-01-01T10:00:00.0000000Z ";
        return [
          "noise ".repeat(2000),
          "\u001b[31mexpected 1, got 2\u001b[0m",
          "##[error]Process completed with exit code 1.",
          "Post job cleanup.",
        ]
          .map((line) => stamp + line)
          .join("\n");
      },
    },
  );
  try {
    const work = await f.service.create({
      prompt: "Fix it",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "pr-log-1",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    f.repository.works.saveWorkState({
      ...f.repository.works.getWork(work.id)!,
      pullRequests: [
        { url: "https://github.com/acme/backend/pull/7", repository: "acme/backend", number: 7 },
      ],
    });
    const repository = { full_name: "Acme/Backend" };
    const sender = { login: "rev", type: "User" };
    await follower.handle("pull_request_review", "r1", {
      action: "submitted",
      repository,
      sender,
      pull_request: { number: 7, html_url: "https://github.com/acme/backend/pull/7" },
      review: {
        state: "changes_requested",
        body: "a".repeat(5000) + " last point",
        author_association: "OWNER",
      },
    });
    await follower.handle("check_run", "ci1", {
      action: "completed",
      repository,
      sender,
      check_run: {
        name: "ci",
        conclusion: "failure",
        details_url: "https://github.com/acme/backend/actions/runs/1/job/42",
        pull_requests: [{ number: 7 }],
      },
    });
    const [task] = plans.getPlan(work.id).tasks;
    assert.deepEqual(jobs, [42]);
    assert.match(task.notes, /last point\nRead the comments/);
    assert.match(task.notes, /> expected 1, got 2\n> ##\[error\]Process completed/);
    assert.doesNotMatch(task.notes, /Post job cleanup|2027-01-01T10|\[31m/);
    assert.match(task.notes, /<ci1>$/);
  } finally {
    plans.close();
    await f.close();
  }
});
