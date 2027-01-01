import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeRuntime } from "@overlord/claude";
import { CodexRuntime } from "@overlord/codex";
import type { AgentRunRequest } from "@overlord/core/application";
import { IngestEvent, prepareRuntimeScript } from "@overlord/core/application";
import { ExecutionFailure, SessionUnavailable } from "@overlord/core/domain";
import type { RuntimeActivity } from "@overlord/core/domain";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

function request(settings?: Record<string, string>): AgentRunRequest {
  const repository = new MemoryIngestionRepository();
  const raw = config();
  raw.agents[0].runtime = "claude";
  if (settings) raw.agents[0].settings = settings;
  new IngestEvent(memoryStores(repository), raw, randomUUID).execute(event());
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
    context: "do the task",
    instructions: "Trusted instructions",
  };
}
const signal = () => AbortSignal.timeout(5000);
const token = "sk-ant-test-secret-value";
const sessionValue = "11111111-aaaa-bbbb-cccc-222222222222";

interface Seen {
  args?: readonly string[];
  env?: Record<string, string>;
  input?: string;
}
function runtime(
  events: unknown[],
  options: { exitCode?: number; stderr?: string; seen?: Seen } = {},
) {
  return new ClaudeCodeRuntime(
    async (_request, command) => {
      if (command.executable === "claude" && command.args[0] === "-p") {
        if (options.seen) {
          options.seen.args = command.args;
          options.seen.env = command.environment;
          options.seen.input = command.input;
        }
        const output =
          events.map((entry) => JSON.stringify(entry)).join("\n") + (options.stderr ?? "");
        output.split("\n").forEach((line) => command.onLine?.(line));
        return { exitCode: options.exitCode ?? 0, output };
      }
      return { exitCode: 0, output: "" };
    },
    async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }),
  );
}
const happy = [
  { type: "system", subtype: "init", session_id: sessionValue },
  {
    type: "assistant",
    session_id: sessionValue,
    message: {
      id: "m1",
      content: [
        { type: "text", text: "Working on it" },
        { type: "tool_use", id: "t1", name: "Bash" },
      ],
    },
  },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "All done " + token,
    session_id: sessionValue,
  },
];

test("Claude Code runtime runs a turn, reports activity, stores handle and redacts secrets", async () => {
  const seen: Seen = {};
  const activity: RuntimeActivity[] = [];
  const result = await runtime(happy, { seen }).start(
    request({ model: "sonnet", effort: "xhigh" }),
    signal(),
    (entry) => activity.push(entry),
  );
  assert.equal(result.output, "All done [REDACTED]");
  assert.deepEqual(result.handle, { namespace: "claude", value: sessionValue });
  assert.ok(seen.input!.startsWith("Persisted work progress"));
  assert.ok(seen.input!.endsWith("\n\ndo the task"));
  assert.ok(seen.args!.includes("--permission-mode"));
  assert.equal(seen.args![seen.args!.indexOf("--model") + 1], "sonnet");
  assert.equal(seen.args![seen.args!.indexOf("--effort") + 1], "xhigh");
  assert.ok(!seen.args!.includes("--resume"));
  // Secrets stay in the environment, never argv.
  assert.ok(!seen.args!.join(" ").includes(token));
  assert.equal(seen.env!.CLAUDE_CODE_OAUTH_TOKEN, token);
  assert.deepEqual(
    activity.map((entry) =>
      entry.kind === "tool" ? `${entry.status}:${entry.label}` : entry.kind,
    ),
    ["setup", "setup", "message", "running:Terminal", "completed:Agent tool"],
  );
});

