import { EnvironmentError, type EnvironmentRecord } from "../domain/environment-policy.js";
import type { ExecutionBackend } from "./execution-ports.js";

import type { EnvironmentLease, EnvironmentStores } from "./environment-ports.js";

/** Writes to the durable environment records, and the one way compute is destroyed. */
export class EnvironmentRecords {
  private readonly stores: EnvironmentStores;
  private readonly backends: ReadonlyMap<string, ExecutionBackend>;
  private readonly clock: () => number;
  constructor(options: {
    stores: EnvironmentStores;
    backends: ReadonlyMap<string, ExecutionBackend>;
    clock: () => number;
  }) {
    this.stores = options.stores;
    this.backends = options.backends;
    this.clock = options.clock;
  }

  inUse(record: EnvironmentRecord): boolean {
    return this.stores.environments
      .allocationsForEnvironment(record.instance.id)
      .some((allocation) => ["active", "allocating"].includes(allocation.status));
  }

  async terminate(
    record: EnvironmentRecord,
    lease: EnvironmentLease,
    signal: AbortSignal,
    reason: string,
  ): Promise<void> {
    record.instance.state = "terminating";
    this.save(record, lease);
    this.audit(record, "terminate", reason);
    try {
      await this.backend(record.instance.backend).destroy(record.instance, signal);
      record.instance.state = "terminated";
      record.error = null;
      this.stores.uow.transaction(() => {
        this.save(record, lease);
        this.failAllocations(record, lease);
      });
    } catch (error) {
      record.error = "Environment cleanup failed; retry required";
      this.save(record, lease);
      throw error;
    }
  }

  failAllocations(record: EnvironmentRecord, lease: EnvironmentLease): void {
    this.stores.uow.transaction(() => {
      for (const allocation of this.stores.environments.allocationsForEnvironment(
        record.instance.id,
      )) {
        if (["allocating", "active"].includes(allocation.status)) {
          allocation.status = "failed";
          this.stores.environments.saveAllocation(allocation, lease, this.clock());
        }
      }
    });
  }

  backend(key: string): ExecutionBackend {
    const backend = this.backends.get(key);
    if (!backend)
      throw new EnvironmentError("unsupported_capability", `Backend not registered: ${key}`);
    return backend;
  }

  save(record: EnvironmentRecord, lease: EnvironmentLease) {
    record.updatedAt = new Date(this.clock()).toISOString();
    this.stores.environments.saveEnvironment(record, lease, this.clock());
  }

  audit(record: EnvironmentRecord, action: string, reason: string) {
    this.stores.environments.auditEnvironment(
      record.workId,
      record.instance.id,
      action,
      reason,
      new Date(this.clock()).toISOString(),
    );
  }
}
