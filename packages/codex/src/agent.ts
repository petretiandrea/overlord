import type { AgentRunner, EnvironmentSession, Recipe } from "@overlord/core";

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
  ): Promise<CodexTurn> {
    if (agent.type !== "codex") throw new Error(`Unsupported agent: ${agent.type}`);
    return runCodexTurn(session, agent.executable, prompt, onEvent, signal, threadId);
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
): Promise<CodexTurn> {
  const preflight = await session.run([executable, "--version"], { signal });
  if (preflight.exitCode !== 0)
    throw new Error(`Codex preflight failed (${preflight.exitCode}): ${preflight.output.trim()}`);

  const login = await session.run([executable, "login", "status"], { signal });
  if (login.exitCode !== 0 || !/Logged in using ChatGPT/i.test(login.output)) {
    throw new Error(
      "Codex ChatGPT login unavailable in Dev Container. Run `npm run auth -- setup`.",
    );
  }

  // Docker is the sandbox; nested Codex bubblewrap needs unavailable user namespaces.
  const args = [executable, "exec", "--json", "--sandbox", "danger-full-access"];
  if (threadId) args.push("resume", threadId);
  args.push(prompt);

  let summary = "";
  let resumedThread = threadId;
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
      if (event.type === "thread.started" && typeof event.thread_id === "string")
        resumedThread = event.thread_id;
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
  if (result.exitCode !== 0)
    throw new Error(`Codex failed (${result.exitCode}): ${result.output.trim()}`);
  if (turnError) throw new Error(turnError);

  return { summary, threadId: resumedThread };
}
