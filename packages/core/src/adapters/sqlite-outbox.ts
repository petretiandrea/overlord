import { EnvironmentError } from "../domain/environment-policy.js";
import type { OutboxRecord } from "../domain/execution-policy.js";
import type { OutboxRepository, Page, PageRequest } from "../application/persistence.js";
import { pageRows } from "./sqlite-page.js";
import type { SqliteDatabase } from "./sqlite-database.js";

export class SqliteOutboxRepository implements OutboxRepository {
  constructor(private readonly database: SqliteDatabase) {}

  listOutbox(workId?: string): OutboxRecord[] {
    const rows = (
      workId === undefined
        ? this.database.connection
            .prepare("SELECT record FROM orchestration_outbox ORDER BY rowid")
            .all()
        : this.database.connection
            .prepare("SELECT record FROM orchestration_outbox WHERE work_id=? ORDER BY rowid")
            .all(workId)
    ) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as OutboxRecord);
  }
  getOutbox(id: string): OutboxRecord | null {
    const row = this.database.connection
      .prepare("SELECT record FROM orchestration_outbox WHERE id=?")
      .get(id) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as OutboxRecord) : null;
  }
  listOutboxByStatus(status: OutboxRecord["status"]): OutboxRecord[] {
    const rows = this.database.connection
      .prepare("SELECT record FROM orchestration_outbox WHERE status=? ORDER BY +rowid")
      .all(status) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as OutboxRecord);
  }
  countOutboxByStatus(status: OutboxRecord["status"]): number {
    return this.database.connection
      .prepare("SELECT COUNT(*) FROM orchestration_outbox WHERE status=?")
      .pluck()
      .get(status) as number;
  }
  pageOutbox(page: PageRequest): Page<OutboxRecord> {
    return pageRows(
      this.database,
      "SELECT rowid AS cursor, record FROM orchestration_outbox WHERE 1",
      "orchestration_outbox",
      page,
      (row: { record: string }) => JSON.parse(row.record) as OutboxRecord,
    );
  }
  saveOutbox(record: OutboxRecord): void {
    const result = this.database.connection
      .prepare(
        `INSERT INTO orchestration_outbox VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,available_at=excluded.available_at,lease_owner=excluded.lease_owner,lease_until=excluded.lease_until,record=excluded.record
      WHERE work_id=excluded.work_id AND idempotency_key=excluded.idempotency_key`,
      )
      .run(
        record.action.id,
        record.action.workId,
        record.action.idempotencyKey,
        record.status,
        record.availableAt,
        record.lease?.owner ?? null,
        record.lease ? Date.parse(record.lease.expiresAt) : null,
        JSON.stringify(record),
      );
    if (!result.changes) throw new EnvironmentError("conflict", "Outbox action identity mismatch");
  }
  claimOutbox(owner: string, now: number, until: number): OutboxRecord | null {
    return this.database.transaction(() => {
      const row = this.database.connection
        .prepare(
          "SELECT record FROM orchestration_outbox WHERE status='pending' AND available_at<=? ORDER BY available_at,rowid LIMIT 1",
        )
        .get(now) as { record: string } | undefined;
      if (!row) return null;
      const record = JSON.parse(row.record) as OutboxRecord;
      record.status = "sending";
      record.attempt++;
      record.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveOutbox(record);
      return record;
    });
  }
  renewOutbox(id: string, owner: string, now: number, until: number): boolean {
    return this.withOutboxClaim(id, owner, now, () => {
      const record = this.getOutbox(id)!;
      record.lease = { owner, expiresAt: new Date(until).toISOString() };
      this.saveOutbox(record);
    });
  }
  withOutboxClaim(id: string, owner: string, now: number, operation: () => void): boolean {
    return this.database.transaction(() => {
      if (
        !this.database.connection
          .prepare(
            "SELECT 1 FROM orchestration_outbox WHERE id=? AND lease_owner=? AND lease_until>? AND status='sending'",
          )
          .get(id, owner, now)
      )
        return false;
      operation();
      return true;
    });
  }
}
