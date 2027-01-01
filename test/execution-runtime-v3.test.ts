import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "@overlord/core";
import { CodexRuntime } from "@overlord/codex";
import type { RuntimeCommand } from "@overlord/codex";
import type {
  AgentRuntime as RuntimePort,
  AgentRunRequest as RunRequest,
} from "@overlord/core/application";
import { IngestEvent } from "@overlord/core/application";
import { EnvironmentError, ExecutionFailure } from "@overlord/core/domain";
import type { RuntimeActivity } from "@overlord/core/domain";
import { FakeRuntime } from "./fixtures/executions.js";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

function request(): RunRequest {
  const repository = new MemoryIngestionRepository();
  new IngestEvent(memoryStores(repository), config(), randomUUID).execute(event());
  const work = repository.works[0];
  return {
    executionId: randomUUID(),
    work,
    session: repository.sessions[0],
    environment: {
      id: "compute",
      backend: "compute-x",
      providerResourceId: "opaque",
      definitionId: "go",
      definitionVersion: 1,
      fingerprint: "fingerprint",
      scope: { kind: "work", key: work.id, tenantId: work.integrationId },
      state: "busy",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    },
    workspace: {
      id: "workspace",
      workId: work.id,
      definitionId: "alpha",
      location: "opaque-workspace",
      artifactRef: null,
    },
    context: "task",
    instructions: "Trusted instructions",
  };
}

function protocolRuntime(events: unknown[], exitCode = 0) {
  return new CodexRuntime(
    async (_run, command) => {
      if (command.executable === "codex" && command.args[0] === "login")
        return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (command.executable !== "codex" || command.args[0] !== "exec")
        return { exitCode: 0, output: "" };
      const output = events.map((event) => JSON.stringify(event)).join("\n");
      output.split("\n").forEach((line) => command.onLine?.(line));
      return { exitCode, output };
    },
    async () => ({ authJson: '{"access_token":"runtime-secret-token"}' }),
  );
}

