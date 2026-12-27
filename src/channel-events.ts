/** How the entry channels (GitHub issues, Slack, webhooks, schedules) speak to intake: as TriggerEvents. */
import { createHash, randomUUID } from "node:crypto";
import type { IngestionResult } from "@overlord/core/application";
import type { Integration, TriggerEvent, WorkReply } from "@overlord/core/domain";

/** Only `event.input` is stored as the payload: a delivery's body may carry tokens or unrelated data. */
export type Ingest = (event: TriggerEvent) => Promise<IngestionResult>;

/**
 * The integration behind a channel's id: `github`, `slack`, `webhook:<source>`, `schedule:<id>`. They are
 * built in rather than saved in the settings, so a follow-up still works after its source was removed.
 */
export function channelIntegration(id: string): Integration | undefined {
  if (!/^(github|slack|webhook:.+|schedule:.+)$/.test(id)) return undefined;
  return {
    id,
    provider: id.split(":")[0],
    eventTypes: ["work.requested", "input.received"],
    createWorkOn: ["work.requested"],
  };
}

/** The settings with the channel integration `id` added, when it is one and none was saved under that id. */
export function withChannelIntegration<T extends { integrations: Integration[] }>(
  settings: T,
  id: string,
): T {
  const channel = channelIntegration(id);
  return !channel || settings.integrations.some((entry) => entry.id === id)
    ? settings
    : { ...settings, integrations: [...settings.integrations, channel] };
}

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
