import type Database from "better-sqlite3";

/** The step that takes a database from one schema version to the next (ADR 0026). */
export type Migration = (db: Database.Database) => void;

/**
 * Brings a database file to the latest schema version, kept in `PRAGMA user_version`: step `n` of the list
 * takes it from version `n` to `n + 1`. The pending steps run in one immediate transaction, so a failure
 * leaves the database as it was and two connections cannot apply the same step.
 */
export function migrate(db: Database.Database, migrations: readonly Migration[]): void {
  const version = () => db.pragma("user_version", { simple: true }) as number;
  if (version() === migrations.length) return;
  db.transaction(() => {
    const current = version();
    if (current > migrations.length)
      throw new Error(
        `Database ${db.name} has schema version ${current}, newer than the ${migrations.length} this release knows: ` +
          "run the newer release or restore a backup taken before the upgrade",
      );
    for (const step of migrations.slice(current)) step(db);
    db.pragma(`user_version = ${migrations.length}`);
  }).immediate();
}
