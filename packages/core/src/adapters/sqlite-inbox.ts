import type { InboundEventRecord } from "../domain/orchestration.js";
import type { InboxRepository } from "../application/persistence.js";
import type { SqliteDatabase } from "./sqlite-database.js";

export class SqliteInboxRepository implements InboxRepository {
  constructor(private readonly database: SqliteDatabase) {}

  savePayload(reference: string, payload: string): void {
    this.database.connection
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
    this.database.connection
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
  listEvents(): InboundEventRecord[] {
    return this.all<InboundEventRecord>("SELECT record FROM orchestration_inbox ORDER BY rowid");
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
