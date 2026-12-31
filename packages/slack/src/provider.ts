import { allowsExternalWrite, ExecutionFailure, ScopedCredentials } from "@overlord/core/domain";
import type { Provider } from "@overlord/provider";
import { slackHttp } from "./http.js";
import { SlackReplyPublisher, slackReplyPublisher } from "./reply-publisher.js";

/** Slack Events API: mention -> Work. Active only when the signing secret is set. */
export function slackProvider(): Provider {
  return {
    id: "slack",
    descriptor: {
      name: "Slack",
      channel: {
        title: "Slack (bot mention)",
        usersLabel: "Allowed Slack user IDs",
        replyWhere: "thread",
        ruleLabel: "Slack mentions",
      },
    },
    status: (host) => ({
      id: "slack",
      label: "Slack",
      configured: !!host.secret("SLACK_SIGNING_SECRET"),
      checks: [
        { name: "SLACK_SIGNING_SECRET", ok: !!host.secret("SLACK_SIGNING_SECRET") },
        {
          name: "SLACK_BOT_TOKEN",
          ok: !!host.secret("SLACK_BOT_TOKEN"),
          hint: "Needed to reply in the thread.",
        },
      ],
      endpoints: [{ label: "Events API (Request URL)", path: "/slack/events" }],
      activity: [],
    }),
    publishers(host) {
      host.publishers.set(
        slackReplyPublisher,
        new SlackReplyPublisher(() => {
          new ScopedCredentials().authorize("slack.write", host.execution());
          const token = host.secret("SLACK_BOT_TOKEN");
          if (!token) throw new ExecutionFailure("policy_denied", "Slack bot token unavailable");
          return token;
        }),
      );
    },
    http(host) {
      const signingSecret = host.secret("SLACK_SIGNING_SECRET");
      if (!signingSecret) return undefined;
      return slackHttp({
        signingSecret,
        botToken: host.secret("SLACK_BOT_TOKEN"),
        config: () => host.execution().channels?.slack,
        mayPost: () =>
          host.execution().allowedCredentials.includes("slack.write") &&
          allowsExternalWrite("reply.post", host.execution()),
        ingest: host.ingest,
      });
    },
  };
}
