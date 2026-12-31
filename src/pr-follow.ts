import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IngestionResult, UnitOfWork, WorkRepository } from "@overlord/core/application";
import express from "express";
import {
  addUntrustedSignal,
  isOpenWork,
  isTrustedSender,
  planCorrection,
  resolveMode,
  transitionWork,
  type AutonomyMode,
  type ExecutionConfig,
  type FeedbackSignal,
  type SignalKind,
  type Work,
} from "@overlord/core/domain";
import type { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";

export interface FollowResult {
  status: "followed" | "ignored";
  reason?: string;
  workId?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;

export interface PullRequestStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "listWorks" | "saveWorkState">;
}

/** A signal as intake takes it: an event on the Work that owns the pull request. */
export interface PullRequestEvent {
  /** Provider delivery id: intake records each one once. */
  delivery: string;
  text: string;
  context: Record<string, string>;
}

/** Runs intake; `alongside` commits with the event, and only the first time it is routed. */
export type SignalIntake = (
  workId: string,
  event: PullRequestEvent,
  alongside: () => void,
) => Promise<IngestionResult>;

/**
 * Turns review, comment and CI events on PRs opened by Overlord into intake events on their Work, which reopen a
 * Task or create a correction Task (ADR 0021). Untrusted senders never start work: what they wrote is only kept
 * on the Work. The correction rounds of a Work are capped.
 */
export class PullRequestFollower {
  constructor(
    private readonly stores: PullRequestStores,
    private readonly intake: SignalIntake,
    private readonly config: () => ExecutionConfig,
    private readonly options: {
      plans: Pick<SqliteTaskRepository, "getPlan" | "savePlan">;
      /** Correction rounds a Work may get from feedback; absent means `maxFollowUps` of the config. */
      maxCorrections?: (work: Work) => number | undefined;
      /** How the Work's Team runs the `feedback` step; absent means `auto`. */
      feedbackMode?: (work: Work) => AutonomyMode | undefined;
      /** Repository paths a failing check points at; used to find the Task that changed them. */
      annotatedFiles?: (repository: string, checkRunId: number) => Promise<string[]>;
      newId?: () => string;
      now?: () => Date;
    },
  ) {}

  async handle(event: string, delivery: string, payload: Payload): Promise<FollowResult> {
    const repo = String(payload.repository?.full_name ?? "").toLowerCase();
    const numbers = this.numbers(event, payload);
    const prompt = this.describe(event, payload);
    if (!repo || !numbers.length || !prompt) return { status: "ignored", reason: "not relevant" };
    const found = this.find(repo, numbers);
    if (!found) return { status: "ignored", reason: "no work owns this pull request" };
    const { work, number } = found;
    const signal = this.signal(event, delivery, payload, prompt, number);
    if (!isTrustedSender(signal, { owners: this.config().feedbackOwners ?? [] })) {
      this.keepUntrusted(work.id, {
        ...signal,
        text: String(payload.review?.body ?? payload.comment?.body ?? "").slice(0, 1500),
      });
      return { status: "ignored", reason: "untrusted sender", workId: work.id };
    }
    if ((this.options.feedbackMode?.(work) ?? resolveMode("feedback", {})) === "off")
      return { status: "ignored", reason: "feedback step is off", workId: work.id };
    return this.route(work, signal, await this.files(work.id, repo, event, payload));
  }

  private async route(work: Work, signal: FeedbackSignal, files: string[]): Promise<FollowResult> {
    const workId = work.id;
    const now = (this.options.now ?? (() => new Date()))().toISOString();
    const correct = (newId: () => string) =>
      planCorrection(this.options.plans.getPlan(workId), signal, {
        now,
        newId,
        files,
        maxCorrections:
          this.options.maxCorrections?.(work) ?? this.config().maxFollowUps ?? undefined,
      });
    const preview = correct(() => "preview");
    if (preview.action === "cap_reached") {
      this.stores.uow.transaction(() => {
        const fresh = this.stores.works.getWork(workId)!;
        if (isOpenWork(fresh))
          this.stores.works.saveWorkState(transitionWork(fresh, "needs_attention", now));
      });
      return { status: "ignored", reason: preview.reason, workId };
    }
    try {
      const { record } = await this.intake(
        workId,
        {
          delivery: "github:" + signal.delivery,
          text: signal.text,
          context: {
            trigger: "github.signal",
            repository: signal.repository.toLowerCase(),
            pullRequest: String(signal.pullRequest),
            kind: signal.kind,
          },
        },
        () => {
          const revision = this.options.plans.getPlan(workId).revision;
          const result = correct(this.options.newId ?? (() => "fix-" + randomUUID().slice(0, 8)));
          if (result.action !== "cap_reached")
            this.options.plans.savePlan(result.plan, revision, now);
        },
      );
      return record.status === "routed"
        ? { status: "followed", workId }
        : { status: "ignored", reason: record.reason, workId };
    } catch (error) {
      return {
        status: "ignored",
        reason: error instanceof Error ? error.message : "signal not accepted",
        workId,
      };
    }
  }

  private keepUntrusted(workId: string, signal: FeedbackSignal): void {
    this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId)!;
      this.stores.works.saveWorkState({
        ...work,
        untrustedSignals: addUntrustedSignal(work.untrustedSignals ?? [], signal),
      });
    });
  }

  /** Asked only when some Task has recorded files to compare with; without them a new Task is made. */
  private async files(
    workId: string,
    repo: string,
    event: string,
    payload: Payload,
  ): Promise<string[]> {
    const id = Number(payload.check_run?.id);
    if (event !== "check_run" || !this.options.annotatedFiles || !Number.isSafeInteger(id))
      return [];
    if (!this.options.plans.getPlan(workId).tasks.some((task) => task.files?.length)) return [];
    try {
      const paths = await this.options.annotatedFiles(repo, id);
      // GitHub Actions files a failed step with no location under ".github".
      return [...new Set(paths.filter((path) => path !== ".github"))].map(
        (path) => `${repo}:${path}`,
      );
    } catch {
      return [];
    }
  }

  private signal(
    event: string,
    delivery: string,
    p: Payload,
    text: string,
    number: number,
  ): FeedbackSignal {
    const kind: SignalKind =
      event === "check_run"
        ? "ci_failure"
        : event === "pull_request_review"
          ? "review"
          : event === "pull_request_review_comment"
            ? "review_comment"
            : "comment";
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
      at: (this.options.now ?? (() => new Date()))().toISOString(),
    };
  }

  private find(repo: string, numbers: number[]) {
    for (const work of this.stores.works.listWorks()) {
      const found = (work.pullRequests ?? []).find(
        (pr) => pr.repository === repo && numbers.includes(pr.number),
      );
      if (found) return { work, number: found.number };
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
    // A check run is sent by whoever pushed, which on an agent's PR is the App's bot: it is CI all the same.
    if (p.sender?.type === "Bot" && event !== "check_run") return null;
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

/** `secret` is read on each delivery, so a secret set from the console applies without a restart. */
export function githubWebhookHttp(handlers: WebhookHandler[], secret: () => string | undefined) {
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
      const key = secret();
      if (!key) {
        res.status(503).json({ error: "GitHub webhook secret not set" });
        return;
      }
      if (!verifySignature(raw, String(req.headers["x-hub-signature-256"] ?? ""), key)) {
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
