import type { InboundEventRecord } from "../domain/orchestration.js";
import type { InboxRepository, Page, PageRequest } from "../application/persistence.js";
import { pageRows } from "./sqlite-page.js";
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

  getEvent(id: string): InboundEventRecord | null {
    return this.read<InboundEventRecord>("SELECT record FROM orchestration_inbox WHERE id=?", id);
  }
  countUnroutableEvents(): number {
    return this.database.connection
      .prepare("SELECT COUNT(*) FROM orchestration_inbox WHERE status='unroutable'")
      .pluck()
      .get() as number;
  }
  pageEvents(page: PageRequest): Page<InboundEventRecord> {
    return this.page(page, "1");
  }
  pageUnassignedEvents(page: PageRequest): Page<InboundEventRecord> {
    const resource = (row: string) =>
      `json_extract(${row}.record,'$.event.resource.type'), json_extract(${row}.record,'$.event.resource.id')`;
    return this.page(
      page,
      `orchestration_inbox.rowid IN (
         SELECT MAX(e.rowid) FROM orchestration_inbox e
         WHERE e.status='unroutable' AND NOT EXISTS (
           SELECT 1 FROM orchestration_works w WHERE w.integration_id=e.integration_id AND w.provider=e.provider
             AND (w.resource_type, w.resource_id) = (${resource("e")}))
         GROUP BY e.integration_id, e.provider, ${resource("e")})`,
    );
  }
  private page(page: PageRequest, where: string): Page<InboundEventRecord> {
    return pageRows(
      this.database,
      `SELECT rowid AS cursor, record FROM orchestration_inbox WHERE ${where}`,
      "orchestration_inbox",
      page,
      (row: { record: string }) => JSON.parse(row.record) as InboundEventRecord,
    );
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
