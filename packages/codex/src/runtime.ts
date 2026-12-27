import {
  browserMcpServer,
  githubAccessScript,
  trustedAgentContext,
  workProgressContext,
  skillFiles,
  skillIndex,
  installSkillsScript,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentRuntime,
  type Command,
  toolDetail,
} from "@overlord/core/application";
import { EnvironmentError, ExecutionFailure, SessionUnavailable } from "@overlord/core/domain";
import type { RuntimeActivity } from "@overlord/core/domain";
import { createHash } from "node:crypto";

export interface CodexRuntimeCredentials {
  /** The controller's copy; it overwrites the environment's `auth.json` on every start. */
  authJson: string;
  /** Receives the environment's `auth.json` at the end of the run (success, error or cancel). */
  writeBack?(authJson: string): Promise<void>;
  /** The run hit an authentication error: the stored login needs a new device-code login. */
  authFailed?(): Promise<void>;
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
const home = "/tmp/overlord-codex";
const authError =
  /refresh_token_reused|refresh token[^\n]*(?:already used|expired|revoked|invalid)|log ?in again|not logged in|401 unauthorized|invalid_grant/i;

/** Codex protocol only; compute operations are injected via a core-owned command DTO. */
export class CodexRuntime implements AgentRuntime {
  private readonly active = new Map<string, AbortController>();
  constructor(
    private readonly execute: RuntimeCommand,
    private readonly credentials: (request: AgentRunRequest) => Promise<CodexRuntimeCredentials>,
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
    if (!this.validId(request.session.handle?.value))
      return Promise.reject(new ExecutionFailure("runtime", "Runtime session handle invalid"));
    return this.run(request, true, signal, activity);
  }
  async validateHandle(request: AgentRunRequest, signal: AbortSignal): Promise<boolean> {
    const handle = request.session.handle;
    if (handle?.namespace !== request.work.route.agent.runtime || !this.validId(handle.value))
      return false;
    const result = await this.execute(
      request,
      {
        executable: "sh",
        args: [
          "-c",
          'test -n "$(find "$CODEX_HOME/sessions" -type f -name "*$1.jsonl" -print -quit 2>/dev/null)"',
          "overlord",
          handle.value,
        ],
        cwd: "/workspace",
        environment: { CODEX_HOME: home },
      },
      signal,
    );
    return result.exitCode === 0;
  }
  async cancel(executionId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.active.get(executionId)?.abort();
  }
  private validId(value: string | undefined): value is string {
    return typeof value === "string" && /^[A-Za-z0-9-]{1,128}$/.test(value);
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
    let loaded: CodexRuntimeCredentials | undefined;
    let installedLogin = false;
    const redact = (value: string) =>
      secrets.reduce(
        (text, secret) => (secret ? text.split(secret).join("[REDACTED]") : text),
        value,
      );
    try {
      signal.throwIfAborted();
      const credentials = await this.credentials(request);
      loaded = credentials;
      releaseTools = credentials.tools?.release;
      let auth: unknown;
      try {
        auth = JSON.parse(credentials.authJson);
      } catch {
        throw new ExecutionFailure("policy_denied", "Invalid Codex login data");
      }
      if (!auth || typeof auth !== "object")
        throw new ExecutionFailure("policy_denied", "Invalid Codex login data");
      const collect = (value: unknown): void => {
        if (typeof value === "string" && value.length > 8) secrets.push(value);
        else if (value && typeof value === "object") Object.values(value).forEach(collect);
      };
      collect(auth);
      if (credentials.tools) secrets.push(credentials.tools.token);
      const environment: Record<string, string> = {
        CODEX_HOME: home,
        HOME: "/tmp/overlord-home",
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
      stage = "credential preparation";
      const setup = await this.execute(
        request,
        {
          executable: "sh",
          args: ["-c", 'umask 077; mkdir -p "$CODEX_HOME" "$HOME"; cat >"$CODEX_HOME/auth.json"'],
          cwd: "/workspace",
          environment,
          input: credentials.authJson,
        },
        signal,
      );
      if (setup.exitCode !== 0)
        throw new ExecutionFailure("infrastructure", "Codex credential preparation failed", true);
      installedLogin = true;
      if (credentials.tools?.githubCredentialsUrl) {
        const installed = await this.execute(
          request,
          {
            executable: "node",
            args: [
              "-e",
              "const fs=require('node:fs');let data='';process.stdin.on('data',x=>data+=x);process.stdin.on('end',()=>{const p=JSON.parse(data);fs.mkdirSync(p.home+'/bin',{recursive:true,mode:448});fs.writeFileSync(p.home+'/github-access.cjs',p.script,{mode:384});fs.writeFileSync(p.home+'/bin/gh','#!/bin/sh\\nexec node '+p.home+'/github-access.cjs \"$@\"\\n',{mode:448});});",
            ],
            cwd: "/workspace",
            environment,
            input: JSON.stringify({ home, script: githubAccessScript }),
          },
          signal,
        );
        if (installed.exitCode !== 0)
          throw new ExecutionFailure(
            "infrastructure",
            "GitHub CLI credential helper installation failed",
            true,
          );
      }
      if (request.skills?.length) {
        const installedSkills = await this.execute(
          request,
          {
            executable: "node",
            args: ["-e", installSkillsScript],
            cwd: "/workspace",
            environment,
            input: JSON.stringify({ dir: home + "/skills", files: skillFiles(request.skills) }),
          },
          signal,
        );
        if (installedSkills.exitCode !== 0)
          throw new ExecutionFailure("infrastructure", "Skill installation failed", true);
      }
      stage = "CLI availability check";
      const version = await this.execute(
        request,
        { executable: "codex", args: ["--version"], cwd: "/workspace", environment },
        signal,
      );
      if (version.exitCode !== 0)
        throw new ExecutionFailure(
          "unsupported_capability",
          "Environment image does not provide Codex CLI",
        );
      stage = "login check";
      const login = await this.execute(
        request,
        { executable: "codex", args: ["login", "status"], cwd: "/workspace", environment },
        signal,
      );
      if (login.exitCode !== 0 || !/Logged in using ChatGPT/i.test(login.output)) {
        await credentials.authFailed?.();
        throw new ExecutionFailure("policy_denied", "Codex ChatGPT login unavailable");
      }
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
      if (Object.keys(settings).some((key) => !["model", "effort"].includes(key)))
        throw new ExecutionFailure("unsupported_capability", "Unsupported Codex agent settings");
      if (
        (settings.model && !/^[A-Za-z0-9._:/-]{1,128}$/.test(settings.model)) ||
        (settings.effort && !["low", "medium", "high", "xhigh"].includes(settings.effort))
      )
        throw new ExecutionFailure("policy_denied", "Invalid Codex model/effort setting");
      const trustedContext =
        trustedAgentContext(request, credentials.tools) +
        skillIndex(request.skills, home + "/skills");
      const args = [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        "danger-full-access",
        "--config",
        'approval_policy="never"',
        "--config",
        "project_doc_max_bytes=0",
        "--config",
        `developer_instructions=${JSON.stringify(trustedContext + (request.instructions ?? ""))}`,
        "--config",
        'shell_environment_policy.inherit="all"',
        "--config",
        "shell_environment_policy.ignore_default_excludes=true",
      ];
      if (credentials.tools)
        args.push(
          "--config",
          `mcp_servers.overlord_repositories.url=${JSON.stringify(credentials.tools.url)}`,
          "--config",
          'mcp_servers.overlord_repositories.bearer_token_env_var="OVERLORD_REPOSITORY_TOOLS_TOKEN"',
        );
      if (credentials.tools?.linearUrl)
        args.push(
          "--config",
          `mcp_servers.linear.url=${JSON.stringify(credentials.tools.linearUrl)}`,
          "--config",
          'mcp_servers.linear.bearer_token_env_var="OVERLORD_REPOSITORY_TOOLS_TOKEN"',
          "--config",
          "mcp_servers.linear.required=true",
        );
      if (browser)
        args.push(
          "--config",
          `mcp_servers.playwright.command=${JSON.stringify(browser.command)}`,
          "--config",
          `mcp_servers.playwright.args=${JSON.stringify(browser.args)}`,
        );
      if (settings.model) args.push("--model", settings.model);
      if (settings.effort)
        args.push("--config", `model_reasoning_effort=${JSON.stringify(settings.effort)}`);
      if (resume) args.push("resume", request.session.handle!.value);
      args.push("-");
      let output = "";
      let nativeId = resume ? request.session.handle!.value : null;
      let failed = false;
      let completed = false;
      let usage: AgentRunResult["usage"];
      let protocolError: string | undefined;
      // Lines that are not protocol events (CLI diagnostics): the only free text that may signal a
      // login failure. Agent and tool output travels inside JSON events and never counts.
      const strayLines: string[] = [];
      const seenMessages = new Set<string>();
      let pendingMessage: { id: string; text: string } | undefined;
      const notify = (event: RuntimeActivity) => {
        try {
          activity?.(event);
        } catch {
          /* Telemetry must not interrupt agent execution. */
        }
      };
      const flushProgress = () => {
        if (pendingMessage) {
          notify({ kind: "message", ...pendingMessage, forward: true });
          pendingMessage = undefined;
        }
      };
      const line = (text: string) => {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(text) as Record<string, unknown>;
        } catch {
          if (text.trim()) strayLines.push(text);
          return;
        }
        if (
          event.type === "thread.started" &&
          typeof event.thread_id === "string" &&
          this.validId(event.thread_id)
        )
          nativeId = event.thread_id;
        if (event.type === "turn.failed") {
          failed = true;
          const detail = event.error as { message?: unknown } | undefined;
          if (typeof detail?.message === "string") protocolError = detail.message;
        }
        if (event.type === "error" && typeof event.message === "string")
          protocolError = event.message;
        if (event.type === "turn.completed") {
          completed = true;
          const u = event.usage as Record<string, unknown> | undefined;
          if (u && typeof u.input_tokens === "number")
            usage = {
              inputTokens: u.input_tokens,
              outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : 0,
            };
          pendingMessage = undefined;
          if (typeof event.summary === "string") output = event.summary;
        }
        const item = event.item as
          | {
              id?: string;
              type?: string;
              text?: string;
              command?: unknown;
              server?: unknown;
              tool?: unknown;
            }
          | undefined;
        if (
          item?.type &&
          !["agent_message", "reasoning"].includes(item.type) &&
          ["item.started", "item.completed"].includes(String(event.type))
        ) {
          flushProgress();
          notify({
            kind: "tool",
            id: item.id ?? item.type,
            label:
              item.type === "command_execution"
                ? "Terminal"
                : item.type === "mcp_tool_call"
                  ? "Connected tool"
                  : "Agent tool",
            detail: toolDetail(
              item.type === "command_execution"
                ? item.command
                : item.type === "mcp_tool_call" && typeof item.tool === "string"
                  ? [item.server, item.tool].filter((part) => typeof part === "string").join(".")
                  : undefined,
              secrets,
            ),
            status: event.type === "item.started" ? "running" : "completed",
          });
        }
        if (
          event.type === "item.completed" &&
          item?.type === "agent_message" &&
          typeof item.text === "string"
        ) {
          output = item.text;
          const id = item.id ?? createHash("sha256").update(item.text).digest("hex");
          if (!seenMessages.has(id)) {
            flushProgress();
            seenMessages.add(id);
            pendingMessage = { id, text: redact(item.text).slice(0, 8000) };
            notify({ kind: "message", ...pendingMessage, forward: false });
          }
        }
      };
      started = true;
      stage = "agent execution";
      const result = await this.execute(
        request,
        {
          executable: "codex",
          args,
          cwd: "/workspace",
          environment,
          input: workProgressContext(request) + request.context,
          onLine: line,
        },
        signal,
      );
      // Also supports backends that provide a final bounded output instead of line callbacks.
      result.output.split(/\r?\n/).forEach(line);
      if (
        resume &&
        result.exitCode !== 0 &&
        /(?:no (?:saved )?session|session[^\n]*(?:not found|does not exist)|unknown thread)/i.test(
          result.output,
        )
      )
        throw new SessionUnavailable();
      if (
        (result.exitCode !== 0 || failed || !completed) &&
        authError.test(protocolError ?? strayLines.join("\n"))
      ) {
        await credentials.authFailed?.();
        throw new ExecutionFailure("policy_denied", "Codex login required: sign in again");
      }
      if (result.exitCode !== 0 || failed || !completed)
        throw new ExecutionFailure(
          "task",
          protocolError
            ? "Codex turn failed: " + redact(protocolError).slice(0, 2000)
            : "Codex turn failed or did not produce a completed result",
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
        `Codex ${stage} failed: ${reason}`,
        !denied && !started && !signal.aborted,
      );
    } finally {
      if (installedLogin && loaded?.writeBack) {
        // The refreshed token must come back before the login lease is released (ADR 0009).
        try {
          const current = await this.execute(
            request,
            {
              executable: "sh",
              args: ["-c", 'cat "$CODEX_HOME/auth.json"'],
              cwd: "/workspace",
              environment: { CODEX_HOME: home },
            },
            AbortSignal.timeout(30000),
          );
          if (current.exitCode === 0) await loaded.writeBack(current.output);
        } catch {
          /* A lost write-back is recovered by a new login, never by failing the run. */
        }
      }
      releaseTools?.();
      secrets = [];
      this.active.delete(request.executionId);
    }
  }
}
