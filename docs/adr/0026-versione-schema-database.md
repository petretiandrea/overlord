# 0026 The databases have a schema version and upgrade themselves at startup

Status: accepted.

## Context

Stores created their tables with `CREATE TABLE IF NOT EXISTS` and recorded no schema version, so a new column or a
changed table never reached an existing database. There is a live deployment whose data must survive upgrades.

"No migration or back-compat layers with the old engine" was written about replacing that engine. It does not say what
happens between two releases of the current one.

## Decision

1. **The rule about the old engine stays, and does not cover upgrades of this one.** A release opens the databases of
   earlier releases and keeps their data.
2. **Each database file has its own version** in `PRAGMA user_version`, and one ordered list of steps:
   `execution.db` (`EXECUTION_MIGRATIONS` in `packages/core`) and `state.db` (`STATE_MIGRATIONS` in `packages/linear`).
   Two lists never share a file.
3. **Stores run the pending steps when they open the file**, which happens at startup, in one immediate transaction.
   The lists are the only place that defines tables.
4. **Version 1 is the schema of 1.43.** It uses `IF NOT EXISTS`, so it creates a new database and adopts an unversioned
   one unchanged. Released steps are never edited; a change is a new step.
5. **Upgrades only go forward.** A release refuses to open a database with a version higher than it knows.

## Consequences

- A failed step stops the startup and leaves the database at its previous version.
- After a release that adds a step, rolling back needs the database restored from a backup taken before the upgrade.
  Overlord does not take that backup itself.
- Unversioned databases created by releases before 1.14 are not upgraded: their tables lack `task_id`, and 1.43
  already fails to start on those created before it.
- A database created by releases 1.14 to 1.18 keeps their `orchestration_workspace_instances` table, which has an
  extra `task_id` column with a default. Version 1 does not rebuild it, so a later step that changes that table has
  to handle both shapes.
- A step that rebuilds a table referenced by others has to deal with foreign keys, which are on by default and cannot
  be switched off inside the transaction. `migrate` needs that support before such a step.
