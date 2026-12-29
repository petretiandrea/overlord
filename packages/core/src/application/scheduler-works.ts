import {
  OPEN_WORK_STATUSES,
  ATTENTION_WORK_STATUSES,
  isClosedWork,
  isOpenWork,
  needsAttention,
} from "../domain/works.js";
import { defaultExecutionConfig } from "../domain/execution-policy.js";
import { type FailureIds } from "./failure-log.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import type { OrchestrationConfig } from "../domain/orchestration.js";
import { snapshotProfile } from "../domain/profiles.js";
import { stopWork } from "./work-state.js";

import { SchedulerPart, activeStates } from "./scheduler-part.js";

/** Closing, retrying and migrating Works. */
export class WorkLifecycle extends SchedulerPart {
  private readonly finalizing = new Set<string>();

  cancelWork(workId: string) {
    stopWork(this.stores, workId, "canceled");
  }

  migrations(workId: string) {
    return this.stores.works.listMigrations(workId);
  }

  migrateWork(workId: string, profileId: string, config: OrchestrationConfig): void {
    this.resources.withConfigurationLock(workId, () =>
      this.stores.uow.transaction(() => {
        const work = this.stores.works.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        if (
          config.integrations.find((integration) => integration.id === work.integrationId)
            ?.provider !== work.resource.provider
        )
          throw new EnvironmentError("policy_denied", "Work integration provider mismatch");
        if (
          this.stores.executions
            .listExecutions(workId)
            .some((execution) => activeStates.includes(execution.status)) ||
          this.resources
            .list(workId)
            .some((record) => !["ready", "idle", "terminated"].includes(record.instance.state))
        )
          throw new EnvironmentError(
            "conflict",
            "Stop active executions and settle compute cleanup before Work migration",
          );
        const profile = config.profiles.find((item) => item.id === profileId);
        if (!profile) throw new EnvironmentError("not_found", "Profile not found");
        const decision = snapshotProfile(profile, config, "Explicit authenticated Work migration", {
          answerInPlace: config.integrations.find(
            (integration) => integration.id === work.integrationId,
          )?.answerInPlace,
          repositories: [
            ...(work.route.repositoryHints ?? []),
            ...(this.resources.workspace(workId)?.repositories ?? []).map((item) => item.fullName),
          ],
        });
        if (decision.outcome !== "routed")
          throw new EnvironmentError("policy_denied", decision.reason);
        if (
          this.resources.workspace(workId) &&
          JSON.stringify(work.route.workspace) !== JSON.stringify(decision.route.workspace)
        )
          throw new EnvironmentError(
            "policy_denied",
            "Existing checkout requires separate workspace migration",
          );
        const previous = structuredClone(work.route);
        work.route = { ...decision.route, repositoryHints: previous.repositoryHints };
        // Where the result goes was fixed by the request, not by the Profile.
        if (previous.policies.postExecution?.reply)
          work.route.policies.postExecution = previous.policies.postExecution;
        const next = needsAttention(work) ? this.moved(work, "waiting") : work;
        const session = this.stores.sessions.getExecutionSession(workId);
        session.runtime = work.route.agent.runtime;
        session.instructionsSnapshot = null;
        session.handle = null;
        session.handleEnvironmentId = null;
        session.status = "interrupted";
        this.stores.works.saveWorkState(next);
        this.stores.sessions.saveExecutionSession(session);
        this.stores.works.recordMigration({
          workId,
          from: previous,
          to: work.route,
          at: new Date(this.clock()).toISOString(),
        });
      }),
    );
  }

  closeWork(workId: string) {
    stopWork(this.stores, workId, "completed");
  }

  /** Completes the Work now, or once its running execution and pending deliveries are over (`tick`). */
  requestClose(workId: string) {
    this.stores.uow.transaction(() => {
      const work = this.stores.works.getWork(workId);
      if (!work || isClosedWork(work)) return;
      if (this.busy(workId)) {
        if (!work.closeRequestedAt)
          this.stores.works.saveWorkState({
            ...work,
            closeRequestedAt: new Date(this.clock()).toISOString(),
          });
      } else this.closeWork(workId);
    });
  }

