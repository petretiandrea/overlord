import type { SqliteDatabase } from "./sqlite-database.js";
import { SqliteEnvironmentRepository } from "./sqlite-environments.js";
import { SqliteExecutionRepository } from "./sqlite-executions.js";
import { SqliteInboxRepository } from "./sqlite-inbox.js";
import { SqliteOutboxRepository } from "./sqlite-outbox.js";
import { SqliteSessionRepository } from "./sqlite-sessions.js";
import { SqliteTraceRepository } from "./sqlite-traces.js";
import { SqliteWorkRepository } from "./sqlite-works.js";

/** The engine's repositories composed on one connection; consumers declare the part of this they use. */
export function sqliteStores(database: SqliteDatabase) {
  return {
    uow: database,
    works: new SqliteWorkRepository(database),
    sessions: new SqliteSessionRepository(database),
    inbox: new SqliteInboxRepository(database),
    executions: new SqliteExecutionRepository(database),
    outbox: new SqliteOutboxRepository(database),
    environments: new SqliteEnvironmentRepository(database),
    traces: new SqliteTraceRepository(database),
  };
}
export type SqliteStores = ReturnType<typeof sqliteStores>;
