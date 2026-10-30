import type { ConversationTurnResult } from "./agent.js";

export type EnvironmentRequest = NonNullable<ConversationTurnResult["environmentRequest"]>;

export type EnvironmentRequestDecision =
  | { approved: true; request: EnvironmentRequest }
  | { approved: false; reason: "repository-unavailable" | "handoff-unavailable" };

/** Ingress-independent gate. Adapters supply repository and handoff availability. */
export function decideEnvironmentRequest(
  request: EnvironmentRequest,
  context: { repositoryAvailable: boolean; handoffAvailable: boolean },
): EnvironmentRequestDecision {
  if (request.kind !== "project-execution" || !request.title.trim() || !request.description.trim())
    throw new Error("Invalid environment request");
  if (!context.repositoryAvailable) return { approved: false, reason: "repository-unavailable" };
  if (!context.handoffAvailable) return { approved: false, reason: "handoff-unavailable" };
  return { approved: true, request };
}
