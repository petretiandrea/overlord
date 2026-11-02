import assert from "node:assert/strict";
import test from "node:test";
import { LinearClient } from "@overlord/linear";

test("Linear label seed creates missing choices and remains idempotent", async () => {
  const names = new Set(["overlord:provider/codex", "overlord:effort/low"]);
  const sdk = {
    client: {
      request: async (query: string, variables: { name?: string }) => {
        if (query.includes("query OverlordModelLabels")) {
          return {
            issueLabels: {
              nodes: [...names].map((name) => ({ name })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          };
        }
        assert.ok(variables.name);
        names.add(variables.name);
        return { issueLabelCreate: { success: true } };
      },
    },
  } as unknown as ConstructorParameters<typeof LinearClient>[1];
  const client = new LinearClient("token", sdk);

  assert.equal(await client.syncAgentLabels(["gpt-6.1-sol"]), 6);
  assert.equal(await client.syncAgentLabels(["gpt-6.1-sol"]), 0);
  assert.ok(names.has("overlord:model/gpt-6.1-sol"));
  assert.ok(names.has("overlord:effort/xhigh"));
  assert.ok(names.has("overlord:model/default"));
  assert.ok(names.has("overlord:effort/default"));
});
