import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentSession } from "@overlord/core";
import { runCodexTurn } from "@overlord/codex";

test("Codex turn failure remains a failed run even when process exits zero", async () => {
  const session: EnvironmentSession = {
    resource: { provider: "fake", id: "runtime-1" },
    run: async (args, options) => {
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("exec")) {
        options?.onLine?.("null");
        options?.onLine?.('{"type":"turn.failed","error":{"message":"Model unavailable"}}');
      }
      return { exitCode: 0, output: "" };
    },
  };

  await assert.rejects(
    () => runCodexTurn(session, "codex", "Do work", () => {}, new AbortController().signal),
    /Model unavailable/,
  );
});

test("missing saved Codex session starts new turn with original task", async () => {
  const calls: string[][] = [];
  const events: unknown[] = [];
  const session: EnvironmentSession = {
    resource: { provider: "fake", id: "runtime-2" },
    run: async (args, options) => {
      calls.push(args);
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("resume"))
        return {
          exitCode: 1,
          output: "Error: thread/resume failed: no rollout found for thread id old-thread",
        };
      if (args.includes("exec")) {
        options?.onLine?.('{"type":"thread.started","thread_id":"new-thread"}');
        options?.onLine?.(
          '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}',
        );
      }
      return { exitCode: 0, output: "" };
    },
  };

  const result = await runCodexTurn(
    session,
    "codex",
    "riprova",
    (event) => events.push(event),
    new AbortController().signal,
    "old-thread",
    "Original task: Fix issue\n\nCurrent instruction: riprova",
  );

  assert.equal(result.threadId, "new-thread");
  assert.equal(result.summary, "Done");
  assert.deepEqual(calls.at(-2)?.slice(-3), ["resume", "old-thread", "riprova"]);
  assert.equal(calls.at(-1)?.at(-1), "Original task: Fix issue\n\nCurrent instruction: riprova");
  assert.ok(events.some((event) => (event as { type?: string }).type === "session.restarted"));
});

test("Codex receives task-scoped MCP configuration", async () => {
  let execArgs: string[] = [];
  const session: EnvironmentSession = {
    resource: { provider: "fake", id: "runtime-3" },
    mcpServers: [
      {
        name: "overlord_linear",
        url: "http://host.docker.internal:1234/mcp",
        bearerTokenEnvVar: "OVERLORD_LINEAR_TOOL_TOKEN",
      },
    ],
    run: async (args) => {
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("exec")) execArgs = args;
      return { exitCode: 0, output: "" };
    },
  };

  await runCodexTurn(session, "codex", "Create follow-up", () => {}, new AbortController().signal);
  assert.ok(
    execArgs.includes('mcp_servers.overlord_linear.url="http://host.docker.internal:1234/mcp"'),
  );
  assert.ok(
    execArgs.includes(
      'mcp_servers.overlord_linear.bearer_token_env_var="OVERLORD_LINEAR_TOOL_TOKEN"',
    ),
  );
  assert.match(execArgs.at(-1) ?? "", /Linear tools are available/);
});

test("Codex receives selected model and effort", async () => {
  let execArgs: string[] = [];
  const session: EnvironmentSession = {
    resource: { provider: "fake", id: "runtime-4" },
    run: async (args) => {
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("exec")) execArgs = args;
      return { exitCode: 0, output: "" };
    },
  };

  await runCodexTurn(
    session,
    "codex",
    "Work",
    () => {},
    new AbortController().signal,
    undefined,
    "Work",
    "gpt-6.1-sol",
    "high",
  );
  assert.ok(execArgs.includes("--model"));
  assert.ok(execArgs.includes("gpt-6.1-sol"));
  assert.ok(execArgs.includes('model_reasoning_effort="high"'));
});

test("host read-only runtime keeps Codex sandbox read-only", async () => {
  let execArgs: string[] = [];
  const session: EnvironmentSession = {
    resource: { provider: "host-readonly", id: "checkout" },
    sandbox: "read-only",
    run: async (args) => {
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("exec")) execArgs = args;
      return { exitCode: 0, output: "" };
    },
  };
  await runCodexTurn(session, "codex", "Inspect", () => {}, new AbortController().signal);
  assert.deepEqual(execArgs.slice(0, 5), ["codex", "exec", "--json", "--sandbox", "read-only"]);
});