test("native GitHub runtime installs working helper files and scoped credential environment", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-gh-runtime-"));
  const runtime = new CodexRuntime(
    async (_request, command, signal) => {
      if (command.executable === "node")
        return run(process.execPath, command.args, {
          input: JSON.stringify({ ...JSON.parse(command.input!), home: directory }),
          signal,
        });
      if (command.executable === "codex" && command.args[0] === "exec") {
        assert.equal(
          command.environment.GIT_CONFIG_VALUE_2,
          "!node /tmp/overlord-codex/github-access.cjs credential",
        );
        assert.equal(
          command.environment.OVERLORD_GITHUB_CREDENTIALS_URL,
          "http://overlord/execution-github-credentials",
        );
        assert.equal(command.environment.GH_TOKEN, undefined);
        return { exitCode: 0, output: '{"type":"turn.completed","summary":"Done"}' };
      }
      return { exitCode: 0, output: command.args[0] === "login" ? "Logged in using ChatGPT" : "" };
    },
    async () => ({
      authJson: "{}",
      tools: {
        url: "http://overlord/execution-tools",
        githubCredentialsUrl: "http://overlord/execution-github-credentials",
        token: "execution-fixture",
        release() {},
      },
    }),
  );
  try {
    await runtime.start(request(), AbortSignal.timeout(5000));
    const wrapper = await readFile(join(directory, "bin", "gh"), "utf8");
    assert.equal(wrapper, `#!/bin/sh\nexec node ${directory}/github-access.cjs "$@"\n`);
    const helper = await readFile(join(directory, "github-access.cjs"), "utf8");
    assert.doesNotMatch(helper, /execution-fixture/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Codex receives official Linear proxy configuration and only execution-scoped token", async () => {
  let observed = false;
  const runtime = new CodexRuntime(
    async (_request, command) => {
      if (command.executable !== "codex" || command.args[0] !== "exec")
        return {
          exitCode: 0,
          output: command.args[0] === "login" ? "Logged in using ChatGPT" : "",
        };
      observed = true;
      const args = command.args.join("\n");
      assert.match(args, /mcp_servers.linear.url="http:\/\/overlord\/execution-mcp\/linear"/);
      assert.match(args, /mcp_servers.linear.required=true/);
      assert.match(
        args,
        /mcp_servers.linear.bearer_token_env_var="OVERLORD_REPOSITORY_TOOLS_TOKEN"/,
      );
      assert.doesNotMatch(args, /execution-secret-token/);
      assert.equal(command.environment.OVERLORD_REPOSITORY_TOOLS_TOKEN, "execution-secret-token");
      return { exitCode: 0, output: '{"type":"turn.completed","summary":"Done"}' };
    },
    async () => ({
      authJson: "{}",
      tools: {
        url: "http://overlord/execution-tools",
        mcpServers: [
          { name: "linear", url: "http://overlord/execution-mcp/linear", instructions: "Linear" },
        ],
        token: "execution-secret-token",
        release() {},
      },
    }),
  );
  await runtime.start(request(), AbortSignal.timeout(5000));
  assert.equal(observed, true);
});

test("Codex streams public progress, excludes reasoning/tool data and forwards no final response twice", async () => {
  const runtime = protocolRuntime([
    {
      type: "item.completed",
      item: { id: "private", type: "reasoning", text: "Private reasoning" },
    },
    {
      type: "item.completed",
      item: { id: "progress", type: "agent_message", text: "Checking runtime-secret-token" },
    },
    {
      type: "item.started",
      item: {
        id: "tool",
        type: "command_execution",
        command: "API_KEY=abc123 npm test runtime-secret-token",
      },
    },
    {
      type: "item.completed",
      item: { id: "tool", type: "command_execution", aggregated_output: "secret result" },
    },
    {
      type: "item.started",
      item: { id: "mcp", type: "mcp_tool_call", server: "linear", tool: "get_issue" },
    },
    { type: "item.started", item: { id: "other", type: "file_change" } },
    { type: "item.completed", item: { id: "final", type: "agent_message", text: "Done" } },
    { type: "turn.completed" },
  ]);
  const activity: RuntimeActivity[] = [];
  const result = await runtime.start(request(), AbortSignal.timeout(5000), (event) =>
    activity.push(event),
  );
  assert.equal(result.output, "Done");
  assert.deepEqual(
    activity.filter((event) => event.kind === "message" && event.forward),
    [{ kind: "message", id: "progress", text: "Checking [REDACTED]", forward: true }],
  );
  assert.equal(activity.filter((event) => event.kind === "message" && !event.forward).length, 2);
  assert.doesNotMatch(
    JSON.stringify(activity),
    /Private reasoning|abc123|secret result|runtime-secret-token/,
  );
  // This backend reports lines both as they come and in its final output, hence the first three.
  assert.deepEqual(
    activity
      .flatMap((event) =>
        event.kind === "tool" && event.status === "running" ? [[event.label, event.detail]] : [],
      )
      .slice(0, 3),
    [
      ["Terminal", "API_KEY=[REDACTED] npm test [REDACTED]"],
      ["Connected tool", "linear.get_issue"],
      ["Agent tool", undefined],
    ],
  );
});

for (const type of ["turn.failed", "error"])
  test(`Codex preserves redacted ${type} protocol cause`, async () => {
    const runtime = protocolRuntime(
      [
        type === "turn.failed"
          ? { type, error: { message: "Quota runtime-secret-token" } }
          : { type, message: "Quota runtime-secret-token" },
      ],
      1,
    );
    await assert.rejects(
      runtime.start(request(), AbortSignal.timeout(5000)),
      /Codex turn failed: Quota \[REDACTED\]/,
    );
  });

function harness(kind: "fake" | "codex", text = "done") {
  let started!: () => void;
  const longStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      started();
    });
  if (kind === "fake") {
    const runtime = new FakeRuntime();
    runtime.run = async (run, signal) => {
      if (run.context === "WAIT") return wait(signal);
      return {
        output: text,
        handle: { namespace: run.work.route.agent.runtime, value: "fake-session" },
      };
    };
    return { runtime: runtime as RuntimePort, longStarted };
  }
  let hasSession = false;
  const execute: RuntimeCommand = async (run, command, signal) => {
    signal.throwIfAborted();
    if (command.executable === "sh")
      return {
        exitCode: command.args.some((arg) => arg.includes("find")) && !hasSession ? 1 : 0,
        output: "",
      };
    assert.equal(command.environment.GIT_AUTHOR_NAME, "overlord-test[bot]");
    assert.equal(command.environment.GIT_COMMITTER_NAME, "overlord-test[bot]");
    assert.equal(
      command.environment.GIT_AUTHOR_EMAIL,
      "12345+overlord-test[bot]@users.noreply.github.com",
    );
    assert.equal(command.environment.GIT_COMMITTER_EMAIL, command.environment.GIT_AUTHOR_EMAIL);
    assert.equal(command.environment.GH_TOKEN, undefined);
    if (command.args[0] === "--version") return { exitCode: 0, output: "codex fixture" };
    if (command.args[0] === "login") return { exitCode: 0, output: "Logged in using ChatGPT" };
    assert.ok(command.input!.startsWith("Persisted work progress"));
    assert.ok(command.input!.endsWith(run.context));
    assert.equal(command.args.at(-1), "-");
    if (run.context === "WAIT") return wait(signal);
    hasSession = true;
    for (const line of [
      JSON.stringify({ type: "thread.started", thread_id: "native-session" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }),
      JSON.stringify({ type: "turn.completed" }),
    ])
      command.onLine?.(line);
    return { exitCode: 0, output: '{"type":"turn.completed"}\n' };
  };
  return {
    runtime: new CodexRuntime(execute, async () => ({
      authJson: '{"tokens":{"access_token":"runtime-secret-token"}}',
      gitIdentity: {
        name: "overlord-test[bot]",
        email: "12345+overlord-test[bot]@users.noreply.github.com",
      },
    })) as RuntimePort,
    longStarted,
  };
}

