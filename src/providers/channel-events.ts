import type { Integration } from "@overlord/core/domain";
import { channelProviders } from "../reply-plugins.js";

/**
 * The integration behind a channel's id: a channel provider (`channelProviders`), `webhook:<source>` or
 * `schedule:<id>`. They are built in rather than saved in the settings, so a follow-up still works after its
 * source was removed.
 */
export function channelIntegration(id: string): Integration | undefined {
  const channel =
    (channelProviders as readonly string[]).includes(id) || /^(webhook|schedule):.+$/.test(id);
  if (!channel) return undefined;
  const provider = id.split(":")[0];
  return {
    id,
    provider,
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
