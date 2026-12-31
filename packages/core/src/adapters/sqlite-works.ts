import { CLOSED_WORK_STATUSES } from "../domain/works.js";
import { EnvironmentError } from "../domain/environment-policy.js";
import type { WorkMigrationRecord } from "../domain/execution-policy.js";
import type { ExternalResourceRef, Work, WorkInput } from "../domain/orchestration.js";
import type { Page, PageRequest, WorkRepository } from "../application/persistence.js";
import { pageRows, placeholders } from "./sqlite-page.js";
import type { SqliteDatabase } from "./sqlite-database.js";

export class SqliteWorkRepository implements WorkRepository {
  constructor(private readonly database: SqliteDatabase) {}

  findWork(integrationId: string, resource: ExternalResourceRef): Work | null {
    return this.read<Work>(
      "SELECT snapshot AS record FROM orchestration_works WHERE integration_id=? AND provider=? AND resource_type=? AND resource_id=?",
      integrationId,
      resource.provider,
      resource.type,
      resource.id,
    );
  }
  getWork(id: string): Work | null {
    return this.read<Work>("SELECT snapshot AS record FROM orchestration_works WHERE id=?", id);
  }
  listWorks(statuses?: readonly Work["status"][]): Work[] {
    if (!statuses)
      return this.all<Work>("SELECT snapshot AS record FROM orchestration_works ORDER BY rowid");
    // `+rowid` keeps SQLite on the status index instead of walking every Work to skip the sort.
    return this.all<Work>(
      `SELECT snapshot AS record FROM orchestration_works WHERE status IN (${placeholders(statuses)}) ORDER BY +rowid`,
      ...statuses,
    );
  }
  countWorks(statuses: readonly Work["status"][]): number {
    return this.database.connection
      .prepare(
        `SELECT COUNT(*) FROM orchestration_works WHERE status IN (${placeholders(statuses)})`,
      )
      .pluck()
      .get(...statuses) as number;
  }
  pageWorks(page: PageRequest, statuses?: readonly Work["status"][]): Page<Work> {
    return pageRows(
      this.database,
      "SELECT rowid AS cursor, snapshot AS record FROM orchestration_works WHERE " +
        (statuses ? `status IN (${placeholders(statuses)})` : "1"),
      "orchestration_works",
      page,
      (row: { record: string }) => JSON.parse(row.record) as Work,
      ...(statuses ?? []),
    );
  }
  listWorksToFinalize(): Work[] {
    // Driven by the unclosed sessions, which are few; the closed Works are the ones that pile up.
    return this.all<Work>(
      `SELECT w.snapshot AS record FROM orchestration_sessions s INDEXED BY orchestration_sessions_unclosed
       CROSS JOIN orchestration_works w ON w.id=s.work_id
       WHERE s.status <> 'closed' AND +w.status IN (${placeholders(CLOSED_WORK_STATUSES)}) ORDER BY +w.rowid`,
      ...CLOSED_WORK_STATUSES,
    );
  }
  insertWork(work: Work): void {
    this.database.connection
      .prepare("INSERT INTO orchestration_works VALUES (?,?,?,?,?,?)")
      .run(
        work.id,
        work.integrationId,
        work.resource.provider,
        work.resource.type,
        work.resource.id,
        JSON.stringify(work),
      );
  }
  saveWorkState(work: Work): void {
    if (
      !this.database.connection
        .prepare("UPDATE orchestration_works SET snapshot=? WHERE id=?")
        .run(JSON.stringify(work), work.id).changes
    )
      throw new EnvironmentError("not_found", "Work not found");
  }
  appendInput(input: Omit<WorkInput, "sequence">): WorkInput {
    const row = this.database.connection
      .prepare(
        "SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM orchestration_inputs WHERE work_id=?",
      )
      .get(input.workId) as { sequence: number };
    const record = { ...input, sequence: row.sequence };
    this.database.connection
      .prepare("INSERT INTO orchestration_inputs VALUES (?,?,?,?,?)")
      .run(record.id, record.workId, record.eventId, record.sequence, JSON.stringify(record));
    return record;
  }
  listInputs(workId: string): WorkInput[] {
    return this.all<WorkInput>(
      "SELECT record FROM orchestration_inputs WHERE work_id=? ORDER BY sequence",
      workId,
    );
  }
  recordMigration(record: WorkMigrationRecord): void {
    this.database.connection
      .prepare("INSERT INTO orchestration_work_migrations(work_id,record) VALUES (?,?)")
      .run(record.workId, JSON.stringify(record));
  }
  listMigrations(workId: string): WorkMigrationRecord[] {
    return (
      this.database.connection
        .prepare("SELECT record FROM orchestration_work_migrations WHERE work_id=? ORDER BY id")
        .all(workId) as { record: string }[]
    ).map((row) => JSON.parse(row.record) as WorkMigrationRecord);
  }

  private read<T>(sql: string, ...parameters: string[]): T | null {
    const row = this.database.connection.prepare(sql).get(...parameters) as
      { record: string } | undefined;
    return row ? (JSON.parse(row.record) as T) : null;
  }
  private all<T>(sql: string, ...parameters: string[]): T[] {
    return (this.database.connection.prepare(sql).all(...parameters) as { record: string }[]).map(
      (row) => JSON.parse(row.record) as T,
    );
  }
}
