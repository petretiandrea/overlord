import Database from "better-sqlite3";
import { validateProfile, type IntakeRule, type Profile } from "../domain/profiles.js";

/**
 * Durable Profiles and Intake rules (ADR 0017). Both are versioned like other admin configuration: every
 * save creates a new version and older versions stay readable, because a Work records the Profile id and
 * version it started with and reads autonomy and budget from the version in force.
 */
export class SqliteProfileRepository {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_profiles (
        id TEXT NOT NULL, version INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (id, version)
      );
      CREATE TABLE IF NOT EXISTS orchestration_intake_rules (
        id TEXT NOT NULL, version INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (id, version)
      );
    `);
  }

  /** Saves the Profile as the next version of its id and returns it. */
  saveProfile(input: unknown): Profile {
    const parsed = validateProfile(input);
    return this.db
      .transaction(() => {
        const profile = {
          ...parsed,
          version: this.nextVersion("orchestration_profiles", parsed.id),
        };
        this.db
          .prepare("INSERT INTO orchestration_profiles(id,version,record) VALUES (?,?,?)")
          .run(profile.id, profile.version, JSON.stringify(profile));
        return profile;
      })
      .immediate();
  }

  /** The latest version of every Profile, or one specific version. */
  getProfile(id: string, version?: number): Profile | undefined {
    const row = (
      version === undefined
        ? this.db
            .prepare(
              "SELECT record FROM orchestration_profiles WHERE id=? ORDER BY version DESC LIMIT 1",
            )
            .get(id)
        : this.db
            .prepare("SELECT record FROM orchestration_profiles WHERE id=? AND version=?")
            .get(id, version)
    ) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as Profile) : undefined;
  }

  listProfiles(): Profile[] {
    return this.latest<Profile>("orchestration_profiles");
  }

  saveRule(rule: Omit<IntakeRule, "version">): IntakeRule {
    if (!rule.id?.trim() || !rule.integrationId?.trim() || !rule.profileId?.trim())
      throw new Error("An intake rule needs id, integrationId and profileId");
    return this.db
      .transaction(() => {
        if (!this.getProfile(rule.profileId))
          throw new Error("Intake rule references a missing Profile");
        const saved: IntakeRule = {
          ...rule,
          version: this.nextVersion("orchestration_intake_rules", rule.id),
        };
        this.db
          .prepare("INSERT INTO orchestration_intake_rules(id,version,record) VALUES (?,?,?)")
          .run(saved.id, saved.version, JSON.stringify(saved));
        return saved;
      })
      .immediate();
  }

  listRules(): IntakeRule[] {
    return this.latest<IntakeRule>("orchestration_intake_rules");
  }

  private nextVersion(table: string, id: string): number {
    const row = this.db.prepare(`SELECT MAX(version) AS v FROM ${table} WHERE id=?`).get(id) as {
      v: number | null;
    };
    return (row.v ?? 0) + 1;
  }

  private latest<T>(table: string): T[] {
    const rows = this.db
      .prepare(
        `SELECT record FROM ${table} t WHERE version=(SELECT MAX(version) FROM ${table} WHERE id=t.id) ORDER BY id`,
      )
      .all() as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as T);
  }

  close(): void {
    this.db.close();
  }
}
