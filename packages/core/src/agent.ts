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

export interface ConversationTurnRequest {
  projectId?: string;
  repository?: string;
  baseBranch?: string;
  workspace?: string;
  prompt: string;
  threadId?: string;
}

export interface ConversationTurnResult {
  reply: string;
  threadId?: string;
  environmentRequest?: {
    kind: "project-execution";
    title: string;
    description: string;
  };
  /** Persisted turns from earlier versions may still use this field. */
  workspaceRequest?: { title: string; description: string };
}

export interface ConversationAgent {
  runTurn(
    request: ConversationTurnRequest,
    onEvent?: (event: unknown) => void,
  ): Promise<ConversationTurnResult>;
}

export interface ConversationPlatform {
  runTurn(
    sessionKey: string,
    request: Omit<ConversationTurnRequest, "threadId">,
    turnKey?: string,
  ): Promise<ConversationTurnResult>;
}
