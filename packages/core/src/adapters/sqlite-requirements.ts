import Database from "better-sqlite3";
import {
  proposeRequirements,
  updateRequirement,
  type Requirement,
  type RequirementDraft,
  type RequirementUpdate,
  type RequirementActor,
} from "../domain/requirements.js";

/** Durable requirements per Work. Every change is one immediate transaction. */
export class SqliteRequirementRepository {
  private readonly db: Database.Database;

  constructor(
    path: string,
    private readonly newId: () => string,
  ) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_requirements (
        work_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY (work_id, id)
      );
    `);
  }

  list(workId: string): Requirement[] {
    const rows = this.db
      .prepare("SELECT record FROM orchestration_requirements WHERE work_id=? ORDER BY position")
      .all(workId) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as Requirement);
  }

  /** Replaces the open proposal; done and waived requirements are kept. */
  propose(workId: string, drafts: readonly RequirementDraft[], now: string): Requirement[] {
    return this.db
      .transaction(() => {
        const next = proposeRequirements(this.list(workId), workId, drafts, now, this.newId);
        this.write(workId, next);
        return next;
      })
      .immediate();
  }

  update(
    workId: string,
    id: string,
    update: RequirementUpdate,
    actor: RequirementActor,
    now: string,
  ): Requirement[] {
    return this.db
      .transaction(() => {
        const next = updateRequirement(this.list(workId), id, update, actor, now);
        this.write(workId, next);
        return next;
      })
      .immediate();
  }

  private write(workId: string, requirements: readonly Requirement[]): void {
    this.db.prepare("DELETE FROM orchestration_requirements WHERE work_id=?").run(workId);
    const insert = this.db.prepare(
      "INSERT INTO orchestration_requirements(work_id,id,position,record) VALUES (?,?,?,?)",
    );
    requirements.forEach((requirement, index) =>
      insert.run(workId, requirement.id, index, JSON.stringify(requirement)),
    );
  }

  close(): void {
    this.db.close();
  }
}
