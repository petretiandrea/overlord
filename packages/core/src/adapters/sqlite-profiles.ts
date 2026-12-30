import type { SqliteDatabase } from "./sqlite-database.js";
import {
  ProfileError,
  validateProfile,
  type IntakeRule,
  type Profile,
} from "../domain/profiles.js";

/**
 * Durable Profiles and Intake rules (ADR 0017). Both are versioned like other admin configuration: every
 * save creates a new version and older versions stay readable, because a Work records the Profile id and
 * version it started with and reads autonomy and budget from the version in force.
 */
export class SqliteProfileRepository {
  constructor(private readonly database: SqliteDatabase) {}

  /** Saves the Profile as the next version of its id and returns it. */
  saveProfile(input: unknown): Profile {
    const parsed = validateProfile(input);
    return this.database.connection
      .transaction(() => {
        const profile = {
          ...parsed,
          version: this.nextVersion("orchestration_profiles", parsed.id),
        };
        this.database.connection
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
        ? this.database.connection
            .prepare(
              "SELECT record FROM orchestration_profiles WHERE id=? ORDER BY version DESC LIMIT 1",
            )
            .get(id)
        : this.database.connection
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
      throw new ProfileError("An intake rule needs id, integrationId and profileId");
    return this.database.connection
      .transaction(() => {
        if (!this.getProfile(rule.profileId))
          throw new ProfileError("Intake rule references a missing Profile");
        const saved: IntakeRule = {
          ...rule,
          version: this.nextVersion("orchestration_intake_rules", rule.id),
        };
        this.database.connection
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
    const row = this.database.connection
      .prepare(`SELECT MAX(version) AS v FROM ${table} WHERE id=?`)
      .get(id) as {
      v: number | null;
    };
    return (row.v ?? 0) + 1;
  }

  private latest<T>(table: string): T[] {
    const rows = this.database.connection
      .prepare(
        `SELECT record FROM ${table} t WHERE version=(SELECT MAX(version) FROM ${table} WHERE id=t.id) ORDER BY id`,
      )
      .all() as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as T);
  }
}