for (const kind of ["fake", "codex"] as const)
  test(`${kind} runtime contract: start/resume, opaque handles and cancellation`, async () => {
    const { runtime, longStarted } = harness(kind);
    const run = request();
    const signal = AbortSignal.timeout(5000);
    assert.equal(await runtime.validateHandle(run, signal), false);
    const first = await runtime.start(run, signal);
    assert.equal(first.output, "done");
    assert.ok(first.handle);
    const resumed = {
      ...run,
      executionId: randomUUID(),
      session: { ...run.session, handle: first.handle },
    };
    assert.equal(await runtime.validateHandle(resumed, signal), true);
    assert.equal((await runtime.resume(resumed, signal)).output, "done");
    await assert.rejects(
      runtime.resume({ ...run, session: { ...run.session, handle: null } }, signal),
    );
    const long = { ...run, executionId: randomUUID(), context: "WAIT" };
    const promise = runtime.start(long, signal);
    const rejected = assert.rejects(promise);
    await longStarted;
    await runtime.cancel(long.executionId, signal);
    await rejected;
  });

test("Codex adapter redacts injected credentials from persisted final output", async () => {
  const { runtime } = harness("codex", "Output runtime-secret-token");
  const result = await runtime.start(request(), AbortSignal.timeout(5000));
  assert.equal(result.output, "Output [REDACTED]");
});

test("Codex rejects generic identity and releases scoped tools before starting commands", async () => {
  let released = false;
  const runtime = new CodexRuntime(
    async () => {
      throw Error("must not execute");
    },
    async () => ({
      authJson: "{}",
      gitIdentity: { name: "Overlord", email: "overlord@users.noreply.github.com" },
      tools: {
        url: "http://fixture",
        token: "fixture-secret",
        release() {
          released = true;
        },
      },
    }),
  );
  await assert.rejects(
    runtime.start(request(), AbortSignal.timeout(5000)),
    /Invalid GitHub App commit identity/,
  );
  assert.equal(released, true);
});

test("Codex reports credential loading cause instead of hiding GitHub failure", async () => {
  const runtime = new CodexRuntime(
    async () => {
      throw Error("must not execute");
    },
    async () => {
      throw Error("GitHub App API failed (403) at /users/example%5Bbot%5D");
    },
  );
  await assert.rejects(
    runtime.start(request(), AbortSignal.timeout(1000)),
    (error) =>
      error instanceof ExecutionFailure &&
      /credential loading failed: GitHub App API failed \(403\)/.test(error.message),
  );
});

test("Codex preserves backend policy denial, redacts secrets and revokes tools on failed setup", async () => {
  let released = false;
  const runtime = new CodexRuntime(
    async () => {
      throw new EnvironmentError(
        "policy_denied",
        "Setup denied runtime-secret-token tool-secret-token",
      );
    },
    async () => ({
      authJson: '{"access_token":"runtime-secret-token"}',
      tools: {
        url: "http://fixture",
        token: "tool-secret-token",
        release() {
          released = true;
        },
      },
    }),
  );
  await assert.rejects(runtime.start(request(), AbortSignal.timeout(1000)), (error) => {
    assert.ok(error instanceof ExecutionFailure);
    assert.equal(error.failureClass, "policy_denied");
    assert.equal(error.safeToRetry, false);
    assert.equal(
      error.message,
      "Codex credential preparation failed: Setup denied [REDACTED] [REDACTED]",
    );
    return true;
  });
  assert.equal(released, true);
});

/** Runs the runtime's `sh` commands against a real directory standing in for the environment. */
function loginRuntime(
  directory: string,
  options: {
    codex: (command: Parameters<RuntimeCommand>[1]) => { exitCode: number; output: string };
    onWriteBack?: (authJson: string) => void;
    onAuthFailure?: () => void;
  },
) {
  return new CodexRuntime(
    async (_request, command, signal) => {
      if (command.executable === "sh")
        return run("sh", command.args, {
          input: command.input,
          env: { ...process.env, ...command.environment, CODEX_HOME: directory },
          signal,
        });
      if (command.executable === "codex" && command.args[0] === "login")
        return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (command.args[0] !== "exec") return { exitCode: 0, output: "" };
      return options.codex(command);
    },
    async () => ({
      authJson: '{"fresh":true}',
      writeBack: async (authJson: string) => options.onWriteBack?.(authJson),
      authFailed: async () => options.onAuthFailure?.(),
    }),
  );
}
const completed = { exitCode: 0, output: '{"type":"turn.completed","summary":"Done"}' };

