import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { ProviderPlans, PullRequestStores, SignalIntake } from "@overlord/provider";
import express from "express";
import {
  addUntrustedSignal,
  dropSignalTasks,
  isOpenWork,
  isTrustedSender,
  planCorrection,
  resolveMode,
  SIGNAL_TEXT_LIMIT,
  transitionWork,
  type AutonomyMode,
  type ExecutionConfig,
  type FeedbackSignal,
  type SignalKind,
  type Work,
  type WorkPullRequest,
} from "@overlord/core/domain";

export interface FollowResult {
  status: "followed" | "ignored";
  reason?: string;
  workId?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;

const LOG_TAIL = 4000;

/**
 * The end of a GitHub Actions job log, without timestamps and colors, each line quoted. It stops at the last
 * error: what follows it is mostly the runner's cleanup.
 */
export function failedLogTail(log: string): string {
  const lines = log
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "")
    .trimEnd()
    .split(/\r?\n/);
  const error = lines.map((line) => line.startsWith("##[error]")).lastIndexOf(true);
  const text = (error < 0 ? lines : lines.slice(0, error + 1)).join("\n");
  if (!text) return "";
  const end = text.length > LOG_TAIL ? "…" + text.slice(-LOG_TAIL) : text;
  return end.replace(/^/gm, "> ");
}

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
      plans: ProviderPlans;
      /** Correction rounds a Work may get from feedback; absent means `maxFollowUps` of the config. */
      maxCorrections?: (work: Work) => number | undefined;
      /** How the Work's Team runs the `feedback` step; absent means `auto`. */
      feedbackMode?: (work: Work) => AutonomyMode | undefined;
      /** Repository paths a failing check points at; used to find the Task that changed them. */
      annotatedFiles?: (repository: string, checkRunId: number) => Promise<string[]>;
      /** The log of a GitHub Actions job, or at least its end. */
      jobLog?: (repository: string, jobId: number) => Promise<string>;
      /** Completes the Work now, or once its running execution and deliveries are over. */
      requestClose?: (workId: string) => void;
      newId?: () => string;
      now?: () => Date;
    },
  ) {}

  async handle(event: string, delivery: string, payload: Payload): Promise<FollowResult> {
    const repo = String(payload.repository?.full_name ?? "").toLowerCase();
    // The PR's own events never start work: they record how it goes, and its end closes the Work.
    if (event === "pull_request") return this.track(repo, payload);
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
    // Nothing is left to push, and a late "thanks" must not reopen the Work.
    if (
      work.pullRequests?.some((pr) => pr.repository === repo && pr.number === number && pr.outcome)
    )
      return { status: "ignored", reason: "pull request is merged or closed", workId: work.id };
    // Recorded even when the feedback step is off: the person still had to step in.
    const approved = String(payload.review?.state ?? "").toLowerCase() === "approved";
    if (signal.kind !== "ci_failure" && !approved) this.markCorrected(work.id, repo, number);
    if ((this.options.feedbackMode?.(work) ?? resolveMode("feedback", {})) === "off")
      return { status: "ignored", reason: "feedback step is off", workId: work.id };
    const [files, log] = await Promise.all([
      this.files(work.id, repo, event, payload),
      this.log(repo, event, payload),
    ]);
    if (log) signal.text += "\nEnd of the failed job's log:\n" + log;
    return this.route(work, signal, files);
  }

  /** Records how a PR of a Work ended, closing the Work after its last one, and whether a person pushed to it. */
  private track(repo: string, p: Payload): FollowResult {
    const found = this.find(repo, this.numbers("pull_request", p));
    if (!found) return { status: "ignored", reason: "no work owns this pull request" };
    const workId = found.work.id;
    const update = (change: (pr: WorkPullRequest) => WorkPullRequest) =>
      this.updatePullRequest(workId, repo, found.number, change);
    if (p.action === "closed") {
      const at = (this.options.now ?? (() => new Date()))().toISOString();
      const state = p.pull_request.merged ? "merged" : "closed";
      const ended = found.work.pullRequests?.find(
        (pr) => pr.repository === repo && pr.number === found.number,
      )?.outcome;
      update((pr) => ({ ...pr, outcome: { state, at } }));
      // Only the first time: a redelivery must not close a Work the owner has resumed since.
      if (!ended) this.settle(workId, repo, found.number, at);
    } else if (p.action === "reopened") update((pr) => ({ ...pr, outcome: undefined }));
    // An agent pushes as the App's bot, so a push by a user is a person fixing the branch.
    else if (p.action === "synchronize" && p.sender?.type === "User")
      this.markCorrected(workId, repo, found.number);
    else return { status: "ignored", reason: "not relevant", workId };
    return { status: "followed", workId };
  }

  private settle(workId: string, repo: string, number: number, now: string): void {
    this.stores.uow.transaction(() => {
      const plan = this.options.plans.getPlan(workId);
      const next = dropSignalTasks(plan, { repository: repo, pullRequest: number }, now);
      if (next !== plan) this.options.plans.savePlan(next, plan.revision, now);
    });
    const pullRequests = this.stores.works.getWork(workId)!.pullRequests ?? [];
    if (pullRequests.every((pr) => pr.outcome)) this.options.requestClose?.(workId);
  }

  /** What a person does after the PR is over corrects nothing. */
  private markCorrected(workId: string, repo: string, number: number): void {
    this.updatePullRequest(workId, repo, number, (pr) =>
      pr.outcome ? pr : { ...pr, humanCorrection: true },
    );
  }

  private updatePullRequest(
    workId: string,
    repo: string,
    number: number,
    change: (pr: WorkPullRequest) => WorkPullRequest,
  ): void {
    this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId)!;
      this.stores.works.saveWorkState({
        ...work,
        pullRequests: work.pullRequests?.map((pr) =>
          pr.repository === repo && pr.number === number ? change(pr) : pr,
        ),
      });
    });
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

  /** Only Actions jobs have a log to read; without it the signal keeps what the check reported. */
  private async log(repo: string, event: string, payload: Payload): Promise<string> {
    if (event !== "check_run" || !this.options.jobLog) return "";
    const job = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/\d+\/job\/(\d+)/.exec(
      String(payload.check_run?.details_url ?? ""),
    );
    if (job?.[1].toLowerCase() !== repo) return "";
    try {
      return failedLogTail(await this.options.jobLog(repo, Number(job[2])));
    } catch {
      return "";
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
      text: text.slice(0, SIGNAL_TEXT_LIMIT),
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
    const clip = (text: unknown, max = 6000) => String(text ?? "").slice(0, max);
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
        // Short enough to leave room for the log that follows.
        clip(run.output?.title, 500) +
        "\n" +
        clip(run.output?.summary, 2000) +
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
      // The signature covers the body only: X-GitHub-Delivery can be changed on a replay.
      const delivery = "sha256:" + createHash("sha256").update(raw).digest("hex");
      let result: FollowResult = { status: "ignored", reason: "not relevant" };
      for (const handler of handlers) {
        result = await handler.handle(
          String(req.headers["x-github-event"] ?? ""),
          delivery,
          payload,
        );
        if (result.status === "followed") break;
      }
      res.json(result);
    },
  );
  return { publicRouter, close: async () => {} };
}
