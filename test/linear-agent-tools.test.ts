import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Store } from "@overlord/core";
import type { LinearAdapter } from "../packages/linear/src/adapter.js";
import { LinearAgentTools } from "../packages/linear/src/agent-tools.js";

test("Linear MCP tools use host credentials and allow installation-scoped GraphQL", async () => {
  const calls: unknown[] = [];
  const client = {
    async getSession(sessionId: string) {
      assert.equal(sessionId, "session-1");
      return { issue: { id: "issue-1", team: { id: "team-1" }, title: "Current" } };
    },
    async teamStatuses(teamId: string) {
      assert.equal(teamId, "team-1");
      return [{ id: "state-1", name: "In Progress" }];
    },
    async createIssue(...args: unknown[]) {
      calls.push(["create", ...args]);
      return { identifier: "T-2" };
    },
    async updateIssue(...args: unknown[]) {
      calls.push(["update", ...args]);
      return { identifier: "T-1" };
    },
    async addIssueComment(...args: unknown[]) {
      calls.push(["comment", ...args]);
    },
    async graphql(...args: unknown[]) {
      calls.push(["graphql", ...args]);
      return { issues: { nodes: [] } };
    },
  };
  const adapter = { agentToolClient: async () => client } as unknown as LinearAdapter;
  const store = {
    getTask: (id: string) => {
      assert.equal(id, "task-1");
      return { workspaceId: "workspace-1", sourceType: "linear", sourceId: "session-1" };
    },
    getTaskForWorkspace: (id: string) => {
      assert.equal(id, "workspace-1");
      return { sourceType: "linear", sourceId: "session-1" };
    },
  } as unknown as Store;
  const tools = new LinearAgentTools(store, () => adapter);
  try {
    const lease = await tools.open("/tmp/workspace-1/repo", "task-1");
    assert.ok(lease);
    const url = lease.url.replace("host.docker.internal", "127.0.0.1");
    const request = (method: string, params?: object, token = lease.token) =>
      fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });

    assert.equal((await request("tools/list", {}, "wrong")).status, 401);
    assert.equal(
      (
        await request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        })
      ).status,
      200,
    );
    const listed = await (await request("tools/list", {})).json();
    assert.deepEqual(
      listed.result.tools.map((tool: { name: string }) => tool.name),
      [
        "get_current_issue",
        "linear_graphql",
        "create_issue",
        "update_current_issue",
        "add_current_issue_comment",
      ],
    );
    const current = await (
      await request("tools/call", { name: "get_current_issue", arguments: {} })
    ).json();
    assert.deepEqual(JSON.parse(current.result.content[0].text).availableStatuses, [
      { id: "state-1", name: "In Progress" },
    ]);
    const created = await (
      await request("tools/call", {
        name: "create_issue",
        arguments: { title: "Follow-up", description: "Details" },
      })
    ).json();
    assert.equal(created.result.content[0].text, '{"identifier":"T-2"}');
    await request("tools/call", {
      name: "create_issue",
      arguments: { title: "Child", description: "Details", asSubissue: true },
    });
    await request("tools/call", {
      name: "update_current_issue",
      arguments: { title: "New title", status: "in progress" },
    });
    await request("tools/call", {
      name: "add_current_issue_comment",
      arguments: { body: "Note" },
    });
    const graphql = await (
      await request("tools/call", {
        name: "linear_graphql",
        arguments: { query: "query { issues { nodes { id } } }" },
      })
    ).json();
    assert.deepEqual(JSON.parse(graphql.result.content[0].text), { issues: { nodes: [] } });
    assert.deepEqual(calls, [
      ["create", "team-1", "Follow-up", "Details", undefined],
      ["create", "team-1", "Child", "Details", "issue-1"],
      ["update", "issue-1", { title: "New title", description: undefined, stateId: "state-1" }],
      ["comment", "issue-1", "Note"],
      ["graphql", "query { issues { nodes { id } } }", {}],
    ]);

    lease.close();
    assert.equal((await request("tools/list", {})).status, 401);

    const conversationLease = await tools.openSession("session-1");
    const comment = await (
      await request(
        "tools/call",
        { name: "add_current_issue_comment", arguments: { body: "Exploratory note" } },
        conversationLease.token,
      )
    ).json();
    assert.equal(comment.result.content[0].text, '{"ok":true}');
    assert.deepEqual(calls.at(-1), ["comment", "issue-1", "Exploratory note"]);
    conversationLease.close();
    assert.equal((await request("tools/list", {}, conversationLease.token)).status, 401);
  } finally {
    await tools.close();
  }
});

test("Linear capability reattaches after process restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-linear-recovery-"));
  const adapter = {
    agentToolClient: async () => ({
      getSession: async () => ({ issue: { id: "issue-1", team: { id: "team-1" } } }),
    }),
  } as unknown as LinearAdapter;
  const store = {} as Store;
  const first = new LinearAgentTools(store, () => adapter, root);
  let second: LinearAgentTools | undefined;
  try {
    const original = await first.openSession("session-1", "run-1");
    await first.close();
    second = new LinearAgentTools(store, () => adapter, root);
    await second.recoverLeases();
    const restored = await second.openSession("session-1", "run-1");
    assert.equal(restored.token, original.token);
    const response = await fetch(restored.url.replace("host.docker.internal", "127.0.0.1"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${restored.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(response.status, 200);
    restored.close();
  } finally {
    await second?.close();
    await first.close();
    rmSync(root, { recursive: true, force: true });
  }
});
