import {
  browserMcpServer,
  githubAccessScript,
  prepareRuntimeScript,
  redactor,
  requireRuntimeTools,
  runtimeFailure,
  runtimeSettings,
  sessionEnvironment,
  trustedAgentContext,
  workProgressContext,
  skillFiles,
  toolDetail,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentRuntime,
  type RuntimeCommand,
  type RuntimeSession,
} from "@overlord/core/application";
import { ExecutionFailure, SessionUnavailable, type RuntimeActivity } from "@overlord/core/domain";
import { createHash } from "node:crypto";
import { claudeDescriptor } from "./descriptor.js";

export interface ClaudeRuntimeCredentials extends RuntimeSession {
  /** Exactly CLAUDE_CODE_OAUTH_TOKEN (ADR 0009: one login per agent). */
  env: Record<string, string>;
}

const home = "/tmp/overlord-claude";
/**
 * Claude Code keeps a conversation in `$CLAUDE_CONFIG_DIR/projects`. That folder alone lives on the workspace,
 * one per Overlord session (so per agent and Task), so a new environment resumes the same conversation; the
 * rest of the config dir, which holds the MCP bearer tokens, stays in the environment's temporary storage.
 */
const sessionsRoot = "/workspace/.overlord/sessions/claude";
const transcripts = (request: AgentRunRequest) =>
  sessionsRoot + "/" + createHash("sha256").update(request.session.id).digest("hex").slice(0, 24);
const authKey = "CLAUDE_CODE_OAUTH_TOKEN";
const sessionId = /^[A-Za-z0-9-]{1,128}$/;
interface StreamEvent {
  type?: string;
  subtype?: string;
  session_id?: unknown;
  is_error?: boolean;
  result?: unknown;
  usage?: unknown;
  total_cost_usd?: unknown;
  message?: { id?: string; content?: Block[]; usage?: unknown };
}
interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: { command?: unknown; file_path?: unknown };
  tool_use_id?: string;
  is_error?: boolean;
}

/** Anthropic counts cache reads and writes apart from `input_tokens`; a write is new input. */
function tokens(usage: unknown) {
  const u = usage as Record<string, unknown> | undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: n(u?.input_tokens) + n(u?.cache_creation_input_tokens),
    cachedInputTokens: n(u?.cache_read_input_tokens),
    outputTokens: n(u?.output_tokens),
  };
}

/** Claude Code CLI protocol only; compute operations are injected via a core-owned command DTO. */
export class ClaudeCodeRuntime implements AgentRuntime {
  private readonly active = new Map<string, AbortController>();
  constructor(
    private readonly execute: RuntimeCommand,
    private readonly credentials: (request: AgentRunRequest) => Promise<ClaudeRuntimeCredentials>,
  ) {}
  capabilities() {
    return {
      nativeSessionResume: true,
      cancellation: true,
      resumeScope: "workspace" as const,
      requiresNetwork: true,
    };
  }
  start(
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ) {
    return this.run(request, false, signal, activity);
  }
  resume(
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ) {
    if (!sessionId.test(request.session.handle?.value ?? ""))
      return Promise.reject(new ExecutionFailure("runtime", "Runtime session handle invalid"));
    return this.run(request, true, signal, activity);
  }
  async validateHandle(request: AgentRunRequest, signal: AbortSignal): Promise<boolean> {
    const handle = request.session.handle;
    if (handle?.namespace !== request.work.route.agent.runtime || !sessionId.test(handle.value))
      return false;
    const result = await this.execute(
      request,
      {
        executable: "sh",
        args: [
          "-c",
          'test -n "$(find "$2" -type f -name "$1.jsonl" -print -quit 2>/dev/null)"',
          "overlord",
          handle.value,
          transcripts(request),
        ],
        cwd: "/workspace",
        environment: {},
      },
      signal,
    );
    return result.exitCode === 0;
  }
  async cancel(executionId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.active.get(executionId)?.abort();
  }