  /** Something of the Work still runs or still has to be delivered. A queued execution does not count. */
  private busy(workId: string): boolean {
    return (
      this.stores.executions
        .listExecutions(workId)
        .some((execution) => ["provisioning", "running"].includes(execution.status)) ||
      this.stores.outbox.listOutbox(workId).some((record) => record.status === "pending")
    );
  }

  private idleSweepAt = 0;

  /** Completes Works left waiting longer than `closeWaitingAfterMs`; checked at most once a minute. */
  closeIdleWorks(): void {
    const after = this.config.closeWaitingAfterMs ?? defaultExecutionConfig.closeWaitingAfterMs!;
    const now = this.clock();
    if (after <= 0 || now - this.idleSweepAt < 60_000) return;
    this.idleSweepAt = now;
    for (const work of this.stores.works.listWorks(["waiting"]))
      this.isolated("close idle Work", { workId: work.id }, () => {
        const executions = this.stores.executions.listExecutions(work.id);
        if (this.busy(work.id) || executions.some((execution) => execution.status === "queued"))
          return;
        const last = Math.max(
          Date.parse(work.createdAt),
          ...this.stores.works.listInputs(work.id).map((input) => Date.parse(input.receivedAt)),
          ...executions.map((execution) => Date.parse(execution.finishedAt ?? execution.createdAt)),
        );
        if (now - last >= after) this.closeWork(work.id);
      });
  }

  closeRequested(): void {
    // A Work parked after a failure is closed too: the tracker says the work is over.
    for (const work of this.stores.works.listWorks([
      ...OPEN_WORK_STATUSES,
      ...ATTENTION_WORK_STATUSES,
    ]))
      if (work.closeRequestedAt && !this.busy(work.id))
        this.isolated("close Work", { workId: work.id }, () => this.closeWork(work.id));
  }

  retryWork(workId: string): void {
    this.resources.withConfigurationLock(workId, () =>
      this.stores.uow.transaction(() => {
        const work = this.stores.works.getWork(workId);
        if (!work) throw new EnvironmentError("not_found", "Work not found");
        const executions = this.stores.executions.listExecutions(workId);
        if (executions.some((execution) => activeStates.includes(execution.status)))
          throw new EnvironmentError("conflict", "Work still has an active execution");
        if (isOpenWork(work)) throw new EnvironmentError("conflict", "Work is already open");
        this.stores.works.saveWorkState(this.moved(work, "waiting"));
        const session = this.stores.sessions.getExecutionSession(workId);
        session.status = "interrupted";
        session.handle = null;
        session.handleEnvironmentId = null;
        session.batchPendingOnRetry = true;
        this.stores.sessions.saveExecutionSession(session);
      }),
    );
  }

  private async finalizeClosedWork(workId: string): Promise<void> {
    try {
      await this.resources.finalizeWork(
        workId,
        AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120000)]),
      );
      this.stores.uow.transaction(() => {
        if (isClosedWork(this.stores.works.getWork(workId)!)) {
          const session = this.stores.sessions.getExecutionSession(workId);
          session.status = "closed";
          session.handle = null;
          session.handleEnvironmentId = null;
          this.stores.sessions.saveExecutionSession(session);
        }
      });
    } finally {
      this.finalizing.delete(workId);
    }
  }

  /** Finalizes the workspaces of closed Works, as many as there is room for. */
  finalizeClosedWorks(full: () => boolean, launch: (job: Promise<void>, ids: FailureIds) => void) {
    // Failed archival/finalization must not starve runnable executions or deliveries.
    for (const work of this.stores.works.listWorksToFinalize()) {
      if (full()) break;
      this.isolated("finalize closed Work", { workId: work.id }, () => {
        if (
          !this.finalizing.has(work.id) &&
          !this.stores.executions
            .listExecutions(work.id)
            .some((execution) => activeStates.includes(execution.status))
        ) {
          this.finalizing.add(work.id);
          launch(this.finalizeClosedWork(work.id), { workId: work.id });
        }
      });
    }
  }
}
