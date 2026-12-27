import { SqliteDatabase } from "@overlord/core/adapters/sqlite-database";
import { sqliteStores } from "@overlord/core/adapters/sqlite-stores";

/** One store on a database of its own; `close` closes that database. */
export function onDatabase<T extends object>(
  path: string,
  build: (database: SqliteDatabase) => T,
): T & { close(): void } {
  const database = new SqliteDatabase(path);
  return Object.assign(build(database), { close: () => database.close() });
}

/** The engine's repositories over one database, as the composition root wires them. */
export function openStores(path: string) {
  const database = new SqliteDatabase(path);
  return { ...sqliteStores(database), database, close: () => database.close() };
}
export type TestStores = ReturnType<typeof openStores>;
