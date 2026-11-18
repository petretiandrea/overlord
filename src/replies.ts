import type { ReplyConfig, WorkReply } from "@overlord/core/domain";

/** Publisher ids of the built-in reply destinations. */
export const slackReplyPublisher = "slack";
export const githubReplyPublisher = "github-reply";

/** Where a Slack thread's answer goes. An empty thread posts at the top of the channel. */
export const slackReply = (channel: string, thread?: string): WorkReply => ({
  publisher: slackReplyPublisher,
  target: { provider: "slack", type: "thread", id: `${channel}:${thread ?? ""}` },
});

/** The issue or pull request conversation of `owner/name#number`. */
export const githubReply = (repository: string, issue: number): WorkReply => ({
  publisher: githubReplyPublisher,
  target: { provider: "github", type: "issue", id: `${repository}#${issue}` },
});

export function replyFromConfig(config: ReplyConfig | undefined): WorkReply | undefined {
  if (!config) return undefined;
  return config.provider === "slack"
    ? slackReply(config.channel, config.thread)
    : githubReply(config.repository, config.issue);
}
