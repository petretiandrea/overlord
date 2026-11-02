import type { AgentSelection, WorkRequest } from "@overlord/core";
import type { LinearIssue } from "./client.js";

/** Linear context is rendered before crossing the source-neutral work boundary. */
export function linearInitialPrompt(prompt: string | undefined, issue: LinearIssue | null): string {
  return [
    prompt,
    issue && `Issue ${issue.identifier}: ${issue.title}\n${issue.description ?? ""}`,
    ...(issue?.linkedPullRequests ?? []).map((url) => `Linked PR: ${url}`),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function linearWorkRequest(input: {
  projectId: string;
  prompt: string;
  organizationId: string;
  sessionId: string;
  deliveryId: string;
  issueId: string | null;
  issue: LinearIssue | null;
  agentSelection: AgentSelection | null;
  requiredEnvironment: boolean;
}): WorkRequest {
  return {
    projectId: input.projectId,
    prompt: input.prompt,
    source: { type: "linear", id: input.sessionId, deliveryId: input.deliveryId },
    agentSelection: input.agentSelection,
    workspace: {
      ...(input.issueId ? { affinityKey: `linear:${input.organizationId}:${input.issueId}` } : {}),
      ...(input.issue
        ? { branchName: input.issue.branchName || input.issue.identifier.toLowerCase() }
        : {}),
    },
    ...(input.requiredEnvironment ? { requiredEnvironment: "project-execution" } : {}),
  };
}
