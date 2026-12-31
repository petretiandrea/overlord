import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import type { ChannelConfig, ExecutionConfig } from "@overlord/core/domain";
import type { Ingest } from "@overlord/provider";
import { channelEvent, titleOf } from "./channel-events.js";
import { githubReply, slackReply } from "./replies.js";
import type { FollowResult } from "./pr-follow.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;
const allowed = (list: readonly string[] | undefined, value: string) =>
  !!list?.some((entry) => entry.toLowerCase() === value.toLowerCase());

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

export function verifySlackSignature(
  raw: Buffer,
  timestamp: string,
  signature: string,
  secret: string,
  now = Date.now(),
): boolean {
  if (!/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected =
    "v0=" +
    createHmac("sha256", secret)
      .update("v0:" + timestamp + ":")
      .update(raw)
      .digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Slack Events API: an `app_mention` from an allowed user asks for Work. One thread is one Work. */
export function slackHttp(options: {
  signingSecret: string;
  botToken?: string;
  config: () => ChannelConfig | undefined;
  /** Whether the settings allow writing to Slack now. */
  mayPost: () => boolean;
  ingest: Ingest;
  post?: (token: string, channel: string, thread: string, text: string) => Promise<void>;
}) {
  const publicRouter = express.Router();
  const post =
    options.post ??
    (async (token: string, channel: string, thread: string, text: string) => {
      await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ channel, thread_ts: thread, text }),
      });
    });
  publicRouter.post(
    "/slack/events",
    express.raw({ type: () => true, limit: "1mb" }),
    async (req, res) => {
      const raw = req.body as unknown;
      if (!Buffer.isBuffer(raw)) {
        res.status(400).json({ error: "Raw body required" });
        return;
      }
      if (
        !verifySlackSignature(
          raw,
          String(req.headers["x-slack-request-timestamp"] ?? ""),
          String(req.headers["x-slack-signature"] ?? ""),
          options.signingSecret,
        )
      ) {
        res.status(401).json({ error: "Invalid Slack signature" });
        return;
      }
      let body: Payload;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        res.status(400).json({ error: "Invalid JSON" });
        return;
      }
      if (body.type === "url_verification") {
        res.json({ challenge: String(body.challenge ?? "") });
        return;
      }
      const channel = options.config();
      const event = body.event;
      if (
        !channel ||
        body.type !== "event_callback" ||
        event?.type !== "app_mention" ||
        event.bot_id ||
        !allowed(channel.allowedUsers, String(event.user ?? ""))
      ) {
        res.json({ status: "ignored" });
        return;
      }
      const prompt = String(event.text ?? "")
        .replace(/<@[A-Z0-9]+>/g, "")
        .trim()
        .slice(0, 20000);
      if (!prompt) {
        res.json({ status: "ignored" });
        return;
      }
      const slackChannel = String(event.channel);
      const thread = String(event.thread_ts ?? event.ts);
      const result = await options.ingest(
        channelEvent({
          integrationId: "slack",
          resource: { type: "thread", id: `${slackChannel}:${thread}`, title: titleOf(prompt) },
          delivery: String(body.event_id ?? event.ts),
          actor: String(event.user),
          context: { trigger: "slack.mention", channel: slackChannel },
          input:
            prompt +
            "\n\n(Request from Slack: you have no access to Slack. Your final answer is published in the thread.)",
          reply:
            channel.reply === false || !options.botToken ? null : slackReply(slackChannel, thread),
        }),
      );
      const { status, workId, reason } = result.record;
      // Slack redelivers events it thinks were lost: the thread is told only once.
      if (options.botToken && options.mayPost() && !result.duplicate && status !== "ignored")
        await post(
          options.botToken,
          slackChannel,
          thread,
          status === "routed"
            ? `Picked up (Work ${workId}).`
            : `Not started: ${reason}. Check the Intake rules in the Overlord console.`,
        ).catch(() => {});
      res.json(status === "routed" ? { status: "queued", workId } : { status: "ignored", reason });
    },
  );
  return { publicRouter, close: async () => {} };
}
