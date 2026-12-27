import { EnvironmentError } from "../domain/environment-policy.js";
import type { ExecutionSession } from "../domain/execution-policy.js";
import type { Session } from "../domain/orchestration.js";
import type { SessionRepository } from "../application/persistence.js";
import type { SqliteDatabase } from "./sqlite-database.js";

export class SqliteSessionRepository implements SessionRepository {
  constructor(private readonly database: SqliteDatabase) {}

  insertSession(session: Session): void {
    this.database.connection
      .prepare("INSERT INTO orchestration_sessions VALUES (?,?,?)")
      .run(session.id, session.workId, JSON.stringify(session));
  }
  getSession(workId: string): Session | null {
    const row = this.database.connection
      .prepare("SELECT record FROM orchestration_sessions WHERE work_id=?")
      .get(workId) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as Session) : null;
  }
  getExecutionSession(workId: string): ExecutionSession {
    const session = this.getSession(workId);
    if (!session) throw new EnvironmentError("not_found", "Work session not found");
    return {
      consumedThrough: 0,
      handleEnvironmentId: null,
      instructionsSnapshot: null,
      ...session,
    } as ExecutionSession;
  }
  /**
   * The session of a Task. Without a Task id it is the Work's own session. A Task gets its own session on
   * first use: same runtime, no resume handle, nothing consumed, and its own instructions snapshot.
   */
  getTaskSession(workId: string, taskId?: string): ExecutionSession {
    if (!taskId) return this.getExecutionSession(workId);
    const row = this.database.connection
      .prepare("SELECT record FROM orchestration_task_sessions WHERE work_id=? AND task_id=?")
      .get(workId, taskId) as { record: string } | undefined;
    if (row) return JSON.parse(row.record) as ExecutionSession;
    const work = this.getExecutionSession(workId);
    const session: ExecutionSession = {
      id: `${workId}:${taskId}`,
      workId,
      runtime: work.runtime,
      handle: null,
      status: "idle",
      consumedThrough: 0,
      handleEnvironmentId: null,
      instructionsSnapshot: null,
    };
    this.database.connection
      .prepare(
        "INSERT INTO orchestration_task_sessions(work_id,task_id,id,record) VALUES (?,?,?,?)",
      )
      .run(workId, taskId, session.id, JSON.stringify(session));
    return session;
  }
  saveTaskSession(session: ExecutionSession, taskId?: string): void {
    if (!taskId) return this.saveExecutionSession(session);
    const result = this.database.connection
      .prepare(
        "UPDATE orchestration_task_sessions SET record=? WHERE work_id=? AND task_id=? AND id=?",
      )
      .run(JSON.stringify(session), session.workId, taskId, session.id);
    if (!result.changes) throw new EnvironmentError("not_found", "Task session not found");
  }
  saveExecutionSession(session: ExecutionSession): void {
    const result = this.database.connection
      .prepare("UPDATE orchestration_sessions SET record=? WHERE work_id=? AND id=?")
      .run(JSON.stringify(session), session.workId, session.id);
    if (!result.changes) throw new EnvironmentError("not_found", "Work session not found");
  }
}
