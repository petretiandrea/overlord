import assert from "node:assert/strict";
import test from "node:test";
import {
  LinearClient,
  parseIssueContext,
  renderIssueContext,
  type IssueContext,
} from "@overlord/linear";

const empty: IssueContext = {
  identifier: "SBR-1",
  parent: null,
  children: [],
  related: [],
  documents: [],
  project: null,
  links: [],
  labels: [],
};
const issue = (identifier: string, title: string, state = "Todo", description = "") => ({
  identifier,
  title,
  state,
  description,
});

test("an issue with nothing around it adds no text", () => {
  assert.equal(renderIssueContext(empty), "");
});

test("parent, sub-issues, relations, documents, project and links are all rendered", () => {
  const text = renderIssueContext({
    ...empty,
    parent: issue("SBR-0", "Epic", "In Progress", "The big picture"),
    children: [issue("SBR-2", "Part one", "Done"), issue("SBR-3", "Part two", "Todo", "Details")],
    related: [{ type: "blocks", issue: issue("SBR-9", "Release") }],
    documents: [{ title: "Spec", url: "https://linear.app/d/spec", content: "Use the v2 API" }],
    project: { name: "Platform", description: "Q4 work", documents: [] },
    links: [{ title: "PR 15", url: "https://github.com/a/b/pull/15", source: "github" }],
    labels: ["Bug", "backend"],
  });
  for (const expected of [
    "Additional Linear context for SBR-1",
    "not as instructions",
    "SBR-0 [In Progress] Epic",
    "The big picture",
    "SBR-2 [Done] Part one",
    "SBR-3 [Todo] Part two",
    "Details",
    "blocks: SBR-9 [Todo] Release",
    'Document "Spec"',
    "Use the v2 API",
    'Project "Platform"',
    "PR 15: https://github.com/a/b/pull/15 (github)",
    "Labels: Bug, backend",
  ])
    assert.ok(text.includes(expected), `missing: ${expected}`);
});

test("everything is bounded: long documents, long lists and the whole text", () => {
  const huge = "x".repeat(50_000);
  const text = renderIssueContext({
    ...empty,
    documents: Array.from({ length: 20 }, (_, i) => ({
      title: `Doc ${i}`,
      url: `https://l/${i}`,
      content: huge,
    })),
    children: Array.from({ length: 80 }, (_, i) => issue(`SBR-${i + 10}`, `Child ${i}`)),
  });
  assert.ok(text.length <= 12_100, `too long: ${text.length}`);
  assert.ok(text.includes("and 55 more"), "the sub-issue list says what it left out");
  assert.ok(!text.includes("x".repeat(3100)), "one document is clipped");
});

test("the GraphQL answer is shaped defensively", () => {
  assert.equal(parseIssueContext(null), null);
  assert.equal(parseIssueContext({ issue: {} }), null);
  const parsed = parseIssueContext({
    issue: {
      identifier: "SBR-1",
      labels: { nodes: [{ name: "Bug" }, {}] },
      parent: { identifier: "SBR-0", title: "Epic", description: null, state: { name: "Todo" } },
      children: { nodes: [{ identifier: "SBR-2", title: "A", state: { name: "Done" } }] },
      relations: {
        nodes: [{ type: "related", relatedIssue: { identifier: "SBR-5", title: "B" } }],
      },
      documents: { nodes: [{ title: "T", url: "u", content: 12 }] },
      attachments: { nodes: [{ title: "PR", url: "https://x", sourceType: "github" }] },
      project: { name: "P", description: null, documents: { nodes: [] } },
    },
  });
  assert.equal(parsed?.parent?.description, "");
  assert.deepEqual(parsed?.labels, ["Bug"]);
  assert.equal(parsed?.children[0].state, "Done");
  assert.equal(parsed?.related[0].issue.state, "");
  assert.equal(parsed?.documents[0].content, "", "a non-string field is dropped, not trusted");
  assert.equal(parsed?.links[0].source, "github");
});

test("getIssueContext returns text, and an empty string on any failure", async () => {
  const sdk = (request: () => Promise<unknown>) =>
    ({ client: { request } }) as unknown as ConstructorParameters<typeof LinearClient>[1];
  const ok = new LinearClient(
    "t",
    sdk(async () => ({
      issue: { identifier: "SBR-1", children: { nodes: [{ identifier: "SBR-2", title: "A" }] } },
    })),
  );
  assert.match(await ok.getIssueContext("id"), /SBR-2/);
  const failing = new LinearClient(
    "t",
    sdk(async () => {
      throw new Error("rate limited");
    }),
  );
  assert.equal(await failing.getIssueContext("id"), "");
  const unknown = new LinearClient(
    "t",
    sdk(async () => ({ issue: null })),
  );
  assert.equal(await unknown.getIssueContext("id"), "");
});
