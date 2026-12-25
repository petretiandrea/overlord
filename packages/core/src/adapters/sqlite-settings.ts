import Database from "better-sqlite3";
import { isDeepStrictEqual } from "node:util";
import { EnvironmentError } from "../domain/environment-policy.js";

export interface SettingsAuditEntry {
  id: number;
  section: string;
  /** Version of the section after this change. */
  version: number;
  /** Revision of the whole settings after this change. */
  revision: number;
  before: unknown;
  after: unknown;
  at: string;
}

/**
 * The controller's settings, one versioned row per section (ADR 0023). A change goes in one
 * transaction that checks the revision the writer read, so two writers never overwrite each other,
 * and leaves a line in the audit log with what the section held before and after.
 */
export class SqliteSettingsRepository {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings_sections (
        section TEXT PRIMARY KEY, version INTEGER NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, section TEXT NOT NULL, version INTEGER NOT NULL,
        revision INTEGER NOT NULL, before TEXT, after TEXT NOT NULL, at TEXT NOT NULL
      );
    `);
  }

  isEmpty(): boolean {
    return (
      (
        this.db.prepare("SELECT count(*) AS count FROM settings_sections").get() as {
          count: number;
        }
      ).count === 0
    );
  }

  revision(): number {
    const row = this.db.prepare("SELECT value FROM settings_meta WHERE key='revision'").get() as
      { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }

  sections(): Record<string, unknown> {
    const rows = this.db.prepare("SELECT section, value FROM settings_sections").all() as {
      section: string;
      value: string;
    }[];
    return Object.fromEntries(rows.map((row) => [row.section, JSON.parse(row.value)]));
  }

  /** Writes every section and the revision once, on the first start. Does nothing when there is data. */
  seed(sections: Record<string, unknown>, revision: number, now = new Date().toISOString()) {
    return this.db
      .transaction(() => {
        if (!this.isEmpty()) return false;
        const insert = this.db.prepare(
          "INSERT INTO settings_sections (section, version, value, updated_at) VALUES (?, 1, ?, ?)",
        );
        for (const [section, value] of Object.entries(sections))
          insert.run(section, JSON.stringify(value), now);
        this.setRevision(revision);
        return true;
      })
      .immediate();
  }

  /**
   * Saves the sections that changed and returns the new revision. With `expectedRevision` a writer
   * that read an older revision is refused; sections whose value did not change are left alone.
   */
  apply(
    changes: Record<string, unknown>,
    options: { expectedRevision?: number; now?: string } = {},
  ): number {
    const now = options.now ?? new Date().toISOString();
    return this.db
      .transaction(() => {
        const revision = this.revision();
        if (options.expectedRevision !== undefined && options.expectedRevision !== revision)
          throw new EnvironmentError(
            "conflict",
            "Configuration revision changed; reload before saving",
          );
        const current = this.sections();
        const changed = Object.entries(changes).filter(
          ([section, value]) => !isDeepStrictEqual(current[section], value),
        );
        if (!changed.length) return revision;
        const next = revision + 1;
        const versions = new Map(
          (
            this.db.prepare("SELECT section, version FROM settings_sections").all() as {
              section: string;
              version: number;
            }[]
          ).map((row) => [row.section, row.version]),
        );
        const write = this.db.prepare(
          `INSERT INTO settings_sections (section, version, value, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(section) DO UPDATE SET version=excluded.version, value=excluded.value,
             updated_at=excluded.updated_at`,
        );
        const audit = this.db.prepare(
          "INSERT INTO settings_audit (section, version, revision, before, after, at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const [section, value] of changed) {
          const version = (versions.get(section) ?? 0) + 1;
          write.run(section, version, JSON.stringify(value), now);
          audit.run(
            section,
            version,
            next,
            section in current ? JSON.stringify(current[section]) : null,
            JSON.stringify(value),
            now,
          );
        }
        this.setRevision(next);
        return next;
      })
      .immediate();
  }

  /** The latest changes first. */
  audit(limit = 50): SettingsAuditEntry[] {
    const rows = this.db
      .prepare(
        "SELECT id, section, version, revision, before, after, at FROM settings_audit ORDER BY id DESC LIMIT ?",
      )
      .all(Math.max(1, Math.min(500, Math.trunc(limit)))) as {
      id: number;
      section: string;
      version: number;
      revision: number;
      before: string | null;
      after: string;
      at: string;
    }[];
    return rows.map((row) => ({
      ...row,
      before: row.before === null ? undefined : JSON.parse(row.before),
      after: JSON.parse(row.after),
    }));
  }

  close() {
    this.db.close();
  }

  private setRevision(revision: number) {
    this.db
      .prepare(
        "INSERT INTO settings_meta (key, value) VALUES ('revision', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(String(revision));
  }
}
