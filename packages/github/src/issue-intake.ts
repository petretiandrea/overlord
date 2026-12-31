import { z } from "zod";
import type { ExecutionConfig, WorkReply } from "@overlord/core/domain";
import { channelEvent, titleOf, type Ingest } from "@overlord/provider";
import type { FollowResult } from "./pr-follow.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;
const allowed = (list: readonly string[] | undefined, value: string) =>
  !!list?.some((entry) => entry.toLowerCase() === value.toLowerCase());

/** Publisher id of the reply on a GitHub issue or pull request conversation. */
export const githubReplyPublisher = "github-reply";

/** The issue or pull request conversation of `owner/name#number`. */
export const githubReply = (repository: string, issue: number): WorkReply => ({
  publisher: githubReplyPublisher,
  target: { provider: "github", type: "issue", id: `${repository}#${issue}` },
});

/** An issue or pull request conversation as the reply destination of a webhook source or a schedule. */
export const githubReplyDestination = {
  schema: z.strictObject({
    provider: z.literal("github"),
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    issue: z.number().int().min(1),
  }),
  reply: (config: { repository: string; issue: number }) =>
    githubReply(config.repository, config.issue),
};

/**
 * Asks for Work on a GitHub issue: a `/overlord` comment or an `overlord` label. One issue is one Work.
 * Only listed users may trigger it; an empty list denies everyone.
 */
export class GitHubIssueIntake {
  constructor(
    private readonly ingest: Ingest,
    private readonly config: () => ExecutionConfig,
  ) {}
  async handle(event: string, delivery: string, payload: Payload): Promise<FollowResult> {
    const channel = this.config().channels?.github;
    if (!channel) return { status: "ignored", reason: "channel disabled" };
    const repository = String(payload.repository?.full_name ?? "");
    const issue = payload.issue;
    const user = String(payload.sender?.login ?? "");
    if (!issue || !repository || payload.sender?.type === "Bot")
      return { status: "ignored", reason: "not relevant" };
    let request = "";
    if (event === "issue_comment" && payload.action === "created" && !issue.pull_request) {
      const match = /(?:^|\s)\/overlord\b([\s\S]*)/i.exec(String(payload.comment?.body ?? ""));
      if (!match) return { status: "ignored", reason: "not relevant" };
      request = match[1].trim().slice(0, 6000);
    } else if (
      event === "issues" &&
      payload.action === "labeled" &&
      String(payload.label?.name ?? "").toLowerCase() === "overlord"
    )
      request = "Resolve this issue.";
    else return { status: "ignored", reason: "not relevant" };
    if (!allowed(channel.allowedUsers, user))
      return { status: "ignored", reason: "user not allowed" };
    if (channel.allowedRepositories?.length && !allowed(channel.allowedRepositories, repository))
      return { status: "ignored", reason: "repository not allowed" };
    const number = Number(issue.number);
    const title = String(issue.title ?? "").slice(0, 300);
    const prompt =
      `Repository: ${repository}\nIssue #${number}: ${title}\n` +
      `URL: ${issue.html_url}\n\n${String(issue.body ?? "").slice(0, 8000)}\n\n` +
      `Request from ${user}: ${request || "Resolve this issue."}` +
      (channel.reply === false
        ? "\n\nWhen you are done, comment the result on the issue with `gh issue comment`."
        : "\n\n(The final answer is published automatically as a comment on the issue.)");
    const result = await this.ingest(
      channelEvent({
        integrationId: "github",
        resource: {
          type: "issue",
          id: `${repository.toLowerCase()}#${number}`,
          display: `${repository}#${number}`,
          title: titleOf(title),
        },
        delivery,
        actor: user,
        context: { trigger: "github.issue", repository: repository.toLowerCase() },
        input: prompt,
        repositoryHints: [`https://github.com/${repository}.git`],
        reply: channel.reply === false ? null : githubReply(repository, number),
      }),
    );
    const { status, workId, reason } = result.record;
    return status === "routed" && workId
      ? { status: "followed", reason: "queued", workId }
      : { status: "ignored", reason };
  }
}
