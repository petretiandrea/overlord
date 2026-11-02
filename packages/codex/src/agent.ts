import type { AgentRunner, EnvironmentSession, Recipe } from "@overlord/core";
import { listRuntimeCodexModels, resolveCodexModel } from "./models.js";

export interface CodexTurn {
  summary: string;
  threadId?: string;
}

export class CodexAgent implements AgentRunner {
  run(
    session: EnvironmentSession,
    agent: Recipe["agent"],
    prompt: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    threadId?: string,
    startPrompt?: string,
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
    );
  }
}

/** Runs one Codex turn inside the selected execution environment. */
export async function runCodexTurn(
  session: EnvironmentSession,
  executable: string,
  prompt: string,
  onEvent: (event: unknown) => void,
  signal: AbortSignal,
  threadId?: string,
  startPrompt = prompt,
  model?: string,
  effort?: string,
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

  const execute = async (resumeId: string | undefined, text: string) => {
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
    args.push(
      session.mcpServers?.some((server) => server.name === "overlord_linear")
        ? `Linear tools are available through the overlord_linear MCP server, including GraphQL for actions beyond the current issue. Use them when the task involves Linear.\n\n${text}`
        : text,
    );

    let summary = "";
    let resumedThread = resumeId;
    let startedThread = false;
    let turnError: string | undefined;
    const result = await session.run(args, {
      signal,
      onLine: (line) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        const event = parsed as Record<string, unknown>;

        onEvent(event);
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
    turn = await execute(undefined, startPrompt);
  }
  if (turn.result.exitCode !== 0)
    throw new Error(`Codex failed (${turn.result.exitCode}): ${turn.result.output.trim()}`);
  if (turn.turnError) throw new Error(turn.turnError);

  return { summary: turn.summary, threadId: turn.resumedThread };
}
