import Database from "better-sqlite3";
import type { TaskEvent } from "@overlord/core";
import { parseLinearMapping, type LinearProjectMapping } from "./config.js";

/** Linear-owned inbox, credentials and delivery ledger in shared SQLite file. */
export class LinearStore {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS credentials (
        organization_id TEXT PRIMARY KEY,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        expires_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS webhook_inbox (
        delivery_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS linear_deliveries (
        event_id INTEGER PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS linear_sessions (
        session_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS linear_stops (
        session_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS linear_issue_routes (
        organization_id TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        PRIMARY KEY (organization_id, issue_id)
      );
      CREATE TABLE IF NOT EXISTS linear_pending_routes (
        session_id TEXT PRIMARY KEY,
        issue_id TEXT,
        prompt TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'project'
      );
      CREATE TABLE IF NOT EXISTS linear_project_bindings (
        project_id TEXT PRIMARY KEY,
        team_id TEXT UNIQUE,
        linear_project_id TEXT UNIQUE,
        CHECK ((team_id IS NOT NULL) != (linear_project_id IS NOT NULL))
      );
      CREATE TABLE IF NOT EXISTS linear_comment_mentions (
        comment_id TEXT PRIMARY KEY,
        reply TEXT NOT NULL,
        reply_id TEXT NOT NULL,
        issue_id TEXT,
        issue_title TEXT,
        issue_description TEXT,
        session_started INTEGER NOT NULL DEFAULT 0
      );
    `);
    const columns = this.db.pragma("table_info(linear_pending_routes)") as { name: string }[];
    if (!columns.some((column) => column.name === "kind"))
      this.db.exec(
        "ALTER TABLE linear_pending_routes ADD COLUMN kind TEXT NOT NULL DEFAULT 'project'",
      );
  }

  close(): void {
    this.db.close();
  }

  listMappings(): LinearProjectMapping[] {
    const rows = this.db
      .prepare(
        "SELECT project_id,team_id,linear_project_id FROM linear_project_bindings ORDER BY project_id",
      )
      .all() as { project_id: string; team_id: string | null; linear_project_id: string | null }[];
    return rows.map((row) =>
      parseLinearMapping({
        projectId: row.project_id,
        ...(row.team_id ? { teamId: row.team_id } : {}),
        ...(row.linear_project_id ? { linearProjectId: row.linear_project_id } : {}),
      }),
    );
  }

  saveMapping(value: unknown): LinearProjectMapping {
    const mapping = parseLinearMapping(value);
    this.db
      .prepare(
        "INSERT INTO linear_project_bindings (project_id,team_id,linear_project_id) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET team_id=excluded.team_id,linear_project_id=excluded.linear_project_id",
      )
      .run(mapping.projectId, mapping.teamId ?? null, mapping.linearProjectId ?? null);
    return mapping;
  }

  deleteMapping(projectId: string): void {
    this.db.prepare("DELETE FROM linear_project_bindings WHERE project_id=?").run(projectId);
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

  receiveWebhook(deliveryId: string, payload: string): boolean {
    const info = this.db
      .prepare(
        "INSERT OR IGNORE INTO webhook_inbox (delivery_id,payload,created_at) VALUES (?,?,?)",
      )
      .run(deliveryId, payload, new Date().toISOString());
    return info.changes === 1;
  }

  pendingWebhooks(): { deliveryId: string; payload: string }[] {
    return (
      this.db
        .prepare(
          "SELECT delivery_id,payload FROM webhook_inbox WHERE status='pending' AND next_attempt_at<=? ORDER BY created_at,rowid LIMIT 20",
        )
        .all(Date.now()) as { delivery_id: string; payload: string }[]
    ).map((row) => ({ deliveryId: row.delivery_id, payload: row.payload }));
  }

  markWebhookDone(deliveryId: string): void {
    this.db.prepare("UPDATE webhook_inbox SET status='done' WHERE delivery_id=?").run(deliveryId);
  }

  deferWebhook(deliveryId: string): void {
    const row = this.db
      .prepare("SELECT attempts FROM webhook_inbox WHERE delivery_id=?")
      .get(deliveryId) as { attempts: number };
    const attempts = row.attempts + 1;
    this.db
      .prepare("UPDATE webhook_inbox SET attempts=?,next_attempt_at=? WHERE delivery_id=?")
      .run(
        attempts,
        Date.now() + Math.min(60_000 * 2 ** Math.min(attempts - 1, 6), 3_600_000),
        deliveryId,
      );
  }

  pendingLinearEvents(): TaskEvent[] {
    const rows = this.db
      .prepare(
        `
      SELECT e.* FROM events e
      JOIN tasks t ON t.id=e.task_id
      LEFT JOIN linear_deliveries d ON d.event_id=e.id
      WHERE t.source_type='linear'
        AND e.type IN (
          'run.started','run.progress','run.warning','run.completed','run.failed','agent.event',
          'workspace.cleaning','workspace.archived','runtime.ready','runtime.failed',
          'runtime.stopped','runtime.unverified','runtime.stop_failed','runtime.cleanup_failed',
          'artifact.pr'
        )
        AND (d.status IS NULL OR (d.status='pending' AND d.next_attempt_at<=?))
      ORDER BY e.id LIMIT 20
    `,
      )
      .all(Date.now()) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      taskId: String(row.task_id),
      runId: row.run_id as string | null,
      type: String(row.type),
      body: String(row.body),
      createdAt: String(row.created_at),
    }));
  }

  markLinearDelivered(eventId: number): void {
    this.db
      .prepare(
        "INSERT INTO linear_deliveries (event_id,status) VALUES (?,'done') ON CONFLICT(event_id) DO UPDATE SET status='done'",
      )
      .run(eventId);
  }

  deferLinearEvent(eventId: number): void {
    const row = this.db
      .prepare("SELECT attempts FROM linear_deliveries WHERE event_id=?")
      .get(eventId) as { attempts: number } | undefined;
    const attempts = (row?.attempts ?? 0) + 1;
    this.db
      .prepare(
        "INSERT INTO linear_deliveries (event_id,attempts,next_attempt_at) VALUES (?,?,?) ON CONFLICT(event_id) DO UPDATE SET attempts=excluded.attempts,next_attempt_at=excluded.next_attempt_at",
      )
      .run(
        eventId,
        attempts,
        Date.now() + Math.min(60_000 * 2 ** Math.min(attempts - 1, 6), 3_600_000),
      );
  }

  bindLinearSession(sessionId: string, organizationId: string): void {
    this.db
      .prepare(
        "INSERT INTO linear_sessions VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET organization_id=excluded.organization_id",
      )
      .run(sessionId, organizationId);
  }

  getLinearOrganization(sessionId: string): string | null {
    const row = this.db
      .prepare("SELECT organization_id FROM linear_sessions WHERE session_id=?")
      .get(sessionId) as { organization_id: string } | undefined;
    return row?.organization_id ?? null;
  }

  stopLinearSession(sessionId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO linear_stops (session_id) VALUES (?)").run(sessionId);
  }

  resumeLinearSession(sessionId: string): void {
    this.db.prepare("DELETE FROM linear_stops WHERE session_id=?").run(sessionId);
  }

  isLinearSessionStopped(sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM linear_stops WHERE session_id=?").get(sessionId));
  }

  getIssueRoute(organizationId: string, issueId: string): string | null {
    const row = this.db
      .prepare("SELECT project_id FROM linear_issue_routes WHERE organization_id=? AND issue_id=?")
      .get(organizationId, issueId) as { project_id: string } | undefined;
    return row?.project_id ?? null;
  }

  saveIssueRoute(organizationId: string, issueId: string, projectId: string): void {
    this.db
      .prepare(
        "INSERT INTO linear_issue_routes VALUES (?,?,?) ON CONFLICT(organization_id,issue_id) DO UPDATE SET project_id=excluded.project_id",
      )
      .run(organizationId, issueId, projectId);
  }

  getPendingRoute(
    sessionId: string,
  ): { issueId: string | null; prompt: string; kind: "project" | "repository" } | null {
    const row = this.db
      .prepare("SELECT issue_id,prompt,kind FROM linear_pending_routes WHERE session_id=?")
      .get(sessionId) as
      { issue_id: string | null; prompt: string; kind: "project" | "repository" } | undefined;
    return row ? { issueId: row.issue_id, prompt: row.prompt, kind: row.kind } : null;
  }

  savePendingRoute(
    sessionId: string,
    issueId: string | null,
    prompt: string,
    kind: "project" | "repository" = "project",
  ): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO linear_pending_routes (session_id,issue_id,prompt,kind) VALUES (?,?,?,?)",
      )
      .run(sessionId, issueId, prompt, kind);
  }

  deletePendingRoute(sessionId: string): void {
    this.db.prepare("DELETE FROM linear_pending_routes WHERE session_id=?").run(sessionId);
  }

  getCommentMention(commentId: string): {
    reply: string;
    replyId: string;
    issueId: string | null;
    issueTitle: string | null;
    issueDescription: string | null;
    sessionStarted: boolean;
  } | null {
    const row = this.db
      .prepare("SELECT * FROM linear_comment_mentions WHERE comment_id=?")
      .get(commentId) as Record<string, unknown> | undefined;
    return row
      ? {
          reply: String(row.reply),
          replyId: String(row.reply_id),
          issueId: row.issue_id as string | null,
          issueTitle: row.issue_title as string | null,
          issueDescription: row.issue_description as string | null,
          sessionStarted: Boolean(row.session_started),
        }
      : null;
  }

  hasEnvironmentRequestIssue(issueId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM linear_comment_mentions WHERE issue_id=? LIMIT 1")
        .get(issueId),
    );
  }

  saveCommentMention(
    commentId: string,
    reply: string,
    replyId: string,
    issueId: string | null,
    issueTitle: string | null,
    issueDescription: string | null,
  ): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO linear_comment_mentions (comment_id,reply,reply_id,issue_id,issue_title,issue_description) VALUES (?,?,?,?,?,?)",
      )
      .run(commentId, reply, replyId, issueId, issueTitle, issueDescription);
  }

  markCommentSessionStarted(commentId: string): void {
    this.db
      .prepare("UPDATE linear_comment_mentions SET session_started=1 WHERE comment_id=?")
      .run(commentId);
  }
}
