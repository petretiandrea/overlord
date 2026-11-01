import assert from "node:assert/strict";
import { test } from "node:test";
import { agentAction } from "@overlord/core";

test("Codex action records omit commands and tool payloads", () => {
  const command = agentAction({
    type: "item.completed",
    item: {
      type: "command_execution",
      command: "TOKEN=secret git push",
      output: "secret",
      exit_code: 1,
    },
  });
  assert.deepEqual(command, {
    kind: "command",
    phase: "failed",
    label: "Comando shell",
    detail: "Exit 1",
  });
  assert.doesNotMatch(JSON.stringify(command), /secret|git push/);
  assert.deepEqual(
    agentAction({
      type: "item.completed",
      item: { type: "file_change", changes: [{ path: "private.txt" }] },
    }),
    { kind: "files", phase: "completed", label: "Modifica file", detail: "1 file" },
  );
});

test("ACP tool and permission updates have bounded action records", () => {
  assert.deepEqual(
    agentAction({
      type: "acp.session_update",
      update: { sessionUpdate: "tool_call", title: "secret", status: "completed" },
    }),
    { kind: "tool", phase: "completed", label: "Strumento ACP" },
  );
  assert.deepEqual(agentAction({ type: "agent.permission", decision: "denied" }), {
    kind: "permission",
    phase: "denied",
    label: "Permesso strumento",
    detail: "Negato",
  });
  assert.equal(
    agentAction({
      type: "acp.session_update",
      update: { sessionUpdate: "agent_message_chunk", content: { text: "secret" } },
    }),
    null,
  );
});
