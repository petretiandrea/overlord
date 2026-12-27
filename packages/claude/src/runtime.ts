import {
  browserMcpServer,
  githubAccessScript,
  trustedAgentContext,
  workProgressContext,
  skillFiles,
  toolDetail,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentRuntime,
  type Command,
} from "@overlord/core/application";
import {
  EnvironmentError,
  ExecutionFailure,
  SessionUnavailable,
  type RuntimeActivity,
} from "@overlord/core/domain";
import { createHash } from "node:crypto";

export interface ClaudeRuntimeCredentials {
  /** Exactly CLAUDE_CODE_OAUTH_TOKEN (ADR 0009: one login per agent). */
  env: Record<string, string>;
  gitIdentity?: { name: string; email: string } | null;
  tools?: {
    url: string;
    linearUrl?: string;
    githubCredentialsUrl?: string;
    toolNames?: readonly string[];
    token: string;
    release(): void;
  };
}
export type RuntimeCommand = (
  request: AgentRunRequest,
  command: Command,
  signal: AbortSignal,
) => Promise<{ exitCode: number; output: string }>;

const home = "/tmp/overlord-claude";
const authKey = "CLAUDE_CODE_OAUTH_TOKEN";
const sessionId = /^[A-Za-z0-9-]{1,128}$/;
// Writes MCP config (private file: bearer token never appears in argv) and the gh/git helper.
const prepareScript = String.raw`
const fs=require('node:fs');let d='';
process.stdin.on('data',x=>d+=x);
process.stdin.on('end',()=>{
  const p=JSON.parse(d);
  for(const dir of [p.home,process.env.HOME])fs.mkdirSync(dir,{recursive:true,mode:448});
  fs.writeFileSync(p.home+'/overlord-mcp.json',JSON.stringify({mcpServers:p.mcp}),{mode:384});
  for(const f of p.skills||[]){const t=p.home+'/skills/'+f.path;fs.mkdirSync(t.slice(0,t.lastIndexOf('/')),{recursive:true,mode:448});fs.writeFileSync(t,f.content,{mode:384});}
  if(p.script){
    fs.mkdirSync(p.home+'/bin',{recursive:true,mode:448});
    fs.writeFileSync(p.home+'/github-access.cjs',p.script,{mode:384});
    fs.writeFileSync(p.home+'/bin/gh','#!/bin/sh\nexec node '+p.home+'/github-access.cjs "$@"\n',{mode:448});
  }
});`;

