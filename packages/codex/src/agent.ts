import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeRequestSkill } from "@overlord/core";
import type {
  AgentRunner,
  BaseWorkspaceRuntime,
  ConversationAgent,
  ConversationTurnRequest,
  ConversationTurnResult,
  ConversationRuntimeTools,
  SessionCapabilityProvider,
  EnvironmentSession,
  Recipe,
} from "@overlord/core";
import { listRuntimeCodexModels, resolveCodexModel } from "./models.js";

export interface CodexTurn {
  summary: string;
  threadId?: string;
}

export const codexBaseRuntime = {
  image: "overlord-conversation:codex-0.164.0-gh1",
  buildContext: dirname(fileURLToPath(new URL("../computer/Dockerfile", import.meta.url))),
};

export const codexProjectRuntime = {
  image: "overlord-default:codex-node24",
  dockerfile: fileURLToPath(new URL("../default/Dockerfile", import.meta.url)),
};

function requestedProjectEnvironment(summary: string): boolean {
  const fenced = summary.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```\s*$/i);
  const payload = fenced?.[1] ?? summary.trim();
  try {
    const value = JSON.parse(payload) as { environmentRequest?: { kind?: string } };
    return value?.environmentRequest?.kind === "project-execution";
  } catch {
    return false;
  }
}

/** Runs one Codex turn inside the selected execution environment. */
export async function runCodexTurn(
  session: EnvironmentSession,
  executable: string,
  prompt: string,
  onEvent: (event: unknown, nextByte?: number) => void,
  signal: AbortSignal,
  threadId?: string,
  startPrompt = prompt,
  model?: string,
  effort?: string,
  runId?: string,
  fromByte?: number,
): Promise<CodexTurn> {
  const preflight = await session.run([executable, "--version"], { signal });
  if (preflight.exitCode !== 0)
    throw new Error(`Codex preflight failed (${preflight.exitCode}): ${preflight.output.trim()}`);

  const login = await session.run([executable, "login", "status"], { signal });
  if (login.exitCode !== 0 || !/Logged in using ChatGPT/i.test(login.output)) {
    throw new Error("Codex ChatGPT login unavailable. Run `npm run auth -- setup`.");
  }

  let resolved: { model: string | null; effort: string | null } = {
    model: model ?? null,
    effort: effort ?? null,
  };
  let validated = false;
  if (session.open) {
    try {
      resolved = resolveCodexModel(
        await listRuntimeCodexModels(session, executable, signal),
        model,
        effort,
      );
      validated = true;
    } catch (error) {
      if (model || effort) throw error;
      onEvent({
        type: "environment.warning",
        message: `Codex model catalog unavailable: ${String(error)}`,
      });
    }
  }
  onEvent({ type: "agent.selection", provider: "codex", ...resolved, validated });

  const execute = async (resumeId: string | undefined, text: string, attempt = 0) => {
    // Docker isolates container runs; host runs retain Codex read-only sandbox.
    const args = [
      executable,
      "exec",
      "--json",
      "--sandbox",
      session.sandbox === "container" ? "danger-full-access" : "read-only",
    ];
    if (model) args.push("--model", model);
    if (effort) args.push("--config", `model_reasoning_effort=${JSON.stringify(effort)}`);
    for (const server of session.mcpServers ?? []) {
      args.push("--config", `mcp_servers.${server.name}.url=${JSON.stringify(server.url)}`);
      args.push(
        "--config",
        `mcp_servers.${server.name}.bearer_token_env_var=${JSON.stringify(server.bearerTokenEnvVar)}`,
      );
    }
    if (resumeId) args.push("resume", resumeId);
    const projectContext =
      session.sandbox === "container"
        ? "Overlord has already provisioned this project environment. The repository is mounted at /workspace and you can use tools to edit files, run checks, and prepare the requested PR. Do the work now. Do not return environmentRequest or ask for an environment creation tool.\n\n"
        : "";
    const linearContext = session.mcpServers?.some((server) => server.name === "overlord_linear")
      ? "Linear tools are available through the overlord_linear MCP server, including GraphQL for actions beyond the current issue. Use them when the task involves Linear.\n\n"
      : "";
    args.push(`${projectContext}${linearContext}${text}`);

    let summary = "";
    let resumedThread = resumeId;
    let startedThread = false;
    let turnError: string | undefined;
    const result = await session.run(args, {
      signal,
      ...(runId ? { runId: attempt ? `${runId}-retry` : runId } : {}),
      ...(attempt === 0 && fromByte ? { fromByte } : {}),
      onLine: (line, nextByte) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        const event = parsed as Record<string, unknown>;

        onEvent(event, nextByte);
        if (event.type === "thread.started" && typeof event.thread_id === "string") {
          resumedThread = event.thread_id;
          startedThread = true;
        }
        if (event.type === "turn.failed") {
          const error = event.error;
          turnError =
            error &&
            typeof error === "object" &&
            "message" in error &&
            typeof error.message === "string"
              ? error.message
              : "Codex turn failed";
        }
        if (event.type === "turn.completed" && typeof event.summary === "string")
          summary = event.summary;
        if (
          event.type === "item.completed" &&
          typeof event.item === "object" &&
          event.item !== null
        ) {
          const item = event.item as Record<string, unknown>;
          if (item.type === "agent_message" && typeof item.text === "string") summary = item.text;
        }
      },
    });
    return { result, summary, resumedThread, startedThread, turnError };
  };

  let turn = await execute(threadId, prompt);
  const failure = `${turn.result.output}\n${turn.turnError ?? ""}`;
  if (
    threadId &&
    !turn.startedThread &&
    (turn.result.exitCode !== 0 || turn.turnError) &&
    /(?:session|thread|conversation|rollout).{0,100}(?:not found|does not exist|expired|unavailable)|no (?:saved session|rollout) found/i.test(
      failure,
    )
  ) {
    onEvent({ type: "session.restarted", reason: "Saved Codex session unavailable" });
    onEvent({ type: "run.attempt.restarted", reason: "Saved Codex session unavailable" });
    turn = await execute(undefined, startPrompt, 1);
  }
  if (turn.result.exitCode !== 0)
    throw new Error(`Codex failed (${turn.result.exitCode}): ${turn.result.output.trim()}`);
  if (turn.turnError) throw new Error(turn.turnError);

  if (session.sandbox === "container" && requestedProjectEnvironment(turn.summary)) {
    onEvent({
      type: "environment.warning",
      message: "Agent requested an environment already provisioned; retrying in project workspace",
    });
    turn = await execute(
      turn.resumedThread,
      "Overlord already created and attached the project container and repository. The environmentRequest in your previous answer was not actionable here. Implement the requested task in /workspace now; run checks and report actual results. Do not return another environmentRequest.",
    );
    if (turn.result.exitCode !== 0)
      throw new Error(`Codex failed (${turn.result.exitCode}): ${turn.result.output.trim()}`);
    if (turn.turnError) throw new Error(turn.turnError);
    if (requestedProjectEnvironment(turn.summary))
      throw new Error("Agent requested project environment after it was already provisioned");
  }

  return { summary: turn.summary, threadId: turn.resumedThread };
}

/** One Codex agent runs before and after a project runtime is attached. */
export class CodexAgent implements AgentRunner, ConversationAgent {
  constructor(
    private readonly dataDir?: string,
    private readonly credentials?: { prepare(): Promise<{ source: string }> },
    private readonly runtimes?: BaseWorkspaceRuntime,
    private readonly runtimeTools?: ConversationRuntimeTools,
    private readonly sourceTools?: SessionCapabilityProvider,
  ) {}

  async finishRun(runId: string, workspace?: string): Promise<void> {
    await this.runtimes?.finishRun?.(runId, workspace);
    await this.runtimes?.finishRun?.(`${runId}-retry`, workspace);
    if (workspace)
      await rm(join(dirname(workspace), ".conversation-output", runId), {
        recursive: true,
        force: true,
      });
  }

  run(
    session: EnvironmentSession,
    agent: Recipe["agent"],
    prompt: string,
    onEvent: (event: unknown, nextByte?: number) => void,
    signal: AbortSignal,
    threadId?: string,
    startPrompt?: string,
    runId?: string,
    fromByte?: number,
  ): Promise<CodexTurn> {
    if (agent.type !== "codex") throw new Error(`Unsupported agent: ${agent.type}`);
    return runCodexTurn(
      session,
      agent.executable,
      prompt,
      onEvent,
      signal,
      threadId,
      startPrompt,
      agent.model,
      agent.effort,
      runId,
      fromByte,
    );
  }

  async runTurn(
    request: ConversationTurnRequest,
    onEvent?: (event: unknown, nextByte?: number) => void,
  ): Promise<ConversationTurnResult> {
    if (!this.dataDir || !this.credentials || !this.runtimes)
      throw new Error("Codex base runtime unavailable");
    const runtimes = this.runtimes;
    if (!request.workspace) throw new Error("Conversation workspace required");
    const codexHome = (await this.credentials.prepare()).source;
    const skillDirectory = join(this.dataDir, "skills", "overlord-runtime-request");
    const skillContent = await runtimeRequestSkill();
    await mkdir(skillDirectory, { recursive: true, mode: 0o700 });
    const skillFile = join(skillDirectory, "SKILL.md");
    const marker = join(skillDirectory, ".overlord-managed");
    const installedSkill = await readFile(skillFile, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    if (installedSkill !== null && installedSkill !== skillContent) {
      const managed = await readFile(marker, "utf8").then(
        () => true,
        () => false,
      );
      if (!managed) throw new Error("Reserved Overlord runtime request skill already exists");
    }
    if (installedSkill !== skillContent) {
      await writeFile(skillFile, skillContent, { mode: 0o600 });
      await writeFile(marker, "", { mode: 0o600 });
    }
    await this.credentials.prepare();
    const outputRoot = join(dirname(request.workspace), ".conversation-output");
    await mkdir(outputRoot, { recursive: true, mode: 0o700 });
    const directory = request.runId
      ? join(outputRoot, request.runId)
      : await mkdtemp(join(outputRoot, "turn-"));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let runtimeLease: Awaited<ReturnType<ConversationRuntimeTools["open"]>> | undefined;
    let sourceLease: Awaited<ReturnType<SessionCapabilityProvider["open"]>> | undefined;
    try {
      runtimeLease = await this.runtimeTools?.open(request, directory);
      sourceLease = await this.sourceTools?.open({
        source: request.source,
        workspace: request.workspace,
        runId: request.runId,
      });
      const checkout = request.workspace;
      const answerPath = join(directory, "answer.txt");
      const runtimeInstruction =
        "You have an isolated writable workspace at /workspace. A repository may already be checked out there. Use overlord_runtime.list_repositories and attach_repository when you need other GitHub App repositories; attached repositories appear under /workspace/repositories. Git and gh have GitHub App credentials for attached repositories. You may edit files, run commands, push branches and open pull requests in this workspace. Use $overlord-runtime-request only when you need a different environment with project dependencies; create_runtime and attach_runtime request it when available. Continue directly for work supported by the current environment.";
      const repositoryContext = request.repository
        ? `Repository context: ${request.repository}. If checkout is absent, use attach_repository when GitHub App grants access. `
        : "";
      const prompt = `You are Overlord's agent. ${runtimeInstruction} ${repositoryContext}${sourceLease?.name === "overlord_linear" ? "Linear tools are available through overlord_linear. Use them for Linear actions such as posting issue comments; no project runtime is needed for those actions." : ""} Answer freely in the user's language.\n\nUser request:\n${request.prompt}`;
      const baseArgs = [
        "exec",
        "--json",
        "--sandbox",
        "danger-full-access",
        "--ignore-user-config",
        "--cd",
        "/workspace",
        "--output-last-message",
        `/output/${basename(directory)}/answer.txt`,
      ];
      if (request.agentSelection?.model && request.agentSelection.model !== "default")
        baseArgs.push("--model", request.agentSelection.model);
      if (request.agentSelection?.effort && request.agentSelection.effort !== "default")
        baseArgs.push(
          "--config",
          `model_reasoning_effort=${JSON.stringify(request.agentSelection.effort)}`,
        );
      if (runtimeLease)
        baseArgs.push(
          "--config",
          `mcp_servers.overlord_runtime.url=${JSON.stringify(runtimeLease.url)}`,
          "--config",
          'mcp_servers.overlord_runtime.bearer_token_env_var="OVERLORD_RUNTIME_TOOL_TOKEN"',
        );
      if (sourceLease)
        baseArgs.push(
          "--config",
          `mcp_servers.${sourceLease.name}.url=${JSON.stringify(sourceLease.url)}`,
          "--config",
          `mcp_servers.${sourceLease.name}.bearer_token_env_var=${JSON.stringify(sourceLease.bearerTokenEnvVar)}`,
        );
      baseArgs.push("--skip-git-repo-check");
      const execute = async (resumeId?: string, attempt = 0) => {
        if (!request.runId || attempt > 0) await rm(answerPath, { force: true });
        const args = [...baseArgs, ...(resumeId ? ["resume", resumeId] : [])];
        let threadId = resumeId;
        let turnError: string | undefined;
        const result = await runtimes.runReadOnly(
          checkout,
          directory,
          codexHome,
          ["codex", ...args],
          prompt,
          (line, nextByte) => {
            let event: {
              type?: string;
              thread_id?: string;
              error?: { message?: string };
            };
            try {
              event = JSON.parse(line) as typeof event;
            } catch {
              return;
            }
            if (event.type === "thread.started" && event.thread_id) threadId = event.thread_id;
            if (event.type === "turn.failed")
              turnError = event.error?.message ?? "Codex conversation turn failed";
            onEvent?.(event, nextByte);
          },
          {
            env: { CODEX_HOME: "/agent-home" },
            workspaceWritable: true,
            ...(attempt === 0 && request.fromByte ? { fromByte: request.fromByte } : {}),
            ...(request.runId ? { runId: attempt ? `${request.runId}-retry` : request.runId } : {}),
            tools: [
              ...(runtimeLease
                ? [{ envVar: "OVERLORD_RUNTIME_TOOL_TOKEN", token: runtimeLease.token }]
                : []),
              ...(sourceLease
                ? [{ envVar: sourceLease.bearerTokenEnvVar, token: sourceLease.token }]
                : []),
            ],
          },
        );
        return { result, threadId, turnError };
      };
      let turn = await execute(request.threadId);
      if (
        request.threadId &&
        (turn.result.exitCode !== 0 || turn.turnError) &&
        /(?:session|thread|conversation|rollout).{0,100}(?:not found|does not exist|expired|unavailable)|no (?:saved session|rollout) found/i.test(
          `${turn.result.output}\n${turn.turnError ?? ""}`,
        )
      ) {
        onEvent?.({ type: "run.attempt.restarted", reason: "Saved Codex session unavailable" });
        turn = await execute(undefined, 1);
      }
      if (turn.result.exitCode !== 0)
        throw new Error(
          `Codex conversation failed (${turn.result.exitCode}): ${turn.result.output.trim()}`,
        );
      if (turn.turnError) throw new Error(turn.turnError);
      const reply = (await readFile(answerPath, "utf8")).trim();
      if (!reply) throw new Error("Codex conversation returned no reply");
      const environmentRequest = runtimeLease?.request();
      return {
        reply,
        ...(turn.threadId ? { threadId: turn.threadId } : {}),
        ...(environmentRequest ? { environmentRequest } : {}),
      };
    } finally {
      runtimeLease?.close();
      sourceLease?.close();
      if (!request.runId) await rm(directory, { recursive: true, force: true });
    }
  }
}
