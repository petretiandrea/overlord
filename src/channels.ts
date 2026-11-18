import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import type { ChannelConfig, ExecutionConfig, WorkReply } from "@overlord/core/domain";
import { githubReply, slackReply } from "./replies.js";
import type { FollowResult } from "./pr-follow.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;
export type CreateWork = (request: {
  prompt: string;
  agentId: string;
  environmentId: string;
  workspaceId?: string;
  bindingId?: string;
  idempotencyKey: string;
  repositoryHints?: string[];
  reply?: WorkReply;
}) => Promise<{ id: string }>;

const safeKey = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 128);
const allowed = (list: readonly string[] | undefined, value: string) =>
  !!list?.some((entry) => entry.toLowerCase() === value.toLowerCase());

/**
 * Starts a Work from a GitHub issue: a `/overlord` comment or an `overlord` label.
 * Only listed users may trigger it; an empty list denies everyone.
 */
export class GitHubIssueIntake {
  constructor(
    private readonly create: CreateWork,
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
      request = "Risolvi questa issue.";
    else return { status: "ignored", reason: "not relevant" };
    if (!allowed(channel.allowedUsers, user))
      return { status: "ignored", reason: "user not allowed" };
    if (channel.allowedRepositories?.length && !allowed(channel.allowedRepositories, repository))
      return { status: "ignored", reason: "repository not allowed" };
    const work = await this.create({
      prompt:
        `Repository: ${repository}\nIssue #${issue.number}: ${String(issue.title ?? "").slice(0, 300)}\n` +
        `URL: ${issue.html_url}\n\n${String(issue.body ?? "").slice(0, 8000)}\n\n` +
        `Richiesta di ${user}: ${request || "Risolvi questa issue."}` +
        (channel.reply === false
          ? "\n\nQuando hai finito, commenta il risultato sull'issue con `gh issue comment`."
          : "\n\n(La risposta finale viene pubblicata automaticamente come commento sull'issue.)"),
      agentId: channel.agentId,
      environmentId: channel.environmentId,
      workspaceId: channel.workspaceId,
      bindingId: channel.bindingId,
      idempotencyKey: safeKey("gh-" + delivery),
      repositoryHints: [`https://github.com/${repository}.git`],
      reply: channel.reply === false ? undefined : githubReply(repository, Number(issue.number)),
    });
    return { status: "followed", reason: "created", workId: work.id };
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

/** Slack Events API: an `app_mention` from an allowed user starts a Work. */
export function slackHttp(options: {
  signingSecret: string;
  botToken?: string;
  config: () => ChannelConfig | undefined;
  create: CreateWork;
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
      const work = await options.create({
        prompt:
          prompt +
          "\n\n(Richiesta da Slack: non hai accesso a Slack. La tua risposta finale viene pubblicata nel thread.)",
        agentId: channel.agentId,
        environmentId: channel.environmentId,
        workspaceId: channel.workspaceId,
        bindingId: channel.bindingId,
        idempotencyKey: safeKey("slack-" + String(body.event_id ?? event.ts)),
        reply:
          channel.reply === false || !options.botToken
            ? undefined
            : slackReply(String(event.channel), String(event.thread_ts ?? event.ts)),
      });
      if (options.botToken)
        await post(
          options.botToken,
          String(event.channel),
          String(event.thread_ts ?? event.ts),
          `Preso in carico (lavoro ${work.id}).`,
        ).catch(() => {});
      res.json({ status: "created", workId: work.id });
    },
  );
  return { publicRouter, close: async () => {} };
}
