import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CodexAgent } from "@overlord/codex";
import type { BaseWorkspaceRuntime, ConversationRuntimeTools } from "@overlord/core";

test("conversation tool request becomes structured handoff and lease is revoked", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-conversation-tools-"));
  let closed = false;
  let linearClosed = false;
  const request = {
    kind: "project-execution" as const,
    title: "Implement issue",
    description: "Make changes and tests",
  };
  const tools: ConversationRuntimeTools = {
    async open() {
      return {
        url: "http://host.docker.internal:1234/mcp",
        token: "lease-token",
        request: () => request,
        close: () => {
          closed = true;
        },
      };
    },
  };
  const runtime: BaseWorkspaceRuntime = {
    async runReadOnly(_workspace, output, _home, command, prompt, _onLine, options) {
      assert.equal(command[0], "codex");
      const args = command.slice(1);
      assert.equal(options?.env?.CODEX_HOME, "/agent-home");
      assert.equal(options?.workspaceWritable, true);
      assert.deepEqual(options?.tools, [
        { envVar: "OVERLORD_RUNTIME_TOOL_TOKEN", token: "lease-token" },
        { envVar: "OVERLORD_LINEAR_TOOL_TOKEN", token: "linear-token" },
      ]);
      assert.ok(
        args.includes(
          'mcp_servers.overlord_runtime.bearer_token_env_var="OVERLORD_RUNTIME_TOOL_TOKEN"',
        ),
      );
      assert.ok(
        args.includes(
          'mcp_servers.overlord_linear.bearer_token_env_var="OVERLORD_LINEAR_TOOL_TOKEN"',
        ),
      );
      assert.match(prompt, /no project runtime is needed/);
      assert.ok(args.includes("--model") && args.includes("gpt-6.1-sol"));
      assert.ok(args.includes('model_reasoning_effort="high"'));
      assert.match(prompt, /create_runtime and attach_runtime/);
      assert.match(prompt, /You may edit files, run commands/);
      assert.equal(args.includes("--output-schema"), false);
      await writeFile(
        join(output, "answer.txt"),
        "Procedo.\n\n- Prima verifica\n- Seconda verifica\n",
      );
      return { exitCode: 0, output: "" };
    },
  };
  try {
    const home = join(root, "codex-home");
    await mkdir(home);
    const agent = new CodexAgent(
      root,
      { prepare: async () => ({ source: home }) },
      runtime,
      tools,
      {
        async open() {
          return {
            name: "overlord_linear",
            bearerTokenEnvVar: "OVERLORD_LINEAR_TOOL_TOKEN",
            url: "http://host.docker.internal:5678/mcp",
            token: "linear-token",
            close: () => {
              linearClosed = true;
            },
          };
        },
      },
    );
    const result = await agent.runTurn({
      prompt: "Implementa",
      projectId: "project",
      source: { type: "linear", id: "session-1" },
      agentSelection: { provider: "codex", model: "gpt-6.1-sol", effort: "high" },
      workspace: join(root, "workspace"),
    });
    assert.equal(result.reply, "Procedo.\n\n- Prima verifica\n- Seconda verifica");
    assert.deepEqual(result.environmentRequest, request);
    assert.equal(closed, true);
    assert.equal(linearClosed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent reply stays plain text without output schema or runtime fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-free-reply-"));
  try {
    const home = join(root, "codex-home");
    await mkdir(home);
    const runtime: BaseWorkspaceRuntime = {
      async runReadOnly(_workspace, output, _home, command, prompt, _onLine, options) {
        assert.equal(command[0], "codex");
        const args = command.slice(1);
        assert.equal(options?.env?.CODEX_HOME, "/agent-home");
        assert.equal(options?.workspaceWritable, true);
        assert.match(prompt, /isolated writable workspace/);
        assert.match(prompt, /attach_repository/);
        assert.equal(args.includes("--output-schema"), false);
        await writeFile(
          join(output, "answer.txt"),
          'Analisi libera.\n\n```json\n{"environmentRequest":{"kind":"project-execution"}}\n```\n',
        );
        return { exitCode: 0, output: "" };
      },
    };
    const agent = new CodexAgent(root, { prepare: async () => ({ source: home }) }, runtime);
    const result = await agent.runTurn({ prompt: "Analizza", workspace: join(root, "workspace") });
    assert.match(result.reply, /Analisi libera/);
    assert.match(result.reply, /environmentRequest/);
    assert.equal(result.environmentRequest, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conversation emits Codex events before turn completes", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-live-events-"));
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received: () => void = () => {};
  const firstEvent = new Promise<void>((resolve) => {
    received = resolve;
  });
  try {
    const home = join(root, "codex-home");
    await mkdir(home);
    const runtime: BaseWorkspaceRuntime = {
      async runReadOnly(_workspace, output, _home, _command, _prompt, onLine) {
        onLine('{"type":"turn.started"}');
        await blocked;
        await writeFile(join(output, "answer.txt"), "Done");
        return { exitCode: 0, output: "" };
      },
    };
    const agent = new CodexAgent(root, { prepare: async () => ({ source: home }) }, runtime);
    let completed = false;
    const turn = agent
      .runTurn({ prompt: "Analyze", workspace: join(root, "workspace") }, (event) => {
        assert.deepEqual(event, { type: "turn.started" });
        received();
      })
      .then((result) => {
        completed = true;
        return result;
      });
    await firstEvent;
    assert.equal(completed, false);
    release();
    assert.equal((await turn).reply, "Done");
  } finally {
    release();
    await rm(root, { recursive: true, force: true });
  }
});
