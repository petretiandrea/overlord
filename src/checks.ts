import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { ExecutionRepository, UnitOfWork, WorkRepository } from "@overlord/core/application";
import type { EnvironmentService } from "@overlord/core/application";
import {
  EnvironmentError,
  type RepositoryCheckout,
  type EnvironmentBlueprint,
  type ScheduledExecution,
  type Work,
  type WorkVerification,
} from "@overlord/core/domain";

export interface CommandOutcome {
  command: string;
  status: "passed" | "failed";
  summary: string;
}

const tail = (value: string, max = 1500) => (value.length > max ? "…" + value.slice(-max) : value);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Copies exactly `head` of the checkout in `source` into the new directory `target`: nothing from the
 * working tree or index. Remote-tracking refs and the origin URL follow, for checks that compare with them.
 */
const exportCommit = (source: string, target: string, head: string) =>
  [
    "set -e",
    `git clone --quiet --no-hardlinks --no-checkout -- ${quote(source)} ${quote(target)}`,
    `cd ${quote(target)}`,
    `git fetch --quiet --prune ${quote(source)} '+refs/remotes/origin/*:refs/remotes/origin/*'`,
    `if url=$(git -C ${quote(source)} config remote.origin.url); then git remote set-url origin "$url"; fi`,
    `git checkout --quiet --detach ${quote(head)}`,
  ].join("\n");

export interface CheckStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "saveWorkState">;
  executions: Pick<ExecutionRepository, "getExecution">;
}

/**
 * Setup and authoritative verification run by Overlord itself (not agent-reported). Commands come
 * from the environment's blueprint (administrator configuration), never from the model.
 */
export class EnvironmentChecks {
  constructor(
    private readonly stores: CheckStores,
    private readonly resources: EnvironmentService,
    /** Whether a Work needs a passed verification on the latest commit before a PR (its Profile decides). */
    private readonly required: (work: Work) => boolean,
    /** The git key of the Task whose worktrees the execution works in; undefined when it works in the checkouts. */
    private readonly worktreeKey: (execution: ScheduledExecution) => string | undefined = () =>
      undefined,
  ) {}

  private blueprint(workId: string): EnvironmentBlueprint | null {
    return this.stores.works.getWork(workId)?.route.environment.blueprint ?? null;
  }
  /** True when the Work's environment can verify something, so the tool is worth exposing. */
  hasVerification(work: Work): boolean {
    return (work.route.environment.blueprint?.verify.length ?? 0) > 0;
  }
  private requiresVerification(workId: string): boolean {
    const work = this.stores.works.getWork(workId);
    return !!work && this.required(work) && !!this.blueprint(workId)?.verify.length;
  }

