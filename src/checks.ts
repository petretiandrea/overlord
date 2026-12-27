import { createHash } from "node:crypto";
import type { ExecutionRepository, UnitOfWork, WorkRepository } from "@overlord/core/application";
import type { EnvironmentService } from "@overlord/core/application";
import {
  EnvironmentError,
  type RepositoryCheckout,
  type EnvironmentBlueprint,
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

  private async state(
    workId: string,
    executionId: string,
    checkout: RepositoryCheckout,
    signal: AbortSignal,
  ) {
    const directory = "/workspace/" + checkout.directory;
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

  /** Runs configured verification, records authoritative results on the Work. */
  async verify(executionId: string, checkoutId: string, signal: AbortSignal) {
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
    const directory = "/workspace/" + checkout.directory;
    const before = await this.state(workId, executionId, checkout, signal);
    const outcomes: CommandOutcome[] = [];
    for (const command of recipe.verify) {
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
    }
    const after = await this.state(workId, executionId, checkout, signal);
    const stable = before.head === after.head && before.head !== "";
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
          head: stable ? after.head : "",
        };
        recorded.push(entry);
      }
      this.stores.works.saveWorkState(work);
    });
    return {
      checkoutId,
      head: after.head,
      uncommittedChanges: after.dirty,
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
    const state = await this.state(work.id, executionId, checkout, signal);
    const fail = (reason: string) => {
      throw new EnvironmentError(
        "policy_denied",
        `Verification required for ${checkout.fullName}: ${reason}. Run run_verification after committing.`,
      );
    };
    if (!state.head) fail("HEAD not readable");
    if (state.dirty) fail("there are uncommitted changes");
    for (const command of recipe.verify) {
      const latest = [...(work.verifications ?? [])]
        .reverse()
        .find(
          (entry) =>
            entry.source === "overlord" &&
            entry.checkoutId === checkout.id &&
            entry.command === command,
        );
      if (!latest || latest.head !== state.head)
        fail(`"${command}" was not run on the latest commit`);
      if (latest!.status !== "passed") fail(`"${command}" failed`);
    }
  }
}
