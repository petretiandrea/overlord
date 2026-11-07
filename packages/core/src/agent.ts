import type { EnvironmentSession } from "./environment.js";
import type { AgentSelection, Recipe, RunResult } from "./types.js";

export interface AgentRunner {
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
  ): Promise<Pick<RunResult, "summary" | "threadId">>;
}

export interface ConversationTurnRequest {
  source?: { type: string; id: string };
  agentSelection?: AgentSelection | null;
  projectId?: string;
  repository?: string;
  baseBranch?: string;
  branchName?: string;
  workspace?: string;
  prompt: string;
  threadId?: string;
  runId?: string;
  fromByte?: number;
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
    onEvent?: (event: unknown, nextByte?: number) => void,
  ): Promise<ConversationTurnResult>;
  finishRun?(runId: string, workspace?: string): Promise<void>;
}

export interface ConversationRuntimeToolLease {
  url: string;
  token: string;
  request(): ConversationTurnResult["environmentRequest"];
  close(): void;
}

export interface ConversationRuntimeTools {
  open(
    request: ConversationTurnRequest,
    credentialOutput?: string,
  ): Promise<ConversationRuntimeToolLease>;
}

export interface ConversationPlatform {
  runTurn(
    sessionKey: string,
    request: Omit<ConversationTurnRequest, "threadId">,
    turnKey?: string,
    onEvent?: (event: unknown) => void,
  ): Promise<ConversationTurnResult>;
}
