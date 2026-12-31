import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import type { ChannelConfig } from "@overlord/core/domain";
import { channelEvent, titleOf, type Ingest } from "@overlord/provider";
import { postToSlack, slackReply, type SlackPost } from "./reply-publisher.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;
const allowed = (list: readonly string[] | undefined, value: string) =>
  !!list?.some((entry) => entry.toLowerCase() === value.toLowerCase());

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
  post?: SlackPost;
}) {
  const publicRouter = express.Router();
  const post = options.post ?? postToSlack;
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
          AbortSignal.timeout(5000),
        ).catch(() => {});
      res.json(status === "routed" ? { status: "queued", workId } : { status: "ignored", reason });
    },
  );
  return { publicRouter, close: async () => {} };
}
