/** How an entry channel (an issue tracker, a chat, a webhook) speaks to intake: as TriggerEvents. */
import { createHash, randomUUID } from "node:crypto";
import type { AwaitingStep, TriggerEvent, WorkReply } from "@overlord/core/domain";
import type { ApprovalCommand } from "./index.js";

export const titleOf = (text: string) => text.split("\n")[0].slice(0, 140);

export function channelEvent(request: {
  integrationId: string;
  resource: { type: string; id: string; display?: string; title?: string };
  delivery: string;
  actor: string;
  context: Record<string, string>;
  input: string;
  repositoryHints?: readonly string[];
  reply: WorkReply | null;
}): TriggerEvent {
  const provider = request.integrationId.split(":")[0];
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    id: randomUUID(),
    integrationId: request.integrationId,
    provider,
    providerEventId: request.delivery,
    eventType: "work.requested",
    resource: { provider, ...request.resource },
    actor: { id: request.actor },
    occurredAt: now,
    receivedAt: now,
    payloadRef: `sha256:${createHash("sha256").update(request.input).digest("hex")}`,
    context: request.context,
    input: request.input,
    // A new request on the same resource reopens its Work.
    intent: "reopen",
    repositoryHints: request.repositoryHints,
    reply: request.reply,
  };
}

/** `/approve`, `/reject`, optionally a step, then an optional note. Anything else is not a command. */
export function parseApprovalCommand(text: string): ApprovalCommand | null {
  const match =
    /^\s*\/(approve|reject)(?:\s+(plan|requirements|publish|feedback)\b)?(?:\s+([\s\S]*))?$/i.exec(
      text,
    );
  if (!match) return null;
  const note = match[3]?.trim();
  return {
    decision: match[1].toLowerCase() as ApprovalCommand["decision"],
    ...(match[2] && { step: match[2].toLowerCase() as AwaitingStep["step"] }),
    ...(note && { note: note.slice(0, 4000) }),
  };
}
