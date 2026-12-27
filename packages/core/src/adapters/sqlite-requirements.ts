import type { SqliteDatabase } from "./sqlite-database.js";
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
  constructor(
    private readonly database: SqliteDatabase,
    private readonly newId: () => string,
  ) {}

  list(workId: string): Requirement[] {
    const rows = this.database.connection
      .prepare("SELECT record FROM orchestration_requirements WHERE work_id=? ORDER BY position")
      .all(workId) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as Requirement);
  }

  /** Replaces the open proposal; done and waived requirements are kept. */
  propose(workId: string, drafts: readonly RequirementDraft[], now: string): Requirement[] {
    return this.database.connection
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
    return this.database.connection
      .transaction(() => {
        const next = updateRequirement(this.list(workId), id, update, actor, now);
        this.write(workId, next);
        return next;
      })
      .immediate();
  }

  private write(workId: string, requirements: readonly Requirement[]): void {
    this.database.connection
      .prepare("DELETE FROM orchestration_requirements WHERE work_id=?")
      .run(workId);
    const insert = this.database.connection.prepare(
      "INSERT INTO orchestration_requirements(work_id,id,position,record) VALUES (?,?,?,?)",
    );
    requirements.forEach((requirement, index) =>
      insert.run(workId, requirement.id, index, JSON.stringify(requirement)),
    );
  }
}
