import type { ReplyConfig, WorkReply } from "@overlord/core/domain";
import { githubReply } from "@overlord/github";
import { slackReply } from "@overlord/slack";

export function replyFromConfig(config: ReplyConfig | undefined): WorkReply | undefined {
  if (!config) return undefined;
  return config.provider === "slack"
    ? slackReply(config.channel, config.thread)
    : githubReply(config.repository, config.issue);
}
