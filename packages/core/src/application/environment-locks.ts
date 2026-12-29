import { EnvironmentError, type TimeoutPolicy } from "../domain/environment-policy.js";

import type { EnvironmentLease, EnvironmentStores } from "./environment-ports.js";

/** Per-Work (and per-Task) leases around environment operations, and the operations in flight. */
export class EnvironmentLocks {
  private readonly stores: EnvironmentStores;
  private readonly newId: () => string;
  private readonly clock: () => number;
  private readonly timeouts: TimeoutPolicy;
  constructor(options: {
    stores: EnvironmentStores;
    newId: () => string;
    clock: () => number;
    timeouts: TimeoutPolicy;
  }) {
    this.stores = options.stores;
    this.newId = options.newId;
    this.clock = options.clock;
    this.timeouts = options.timeouts;
  }

  private readonly active = new Set<Promise<unknown>>();

  readonly shutdown = new AbortController();

  withConfigurationLock<T>(workId: string, operation: (lease: EnvironmentLease) => T): T {
    this.shutdown.signal.throwIfAborted();
    const lease = { workId, owner: this.newId() };
    if (
      !this.stores.environments.acquireEnvironmentLease(
        lease,
        this.clock(),
        this.clock() + this.timeouts.limits().leaseMs,
      )
    )
      throw new EnvironmentError("conflict", "Work environment operation already in progress");
    try {
      return operation(lease);
    } finally {
      this.stores.environments.releaseEnvironmentLease(lease);
    }
  }

  private readonly workspaceQueue = new Map<string, Promise<unknown>>();

  /** The Work's one workspace is written under the Work's own lease, also when a Task allocates. */
  workspaceLease<T>(
    workId: string,
    taskId: string | undefined,
    lease: EnvironmentLease,
    signal: AbortSignal,
    operation: (lease: EnvironmentLease, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!taskId) return operation(lease, signal);
    // Tasks of one Work prepare the shared workspace one after the other instead of colliding on the lease.
    const previous = this.workspaceQueue.get(workId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.lockedWhenFree(workId, signal, operation));
    this.workspaceQueue.set(workId, run);
    return run.finally(() => {
      if (this.workspaceQueue.get(workId) === run) this.workspaceQueue.delete(workId);
    });
  }

  /** Waits for the Work's lease (held by another operation of the same Work) instead of failing at once. */
  private async lockedWhenFree<T>(
    workId: string,
    signal: AbortSignal,
    operation: (lease: EnvironmentLease, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      try {
        return await this.locked(workId, signal, operation);
      } catch (error) {
        if (
          !(error instanceof EnvironmentError) ||
          error.code !== "conflict" ||
          !/already in progress/.test(error.message)
        )
          throw error;
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  locked<T>(
    workId: string,
    signal: AbortSignal,
    operation: (lease: EnvironmentLease, signal: AbortSignal) => Promise<T>,
    taskId?: string,
  ): Promise<T> {
    const task = (async () => {
      this.shutdown.signal.throwIfAborted();
      signal.throwIfAborted();
      const lease: EnvironmentLease = { workId, ...(taskId && { taskId }), owner: this.newId() };
      const duration = this.timeouts.limits().leaseMs;
      if (
        !this.stores.environments.acquireEnvironmentLease(
          lease,
          this.clock(),
          this.clock() + duration,
        )
      )
        throw new EnvironmentError("conflict", "Work environment operation already in progress");
      const lost = new AbortController();
      const renewal = setInterval(() => {
        try {
          if (
            !this.stores.environments.renewEnvironmentLease(
              lease,
              this.clock(),
              this.clock() + duration,
            )
          )
            lost.abort(new EnvironmentError("conflict", "Environment operation lease lost"));
        } catch {
          lost.abort(
            new EnvironmentError("infrastructure", "Environment operation lease renewal failed"),
          );
        }
      }, duration / 3);
      try {
        const operationSignal = AbortSignal.any([
          signal,
          this.shutdown.signal,
          lost.signal,
          AbortSignal.timeout(this.timeouts.limits().operationMs),
        ]);
        const result = await operation(lease, operationSignal);
        operationSignal.throwIfAborted();
        if (
          !this.stores.environments.renewEnvironmentLease(
            lease,
            this.clock(),
            this.clock() + duration,
          )
        )
          throw new EnvironmentError("conflict", "Environment operation lease lost");
        return result;
      } finally {
        clearInterval(renewal);
        this.stores.environments.releaseEnvironmentLease(lease);
      }
    })();
    return this.track(task);
  }

  track<T>(task: Promise<T>): Promise<T> {
    this.active.add(task);
    void task.finally(() => this.active.delete(task)).catch(() => {});
    return task;
  }

  /** Aborts the operations in flight and waits for them to settle. */
  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled([...this.active]);
  }
}
