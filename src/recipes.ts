import { createHash } from "node:crypto";
import type { EnvironmentService } from "@overlord/core/application";
import type { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import {
  EnvironmentError,
  type ExecutionConfig,
  type RepositoryCheckout,
  type RepositoryRecipe,
  type WorkVerification,
} from "@overlord/core/domain";

export interface CommandOutcome {
  command: string;
  status: "passed" | "failed";
  summary: string;
}

const tail = (value: string, max = 1500) => (value.length > max ? "…" + value.slice(-max) : value);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * Per-repository recipes: one-time setup and authoritative verification run by Overlord itself
 * (not agent-reported). Commands come from administrator configuration only, never from the model.
 */
export class RepositoryRecipes {
  constructor(
    private readonly repository: SqliteExecutionRepository,
    private readonly resources: EnvironmentService,
    private readonly config: () => ExecutionConfig,
  ) {}

  recipe(fullName: string): RepositoryRecipe | null {
    const all = this.config().repositories ?? {};
    return all[fullName] ?? all["*"] ?? null;
  }
  /** True when any recipe can verify something, so the tool is worth exposing. */
  hasVerification(): boolean {
    return Object.values(this.config().repositories ?? {}).some((entry) => entry.verify.length > 0);
  }
  requiresVerification(checkout: RepositoryCheckout): boolean {
    return !!this.config().requireVerification && !!this.recipe(checkout.fullName)?.verify.length;
  }

  private checkout(workId: string, checkoutId: string): RepositoryCheckout {
    const checkout = this.resources
      .workspace(workId)
      ?.repositories?.find((entry) => entry.id === checkoutId);
    if (!checkout || checkout.status !== "ready")
      throw new EnvironmentError("not_found", "Checkout non pronto");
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
        output: bounded.aborted ? `timeout dopo ${timeoutMs} ms` : String(error),
        code: -1,
      };
    }
  }

  /** Runs setup commands once per checkout and recipe revision; never throws for command failures. */
  async setup(
    executionId: string,
    checkout: RepositoryCheckout,
    signal: AbortSignal,
  ): Promise<{ status: "skipped" | "done" | "failed"; outcomes: CommandOutcome[] }> {
    const workId = this.repository.getExecution(executionId)!.workId;
    const recipe = this.recipe(checkout.fullName);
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
    const execution = this.repository.getExecution(executionId);
    if (!execution) throw new EnvironmentError("not_found", "Execution not found");
    const workId = execution.workId;
    const checkout = this.checkout(workId, checkoutId);
    const recipe = this.recipe(checkout.fullName);
    if (!recipe?.verify.length)
      throw new EnvironmentError(
        "policy_denied",
        "Nessuna verifica configurata per " + checkout.fullName,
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
    this.repository.transaction(() => {
      const work = this.repository.getWork(workId)!;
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
      this.repository.saveWorkState(work);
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
    if (!this.requiresVerification(checkout)) return;
    const execution = this.repository.getExecution(executionId)!;
    const work = this.repository.getWork(execution.workId)!;
    const recipe = this.recipe(checkout.fullName)!;
    const state = await this.state(work.id, executionId, checkout, signal);
    const fail = (reason: string) => {
      throw new EnvironmentError(
        "policy_denied",
        `Verifica richiesta per ${checkout.fullName}: ${reason}. Esegui run_verification dopo aver committato.`,
      );
    };
    if (!state.head) fail("HEAD non leggibile");
    if (state.dirty) fail("ci sono modifiche non committate");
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
        fail(`"${command}" non eseguita sull'ultimo commit`);
      if (latest!.status !== "passed") fail(`"${command}" fallita`);
    }
  }
}
