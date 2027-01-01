import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";
import { SqliteDatabase } from "@overlord/core/adapters/sqlite-database";
import { SqliteProfileRepository } from "@overlord/core/adapters/sqlite-profiles";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import { SqliteHistoryRetention } from "@overlord/core/adapters/sqlite-retention";
import { sqliteStores } from "@overlord/core/adapters/sqlite-stores";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { LinearStore } from "@overlord/linear";
import { builtinRuntimes } from "../runtimes.js";

/** The controller's databases and every store composed on them. */
export function openStorage(dataDir: string) {
  // The one connection to execution.db: every store is composed on it (ADR 0027).
  const database = new SqliteDatabase(join(dataDir, "execution.db"));
  const stores = sqliteStores(database);
  const linearStore = new LinearStore(join(dataDir, "state.db"));
  const registry = new SqliteRegistryRepository(database, builtinRuntimes);
  registry.ensureDefaultAgent();
  return {
    database,
    stores,
    linearStore,
    registry,
    history: new SqliteHistoryRetention(database),
    profiles: new SqliteProfileRepository(database),
    plans: new SqliteTaskRepository(database),
    approvals: new SqliteApprovalRepository(database),
    requirements: new SqliteRequirementRepository(
      database,
      () => "req-" + randomUUID().slice(0, 8),
    ),
  };
}
export type Storage = ReturnType<typeof openStorage>;