test("each Codex run overwrites the environment auth.json and writes the refreshed one back", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-codex-login-"));
  const written: string[] = [];
  try {
    await writeFile(join(directory, "auth.json"), '{"stale":true}');
    const runtime = loginRuntime(directory, {
      codex: (command) => {
        if (command.args[0] === "exec") return completed;
        return { exitCode: 0, output: "" };
      },
      onWriteBack: (authJson) => written.push(authJson),
    });
    // The agent refreshes the token while running.
    const original = completed;
    const refreshing = loginRuntime(directory, {
      codex: (command) => {
        if (command.args[0] === "exec")
          writeFileSync(join(directory, "auth.json"), '{"refreshed":1}');
        return original;
      },
      onWriteBack: (authJson) => written.push(authJson),
    });
    await runtime.start(request(), AbortSignal.timeout(5000));
    assert.deepEqual(written, ['{"fresh":true}']);
    await refreshing.start(request(), AbortSignal.timeout(5000));
    assert.deepEqual(written, ['{"fresh":true}', '{"refreshed":1}']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the refreshed login is written back even when the run fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-codex-login-"));
  const written: string[] = [];
  try {
    const runtime = loginRuntime(directory, {
      codex: (command) => {
        if (command.args[0] === "exec")
          writeFileSync(join(directory, "auth.json"), '{"refreshed":2}');
        return { exitCode: 1, output: '{"type":"turn.failed","error":{"message":"build broke"}}' };
      },
      onWriteBack: (authJson) => written.push(authJson),
    });
    await assert.rejects(() => runtime.start(request(), AbortSignal.timeout(5000)), /build broke/);
    assert.deepEqual(written, ['{"refreshed":2}']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an authentication error marks the login as required and fails as policy_denied", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-codex-login-"));
  let authFailures = 0;
  try {
    const runtime = loginRuntime(directory, {
      codex: () => ({
        exitCode: 1,
        output:
          '{"type":"error","message":"Your refresh token was already used (refresh_token_reused). Please log in again."}',
      }),
      onAuthFailure: () => authFailures++,
    });
    await assert.rejects(
      () => runtime.start(request(), AbortSignal.timeout(5000)),
      (error: unknown) =>
        error instanceof ExecutionFailure &&
        error.failureClass === "policy_denied" &&
        error.safeToRetry === false,
    );
    assert.equal(authFailures, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("task text that mentions 401 or a login does not mark the global login as required", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-codex-login-"));
  let authFailures = 0;
  try {
    const runtime = loginRuntime(directory, {
      codex: () => ({
        exitCode: 1,
        output: [
          '{"type":"item.completed","item":{"type":"agent_message","text":"The API answered 401 Unauthorized; the user is not logged in there, log in again."}}',
          '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"curl: 401 Unauthorized invalid_grant"}}',
        ].join("\n"),
      }),
      onAuthFailure: () => authFailures++,
    });
    await assert.rejects(
      () => runtime.start(request(), AbortSignal.timeout(5000)),
      (error: unknown) => error instanceof ExecutionFailure && error.failureClass === "task",
    );
    assert.equal(authFailures, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a login failure printed outside the JSON events still marks the login as required", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-codex-login-"));
  let authFailures = 0;
  try {
    const runtime = loginRuntime(directory, {
      codex: () => ({ exitCode: 1, output: "Error: refresh_token_reused" }),
      onAuthFailure: () => authFailures++,
    });
    await assert.rejects(
      () => runtime.start(request(), AbortSignal.timeout(5000)),
      (error: unknown) =>
        error instanceof ExecutionFailure && error.failureClass === "policy_denied",
    );
    assert.equal(authFailures, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Codex separates cached input tokens and reports them for a failed turn too", async () => {
  const turn = {
    type: "turn.completed",
    usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 },
  };
  const usage = { inputTokens: 20, cachedInputTokens: 80, outputTokens: 7 };
  const done = await protocolRuntime([turn]).start(request(), AbortSignal.timeout(5000));
  assert.deepEqual(done.usage, usage);
  await assert.rejects(
    protocolRuntime([turn], 1).start(request(), AbortSignal.timeout(5000)),
    (error: ExecutionFailure) => {
      assert.deepEqual(error.usage, usage);
      return true;
    },
  );
});
