import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { migrate, type Migration } from "@overlord/core/adapters/sqlite-migrations";

/** Schema of `state.db` (ADR 0026). Version 1 also adopts the unversioned databases of 1.43. */
const STATE_MIGRATIONS: readonly Migration[] = [
  (db) =>
    db.exec(`
 CREATE TABLE IF NOT EXISTS credentials(organization_id TEXT PRIMARY KEY,access_token TEXT NOT NULL,refresh_token TEXT,expires_at INTEGER);
 CREATE TABLE IF NOT EXISTS linear_webhook_inbox(delivery_id TEXT PRIMARY KEY,payload TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS linear_work_sessions(session_id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,issue_id TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS linear_execution_replies(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,delivered INTEGER NOT NULL DEFAULT 0);
 `),
  // Version 2: the poll for pending webhooks must not walk every delivery ever received.
  (db) =>
    db.exec(
      "CREATE INDEX linear_webhook_inbox_pending ON linear_webhook_inbox(created_at) WHERE status='pending'",
    ),
  // Version 3: claims made from here on send session activities with an id of ours, so they can be looked up.
  (db) =>
    db.exec("ALTER TABLE linear_execution_replies ADD COLUMN client_id INTEGER NOT NULL DEFAULT 0"),
  // Version 4: Linear-Delivery is not signed, so a webhook is also known by the hash of its body.
  (db) =>
    db.exec(`
 ALTER TABLE linear_webhook_inbox ADD COLUMN body_hash TEXT;
 CREATE UNIQUE INDEX linear_webhook_inbox_body ON linear_webhook_inbox(body_hash);
 `),
];
export class LinearStore {
  private readonly db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    migrate(this.db, STATE_MIGRATIONS);
  }
  close() {
    this.db.close();
  }
  saveCredential(
    organizationId: string,
    accessToken: string,
    refreshToken: string | null,
    expiresAt: number | null,
  ): void {
    this.db
      .prepare(
        "INSERT INTO credentials VALUES (?,?,?,?) ON CONFLICT(organization_id) DO UPDATE SET access_token=excluded.access_token,refresh_token=excluded.refresh_token,expires_at=excluded.expires_at",
      )
      .run(organizationId, accessToken, refreshToken, expiresAt);
  }

  getCredential(
    organizationId: string,
  ): { accessToken: string; refreshToken: string | null; expiresAt: number | null } | null {
    const row = this.db
      .prepare("SELECT * FROM credentials WHERE organization_id=?")
      .get(organizationId) as Record<string, unknown> | undefined;
    return row
      ? {
          accessToken: String(row.access_token),
          refreshToken: row.refresh_token as string | null,
          expiresAt: row.expires_at as number | null,
        }
      : null;
  }

  installedOrganizations(): string[] {
    const rows = this.db
      .prepare("SELECT organization_id FROM credentials ORDER BY organization_id")
      .all() as {
      organization_id: string;
    }[];
    return rows.map((row) => row.organization_id);
  }

  /** False when this delivery id or this body was already received. */
  receiveWebhook(deliveryId: string, payload: string): boolean {
    const info = this.db
      .prepare(
        "INSERT OR IGNORE INTO linear_webhook_inbox (delivery_id,payload,created_at,body_hash) VALUES (?,?,?,?)",
      )
      .run(
        deliveryId,
        payload,
        new Date().toISOString(),
        createHash("sha256").update(payload).digest("hex"),
      );
    return info.changes === 1;
  }

  pendingWebhooks(): { deliveryId: string; payload: string }[] {
    return (
      this.db
        .prepare(
          "SELECT delivery_id,payload FROM linear_webhook_inbox WHERE status='pending' AND next_attempt_at<=? ORDER BY created_at,rowid LIMIT 20",
        )
        .all(Date.now()) as { delivery_id: string; payload: string }[]
    ).map((row) => ({ deliveryId: row.delivery_id, payload: row.payload }));
  }
  hasPendingWebhooks(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM linear_webhook_inbox WHERE status='pending' LIMIT 1").get(),
    );
  }

  /**
   * Empties the payload of processed webhooks received before `before` (ISO). The rows stay: the delivery id
   * and body hash are what refuses a replay.
   */
  prunePayloads(before: string): number {
    return this.db
      .prepare(
        "UPDATE linear_webhook_inbox SET payload='' WHERE status='done' AND created_at<? AND payload<>''",
      )
      .run(before).changes;
  }

  markWebhookDone(deliveryId: string): void {
    this.db
      .prepare("UPDATE linear_webhook_inbox SET status='done' WHERE delivery_id=?")
      .run(deliveryId);
  }

  deferWebhook(deliveryId: string): void {
    const row = this.db
      .prepare("SELECT attempts FROM linear_webhook_inbox WHERE delivery_id=?")
      .get(deliveryId) as { attempts: number };
    const attempts = row.attempts + 1;
    this.db
      .prepare("UPDATE linear_webhook_inbox SET attempts=?,next_attempt_at=? WHERE delivery_id=?")
      .run(
        attempts,
        Date.now() + Math.min(60_000 * 2 ** Math.min(attempts - 1, 6), 3_600_000),
        deliveryId,
      );
  }

  bindLinearSession(sessionId: string, organizationId: string, issueId?: string): void {
    this.db
      .prepare(
        "INSERT INTO linear_work_sessions (session_id,organization_id,issue_id) VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET organization_id=excluded.organization_id,issue_id=COALESCE(excluded.issue_id,linear_work_sessions.issue_id)",
      )
      .run(sessionId, organizationId, issueId ?? null);
  }

  getLinearIssue(sessionId: string): string | null {
    const row = this.db
      .prepare("SELECT issue_id FROM linear_work_sessions WHERE session_id=?")
      .get(sessionId) as { issue_id: string | null } | undefined;
    return row?.issue_id ?? null;
  }
  latestExecutionSession(organizationId: string, issueId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT session_id FROM linear_work_sessions WHERE organization_id=? AND issue_id=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(organizationId, issueId) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  }
  claimExecutionReply(id: string, fingerprint: string): "new" | "delivered" | "uncertain" {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO linear_execution_replies(id,fingerprint,client_id) VALUES (?,?,1)",
      )
      .run(id, fingerprint);
    const row = this.executionReply(id)!;
    if (row.fingerprint !== fingerprint) throw new Error("Linear reply identity conflict");
    return result.changes ? "new" : row.delivered ? "delivered" : "uncertain";
  }
  executionReply(
    id: string,
  ): { fingerprint: string; delivered: boolean; clientId: boolean } | null {
    const row = this.db
      .prepare("SELECT fingerprint,delivered,client_id FROM linear_execution_replies WHERE id=?")
      .get(id) as { fingerprint: string; delivered: number; client_id: number } | undefined;
    return row
      ? {
          fingerprint: row.fingerprint,
          delivered: !!row.delivered,
          clientId: !!row.client_id,
        }
      : null;
  }
  /** Forgets the claim of a reply that certainly was not written, so it can be sent again. */
  releaseExecutionReply(id: string) {
    this.db.prepare("DELETE FROM linear_execution_replies WHERE id=? AND delivered=0").run(id);
  }
  completeExecutionReply(id: string) {
    this.db.prepare("UPDATE linear_execution_replies SET delivered=1 WHERE id=?").run(id);
  }

  getLinearOrganization(sessionId: string): string | null {
    const row = this.db
      .prepare("SELECT organization_id FROM linear_work_sessions WHERE session_id=?")
      .get(sessionId) as { organization_id: string } | undefined;
    return row?.organization_id ?? null;
  }
}