  private checkout(workId: string, checkoutId: string): RepositoryCheckout {
    const checkout = this.resources
      .workspace(workId)
      ?.repositories?.find((entry) => entry.id === checkoutId);
    if (!checkout || checkout.status !== "ready")
      throw new EnvironmentError("not_found", "Checkout not ready");
    return checkout;
  }
  private async sh(
    workId: string,
    executionId: string,
    command: string,
    directory: string,
    timeoutMs: number,
    signal: AbortSignal,
  ) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    try {
      const result = await this.resources.execute(
        workId,
        executionId,
        {
          executable: "sh",
          args: ["-c", command],
          cwd: directory,
          environment: { CI: "1" },
        },
        bounded,
      );
      return { ok: result.exitCode === 0, output: result.output, code: result.exitCode };
    } catch (error) {
      if (signal.aborted) throw error;
      return {
        ok: false,
        output: bounded.aborted ? `timeout after ${timeoutMs} ms` : String(error),
        code: -1,
      };
    }
  }

  /** Runs setup commands once per checkout and command revision; never throws for command failures. */
  async setup(
    executionId: string,
    checkout: RepositoryCheckout,
    signal: AbortSignal,
  ): Promise<{ status: "skipped" | "done" | "failed"; outcomes: CommandOutcome[] }> {
    const workId = this.stores.executions.getExecution(executionId)!.workId;
    const recipe = this.blueprint(workId);
    if (!recipe?.setup.length) return { status: "skipped", outcomes: [] };
    const directory = "/workspace/" + checkout.directory;
    const marker = `/workspace/.overlord/setup-${checkout.id}-${sha(recipe.setup.join("\n")).slice(0, 12)}`;
    const done = await this.sh(
      workId,
      executionId,
      `test -f ${marker}`,
      "/workspace",
      15000,
      signal,
    );
    if (done.ok) return { status: "skipped", outcomes: [] };
    const outcomes: CommandOutcome[] = [];
    for (const command of recipe.setup) {
      const result = await this.sh(
        workId,
        executionId,
        command,
        directory,
        recipe.timeoutMs,
        signal,
      );
      outcomes.push({
        command,
        status: result.ok ? "passed" : "failed",
        summary: tail(result.output),
      });
      if (!result.ok) return { status: "failed", outcomes };
    }
    await this.sh(
      workId,
      executionId,
      `mkdir -p /workspace/.overlord && touch ${marker}`,
      "/workspace",
      15000,
      signal,
    );
    return { status: "done", outcomes };
  }

  /**
   * Where the execution commits for this checkout: its Task's worktree (ADR 0022). A repository attached after the
   * Task started has none, and the Task works in the checkout itself.
   */
  private async directoryOf(
    execution: ScheduledExecution,
    checkout: RepositoryCheckout,
    signal: AbortSignal,
  ) {
    const shared = "/workspace/" + checkout.directory;
    const key = this.worktreeKey(execution);
    if (!key) return shared;
    const worktree = `/workspace/tasks/${key}/${posix.basename(checkout.directory)}`;
    const found = await this.sh(
      execution.workId,
      execution.id,
      `test -e ${quote(worktree + "/.git")}`,
      "/workspace",
      15000,
      signal,
    );
    return found.ok ? worktree : shared;
  }

  private async state(workId: string, executionId: string, directory: string, signal: AbortSignal) {
    const head = await this.sh(workId, executionId, "git rev-parse HEAD", directory, 15000, signal);
    const status = await this.sh(
      workId,
      executionId,
      "git status --porcelain",
      directory,
      15000,
      signal,
    );
    return {
      head: head.ok ? head.output.trim() : "",
      dirty: !status.ok || status.output.trim().length > 0,
    };
  }

  /**
   * Runs the verify commands on a throwaway export of `head`, after the setup commands. A commit that
   * cannot be prepared fails every command.
   */
  private async onExport(
    workId: string,
    executionId: string,
    directory: string,
    head: string,
    recipe: EnvironmentBlueprint,
    signal: AbortSignal,
  ): Promise<CommandOutcome[]> {
    const target = `/workspace/.overlord/verify-${randomUUID()}`;
    const run = (command: string, cwd: string) =>
      this.sh(workId, executionId, command, cwd, recipe.timeoutMs, signal);
    try {
      const preparation = [
        { command: exportCommit(directory, target, head), cwd: "/workspace" },
        ...recipe.setup.map((command) => ({ command, cwd: target })),
      ];
      for (const step of preparation) {
        const result = await run(step.command, step.cwd);
        if (result.ok) continue;
        const summary = tail(`Preparing a fresh copy of HEAD failed:\n${result.output}`);
        return recipe.verify.map((command) => ({ command, status: "failed", summary }));
      }
      const outcomes: CommandOutcome[] = [];
      for (const command of recipe.verify) {
        const result = await run(command, target);
        outcomes.push({
          command,
          status: result.ok ? "passed" : "failed",
          summary: tail(result.output),
        });
      }
      return outcomes;
    } finally {
      // Its own signal: a cancelled run must not leave the copy on the workspace volume.
      await this.sh(
        workId,
        executionId,
        `rm -rf ${quote(target)}`,
        "/workspace",
        60000,
        AbortSignal.timeout(60000),
      ).catch(() => undefined);
    }
  }

  /**
   * Runs configured verification on the committed HEAD of where the execution works, never on the working tree,
   * and records authoritative results on the Work.
   */
  verify(executionId: string, checkoutId: string, signal: AbortSignal) {
    return this.verifyIn(executionId, checkoutId, false, signal);
  }

  /** The same on the Work's own branch, whatever the execution works in: what integration produced. */
  verifyMerged(executionId: string, checkoutId: string, signal: AbortSignal) {
    return this.verifyIn(executionId, checkoutId, true, signal);
  }

  private async verifyIn(
    executionId: string,
    checkoutId: string,
    merged: boolean,
    signal: AbortSignal,
  ) {
    const execution = this.stores.executions.getExecution(executionId);
    if (!execution) throw new EnvironmentError("not_found", "Execution not found");
    const workId = execution.workId;
    const checkout = this.checkout(workId, checkoutId);
    const recipe = this.blueprint(workId);
    if (!recipe?.verify.length)
      throw new EnvironmentError(
        "policy_denied",
        "No verification configured in the environment blueprint",
      );
    const directory = merged
      ? "/workspace/" + checkout.directory
      : await this.directoryOf(execution, checkout, signal);
    const { head, dirty } = await this.state(workId, executionId, directory, signal);
    if (!head) throw new EnvironmentError("policy_denied", "HEAD not readable: commit first");
    const outcomes = await this.onExport(workId, executionId, directory, head, recipe, signal);
    this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId)!;
      const recorded = (work.verifications ??= []);
      for (const outcome of outcomes) {
        const entry: WorkVerification = {
          id: sha(JSON.stringify({ executionId, checkoutId, outcome, at: Date.now() })),
          executionId,
          recordedAt: new Date().toISOString(),
          command: outcome.command,
          status: outcome.status,
          summary: outcome.summary,
          source: "overlord",
          checkoutId,
          head,
        };
        recorded.push(entry);
      }
      this.stores.works.saveWorkState(work);
    });
    return {
      checkoutId,
      head,
      uncommittedChanges: dirty,
      passed: outcomes.every((entry) => entry.status === "passed"),
      outcomes,
    };
  }

  /** Throws unless Overlord-run verification passed on the current, committed HEAD. */
  async assertVerified(executionId: string, checkout: RepositoryCheckout, signal: AbortSignal) {
    const execution = this.stores.executions.getExecution(executionId)!;
    const work = this.stores.works.getWork(execution.workId)!;
    if (!this.requiresVerification(work.id)) return;
    const recipe = this.blueprint(work.id)!;
    const directory = "/workspace/" + checkout.directory;
    const state = await this.state(work.id, executionId, directory, signal);
    const fail = (reason: string) => {
      throw new EnvironmentError(
        "policy_denied",
        `Verification required for ${checkout.fullName}: ${reason}. Run run_verification after committing.`,
      );
    };
    if (!state.head) fail("HEAD not readable");
    if (state.dirty) fail("there are uncommitted changes");
    for (const command of recipe.verify) {
      const latest = [...(work.verifications ?? [])].reverse().find(
        (entry) =>
          entry.source === "overlord" &&
          entry.checkoutId === checkout.id &&
          entry.command === command &&
          // A Task's run on its own branch, recorded later, says nothing about this commit.
          entry.head === state.head,
      );
      if (!latest) fail(`"${command}" was not run on the latest commit`);
      if (latest!.status !== "passed") fail(`"${command}" failed`);
    }
  }
}
