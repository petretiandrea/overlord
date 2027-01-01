import {
  EnvironmentError,
  type CleanupPolicy,
  type EnvironmentRecord,
  type TimeoutPolicy,
} from "../domain/environment-policy.js";
import { isOpenWork } from "../domain/works.js";
import type { ExecutionBackend } from "./execution-ports.js";

import type { EnvironmentStores, ReconciliationReport } from "./environment-ports.js";

import { EnvironmentLocks } from "./environment-locks.js";
import { EnvironmentRecords } from "./environment-records.js";

/** Brings durable records and provider resources back in line. */
export class EnvironmentReconciler {
  private readonly stores: EnvironmentStores;
  private readonly backends: ReadonlyMap<string, ExecutionBackend>;
  private readonly clock: () => number;
  private readonly cleanup: CleanupPolicy;
  private readonly timeouts: TimeoutPolicy;
  private readonly locks: EnvironmentLocks;
  private readonly records: EnvironmentRecords;
  /** What is failing now: an outage is audited when it starts, not again at every pass. */
  private readonly failing = new Set<string>();
  constructor(options: {
    stores: EnvironmentStores;
    backends: ReadonlyMap<string, ExecutionBackend>;
    clock: () => number;
    cleanup: CleanupPolicy;
    timeouts: TimeoutPolicy;
    locks: EnvironmentLocks;
    records: EnvironmentRecords;
  }) {
    this.stores = options.stores;
    this.backends = options.backends;
    this.clock = options.clock;
    this.cleanup = options.cleanup;
    this.timeouts = options.timeouts;
    this.locks = options.locks;
    this.records = options.records;
  }

  reconcile(signal: AbortSignal): Promise<ReconciliationReport> {
    this.locks.shutdown.signal.throwIfAborted();
    const operation = this.reconcileAll(
      AbortSignal.any([
        signal,
        this.locks.shutdown.signal,
        AbortSignal.timeout(this.timeouts.limits().operationMs),
      ]),
    );
    return this.locks.track(operation);
  }

  private async reconcileAll(signal: AbortSignal): Promise<ReconciliationReport> {
    const report: ReconciliationReport = { terminated: [], orphans: [], errors: [] };
    for (const record of this.stores.environments.listUnsettledEnvironments())
      await this.reconcileEnvironment(record, report, signal);
    await this.destroyOrphans(report, signal);
    return report;
  }

  /** Brings one environment in line with what the provider reports: terminates it if gone, unhealthy or expired. */
  private async reconcileEnvironment(
    record: EnvironmentRecord,
    report: ReconciliationReport,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      record.instance.state === "terminated" &&
      !this.stores.environments
        .allocationsForEnvironment(record.instance.id)
        .some((allocation) => ["active", "allocating"].includes(allocation.status))
    )
      return;
    try {
      await this.locks.locked(
        record.workId,
        signal,
        async (lease, operationSignal) => {
          const current = this.stores.environments.getEnvironment(record.instance.id)!;
          if (current.instance.state === "terminated") {
            this.records.failAllocations(current, lease);
            return;
          }
          const observed = await this.records
            .backend(current.instance.backend)
            .inspect(current.instance, operationSignal);
          const work = this.stores.works.getWork(current.workId);
          if (work && !isOpenWork(work) && observed.state === "ready" && this.windingDown(current))
            return;
          const decision = this.cleanup.decide(current, work, this.clock());
          const releasedExecution =
            (current.instance.scope.kind === "execution" || current.instance.state === "busy") &&
            !this.stores.environments
              .allocationsForEnvironment(current.instance.id)
              .some((allocation) => ["active", "allocating"].includes(allocation.status));
          if (
            observed.state === "terminated" ||
            decision.terminate ||
            observed.state !== "ready" ||
            releasedExecution
          ) {
            await this.records.terminate(
              current,
              lease,
              operationSignal,
              observed.state === "terminated"
                ? "Provider resource absent"
                : decision.terminate
                  ? decision.reason
                  : releasedExecution
                    ? "Execution already released"
                    : "Provider resource unhealthy",
            );
            report.terminated.push(current.instance.id);
          }
        },
        record.taskId,
      );
      this.failing.delete(`environment:${record.instance.id}`);
    } catch (error) {
      if (!(error instanceof EnvironmentError && error.code === "conflict")) {
        const reason = "Environment reconciliation failed; retry required";
        const key = `environment:${record.instance.id}`;
        if (!this.failing.has(key)) this.records.audit(record, "reconcile.failed", reason);
        this.failing.add(key);
        report.errors.push({
          instanceId: record.instance.id,
          reason,
          cause: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(
            0,
            300,
          ),
        });
      }
    }
  }

  /**
   * A closed Work's run is still stopping: it releases the environment itself, after its runtime has
   * cleaned up. Once its lease expires nobody will, and the environment is terminated here.
   */
  private windingDown(record: EnvironmentRecord): boolean {
    return this.stores.environments
      .allocationsForEnvironment(record.instance.id)
      .filter((allocation) => ["active", "allocating"].includes(allocation.status))
      .some((allocation) => {
        const execution = this.stores.executions.getExecution(allocation.executionId);
        return (
          !!execution &&
          ["provisioning", "running"].includes(execution.status) &&
          Date.parse(execution.lease?.expiresAt ?? "") > this.clock()
        );
      });
  }

  /** Destroys resources a backend owns that have no live durable record. */
  private async destroyOrphans(report: ReconciliationReport, signal: AbortSignal): Promise<void> {
    for (const [key, backend] of this.backends) {
      try {
        for (const instance of await backend.listManaged(signal)) {
          // Re-read after provider I/O: provisioning always commits its record before creating compute.
          const record = this.stores.environments.getEnvironment(instance.id);
          if (!record || record.instance.state === "terminated") {
            await backend.destroy(instance, signal);
            this.stores.environments.auditEnvironment(
              record?.workId ?? "",
              instance.id,
              "orphan.terminate",
              "Owned resource without live durable allocation",
              new Date(this.clock()).toISOString(),
            );
            report.orphans.push(instance.id);
          }
        }
        this.failing.delete(`backend:${key}`);
      } catch (error) {
        const reason = "Managed resource inventory/cleanup failed; retry required";
        if (!this.failing.has(`backend:${key}`))
          this.stores.environments.auditEnvironment(
            "",
            null,
            "inventory.failed",
            reason,
            new Date(this.clock()).toISOString(),
          );
        this.failing.add(`backend:${key}`);
        report.errors.push({
          instanceId: key,
          reason,
          cause: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(
            0,
            300,
          ),
        });
      }
    }
  }
}
