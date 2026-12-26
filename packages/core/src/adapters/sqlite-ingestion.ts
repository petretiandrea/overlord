import Database from "better-sqlite3";
import { migrate } from "./sqlite-migrations.js";
import { EXECUTION_MIGRATIONS } from "./sqlite-schema.js";
import type { IngestionRepository } from "../application/ingest.js";
import type {
  ExternalResourceRef,
  InboundEventRecord,
  Session,
  Work,
  WorkInput,
} from "../domain/orchestration.js";

/** Durable provider-neutral Work, inbox and session storage. */
export class SqliteIngestionRepository implements IngestionRepository {
  protected readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    migrate(this.db, EXECUTION_MIGRATIONS);
  }

  transaction<T>(operation: () => T): T {
    // Acquire write lock before reading identity/sequence, including across processes.
    return this.db.transaction(operation).immediate();
  }

  savePayload(reference: string, payload: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO orchestration_payloads VALUES (?,?)")
      .run(reference, payload);
  }

  findEvent(
    integrationId: string,
    provider: string,
    providerEventId: string,
  ): InboundEventRecord | null {
    return this.read<InboundEventRecord>(
      "SELECT record FROM orchestration_inbox WHERE integration_id=? AND provider=? AND provider_event_id=?",
      integrationId,
      provider,
      providerEventId,
    );
  }

  saveEvent(record: InboundEventRecord): void {
    const event = record.event;
    this.db
      .prepare("INSERT INTO orchestration_inbox VALUES (?,?,?,?,?,?)")
      .run(
        event.id,
        event.integrationId,
        event.provider,
        event.providerEventId,
        record.workId,
        JSON.stringify(record),
      );
  }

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

  listWorks(): Work[] {
    return this.all<Work>("SELECT snapshot AS record FROM orchestration_works ORDER BY rowid");
  }

  listEvents(): InboundEventRecord[] {
    return this.all<InboundEventRecord>("SELECT record FROM orchestration_inbox ORDER BY rowid");
  }

  listInputs(workId: string): WorkInput[] {
    return this.all<WorkInput>(
      "SELECT record FROM orchestration_inputs WHERE work_id=? ORDER BY sequence",
      workId,
    );
  }

  getSession(workId: string): Session | null {
    return this.read<Session>("SELECT record FROM orchestration_sessions WHERE work_id=?", workId);
  }

  saveWork(work: Work, session: Session): void {
    this.db
      .prepare("INSERT INTO orchestration_works VALUES (?,?,?,?,?,?)")
      .run(
        work.id,
        work.integrationId,
        work.resource.provider,
        work.resource.type,
        work.resource.id,
        JSON.stringify(work),
      );
    this.db
      .prepare("INSERT INTO orchestration_sessions VALUES (?,?,?)")
      .run(session.id, work.id, JSON.stringify(session));
  }

  appendInput(input: Omit<WorkInput, "sequence">): WorkInput {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM orchestration_inputs WHERE work_id=?",
      )
      .get(input.workId) as { sequence: number };
    const record = { ...input, sequence: row.sequence };
    this.db
      .prepare("INSERT INTO orchestration_inputs VALUES (?,?,?,?,?)")
      .run(record.id, record.workId, record.eventId, record.sequence, JSON.stringify(record));
    return record;
  }

  close(): void {
    this.db.close();
  }

  private read<T>(sql: string, ...parameters: string[]): T | null {
    const row = this.db.prepare(sql).get(...parameters) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as T) : null;
  }

  private all<T>(sql: string, ...parameters: string[]): T[] {
    return (this.db.prepare(sql).all(...parameters) as { record: string }[]).map(
      (row) => JSON.parse(row.record) as T,
    );
  }
}