test("Claude Code runtime says what a tool works on, without secrets", async () => {
  const uses: [string, object | undefined][] = [
    ["Bash", { command: `npm test\n  --token=abc123 ${token}` }],
    ["Read", { file_path: `/workspace/${"deep/".repeat(40)}a.ts` }],
    ["Edit", { file_path: "src/b.ts" }],
    ["Write", { file_path: "src/c.ts" }],
    ["mcp__linear__get_issue", { id: "SBR-1" }],
    ["Grep", { pattern: "x" }],
    ["Bash", undefined],
  ];
  const activity: RuntimeActivity[] = [];
  await runtime([
    {
      type: "assistant",
      message: {
        id: "m1",
        content: uses.map(([name, input], i) => ({ type: "tool_use", id: `t${i}`, name, input })),
      },
    },
    happy.at(-1)!,
  ]).start(request(), signal(), (entry) => activity.push(entry));
  const tools = activity.filter((entry) => entry.kind === "tool");
  assert.deepEqual(
    tools.map((entry) => entry.tool),
    [undefined, "Read", "Edit", "Write", undefined, "Grep", undefined],
  );
  const details = tools.map((entry) => entry.detail);
  assert.equal(details[0], "npm test --token=[REDACTED] [REDACTED]");
  assert.equal(details[1]!.length, 120);
  assert.ok(details[1]!.startsWith("…") && details[1]!.endsWith("/a.ts"));
  assert.deepEqual(details.slice(2), [
    "src/b.ts",
    "src/c.ts",
    "mcp__linear__get_issue",
    undefined,
    undefined,
  ]);
});

test("Claude Code runtime resumes native sessions and maps missing sessions to SessionUnavailable", async () => {
  const resumed = request();
  resumed.session.handle = { namespace: "claude", value: sessionValue };
  const seen: Seen = {};
  await runtime(happy, { seen }).resume(resumed, signal());
  assert.equal(seen.args![seen.args!.indexOf("--resume") + 1], sessionValue);
  await assert.rejects(
    runtime([], { exitCode: 1, stderr: "No conversation found with session ID x" }).resume(
      resumed,
      signal(),
    ),
    SessionUnavailable,
  );
  await assert.rejects(runtime(happy).resume(request(), signal()), /handle invalid/);
});

test("Claude Code runtime fails closed on errors, bad settings and ambiguous credentials", async () => {
  await assert.rejects(
    runtime([
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "boom " + token,
      },
    ]).start(request(), signal()),
    (error: unknown) =>
      error instanceof ExecutionFailure && /boom \[REDACTED\]/.test(error.message),
  );
  await assert.rejects(
    runtime(happy).start(request({ temperature: "1" }), signal()),
    /Unsupported Claude Code agent settings/,
  );
  await assert.rejects(
    runtime(happy).start(request({ effort: "extreme" }), signal()),
    /Invalid Claude Code effort/,
  );
  await assert.rejects(
    runtime(happy).start(request({ model: "bad model; rm -rf" }), signal()),
    /Invalid Claude Code model/,
  );
  const apiKey = new ClaudeCodeRuntime(
    async () => ({ exitCode: 0, output: "" }),
    async () => ({ env: { ANTHROPIC_API_KEY: "a" } }),
  );
  await assert.rejects(apiKey.start(request(), signal()), /CLAUDE_CODE_OAUTH_TOKEN/);
  const both = new ClaudeCodeRuntime(
    async () => ({ exitCode: 0, output: "" }),
    async () => ({ env: { ANTHROPIC_API_KEY: "a", CLAUDE_CODE_OAUTH_TOKEN: "b" } }),
  );
  await assert.rejects(both.start(request(), signal()), /CLAUDE_CODE_OAUTH_TOKEN/);
  const missingCli = new ClaudeCodeRuntime(
    async (_r, command) => ({ exitCode: command.executable === "claude" ? 127 : 0, output: "" }),
    async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: "a" } }),
  );
  await assert.rejects(missingCli.start(request(), signal()), /does not provide Claude Code CLI/);
});

