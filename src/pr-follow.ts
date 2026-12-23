import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import {
  PlanError,
  isTrustedSender,
  planCorrection,
  type ExecutionConfig,
  type FeedbackSignal,
  type SignalKind,
  type Work,
} from "@overlord/core/domain";
import type { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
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
    private readonly options: {
      /** When present, trusted feedback becomes a correction Task and untrusted senders never start work. */
      plans?: SqliteTaskRepository;
      /** Correction Tasks a Work may get from feedback (ADR 0021); absent means `maxFollowUps` of the config. */
      maxCorrections?: (work: Work) => number | undefined;
      newId?: () => string;
      now?: () => Date;
    } = {},
  ) {}

  async handle(event: string, delivery: string, payload: Payload): Promise<FollowResult> {
    const repo = String(payload.repository?.full_name ?? "").toLowerCase();
    const numbers = this.numbers(event, payload);
    const prompt = this.describe(event, payload);
    if (!repo || !numbers.length || !prompt) return { status: "ignored", reason: "not relevant" };
    const found = this.find(repo, numbers);
    if (!found) return { status: "ignored", reason: "no work owns this pull request" };
    const { work, index } = found;
    const plans = this.options.plans;
    if (plans) return this.handleSignal(plans, work, event, delivery, payload, prompt);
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

  /** ADR 0021: the signal is trusted or it is ignored; a trusted one becomes a correction Task. */
  private async handleSignal(
    plans: SqliteTaskRepository,
    work: Work,
    event: string,
    delivery: string,
    payload: Payload,
    prompt: string,
  ): Promise<FollowResult> {
    const workId = work.id;
    const signal = this.signal(event, delivery, payload, prompt);
    if (!isTrustedSender(signal, { owners: this.config().feedbackOwners ?? [] }))
      return { status: "ignored", reason: "untrusted sender", workId };
    const now = (this.options.now ?? (() => new Date()))().toISOString();
    const cap = this.options.maxCorrections?.(work) ?? this.config().maxFollowUps ?? 3;
    const current = plans.getPlan(workId);
    const result = planCorrection(current, signal, {
      now,
      newId: this.options.newId ?? (() => "fix-" + randomUUID().slice(0, 8)),
      maxCorrections: cap,
    });
    if (result.action === "cap_reached") {
      this.repository.transaction(() => {
        const fresh = this.repository.getWork(workId)!;
        if (["open", "in_progress", "waiting"].includes(fresh.status)) {
          fresh.status = "needs_attention";
          this.repository.saveWorkState(fresh);
        }
      });
      return { status: "ignored", reason: result.reason, workId };
    }
    try {
      plans.savePlan(result.plan, current.revision, now);
    } catch (error) {
      if (error instanceof PlanError)
        return { status: "ignored", reason: "plan changed meanwhile: retry", workId };
      throw error;
    }
    try {
      await this.followUp(workId, prompt, "github:" + delivery);
    } catch (error) {
      return {
        status: "ignored",
        reason: error instanceof Error ? error.message : "follow-up failed",
        workId,
      };
    }
    return { status: "followed", workId };
  }

  private signal(event: string, delivery: string, p: Payload, text: string): FeedbackSignal {
    const kind: SignalKind =
      event === "check_run"
        ? "ci_failure"
        : event === "pull_request_review"
          ? "review"
          : event === "pull_request_review_comment"
            ? "review_comment"
            : "comment";
    const number = this.numbers(event, p)[0] ?? 0;
    return {
      repository: String(p.repository?.full_name ?? ""),
      pullRequest: number,
      kind,
      sender: {
        login: String(p.sender?.login ?? ""),
        type: String(p.sender?.type ?? ""),
        association: String(p.review?.author_association ?? p.comment?.author_association ?? ""),
      },
      text: text.slice(0, 1500),
      delivery,
      at: new Date().toISOString(),
    };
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
    const user = p.sender?.login ?? "user";
    const clip = (text: unknown) => String(text ?? "").slice(0, 6000);
    if (event === "pull_request_review" && p.action === "submitted") {
      const state = String(p.review?.state ?? "").toLowerCase();
      if (state === "approved" && !p.review?.body) return null;
      return (
        `Review on ${p.pull_request.html_url} by ${user} (${state}).\n` +
        clip(p.review?.body) +
        "\nRead the comments, fix the code and update the PR."
      );
    }
    if (event === "pull_request_review_comment" && p.action === "created")
      return (
        `Inline comment on ${p.pull_request.html_url} by ${user} (${p.comment?.path}):\n` +
        clip(p.comment?.body)
      );
    if (event === "issue_comment" && p.action === "created")
      return `Comment on ${p.issue.html_url} by ${user}:\n` + clip(p.comment?.body);
    if (event === "check_run" && p.action === "completed") {
      const run = p.check_run;
      if (!["failure", "timed_out", "action_required"].includes(run?.conclusion)) return null;
      return (
        `CI failed: check "${run.name}" = ${run.conclusion} (${run.html_url ?? run.details_url}).\n` +
        clip(run.output?.title) +
        "\n" +
        clip(run.output?.summary) +
        "\nInvestigate, fix and push."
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
