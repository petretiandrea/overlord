/** How an entry channel (an issue tracker, a chat, a webhook) speaks to intake: as TriggerEvents. */
import { createHash, randomUUID } from "node:crypto";
import type { TriggerEvent, WorkReply } from "@overlord/core/domain";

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
