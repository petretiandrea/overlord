import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import type { EnvironmentSession } from "@overlord/core";
import { resolveCodexModel, runCodexTurn } from "@overlord/codex";

const catalogServer = `
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) >= 0) {
    const frame = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (frame.id === 1) process.stdout.write(JSON.stringify({id:1,result:{}})+'\\n');
    if (frame.id === 2) process.stdout.write(JSON.stringify({id:2,result:{data:[
      {model:'gpt-model',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[
        {reasoningEffort:'low'},{reasoningEffort:'medium'},{reasoningEffort:'high'}
      ]}
    ]}})+'\\n');
  }
});`;

test("Codex validates model and effort against runtime catalog before execution", async () => {
  let execArgs: string[] = [];
  const events: unknown[] = [];
  const session: EnvironmentSession = {
    resource: { provider: "fake", id: "catalog-runtime" },
    open: () => spawn(process.execPath, ["-e", catalogServer], { stdio: ["pipe", "pipe", "pipe"] }),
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
    (event) => events.push(event),
    new AbortController().signal,
    undefined,
    "Work",
    "gpt-model",
    "high",
  );
  assert.ok(execArgs.includes("gpt-model"));
  assert.ok(execArgs.includes('model_reasoning_effort="high"'));
  assert.ok(
    events.some(
      (event) =>
        (event as { type?: string; validated?: boolean }).type === "agent.selection" &&
        (event as { validated?: boolean }).validated === true,
    ),
  );
  execArgs = [];
  await assert.rejects(
    () =>
      runCodexTurn(
        session,
        "codex",
        "Work",
        () => {},
        new AbortController().signal,
        undefined,
        "Work",
        "gpt-model",
        "xhigh",
      ),
    /does not support effort xhigh/,
  );
  assert.deepEqual(execArgs, []);
});

test("Codex default resolves from catalog without forcing CLI flags", () => {
  assert.deepEqual(
    resolveCodexModel([
      { id: "gpt-model", efforts: ["medium"], defaultEffort: "medium", isDefault: true },
    ]),
    { model: "gpt-model", effort: "medium" },
  );
});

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

test("project agent continues in attached runtime after requesting another environment", async () => {
  const prompts: string[] = [];
  const session: EnvironmentSession = {
    resource: { provider: "docker", id: "container-1" },
    sandbox: "container",
    run: async (args, options) => {
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("exec")) {
        prompts.push(args.at(-1) ?? "");
        options?.onLine?.('{"type":"thread.started","thread_id":"project-thread"}');
        options?.onLine?.(
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "agent_message",
              text:
                prompts.length === 1
                  ? '```json\n{"environmentRequest":{"kind":"project-execution","title":"work","description":"do work"}}\n```'
                  : "Implemented and tested",
            },
          }),
        );
      }
      return { exitCode: 0, output: "" };
    },
  };
  const result = await runCodexTurn(
    session,
    "codex",
    "Implement issue",
    () => {},
    new AbortController().signal,
  );
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /already provisioned this project environment/);
  assert.match(prompts[1], /Implement the requested task in \/workspace now/);
  assert.equal(result.summary, "Implemented and tested");
  assert.equal(result.threadId, "project-thread");
});

test("repeated environment request fails project run", async () => {
  const session: EnvironmentSession = {
    resource: { provider: "docker", id: "container-1" },
    sandbox: "container",
    run: async (args, options) => {
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("exec"))
        options?.onLine?.(
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "agent_message",
              text: '{"environmentRequest":{"kind":"project-execution"}}',
            },
          }),
        );
      return { exitCode: 0, output: "" };
    },
  };
  await assert.rejects(
    () => runCodexTurn(session, "codex", "Implement issue", () => {}, new AbortController().signal),
    /already provisioned/,
  );
});
