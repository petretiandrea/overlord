import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ExternalActionPublisher } from "@overlord/core/application";
import type { ExternalAction } from "@overlord/core/domain";
import { GitHubPullRequestPublisher } from "@overlord/github";
import { LinearCommentPublisher } from "@overlord/linear";

const signal = () => AbortSignal.timeout(5000);

interface Scenario {
  name: string;
  action: ExternalAction;
  /** Builds a publisher over a fake remote; `writes()` counts remote creations. */
  make(options?: { failReads?: boolean }): { publisher: ExternalActionPublisher; writes(): number };
}

const linearAction: ExternalAction = {
  id: randomUUID(),
  integrationId: "linear:org",
  workId: "w1",
  executionId: "e1",
  kind: "resource.comment",
  target: { provider: "linear", type: "issue", id: "issue-1" },
  idempotencyKey: "e1:comment",
  attributes: { body: "done" },
};
const githubAction: ExternalAction = {
  id: randomUUID(),
  integrationId: "github",
  workId: "w1",
  executionId: "e1",
  kind: "pull_request.ensure",
  target: { provider: "repository", type: "repository", id: "https://github.com/acme/app.git" },
  idempotencyKey: "e1:pull-request:c1",
  attributes: {
    repository: "https://github.com/acme/app.git",
    head: "overlord/w1",
    base: "main",
    title: "T",
    body: "B",
  },
};

const scenarios: Scenario[] = [
  {
    name: "Linear comment",
    action: linearAction,
    make({ failReads } = {}) {
      const comments = new Map<string, { issueId: string; body: string }>();
      let writes = 0;
      return {
        writes: () => writes,
        publisher: new LinearCommentPublisher({
          async findIssueComment(id) {
            if (failReads) throw new Error("network down");
            return comments.get(id) ?? null;
          },
          async createIssueCommentWithId(id, issueId, body) {
            writes++;
            comments.set(id, { issueId, body });
          },
        }),
      };
    },
  },
  {
    name: "GitHub pull request",
    action: githubAction,
    make({ failReads } = {}) {
      const pulls: Record<string, unknown>[] = [];
      let writes = 0;
      const request = (async (url: string | URL | Request, init?: RequestInit) => {
        if (failReads) return new Response("boom", { status: 502 });
        if (init?.method === "POST") {
          writes++;
          const body = JSON.parse(String(init.body));
          pulls.push({
            number: 12,
            state: "open",
            html_url: "https://github.com/acme/app/pull/12",
            head: { ref: body.head },
            base: { ref: body.base },
            body: body.body,
          });
          return Response.json(pulls.at(-1), { status: 201 });
        }
        void url;
        return Response.json(pulls);
      }) as typeof fetch;
      return {
        writes: () => writes,
        publisher: new GitHubPullRequestPublisher(async () => "t", request),
      };
    },
  },
];

for (const scenario of scenarios) {
  test(`${scenario.name} publisher contract: idempotent publish and honest verify`, async () => {
    const { publisher, writes } = scenario.make();
    assert.equal(publisher.supports(scenario.action.kind), true);
    assert.equal(publisher.supports("something.else"), false);
    assert.equal(publisher.deliveryGuarantee, "idempotent");
    assert.equal(
      await publisher.publish({ ...scenario.action, kind: "x" }, signal()).then(
        () => "accepted",
        () => "rejected",
      ),
      "rejected",
    );

    // Before delivery the remote has nothing; verify reports absence without writing.
    assert.equal((await publisher.verify!(scenario.action, signal())).state, "absent");
    assert.equal(writes(), 0);

    const first = await publisher.publish(scenario.action, signal());
    const second = await publisher.publish(scenario.action, signal());
    assert.deepEqual(second, first, "a retry returns the same receipt");
    assert.equal(writes(), 1, "a retry never writes twice");

    const verified = await publisher.verify!(scenario.action, signal());
    assert.equal(verified.state, "delivered");
    assert.ok(first);
    assert.equal(verified.receipt?.externalId, first.externalId);
  });

  test(`${scenario.name} verify never reports absence when the remote cannot be read`, async () => {
    const { publisher } = scenario.make({ failReads: true });
    const outcome = await publisher.verify!(scenario.action, signal()).then(
      (value) => value.state,
      () => "error",
    );
    assert.notEqual(outcome, "absent");
    assert.notEqual(outcome, "delivered");
  });
}
