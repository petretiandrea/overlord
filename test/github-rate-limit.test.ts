import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test from "node:test";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";
import {
  GitHubAppAuth,
  GitHubIssueReplyPublisher,
  GitHubPullRequestPublisher,
} from "@overlord/github";

const signal = () => AbortSignal.timeout(5000);

const reply: ExternalAction = {
  id: randomUUID(),
  integrationId: "github-reply",
  workId: "w1",
  executionId: "e1",
  kind: "reply.post",
  target: { provider: "github", type: "issue", id: "acme/app#7" },
  idempotencyKey: "e1:reply",
  attributes: { body: "done" },
};
const pullRequest: ExternalAction = {
  ...reply,
  integrationId: "github",
  kind: "pull_request.ensure",
  target: { provider: "repository", type: "repository", id: "https://github.com/acme/app.git" },
  idempotencyKey: "e1:pull-request",
  attributes: {
    repository: "https://github.com/acme/app.git",
    head: "overlord/w1",
    base: "main",
    title: "T",
    body: "B",
  },
};
const publishers = [
  { name: "reply", action: reply, Publisher: GitHubIssueReplyPublisher },
  { name: "pull request", action: pullRequest, Publisher: GitHubPullRequestPublisher },
];

/** Answers reads and writes with the given responses and counts the writes. */
function remote(read: () => Response, write: () => Response = () => Response.json({})) {
  const calls = { writes: 0 };
  const request = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method !== "POST") return read();
    calls.writes++;
    return write();
  }) as typeof fetch;
  return { calls, request };
}
const empty = () => Response.json([]);
const answer =
  (status: number, headers: Record<string, string> = {}, message = "no") =>
  () =>
    Response.json({ message }, { status, headers });

async function failureOf(promise: Promise<unknown>): Promise<ExecutionFailure> {
  const error = await promise.then(
    () => assert.fail("expected a failure"),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof ExecutionFailure, String(error));
  return error;
}

const reset = Math.floor(Date.now() / 1000) + 1800;
const limits = [
  {
    name: "a spent primary limit waits for the reset",
    response: answer(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${reset}` }),
    earliest: () => reset * 1000,
  },
  {
    name: "retry-after in seconds is honoured",
    response: answer(429, { "retry-after": "120" }),
    earliest: (before: number) => before + 120_000,
  },
  {
    name: "a secondary limit without headers waits a minute",
    response: answer(403, {}, "You have exceeded a secondary rate limit."),
    earliest: (before: number) => before + 60_000,
  },
];

for (const { name, action, Publisher } of publishers)
  for (const limit of limits)
    for (const stage of ["lookup", "write"] as const)
      test(`GitHub ${name} ${stage}: ${limit.name}`, async () => {
        const { calls, request } =
          stage === "lookup" ? remote(limit.response) : remote(empty, limit.response);
        const before = Date.now();
        const failure = await failureOf(
          new Publisher(async () => "t", request).publish(action, signal()),
        );
        assert.equal(failure.failureClass, "infrastructure");
        assert.equal(failure.safeToRetry, true);
        assert.ok(failure.retryAt! >= limit.earliest(before), `retryAt ${failure.retryAt}`);
        assert.ok(failure.retryAt! <= limit.earliest(Date.now()), `retryAt ${failure.retryAt}`);
        assert.equal(calls.writes, stage === "lookup" ? 0 : 1);
      });

test("a reset already past still waits a minute", async () => {
  const past = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" };
  const { request } = remote(answer(403, past));
  const before = Date.now();
  const failure = await failureOf(
    new GitHubIssueReplyPublisher(async () => "t", request).publish(reply, signal()),
  );
  assert.ok(failure.retryAt! >= before + 60_000);
});

for (const { name, action, Publisher } of publishers) {
  test(`GitHub ${name}: a refusal that is no rate limit stays denied`, async () => {
    const { request } = remote(empty, answer(403, { "x-ratelimit-remaining": "4999" }));
    const failure = await failureOf(
      new Publisher(async () => "t", request).publish(action, signal()),
    );
    assert.equal(failure.failureClass, "policy_denied");
    assert.equal(failure.retryAt, undefined);
  });

  test(`GitHub ${name}: retry-after on an unavailable server is honoured`, async () => {
    const { request } = remote(answer(503, { "retry-after": "90" }));
    const before = Date.now();
    const failure = await failureOf(
      new Publisher(async () => "t", request).publish(action, signal()),
    );
    assert.equal(failure.failureClass, "infrastructure");
    assert.ok(failure.retryAt! >= before + 90_000);
  });
}

const unknownLookups = [
  { name: "the server failed", read: answer(502) },
  { name: "the answer is not a list", read: () => Response.json({}) },
  {
    name: "there are more comments than it reads",
    read: () => Response.json(Array.from({ length: 100 }, (_, id) => ({ id, body: "x" }))),
  },
];
for (const { name, read } of unknownLookups)
  test(`GitHub reply is not posted when ${name}`, async () => {
    const { calls, request } = remote(read);
    const publisher = new GitHubIssueReplyPublisher(async () => "t", request);
    await failureOf(publisher.publish(reply, signal()));
    assert.equal(calls.writes, 0);
    assert.deepEqual(await publisher.verify(reply, signal()), { state: "unknown" });
  });

for (const status of [429, 503])
  test(`retry-after on a ${status} while issuing the token is honoured too`, async (context) => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const dir = await mkdtemp(join(tmpdir(), "overlord-rate-limit-"));
    context.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(
      join(dir, "github-app.json"),
      JSON.stringify({
        appId: "1",
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      }),
    );
    const auth = new GitHubAppAuth(dir, remote(answer(status, { "retry-after": "300" })).request);
    await auth.load();
    const { request } = remote(empty);
    const before = Date.now();
    const failure = await failureOf(
      new GitHubIssueReplyPublisher(async () => {
        const lease = await auth.lease("https://github.com/acme/app.git");
        return lease!.token;
      }, request).publish(reply, signal()),
    );
    assert.equal(failure.safeToRetry, true);
    assert.ok(failure.retryAt! >= before + 300_000);
  });
