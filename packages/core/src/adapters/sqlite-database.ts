import Database from "better-sqlite3";
import { migrate } from "./sqlite-migrations.js";
import { EXECUTION_MIGRATIONS } from "./sqlite-schema.js";
import type { UnitOfWork } from "../application/persistence.js";

/**
 * The one connection to `execution.db` (ADR 0027). Every store is built on it, so a unit of work covers all of
 * them. Whoever opens it closes it; the stores do not.
 */
export class SqliteDatabase implements UnitOfWork {
  readonly connection: Database.Database;

  constructor(path: string) {
    this.connection = new Database(path);
    this.connection.pragma("journal_mode = WAL");
    this.connection.pragma("foreign_keys = ON");
    this.connection.pragma("busy_timeout = 5000");
    migrate(this.connection, EXECUTION_MIGRATIONS);
  }

  transaction<T>(operation: () => T): T {
    // Acquire write lock before reading identity/sequence, including across processes.
    // Inside another transaction this is a savepoint.
    return this.connection.transaction(operation).immediate();
  }

  close(): void {
    this.connection.close();
  }
}
