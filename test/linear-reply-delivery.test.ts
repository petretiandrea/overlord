import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { parseLinearError } from "@linear/sdk";
import type { ExternalAction } from "@overlord/core/domain";
import { LinearClient, LinearExecutionPublisher, LinearStore } from "@overlord/linear";

/** What the SDK throws for an HTTP answer of the Linear API. */
const apiError = (status: number, type?: string) =>
  parseLinearError({
    response: { status, errors: type ? [{ message: type, extensions: { type } }] : [] },
  } as never);
const rateLimited = () => apiError(400, "ratelimited");

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "linear-reply-"));
  const path = join(directory, "state.db");
  const store = new LinearStore(path);
  /** Ids Linear holds, by where they were written. */
  const comments = new Set<string>();
  const activities = new Set<string>();
  const links: string[] = [];
  /** `reject` fails the next write before it happens; `lose` fails it after. */
  const fault: { reject?: Error; lose?: Error; writes: number } = { writes: 0 };
  const write = async (into: Set<string>, id: unknown) => {
    fault.writes++;
    const { reject, lose } = fault;
    fault.reject = fault.lose = undefined;
    if (reject) throw reject;
    const key = typeof id === "string" ? id : randomUUID();
    if (into.has(key)) throw apiError(400, "invalid input");
    into.add(key);
    if (lose) throw lose;
    return { success: true };
  };
  const found = (from: Set<string>, id: string) => ({
    nodes: from.has(id) ? [{ id, body: "Result" }] : [],
  });
  const sdk = {
    createComment: (input: { id?: string }) => write(comments, input.id),
    createAgentActivity: (input: { id?: string }) => write(activities, input.id),
    comments: async (query: { filter: { id: { eq: string } } }) =>
      found(comments, query.filter.id.eq),
    agentActivities: async (query: { filter: { id: { eq: string } } }) =>
      found(activities, query.filter.id.eq),
    issue: async () => ({ attachments: async () => ({ nodes: [] }) }),
    createAttachment: async (input: { url: string }) => {
      await write(new Set(), undefined);
      links.push(input.url);
      return { success: true };
    },
  };
  const client = new LinearClient("fixture", sdk as never);
  const publisher = new LinearExecutionPublisher("org", store, async () => client);
  const action = (
    kind = "resource.comment",
    attributes: Record<string, string> = { body: "Result" },
  ): ExternalAction => ({
    id: randomUUID(),
    workId: "work",
    executionId: "exec",
    integrationId: "linear:org",
    kind,
    target: { provider: "linear", type: "issue", id: "issue" },
    idempotencyKey: "key",
    attributes,
  });
  return {
    path,
    store,
    comments,
    activities,
    links,
    fault,
    publisher,
    action,
    cleanup: async () => {
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const signal = () => AbortSignal.timeout(5000);

for (const [name, error] of [
  ["a rate limit", rateLimited],
  ["a bare HTTP 429", () => apiError(429)],
  ["invalid input", () => apiError(400, "invalid input")],
  ["a refused credential", () => apiError(401, "authentication error")],
] as const)
  test(`a Linear reply is sent again after ${name}`, async () => {
    const f = await fixture();
    try {
      const reply = f.action();
      f.fault.reject = error();
      await assert.rejects(f.publisher.publish(reply, signal()));
      assert.deepEqual(await f.publisher.verify(reply, signal()), { state: "absent" });
      await f.publisher.publish(reply, signal());
      assert.deepEqual([...f.comments], [reply.id]);
    } finally {
      await f.cleanup();
    }
  });

test("a Linear link or an invalid one leaves no claim behind", async () => {
  const f = await fixture();
  try {
    const link = f.action("resource.link", { url: "https://example.com/pr", title: "PR" });
    f.fault.reject = rateLimited();
    await assert.rejects(f.publisher.publish(link, signal()));
    assert.deepEqual(await f.publisher.verify(link, signal()), { state: "absent" });
    await f.publisher.publish(link, signal());
    assert.deepEqual(f.links, ["https://example.com/pr"]);

    const invalid = f.action("resource.link", { url: "http://example.com", title: "PR" });
    await assert.rejects(f.publisher.publish(invalid, signal()), /HTTPS link/);
    await assert.rejects(f.publisher.publish(invalid, signal()), /HTTPS link/);
  } finally {
    await f.cleanup();
  }
});

for (const [route, kind, session] of [
  ["issue comment", "resource.comment", false],
  ["session response", "resource.comment", true],
  ["question on the session", "session.ask", true],
  ["question as a comment", "session.ask", false],
] as const)
  test(`a lost answer to a ${route} is found on Linear, not sent twice`, async () => {
    const f = await fixture();
    try {
      if (session) f.store.bindLinearSession("session", "org", "issue");
      const reply = f.action(kind);
      f.fault.lose = new Error("response lost");
      await assert.rejects(f.publisher.publish(reply, signal()), /response lost/);
      assert.equal((await f.publisher.verify(reply, signal())).state, "delivered");
      await f.publisher.publish(reply, signal());
      assert.equal(f.fault.writes, 1);
    } finally {
      await f.cleanup();
    }
  });

test("a Linear reply that never arrived is verified absent and sent", async () => {
  const f = await fixture();
  try {
    f.store.bindLinearSession("session", "org", "issue");
    const reply = f.action();
    f.fault.reject = new Error("socket hang up");
    await assert.rejects(f.publisher.publish(reply, signal()), /hang up/);
    assert.deepEqual(await f.publisher.verify(reply, signal()), { state: "absent" });
    await f.publisher.publish(reply, signal());
    assert.deepEqual([...f.activities], [reply.id]);
  } finally {
    await f.cleanup();
  }
});

test("an uncertain Linear write that cannot be looked up is never replayed", async () => {
  const f = await fixture();
  try {
    const link = f.action("resource.link", { url: "https://example.com/pr", title: "PR" });
    f.fault.reject = new Error("socket hang up");
    await assert.rejects(f.publisher.publish(link, signal()), /hang up/);
    assert.deepEqual(await f.publisher.verify(link, signal()), { state: "unknown" });
    await assert.rejects(f.publisher.publish(link, signal()), /uncertain/);
    assert.equal(f.fault.writes, 1);
  } finally {
    await f.cleanup();
  }
});

test("a session reply claimed before client ids existed is not assumed absent", async () => {
  const f = await fixture();
  try {
    f.store.bindLinearSession("session", "org", "issue");
    const reply = f.action();
    f.fault.reject = new Error("socket hang up");
    await assert.rejects(f.publisher.publish(reply, signal()));
    // As a release before client ids left it: the activity would carry an id of Linear's own.
    const db = new Database(f.path);
    db.prepare("UPDATE linear_execution_replies SET client_id=0").run();
    db.close();
    assert.deepEqual(await f.publisher.verify(reply, signal()), { state: "unknown" });
    await assert.rejects(f.publisher.publish(reply, signal()), /uncertain/);
    assert.equal(f.fault.writes, 1);
  } finally {
    await f.cleanup();
  }
});
