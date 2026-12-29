import type { EnvironmentService } from "./environments.js";
import type { ExecutionRepository, WorkRepository } from "./persistence.js";
import type { RepositorySource, RepositoryCheckout } from "../domain/execution.js";
import type { Work } from "../domain/orchestration.js";
import { EnvironmentError } from "../domain/environment-policy.js";

export interface RepositoryAccess {
  list(): Promise<RepositorySource[]>;
}
export interface CheckoutOperations {
  checkout(
    executionId: string,
    checkout: RepositoryCheckout,
    signal: AbortSignal,
  ): Promise<{ initialHead: string }>;
  published(
    executionId: string,
    checkout: RepositoryCheckout,
    signal: AbortSignal,
  ): Promise<{ head: string }>;
  worktree(
    executionId: string,
    checkout: RepositoryCheckout,
    task: string,
    signal: AbortSignal,
  ): Promise<{ directory: string; branch: string; base: string }>;
  integrate(
    executionId: string,
    checkout: RepositoryCheckout,
    task: string,
    signal: AbortSignal,
  ): Promise<
    | { status: "merged"; head: string; files?: string[] }
    | { status: "conflict"; paths: string[]; reason?: string }
  >;
}
export interface CheckoutStores {
  works: Pick<WorkRepository, "getWork">;
  executions: Pick<ExecutionRepository, "getExecution">;
}

/** Work owns checkouts; neither agent nor workspace definition owns repositories. */
export class WorkRepositories {
  constructor(
    private readonly stores: CheckoutStores,
    private readonly resources: EnvironmentService,
    private readonly access: RepositoryAccess,
    private readonly operations: CheckoutOperations,
    private readonly hash: (value: string) => string,
    /** Why the Work may not attach a repository, or null. */
    private readonly refused?: (work: Work, fullName: string) => string | null,
  ) {}
  async available(query = "") {
    const rows = await this.access.list();
    return rows.filter((row) => row.fullName.toLowerCase().includes(query.toLowerCase()));
  }
  list(workId: string) {
    return this.resources.workspace(workId)?.repositories ?? [];
  }
  private work(executionId: string) {
    const execution = this.stores.executions.getExecution(executionId);
    const work = execution && this.stores.works.getWork(execution.workId);
    if (
      !execution ||
      execution.status !== "running" ||
      execution.cancelRequested ||
      !execution.lease ||
      Date.parse(execution.lease.expiresAt) <= Date.now() ||
      !work ||
      work.status !== "in_progress"
    )
      throw new EnvironmentError("policy_denied", "Active uncanceled execution required");
    return work;
  }
  async checkout(
    executionId: string,
    selection: string,
    ref: string | undefined,
    signal: AbortSignal,
  ) {
    const work = this.work(executionId);
    const selected = selection
      .trim()
      .replace(/\/$/, "")
      .replace(/\.git$/, "")
      .toLowerCase();
    const matches = (await this.access.list()).filter((repo) =>
      [repo.fullName, repo.fullName.split("/").at(-1)!, repo.cloneUrl.replace(/\.git$/, "")].some(
        (value) => value.toLowerCase() === selected,
      ),
    );
    if (matches.length !== 1)
      throw new EnvironmentError(
        "policy_denied",
        matches.length
          ? "Ambiguous repository: specify owner/name"
          : "Repository not accessible: choose from list_repositories",
      );
    const source = matches[0];
    const refusal = this.refused?.(work, source.fullName);
    if (refusal) throw new EnvironmentError("policy_denied", refusal);
    const base = ref ?? source.defaultBranch;
    if (!base || base.startsWith("-") || /[\r\n\0]/.test(base))
      throw new EnvironmentError("policy_denied", "Invalid branch");
    const id = this.hash(source.cloneUrl).slice(0, 16);
    const directory =
      "repos/" +
      source.fullName
        .split("/")
        .at(-1)!
        .replace(/[^A-Za-z0-9_.-]/g, "_") +
      "-" +
      id;
    let result!: RepositoryCheckout;
    await this.resources.updateWorkspace(
      work.id,
      signal,
      async (workspace, operationSignal, save) => {
        this.work(executionId);
        const checkouts = (workspace.repositories ??= []);
        let checkout = checkouts.find((entry) => entry.id === id);
        if (checkout && checkout.repository !== source.cloneUrl)
          throw new EnvironmentError(
            "conflict",
            "Repository already linked with a different branch",
          );
        if (checkout && checkout.ref !== base && (ref || checkout.status === "preparing")) {
          if (checkout.status !== "preparing" || checkout.initialHead)
            throw new EnvironmentError(
              "conflict",
              "Repository already linked with a different branch",
            );
          checkout.ref = base;
          save();
        }
        if (!checkout) {
          checkout = {
            id,
            repository: source.cloneUrl,
            fullName: source.fullName,
            ref: base,
            directory,
            branch: "overlord/work-" + this.hash(work.id).slice(0, 16) + "-" + id,
            status: "preparing",
          };
          checkouts.push(checkout);
          save();
        }
        const materialized = await this.operations.checkout(executionId, checkout, operationSignal);
        this.work(executionId);
        checkout.initialHead ??= materialized.initialHead;
        checkout.status = "ready";
        result = structuredClone(checkout);
      },
    );
    return result;
  }
  /** Records the published head after verifying the agent's native push; no managed push exists. */
  async confirmPublished(executionId: string, id: string, signal: AbortSignal) {
    const work = this.work(executionId);
    let result!: RepositoryCheckout;
    await this.resources.updateWorkspace(work.id, signal, async (workspace, operationSignal) => {
      this.work(executionId);
      const checkout = workspace.repositories?.find((entry) => entry.id === id);
      if (!checkout || checkout.status !== "ready")
        throw new EnvironmentError("not_found", "Checkout not ready");
      const pushed = await this.operations.published(executionId, checkout, operationSignal);
      this.work(executionId);
      checkout.publishedHead = pushed.head;
      result = structuredClone(checkout);
    });
    return result;
  }
}
