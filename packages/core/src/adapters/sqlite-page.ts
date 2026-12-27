import type { Page, PageRequest } from "../application/persistence.js";
import type { SqliteDatabase } from "./sqlite-database.js";

/**
 * One page of records, newest first. The cursor is the rowid of the last record returned, so records added
 * between two pages never shift the next one. `sql` selects `<table>.rowid AS cursor` and ends in a `WHERE`.
 */
export function pageRows<Row, Item>(
  database: SqliteDatabase,
  sql: string,
  table: string,
  { limit, before }: PageRequest,
  record: (row: Row) => Item,
  ...parameters: string[]
): Page<Item> {
  const rows = database.connection
    .prepare(`${sql} AND ${table}.rowid<? ORDER BY ${table}.rowid DESC LIMIT ?`)
    .all(...parameters, before ?? Number.MAX_SAFE_INTEGER, limit + 1) as (Row & {
    cursor: number;
  })[];
  const shown = rows.slice(0, limit);
  return {
    items: shown.map(record),
    next: rows.length > limit ? shown[shown.length - 1].cursor : null,
  };
}

/** `?,?,?` for an `IN` list. */
export const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(",");