  private async run(
    request: AgentRunRequest,
    resume: boolean,
    outerSignal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ): Promise<AgentRunResult> {
    if (this.active.has(request.executionId))
      throw new ExecutionFailure("runtime", "Execution runtime invocation already active");
    const controller = new AbortController();
    this.active.set(request.executionId, controller);
    const signal = AbortSignal.any([outerSignal, controller.signal]);
    let secrets: string[] = [];
    let started = false;
    let stage = "credential loading";
    let releaseTools: (() => void) | undefined;
    const redact = redactor(() => secrets);
    const notify = (event: RuntimeActivity) => {
      try {
        activity?.(event);
      } catch {
        /* Telemetry must not interrupt agent execution. */
      }
    };
    let usage: AgentRunResult["usage"];
    // Per model call, for a run cut off before its `result` event: the cost is then unknown.
    const calls = new Map<string, ReturnType<typeof tokens>>();
    const spent = () =>
      usage ??
      (calls.size
        ? [...calls.values()].reduce((sum, call) => ({
            inputTokens: sum.inputTokens + call.inputTokens,
            cachedInputTokens: sum.cachedInputTokens + call.cachedInputTokens,
            outputTokens: sum.outputTokens + call.outputTokens,
          }))
        : undefined);
    try {
      signal.throwIfAborted();
      notify({ kind: "setup", status: "running" });
      const credentials = await this.credentials(request);
      releaseTools = credentials.tools?.release;
      const token = credentials.env[authKey];
      if (!token || Object.keys(credentials.env).some((key) => key !== authKey))
        throw new ExecutionFailure(
          "policy_denied",
          "Claude Code requires CLAUDE_CODE_OAUTH_TOKEN (ANTHROPIC_API_KEY is not accepted)",
        );
      secrets = [token];
      if (credentials.tools) secrets.push(credentials.tools.token);
      const environment = {
        ...credentials.env,
        CLAUDE_CONFIG_DIR: home,
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        ...sessionEnvironment(home, credentials),
      };

      stage = "workspace preparation";
      const mcp: Record<string, unknown> = {};
      const browserServer = browserMcpServer(request);
      if (browserServer) mcp.playwright = { type: "stdio", ...browserServer };
      if (credentials.tools) {
        const headers = { Authorization: "Bearer " + credentials.tools.token };
        mcp.overlord_repositories = { type: "http", url: credentials.tools.url, headers };
        for (const server of credentials.tools.mcpServers ?? [])
          mcp[server.name] = { type: "http", url: server.url, headers };
      }
      const prepared = await this.execute(
        request,
        {
          executable: "node",
          args: ["-e", prepareRuntimeScript],
          cwd: "/workspace",
          environment,
          input: JSON.stringify({
            home,
            links: [{ path: home + "/projects", target: transcripts(request) }],
            mcp,
            script: credentials.tools?.githubCredentialsUrl ? githubAccessScript : null,
            skills: skillFiles(request.skills),
          }),
        },
        signal,
      );
      if (prepared.exitCode !== 0)
        throw new ExecutionFailure(
          "infrastructure",
          "Claude Code workspace preparation failed",
          true,
        );

      stage = "CLI availability check";
      await requireRuntimeTools(
        this.execute,
        request,
        environment,
        {
          executable: "claude",
          missing:
            "Environment image does not provide Claude Code CLI (rebuild the default execution image)",
        },
        signal,
      );
      const settings = runtimeSettings(claudeDescriptor, request);

      const args = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "bypassPermissions",
        // Trust boundary: only our private config dir counts. Repository CLAUDE.md, rules, skills,
        // settings and .mcp.json are untrusted and must not become instructions or tools
        // (verified with a capture proxy: without this they reach the model when cwd holds them).
        "--setting-sources",
        "user",
        "--strict-mcp-config",
        "--append-system-prompt",
        trustedAgentContext(request, credentials.tools) + (request.instructions ?? ""),
      ];
      if (credentials.tools) args.push("--mcp-config", home + "/overlord-mcp.json");
      if (settings.model) args.push("--model", settings.model);
      if (settings.effort) args.push("--effort", settings.effort);
      if (resume) args.push("--resume", request.session.handle!.value);

      let output = "";
      let nativeId = resume ? request.session.handle!.value : null;
      let completed = false;
      let failed = false;
      let protocolError: string | undefined;
      const seenMessages = new Set<string>();
      const openTools = new Set<string>();
      const finishedTools = new Set<string>();
      const label = (name: string) =>
        name === "Bash" ? "Terminal" : name.startsWith("mcp__") ? "Connected tool" : "Agent tool";
      const detail = ({ name = "", input }: Block) => {
        if (name === "Bash") return toolDetail(input?.command, secrets);
        if (["Read", "Edit", "Write"].includes(name))
          return toolDetail(input?.file_path, secrets, "end");
        return name.startsWith("mcp__") ? toolDetail(name, secrets) : undefined;
      };
      const line = (text: string) => {
        let event: StreamEvent;
        try {
          event = JSON.parse(text) as StreamEvent;
        } catch {
          return;
        }
        if (typeof event.session_id === "string" && sessionId.test(event.session_id))
          nativeId = event.session_id;
        const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
        if (event.type === "assistant" && event.message?.id && event.message.usage)
          calls.set(event.message.id, tokens(event.message.usage));
        if (event.type === "assistant")
          for (const block of blocks) {
            if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
              output = block.text;
              const id = event.message?.id ?? createHash("sha256").update(block.text).digest("hex");
              if (!seenMessages.has(id)) {
                seenMessages.add(id);
                notify({
                  kind: "message",
                  id,
                  text: redact(block.text).slice(0, 8000),
                  forward: true,
                });
              }
            }
            if (
              block.type === "tool_use" &&
              typeof block.id === "string" &&
              !openTools.has(block.id) &&
              !finishedTools.has(block.id)
            ) {
              openTools.add(block.id);
              notify({
                kind: "tool",
                id: block.id,
                label: label(String(block.name ?? "")),
                detail: detail(block),
                status: "running",
                ...(label(String(block.name)) === "Agent tool" && {
                  tool: toolDetail(block.name, secrets),
                }),
              });
            }
          }
        if (event.type === "user")
          for (const block of blocks)
            if (
              block.type === "tool_result" &&
              block.tool_use_id &&
              openTools.delete(block.tool_use_id)
            ) {
              finishedTools.add(block.tool_use_id);
              notify({
                kind: "tool",
                id: block.tool_use_id,
                label: "Agent tool",
                status: "completed",
                ...(block.is_error && { failed: true }),
              });
            }
        if (event.type === "result") {
          completed = true;
          usage = {
            ...tokens(event.usage),
            costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : undefined,
          };
          if (event.is_error || event.subtype !== "success") {
            failed = true;
            protocolError =
              typeof event.result === "string" ? event.result : String(event.subtype ?? "error");
          } else if (typeof event.result === "string" && event.result.trim()) output = event.result;
        }
      };
      notify({ kind: "setup", status: "completed" });
      started = true;
      stage = "agent execution";
      const result = await this.execute(
        request,
        {
          executable: "claude",
          args,
          cwd: "/workspace",
          environment,
          input: workProgressContext(request) + request.context,
          onLine: line,
        },
        signal,
      );
      result.output.split(/\r?\n/).forEach(line);
      if (
        resume &&
        result.exitCode !== 0 &&
        /no conversation found|session[^\n]*(?:not found|does not exist)/i.test(result.output)
      )
        throw new SessionUnavailable();
      if (result.exitCode !== 0 || failed || !completed)
        throw new ExecutionFailure(
          "task",
          protocolError
            ? "Claude Code turn failed: " + redact(protocolError).slice(0, 2000)
            : "Claude Code turn failed or did not produce a completed result",
        );
      return {
        output: redact(output),
        usage,
        handle: nativeId ? { namespace: request.work.route.agent.runtime, value: nativeId } : null,
      };
    } catch (error) {
      const failure = runtimeFailure(error, {
        name: claudeDescriptor.name,
        stage,
        started,
        aborted: signal.aborted,
        redact,
      });
      failure.usage = spent();
      throw failure;
    } finally {
      releaseTools?.();
      secrets = [];
      this.active.delete(request.executionId);
    }
  }
}