test("Claude Code runtime writes MCP config privately and never puts tool tokens in argv", async () => {
  const commands: { executable: string; args: readonly string[]; input?: string }[] = [];
  let released = false;
  const rt = new ClaudeCodeRuntime(
    async (_r, command) => {
      commands.push(command);
      if (command.executable === "claude" && command.args[0] === "-p") {
        const out = JSON.stringify(happy.at(-1));
        command.onLine?.(out);
        return { exitCode: 0, output: out };
      }
      return { exitCode: 0, output: "" };
    },
    async () => ({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-123" },
      tools: {
        url: "http://overlord/execution-tools",
        mcpServers: [
          { name: "linear", url: "http://overlord/execution-mcp/linear", instructions: "Linear" },
        ],
        token: "tool-grant-token",
        release: () => {
          released = true;
        },
      },
    }),
  );
  await rt.start(
    {
      ...request(),
      skills: [{ id: "bugfix", description: "Fix bugs", body: "Test first", relevant: true }],
    },
    signal(),
  );
  const prepare = commands.find((entry) => entry.executable === "node")!;
  const payload = JSON.parse(prepare.input!);
  assert.equal(payload.skills[0].path, "bugfix/SKILL.md");
  assert.match(payload.skills[0].content, /RELEVANT TO THIS REQUEST/);
  assert.deepEqual(Object.keys(payload.mcp), ["overlord_repositories", "linear"]);
  assert.equal(payload.mcp.linear.headers.Authorization, "Bearer tool-grant-token");
  const claude = commands.find((entry) => entry.args[0] === "-p")!;
  assert.ok(claude.args.includes("--mcp-config"));
  const sources = claude.args.indexOf("--setting-sources");
  assert.equal(claude.args[sources + 1], "user", "repository settings/CLAUDE.md are not loaded");
  assert.ok(claude.args.includes("--strict-mcp-config"), "repository .mcp.json is ignored");
  assert.ok(!claude.args.join(" ").includes("tool-grant-token"));
  assert.equal(released, true);
});

test("browser capability adds the playwright MCP server in Claude Code and Codex, and fails closed without the image", async () => {
  const withBrowser = () => {
    const entry = request();
    (entry.work.route.environment as { capabilities: readonly string[] }).capabilities = [
      "exec",
      "browser",
    ];
    return entry;
  };
  // Claude Code: written to the private MCP config.
  const commands: { executable: string; args: readonly string[]; input?: string }[] = [];
  const claude = new ClaudeCodeRuntime(
    async (_r, command) => {
      commands.push(command);
      if (command.executable === "claude" && command.args[0] === "-p") {
        const out = JSON.stringify(happy.at(-1));
        command.onLine?.(out);
        return { exitCode: 0, output: out };
      }
      return { exitCode: 0, output: "" };
    },
    async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }),
  );
  await claude.start(withBrowser(), signal());
  const payload = JSON.parse(commands.find((c) => c.executable === "node")!.input!);
  assert.equal(payload.mcp.playwright.command, "playwright-mcp");
  assert.ok(payload.mcp.playwright.args.includes("--headless"));
  assert.ok(
    commands
      .find((c) => c.args[0] === "-p")!
      .args.join(" ")
      .includes("playwright MCP server"),
  );
  // Without the capability nothing is added.
  commands.length = 0;
  await claude.start(request(), signal());
  assert.equal(
    JSON.parse(commands.find((c) => c.executable === "node")!.input!).mcp.playwright,
    undefined,
  );
  // Image without playwright-mcp → explicit unsupported_capability.
  const bare = new ClaudeCodeRuntime(
    async (_r, command) => ({
      exitCode: command.args.join(" ").includes("command -v playwright-mcp") ? 1 : 0,
      output: "",
    }),
    async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }),
  );
  await assert.rejects(bare.start(withBrowser(), signal()), /no playwright-mcp/);
  // Codex wires the same server through --config.
  const codexArgs: string[] = [];
  const codex = new CodexRuntime(
    async (_r, command) => {
      if (command.executable === "codex" && command.args[0] === "exec") {
        codexArgs.push(...command.args);
        const out = '{"type":"turn.completed","summary":"ok"}';
        command.onLine?.(out);
        return { exitCode: 0, output: out };
      }
      return { exitCode: 0, output: command.args[0] === "login" ? "Logged in using ChatGPT" : "" };
    },
    async () => ({ authJson: '{"access_token":"codex-secret-token"}' }),
  );
  await codex.start(withBrowser(), signal());
  assert.ok(codexArgs.includes('mcp_servers.playwright.command="playwright-mcp"'));
});

