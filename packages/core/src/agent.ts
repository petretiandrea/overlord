import type { EnvironmentSession } from "./environment.js";
import type { Recipe, RunResult } from "./types.js";

export interface AgentRunner {
  run(
    session: EnvironmentSession,
    agent: Recipe["agent"],
    prompt: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    threadId?: string,
    startPrompt?: string,
  ): Promise<Pick<RunResult, "summary" | "threadId">>;
}
