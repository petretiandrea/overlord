import assert from "node:assert/strict";
import test from "node:test";
import { linearInitialPrompt, linearWorkRequest, type LinearIssue } from "@overlord/linear";

const issue: LinearIssue = {
  id: "issue-1",
  identifier: "ENG-42",
  branchName: "fix/eng-42",
  title: "Fix failure",
  description: "Details",
  url: "https://linear.app/example/issue/ENG-42",
  team: { id: "team-1" },
  project: null,
  labels: [],
  linkedPullRequests: ["https://github.com/example/repo/pull/4"],
};

test("Linear routing produces source-neutral work request", () => {
  const prompt = linearInitialPrompt("Investigate", issue);
  assert.equal(
    prompt,
    "Investigate\n\nIssue ENG-42: Fix failure\nDetails\n\nLinked PR: https://github.com/example/repo/pull/4",
  );
  assert.deepEqual(
    linearWorkRequest({
      projectId: "project",
      prompt,
      organizationId: "org-1",
      sessionId: "session-1",
      deliveryId: "delivery-1",
      issueId: issue.id,
      issue,
      agentSelection: { provider: "codex", model: "gpt-6.1-sol" },
      requiredEnvironment: true,
    }),
    {
      projectId: "project",
      prompt,
      source: { type: "linear", id: "session-1", deliveryId: "delivery-1" },
      agentSelection: { provider: "codex", model: "gpt-6.1-sol" },
      workspace: { affinityKey: "linear:org-1:issue-1", branchName: "fix/eng-42" },
      requiredEnvironment: "project-execution",
    },
  );
});

test("Linear request without issue has no workspace affinity", () => {
  assert.deepEqual(
    linearWorkRequest({
      projectId: "project",
      prompt: "Saved prompt",
      organizationId: "org-1",
      sessionId: "session-1",
      deliveryId: "delivery-2",
      issueId: null,
      issue: null,
      agentSelection: null,
      requiredEnvironment: false,
    }),
    {
      projectId: "project",
      prompt: "Saved prompt",
      source: { type: "linear", id: "session-1", deliveryId: "delivery-2" },
      agentSelection: null,
      workspace: {},
    },
  );
});