test("Claude Code keeps each session's transcripts on the workspace and nothing else there", async () => {
  const commands: { args: readonly string[]; input?: string }[] = [];
  const recording = new ClaudeCodeRuntime(
    async (_request, command) => {
      commands.push({ args: command.args, input: command.input });
      if (command.executable === "claude" && command.args[0] === "-p") {
        happy.forEach((entry) => command.onLine?.(JSON.stringify(entry)));
        return { exitCode: 0, output: "" };
      }
      return { exitCode: 0, output: "" };
    },
    async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }),
  );
  assert.equal(recording.capabilities().resumeScope, "workspace");
  const one = request();
  const other = request();
  await recording.start(one, signal());
  await recording.start(other, signal());
  const links = commands
    .filter((entry) => entry.input?.includes('"links"'))
    .map((entry) => JSON.parse(entry.input!).links[0] as { path: string; target: string });
  assert.equal(links.length, 2);
  for (const link of links) {
    assert.equal(link.path, "/tmp/overlord-claude/projects");
    assert.match(link.target, /^\/workspace\/\.overlord\/sessions\/claude\/[0-9a-f]{24}$/);
  }
  // Two sessions never share a folder; the MCP config with its tokens stays outside the workspace.
  assert.notEqual(links[0].target, links[1].target);
  const prepare = commands.find((entry) => entry.input?.includes('"links"'))!;
  assert.equal(JSON.parse(prepare.input!).home, "/tmp/overlord-claude");
  one.session.handle = { namespace: "claude", value: sessionValue };
  commands.length = 0;
  await recording.validateHandle(one, signal());
  assert.equal(commands[0].args.at(-1), links[0].target);
});

test("the link to the workspace transcripts moves in what a run left and is idempotent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "overlord-links-"));
  try {
    const home = join(root, "home");
    const target = join(root, "workspace", ".overlord", "sessions", "claude", "abc");
    await mkdir(join(home, "projects", "-workspace"), { recursive: true });
    await writeFile(join(home, "projects", "-workspace", "old.jsonl"), "{}");
    const prepare = () =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", prepareRuntimeScript], {
          env: { ...process.env, HOME: join(root, "user") },
          stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(code) : reject(new Error(stderr))));
        child.stdin.end(
          JSON.stringify({
            home,
            mcp: { a: { type: "http", url: "https://x", headers: { Authorization: "secret" } } },
            links: [{ path: join(home, "projects"), target }],
          }),
        );
      });
    try {
      await prepare();
    } catch (error) {
      // Windows without developer mode cannot create symlinks; the environments run Linux.
      if (/EPERM/.test(String(error))) return t.skip("symlinks not permitted here");
      throw error;
    }
    await prepare();
    assert.equal(await readFile(join(target, "-workspace", "old.jsonl"), "utf8"), "{}");
    assert.equal(await realpath(join(home, "projects")), await realpath(target));
    // The MCP config, with its token, is written in the home, not next to the transcripts.
    assert.ok((await readFile(join(home, "overlord-mcp.json"), "utf8")).includes("secret"));
    assert.deepEqual(await readdir(join(root, "workspace", ".overlord", "sessions", "claude")), [
      "abc",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const calls = {
  input_tokens: 10,
  cache_creation_input_tokens: 20,
  cache_read_input_tokens: 300,
  output_tokens: 5,
};
const used = { inputTokens: 30, cachedInputTokens: 300, outputTokens: 5 };

test("Claude Code keeps cache reads apart from input tokens", async () => {
  const result = await runtime([{ ...happy.at(-1), usage: calls, total_cost_usd: 0.1 }]).start(
    request(),
    signal(),
  );
  assert.deepEqual(result.usage, { ...used, costUsd: 0.1 });
});

test("a failed Claude Code turn still reports what it spent", async () => {
  const assistant = { type: "assistant", message: { id: "m1", content: [], usage: calls } };
  const failedWith = (events: unknown[]) =>
    runtime(events, { exitCode: 1 })
      .start(request(), signal())
      .then(
        () => assert.fail("expected a failure"),
        (error: ExecutionFailure) => error.usage,
      );
  const end = { type: "result", subtype: "error_max_turns", is_error: true };
  assert.deepEqual(await failedWith([assistant, { ...end, usage: calls, total_cost_usd: 0.2 }]), {
    ...used,
    costUsd: 0.2,
  });
  // Cut off before its result: the calls seen, each once.
  assert.deepEqual(await failedWith([assistant, assistant]), used);
});
