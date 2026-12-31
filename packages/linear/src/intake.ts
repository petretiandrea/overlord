/** What a Linear delivery asks for, in the controller's terms. Nothing is registered, written or started here. */
import { createHash, randomUUID } from "node:crypto";
import { parseApprovalCommand, type TriggerEvent } from "@overlord/core/domain";
import type { ApprovalRequest } from "@overlord/provider";
import type { LinearAdapter } from "./adapter.js";
import { parseAgentEvent, parseIssueStateChange, parseProjectCommentMention } from "./client.js";

export const linearIntegrationId = (organizationId: string) => "linear:" + organizationId;

/** The agent session a delivery belongs to: where Linear expects to be answered. */
export interface AnsweredSession {
  id: string;
  issueId: string;
  action: "created" | "prompted" | "stop";
}

export type LinearRequest =
  | { kind: "event"; event: TriggerEvent; raw: string; session?: AnsweredSession }
  | { kind: "approval"; session: AnsweredSession; request: ApprovalRequest };

/** Null when the delivery asks for nothing. */
export async function translateLinear(
  payload: unknown,
  deliveryId: string,
  organizationId: string,
  linear: Pick<LinearAdapter, "knownIssue" | "executionSession" | "executionClient">,
  /** False when approvals cannot be recorded: `/approve` and `/reject` are then ordinary input. */
  approvals: boolean,
): Promise<LinearRequest | null> {
  const source = payload as Record<string, unknown>;
  const integrationId = linearIntegrationId(organizationId);
  const raw = JSON.stringify(payload);
  const payloadRef = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  const now = new Date().toISOString();
  const base = {
    schemaVersion: 1 as const,
    id: randomUUID(),
    integrationId,
    provider: "linear",
    providerEventId: deliveryId || payloadRef,
    actor: { id: "unknown" },
    occurredAt:
      typeof source.webhookTimestamp === "number"
        ? new Date(source.webhookTimestamp).toISOString()
        : now,
    receivedAt: now,
    payloadRef,
  };

  const stateChange = parseIssueStateChange(payload);
  if (stateChange) {
    // Done in Linear completes the Work, Canceled cancels it; only a Work Overlord already has is touched.
    const done = stateChange.stateType === "completed";
    return {
      kind: "event",
      raw,
      event: {
        ...base,
        eventType: done ? "work.close.requested" : "work.cancel.requested",
        resource: { provider: "linear", type: "issue", id: stateChange.issueId },
        context: { organization: organizationId, trigger: "linear.issue-state" },
        input: "",
        intent: done ? "close" : "cancel",
      },
    };
  }

  const mention = parseProjectCommentMention(payload);
  if (mention)
    return {
      kind: "event",
      raw,
      event: {
        ...base,
        eventType: "work.requested",
        resource: {
          provider: "linear",
          type: "project-comment",
          id: `${mention.projectId}:${mention.threadId}`,
          display: "Commento di progetto Linear",
        },
        context: {
          organization: organizationId,
          project: mention.projectId,
          trigger: "linear.project-comment",
        },
        input: mention.body,
      },
    };

  const agentEvent = parseAgentEvent(payload);
  if (!agentEvent) return null;
  const { action, sessionId } = agentEvent;
  const known = agentEvent.issueId ?? linear.knownIssue(sessionId, organizationId);
  const details =
    action === "stop" && known ? null : await linear.executionSession(sessionId, organizationId);
  const issueId = known ?? details?.issue?.id;
  if (!issueId) throw new Error("Linear session missing stable issue identity");
  const session: AnsweredSession = { id: sessionId, issueId, action };

  const command =
    action === "prompted" && approvals ? parseApprovalCommand(agentEvent.prompt ?? "") : null;
  if (command) {
    // An approval is never input for the agent.
    const actor = (source.actor ?? {}) as { id?: unknown };
    return {
      kind: "approval",
      session,
      request: {
        integrationId,
        resource: { provider: "linear", type: "issue", id: issueId },
        ...(typeof actor.id === "string" && { actorId: actor.id }),
        command,
      },
    };
  }

  // A new session also gets what surrounds the issue (parent, sub-issues, documents, links).
  // Bounded to a few seconds: Linear expects an acknowledgement within ten.
  const surrounding =
    action === "created"
      ? await Promise.race([
          linear.executionClient(organizationId).then((client) => client.getIssueContext(issueId)),
          new Promise<string>((resolve) => setTimeout(() => resolve(""), 4000)),
        ]).catch(() => "")
      : "";
  const issue = details?.issue;
  const project = issue?.project?.id ?? agentEvent.projectId;
  const team = issue?.team.id ?? agentEvent.teamId;
  return {
    kind: "event",
    raw,
    session,
    event: {
      ...base,
      eventType:
        action === "created"
          ? "work.requested"
          : action === "stop"
            ? "work.cancel.requested"
            : "input.received",
      resource: {
        provider: "linear",
        type: "issue",
        id: issueId,
        ...(issue?.identifier ? { display: issue.identifier } : {}),
        ...(issue?.title ? { title: issue.title } : {}),
      },
      context: {
        organization: organizationId,
        trigger: "linear.issue",
        ...(project ? { project } : {}),
        ...(team ? { team } : {}),
      },
      input:
        (agentEvent.prompt ?? issue?.description ?? issue?.title ?? "") +
        (surrounding ? "\n\n" + surrounding : ""),
      intent: action === "stop" ? "cancel" : "reopen",
    },
  };
}
