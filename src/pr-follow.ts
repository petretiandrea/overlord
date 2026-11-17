import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import type { ExecutionConfig } from "@overlord/core/domain";
import type { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";

export interface FollowResult {
  status: "followed" | "ignored";
  reason?: string;
  workId?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;

/** Turns review/comment/CI events on PRs opened by Overlord into follow-up turns, bounded per PR. */
export class PullRequestFollower {
  constructor(
    private readonly repository: SqliteExecutionRepository,
    private readonly followUp: (workId: string, prompt: string, key: string) => Promise<unknown>,
    private readonly config: () => ExecutionConfig,
  ) {}

  async handle(event: string, delivery: string, payload: Payload): Promise<FollowResult> {
    const repo = String(payload.repository?.full_name ?? "").toLowerCase();
    const numbers = this.numbers(event, payload);
    const prompt = this.describe(event, payload);
    if (!repo || !numbers.length || !prompt) return { status: "ignored", reason: "not relevant" };
    const found = this.find(repo, numbers);
    if (!found) return { status: "ignored", reason: "no work owns this pull request" };
    const { work, index } = found;
    const limit = this.config().maxFollowUps ?? 3;
    if ((work.pullRequests![index].followUps ?? 0) >= limit)
      return { status: "ignored", reason: "follow-up limit reached", workId: work.id };
    this.repository.transaction(() => {
      const fresh = this.repository.getWork(work.id)!;
      fresh.pullRequests![index].followUps += 1;
      this.repository.saveWorkState(fresh);
    });
    try {
      await this.followUp(work.id, prompt, "github:" + delivery);
    } catch (error) {
      return {
        status: "ignored",
        reason: error instanceof Error ? error.message : "follow-up failed",
        workId: work.id,
      };
    }
    return { status: "followed", workId: work.id };
  }

  private find(repo: string, numbers: number[]) {
    for (const work of this.repository.listWorks()) {
      const index = (work.pullRequests ?? []).findIndex(
        (pr) => pr.repository === repo && numbers.includes(pr.number),
      );
      if (index >= 0) return { work, index };
    }
    return undefined;
  }

  private numbers(event: string, p: Payload): number[] {
    if (event === "check_run")
      return (p.check_run?.pull_requests ?? []).map((pr: Payload) => Number(pr.number));
    if (event === "issue_comment") return p.issue?.pull_request ? [Number(p.issue.number)] : [];
    return p.pull_request ? [Number(p.pull_request.number)] : [];
  }

  private describe(event: string, p: Payload): string | null {
    if (p.sender?.type === "Bot") return null;
    const user = p.sender?.login ?? "utente";
    const clip = (text: unknown) => String(text ?? "").slice(0, 6000);
    if (event === "pull_request_review" && p.action === "submitted") {
      const state = String(p.review?.state ?? "").toLowerCase();
      if (state === "approved" && !p.review?.body) return null;
      return (
        `Review su ${p.pull_request.html_url} da ${user} (${state}).\n` +
        clip(p.review?.body) +
        "\nLeggi i commenti, correggi e aggiorna la PR."
      );
    }
    if (event === "pull_request_review_comment" && p.action === "created")
      return (
        `Commento inline su ${p.pull_request.html_url} da ${user} (${p.comment?.path}):\n` +
        clip(p.comment?.body)
      );
    if (event === "issue_comment" && p.action === "created")
      return `Commento su ${p.issue.html_url} da ${user}:\n` + clip(p.comment?.body);
    if (event === "check_run" && p.action === "completed") {
      const run = p.check_run;
      if (!["failure", "timed_out", "action_required"].includes(run?.conclusion)) return null;
      return (
        `CI fallita: check "${run.name}" = ${run.conclusion} (${run.html_url ?? run.details_url}).\n` +
        clip(run.output?.title) +
        "\n" +
        clip(run.output?.summary) +
        "\nIndaga, correggi e fai push."
      );
    }
    return null;
  }
}

export function verifySignature(raw: Buffer, header: string, secret: string): boolean {
  const expected = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface WebhookHandler {
  handle(event: string, delivery: string, payload: Payload): Promise<FollowResult>;
}

export function githubWebhookHttp(handlers: WebhookHandler[], secret: string) {
  const publicRouter = express.Router();
  publicRouter.post(
    "/github/webhook",
    express.raw({ type: () => true, limit: "5mb" }),
    async (req, res) => {
      const raw = req.body as unknown;
      if (!Buffer.isBuffer(raw)) {
        res.status(400).json({ error: "Raw webhook body required" });
        return;
      }
      if (!verifySignature(raw, String(req.headers["x-hub-signature-256"] ?? ""), secret)) {
        res.status(401).json({ error: "Invalid GitHub webhook" });
        return;
      }
      let payload: Payload;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        res.status(400).json({ error: "Invalid JSON" });
        return;
      }
      let result: FollowResult = { status: "ignored", reason: "not relevant" };
      for (const handler of handlers) {
        result = await handler.handle(
          String(req.headers["x-github-event"] ?? ""),
          String(req.headers["x-github-delivery"] ?? ""),
          payload,
        );
        if (result.status === "followed") break;
      }
      res.json(result);
    },
  );
  return { publicRouter, close: async () => {} };
}
