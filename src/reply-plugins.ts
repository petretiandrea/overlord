import { z } from "zod";
import type { ReplyConfig, WorkReply } from "@overlord/core/domain";
import { githubReplyDestination } from "@overlord/github";
import { slackReplyDestination } from "@overlord/slack";

/**
 * What the provider packages offer to entry channels (ADR 0033), like `provider-plugins.ts` lists the providers:
 * the integrations whose requests arrive as channel events, and where a webhook source or a schedule may reply.
 */
export const channelProviders = ["github", "slack"] as const;

const destinations = [slackReplyDestination, githubReplyDestination] as const;

/** The reply destination of a webhook source or a schedule, as the settings accept it. */
export const replyConfigSchema = z.discriminatedUnion("provider", [
  destinations[0].schema,
  destinations[1].schema,
]);

export function replyFromConfig(config: ReplyConfig | undefined): WorkReply | undefined {
  if (!config) return undefined;
  const destination = destinations.find(
    (entry) => entry.schema.shape.provider.value === config.provider,
  );
  return destination?.reply(config as never);
}
