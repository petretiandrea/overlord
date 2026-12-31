import type { ExternalActionPublisher } from "@overlord/core/application";
import { z } from "zod";
import { ExecutionFailure, type ExternalAction, type WorkReply } from "@overlord/core/domain";

/** Publisher id of the Slack thread reply. */
export const slackReplyPublisher = "slack";

/** Where a Slack thread's answer goes. An empty thread posts at the top of the channel. */
export const slackReply = (channel: string, thread?: string): WorkReply => ({
  publisher: slackReplyPublisher,
  target: { provider: "slack", type: "thread", id: `${channel}:${thread ?? ""}` },
});

/** A Slack channel (and optionally a thread) as the reply destination of a webhook source or a schedule. */
export const slackReplyDestination = {
  schema: z.strictObject({
    provider: z.literal("slack"),
    channel: z.string().regex(/^[A-Z0-9]+$/),
    thread: z
      .string()
      .regex(/^\d+\.\d+$/)
      .optional(),
  }),
  reply: (config: { channel: string; thread?: string }) =>
    slackReply(config.channel, config.thread),
};

export type SlackPost = (
  token: string,
  channel: string,
  thread: string,
  text: string,
  signal: AbortSignal,
) => Promise<void>;

export const postToSlack: SlackPost = async (token, channel, thread, text, signal) => {
  const response = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    signal,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ channel, ...(thread ? { thread_ts: thread } : {}), text }),
  });
  const result = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!response.ok || !result.ok)
    throw new ExecutionFailure(
      "infrastructure",
      `Slack post failed (${result.error ?? response.status})`,
    );
};

/**
 * Posts the Work's result in the Slack thread that asked for it. Slack cannot be queried for an
 * existing message by key, so a delivery that fails is not retried blindly: it needs a person.
 */
export class SlackReplyPublisher implements ExternalActionPublisher {
  readonly deliveryGuarantee = "guarded" as const;
  constructor(
    private readonly token: () => string,
    private readonly post: SlackPost = postToSlack,
  ) {}
  supports(kind: string) {
    return kind === "reply.post";
  }
  async publish(action: ExternalAction, signal: AbortSignal) {
    signal.throwIfAborted();
    const [channel, thread = ""] = action.target.id.split(":");
    if (action.target.provider !== "slack" || !/^[A-Z0-9]+$/.test(channel ?? ""))
      throw new ExecutionFailure("policy_denied", "Slack thread target invalid");
    const body = action.attributes.body;
    if (typeof body !== "string" || !body.trim())
      throw new ExecutionFailure("policy_denied", "Reply body required");
    const prefix = action.attributes.severity === "error" ? ":warning: " : "";
    await this.post(this.token(), channel, thread, (prefix + body).slice(0, 3800), signal);
    return { externalId: `${channel}:${thread}` };
  }
}