interface StreamEvent {
  type?: string;
  subtype?: string;
  session_id?: unknown;
  is_error?: boolean;
  result?: unknown;
  usage?: unknown;
  total_cost_usd?: unknown;
  message?: { id?: string; content?: Block[] };
}
interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: { command?: unknown; file_path?: unknown };
  tool_use_id?: string;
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
      resumeScope: "environment" as const,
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
          'test -n "$(find "$CLAUDE_CONFIG_DIR/projects" -type f -name "$1.jsonl" -print -quit 2>/dev/null)"',
          "overlord",
          handle.value,
        ],
        cwd: "/workspace",
        environment: { CLAUDE_CONFIG_DIR: home },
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
    const redact = (value: string) =>
      secrets.reduce(
        (text, secret) => (secret ? text.split(secret).join("[REDACTED]") : text),
        value,
      );
    try {
      signal.throwIfAborted();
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
      const environment: Record<string, string> = {
        ...credentials.env,
        CLAUDE_CONFIG_DIR: home,
        HOME: "/tmp/overlord-home",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/workspace",
      };
      if (credentials.gitIdentity) {
        const { name, email } = credentials.gitIdentity;
        if (
          !/^[A-Za-z0-9-]+\[bot\]$/.test(name) ||
          !/^[1-9]\d*\+/.test(email) ||
          email !== email.split("+")[0] + "+" + name + "@users.noreply.github.com"
        )
          throw new ExecutionFailure("policy_denied", "Invalid GitHub App commit identity");
        Object.assign(environment, {
          GIT_AUTHOR_NAME: name,
          GIT_AUTHOR_EMAIL: email,
          GIT_COMMITTER_NAME: name,
          GIT_COMMITTER_EMAIL: email,
        });
      }
      if (credentials.tools) environment.OVERLORD_REPOSITORY_TOOLS_TOKEN = credentials.tools.token;
      if (credentials.tools?.githubCredentialsUrl)
        Object.assign(environment, {
          OVERLORD_GITHUB_CREDENTIALS_URL: credentials.tools.githubCredentialsUrl,
          OVERLORD_GITHUB_ACCESS: home + "/github-access.cjs",
          PATH: home + "/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          GIT_CONFIG_COUNT: "4",
          GIT_CONFIG_KEY_1: "credential.helper",
          GIT_CONFIG_VALUE_1: "",
          GIT_CONFIG_KEY_2: "credential.helper",
          GIT_CONFIG_VALUE_2: "!node " + home + "/github-access.cjs credential",
          GIT_CONFIG_KEY_3: "credential.useHttpPath",
          GIT_CONFIG_VALUE_3: "true",
        });

      stage = "workspace preparation";
      const mcp: Record<string, unknown> = {};
      const browserServer = browserMcpServer(request);
      if (browserServer) mcp.playwright = { type: "stdio", ...browserServer };
      if (credentials.tools) {
        const headers = { Authorization: "Bearer " + credentials.tools.token };
        mcp.overlord_repositories = { type: "http", url: credentials.tools.url, headers };
        if (credentials.tools.linearUrl)
          mcp.linear = { type: "http", url: credentials.tools.linearUrl, headers };
      }
      const prepared = await this.execute(
        request,
        {
          executable: "node",
          args: ["-e", prepareScript],
          cwd: "/workspace",
          environment,
          input: JSON.stringify({
            home,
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
      const version = await this.execute(
        request,
        { executable: "claude", args: ["--version"], cwd: "/workspace", environment },
        signal,
      );
      if (version.exitCode !== 0)
        throw new ExecutionFailure(
          "unsupported_capability",
          "Environment image does not provide Claude Code CLI (rebuild the default execution image)",
        );

      const browser = browserMcpServer(request);
      if (browser) {
        const present = await this.execute(
          request,
          {
            executable: "sh",
            args: ["-c", "command -v " + browser.command],
            cwd: "/workspace",
            environment,
          },
          signal,
        );
        if (present.exitCode !== 0)
          throw new ExecutionFailure(
            "unsupported_capability",
            "Environment requests a browser but the image has no playwright-mcp (use the browser image)",
          );
      }
      const settings = request.work.route.agent.settings ?? {};
      if (Object.keys(settings).some((key) => key !== "model"))
        throw new ExecutionFailure(
          "unsupported_capability",
          "Unsupported Claude Code agent settings",
        );
      if (settings.model && !/^[A-Za-z0-9._:/[\]-]{1,128}$/.test(settings.model))
        throw new ExecutionFailure("policy_denied", "Invalid Claude Code model setting");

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
      if (resume) args.push("--resume", request.session.handle!.value);

      let output = "";
      let nativeId = resume ? request.session.handle!.value : null;
      let completed = false;
      let usage: AgentRunResult["usage"];
      let failed = false;
      let protocolError: string | undefined;
      const seenMessages = new Set<string>();
      const openTools = new Set<string>();
      const finishedTools = new Set<string>();
      const notify = (event: RuntimeActivity) => {
        try {
          activity?.(event);
        } catch {
          /* Telemetry must not interrupt agent execution. */
        }
      };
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
              });
            }
        if (event.type === "result") {
          completed = true;
          const u = event.usage as Record<string, unknown> | undefined;
          const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
          usage = {
            inputTokens:
              n(u?.input_tokens) +
              n(u?.cache_read_input_tokens) +
              n(u?.cache_creation_input_tokens),
            outputTokens: n(u?.output_tokens),
            costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : undefined,
          };
          if (event.is_error || event.subtype !== "success") {
            failed = true;
            protocolError =
              typeof event.result === "string" ? event.result : String(event.subtype ?? "error");
          } else if (typeof event.result === "string" && event.result.trim()) output = event.result;
        }
      };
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
      if (error instanceof ExecutionFailure) throw error;
      const reason = redact(error instanceof Error ? error.message : "Unknown failure").slice(
        0,
        1500,
      );
      const denied =
        error instanceof EnvironmentError &&
        ["policy_denied", "unsupported_capability"].includes(error.code);
      throw new ExecutionFailure(
        denied
          ? ((error as EnvironmentError).code as "policy_denied" | "unsupported_capability")
          : started
            ? "runtime"
            : "infrastructure",
        `Claude Code ${stage} failed: ${reason}`,
        !denied && !started && !signal.aborted,
      );
    } finally {
      releaseTools?.();
      secrets = [];
      this.active.delete(request.executionId);
    }
  }
}
