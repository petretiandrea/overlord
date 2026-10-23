import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { Project, Recipe, Task, TaskStatus } from "./types.js";
import { parseProject } from "./config.js";

export interface Run {
  id: string;
  taskId: string;
  prompt: string;
  status: TaskStatus;
  result: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskEvent {
  id: number;
  taskId: string;
  runId: string | null;
  type: string;
  body: string;
  createdAt: string;
}

export interface RuntimeRecord {
  taskId: string;
  provider: string;
  resourceId: string | null;
  status:
    | "starting"
    | "ready"
    | "unverified"
    | "failed"
    | "stop_requested"
    | "stopping"
    | "stopped"
    | "cleanup_failed";
  error: string | null;
  updatedAt: string;
}

export class Store {
  private db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        configuration TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT,
        workspace TEXT,
        recipe_snapshot TEXT,
        thread_id TEXT,
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_type, source_id)
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_pending ON runs(status, created_at);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);
      CREATE TABLE IF NOT EXISTS runtimes (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id),
        provider TEXT NOT NULL,
        resource_id TEXT,
        status TEXT NOT NULL,
        error TEXT,
        updated_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  listProjects(): Project[] {
    const rows = this.db.prepare("SELECT configuration FROM projects ORDER BY id").all() as {
      configuration: string;
    }[];
    return rows.map((row) => parseProject(JSON.parse(row.configuration)));
  }

  saveProject(value: unknown): Project {
    const project = parseProject(value);
    const existing = this.db
      .prepare("SELECT configuration FROM projects WHERE id=?")
      .get(project.id) as { configuration: string } | undefined;
    if (existing) {
      const previous = parseProject(JSON.parse(existing.configuration));
      const hasTasks = this.db
        .prepare("SELECT 1 FROM tasks WHERE project_id=? LIMIT 1")
        .get(project.id);
      if (
        hasTasks &&
        (previous.repository !== project.repository || previous.recipePath !== project.recipePath)
      )
        throw new Error("Repository and recipe cannot change after tasks exist");
    }
    this.db
      .prepare(
        "INSERT INTO projects (id,configuration) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET configuration=excluded.configuration",
      )
      .run(project.id, JSON.stringify(project));
    return project;
  }

  createTask(
    projectId: string,
    prompt: string,
    sourceType: string,
    sourceId: string | null,
    idempotencyKey: string,
  ): Task {
    return this.db.transaction(() => {
      const prior = this.db
        .prepare("SELECT task_id FROM runs WHERE idempotency_key=?")
        .get(idempotencyKey) as { task_id: string } | undefined;
      if (prior) {
        const existing = this.getTask(prior.task_id)!;
        if (
          existing.projectId !== projectId ||
          existing.prompt !== prompt ||
          existing.sourceType !== sourceType ||
          existing.sourceId !== sourceId
        ) {
          throw new Error("Idempotency key belongs to another task");
        }

        return existing;
      }

      if (sourceId) {
        const existing = this.db
          .prepare("SELECT id FROM tasks WHERE source_type=? AND source_id=?")
          .get(sourceType, sourceId) as { id: string } | undefined;
        if (existing) return this.getTask(existing.id)!;
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO tasks (id,project_id,prompt,status,source_type,source_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(id, projectId, prompt, "queued", sourceType, sourceId, now, now);
      this.insertRun(id, prompt, idempotencyKey, now);
      this.addEvent(id, null, "task.queued", "");

      return this.getTask(id)!;
    })();
  }

  addInstruction(taskId: string, prompt: string, idempotencyKey: string): Run {
    return this.db.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) throw new Error("Task not found");
      if (task.status === "cancelled") throw new Error("Task cancelled");
      if (this.getRuntime(taskId)?.status === "stopping")
        throw new Error("Workspace cleanup in progress; retry after cleanup");

      const existing = this.db
        .prepare("SELECT * FROM runs WHERE idempotency_key=?")
        .get(idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) {
        if (existing.task_id !== taskId) throw new Error("Idempotency key belongs to another task");
        return runFromRow(existing);
      }

      const run = this.insertRun(taskId, prompt, idempotencyKey, new Date().toISOString());
      if (task.status !== "running")
        this.db
          .prepare("UPDATE tasks SET status='queued',updated_at=? WHERE id=?")
          .run(new Date().toISOString(), taskId);

      this.addEvent(taskId, run.id, "run.queued", "");

      return run;
    })();
  }

  private insertRun(taskId: string, prompt: string, key: string, now: string): Run {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO runs (id,task_id,prompt,status,idempotency_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run(id, taskId, prompt, "queued", key, now, now);

    return this.getRun(id)!;
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    return row ? taskFromRow(row) : null;
  }

  listTasks(limit = 100): Task[] {
    return (
      this.db
        .prepare("SELECT * FROM tasks ORDER BY updated_at DESC,id DESC LIMIT ?")
        .all(limit) as Record<string, unknown>[]
    ).map(taskFromRow);
  }

  getTaskBySource(sourceType: string, sourceId: string): Task | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE source_type=? AND source_id=?")
      .get(sourceType, sourceId) as Record<string, unknown> | undefined;
    return row ? taskFromRow(row) : null;
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    return row ? runFromRow(row) : null;
  }

  getRuns(taskId: string): Run[] {
    return (
      this.db
        .prepare("SELECT * FROM runs WHERE task_id=? ORDER BY created_at,id")
        .all(taskId) as Record<string, unknown>[]
    ).map(runFromRow);
  }

  getEvents(taskId: string, after = 0): TaskEvent[] {
    return (
      this.db
        .prepare("SELECT * FROM events WHERE task_id=? AND id>? ORDER BY id")
        .all(taskId, after) as Record<string, unknown>[]
    ).map(eventFromRow);
  }

  addEvent(taskId: string, runId: string | null, type: string, body: string): TaskEvent {
    const now = new Date().toISOString();
    const info = this.db
      .prepare("INSERT INTO events (task_id,run_id,type,body,created_at) VALUES (?,?,?,?,?)")
      .run(taskId, runId, type, body, now);

    return { id: Number(info.lastInsertRowid), taskId, runId, type, body, createdAt: now };
  }

  getRuntime(taskId: string): RuntimeRecord | null {
    const row = this.db.prepare("SELECT * FROM runtimes WHERE task_id=?").get(taskId) as
      Record<string, unknown> | undefined;
    return row
      ? {
          taskId: String(row.task_id),
          provider: String(row.provider),
          resourceId: row.resource_id as string | null,
          status: row.status as RuntimeRecord["status"],
          error: row.error as string | null,
          updatedAt: String(row.updated_at),
        }
      : null;
  }

  runtimesToReconcile(terminalOnly = false): {
    workspace: string;
    taskStatus: TaskStatus;
    runtime: RuntimeRecord;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT t.workspace, t.status AS task_status, r.task_id
         FROM runtimes r JOIN tasks t ON t.id=r.task_id
         WHERE t.workspace IS NOT NULL
           AND r.status IN ('ready','starting','unverified','stop_requested','stopping')
           ${terminalOnly ? "AND t.status IN ('completed','failed','cancelled')" : ""}`,
      )
      .all() as { workspace: string; task_status: TaskStatus; task_id: string }[];
    return rows.map((row) => ({
      workspace: row.workspace,
      taskStatus: row.task_status,
      runtime: this.getRuntime(row.task_id)!,
    }));
  }

  setRuntime(
    taskId: string,
    provider: string,
    status: RuntimeRecord["status"],
    resourceId: string | null = null,
    error: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO runtimes (task_id,provider,resource_id,status,error,updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET
           provider=excluded.provider,
           resource_id=excluded.resource_id,
           status=excluded.status,
           error=excluded.error,
           updated_at=excluded.updated_at`,
      )
      .run(taskId, provider, resourceId, status, error, new Date().toISOString());
  }

  claimRun(projectLimits: Map<string, number>): Run | null {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          "SELECT r.*, t.project_id, t.status AS task_status FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.status='queued' ORDER BY r.created_at,r.id",
        )
        .all() as Record<string, unknown>[];

      for (const row of rows) {
        if (row.task_status === "cancelled") continue;
        const active = this.db
          .prepare(
            "SELECT count(*) AS count FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.status='running' AND t.project_id=?",
          )
          .get(row.project_id) as { count: number };
        if (active.count >= (projectLimits.get(String(row.project_id)) ?? 0)) continue;
        const taskActive = this.db
          .prepare("SELECT count(*) AS count FROM runs WHERE task_id=? AND status='running'")
          .get(row.task_id) as { count: number };
        if (taskActive.count) continue;

        const now = new Date().toISOString();
        this.db
          .prepare("UPDATE runs SET status='running',updated_at=? WHERE id=?")
          .run(now, row.id);
        this.db
          .prepare("UPDATE tasks SET status='running',error=NULL,updated_at=? WHERE id=?")
          .run(now, row.task_id);
        this.addEvent(String(row.task_id), String(row.id), "run.started", "");

        return this.getRun(String(row.id));
      }

      return null;
    })();
  }

  setWorkspace(taskId: string, workspace: string | null): void {
    this.db
      .prepare("UPDATE tasks SET workspace=?,updated_at=? WHERE id=?")
      .run(workspace, new Date().toISOString(), taskId);
  }

  getRecipe(taskId: string): Recipe | null {
    const row = this.db.prepare("SELECT recipe_snapshot FROM tasks WHERE id=?").get(taskId) as
      { recipe_snapshot: string | null } | undefined;
    return row?.recipe_snapshot ? (JSON.parse(row.recipe_snapshot) as Recipe) : null;
  }

  setRecipe(taskId: string, recipe: Recipe): void {
    this.db
      .prepare("UPDATE tasks SET recipe_snapshot=? WHERE id=? AND recipe_snapshot IS NULL")
      .run(JSON.stringify(recipe), taskId);
  }

  terminalTasksWithWorkspace(): Task[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM tasks WHERE workspace IS NOT NULL AND status IN ('completed','failed','cancelled')",
        )
        .all() as Record<string, unknown>[]
    ).map(taskFromRow);
  }

  claimWorkspaceCleanup(task: Task, provider: string): boolean {
    return this.db.transaction(() => {
      const info = this.db
        .prepare(
          "UPDATE tasks SET updated_at=? WHERE id=? AND workspace=? AND updated_at=? AND status IN ('completed','failed','cancelled')",
        )
        .run(new Date().toISOString(), task.id, task.workspace, task.updatedAt);
      if (info.changes !== 1) return false;
      this.setRuntime(task.id, provider, "stopping", this.getRuntime(task.id)?.resourceId ?? null);
      return true;
    })();
  }

  finishWorkspaceCleanup(taskId: string, workspace: string, provider: string): void {
    this.db.transaction(() => {
      const info = this.db
        .prepare("UPDATE tasks SET workspace=NULL,updated_at=? WHERE id=? AND workspace=?")
        .run(new Date().toISOString(), taskId, workspace);
      if (info.changes !== 1) throw new Error("Workspace changed during cleanup");
      this.setRuntime(taskId, provider, "stopped");
    })();
  }

  setThreadId(taskId: string, threadId: string): void {
    this.db
      .prepare("UPDATE tasks SET thread_id=?,updated_at=? WHERE id=?")
      .run(threadId, new Date().toISOString(), taskId);
  }

  finishRun(
    runId: string,
    status: "completed" | "failed" | "cancelled",
    result: string | null,
    error: string | null,
  ): void {
    this.db.transaction(() => {
      const run = this.getRun(runId);
      if (!run) throw new Error("Run not found");
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE runs SET status=?,result=?,error=?,updated_at=? WHERE id=?")
        .run(status, result, error, now, runId);
      const queued = this.db
        .prepare("SELECT count(*) AS count FROM runs WHERE task_id=? AND status='queued'")
        .get(run.taskId) as { count: number };
      const task = this.getTask(run.taskId)!;
      const taskStatus =
        task.status === "cancelled" ? "cancelled" : queued.count ? "queued" : status;
      this.db
        .prepare("UPDATE tasks SET status=?,result=?,error=?,updated_at=? WHERE id=?")
        .run(taskStatus, result, error, now, run.taskId);
      this.addEvent(run.taskId, runId, `run.${status}`, error ?? result ?? "");
    })();
  }

  cancelTask(taskId: string): void {
    this.db.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) throw new Error("Task not found");
      if (task.status === "completed" || task.status === "failed" || task.status === "cancelled")
        return;
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE id=?")
        .run(now, taskId);
      this.db
        .prepare(
          "UPDATE runs SET status='cancelled',updated_at=? WHERE task_id=? AND status='queued'",
        )
        .run(now, taskId);
      this.addEvent(taskId, null, "task.cancelled", "");
    })();
  }

  failInterruptedRuns(): Task[] {
    const rows = this.db.prepare("SELECT id FROM runs WHERE status='running'").all() as {
      id: string;
    }[];
    const tasks: Task[] = [];
    for (const row of rows)
      this.finishRun(
        row.id,
        "failed",
        null,
        "Overlord restarted during run; send follow-up to retry",
      );
    for (const row of rows) {
      const run = this.getRun(row.id)!;
      tasks.push(this.getTask(run.taskId)!);
    }
    return tasks;
  }
}

function taskFromRow(row: Record<string, unknown>): Task {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    prompt: String(row.prompt),
    status: row.status as TaskStatus,
    sourceType: String(row.source_type),
    sourceId: row.source_id as string | null,
    workspace: row.workspace as string | null,
    threadId: row.thread_id as string | null,
    result: row.result as string | null,
    error: row.error as string | null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function runFromRow(row: Record<string, unknown>): Run {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    prompt: String(row.prompt),
    status: row.status as TaskStatus,
    result: row.result as string | null,
    error: row.error as string | null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function eventFromRow(row: Record<string, unknown>): TaskEvent {
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    runId: row.run_id as string | null,
    type: String(row.type),
    body: String(row.body),
    createdAt: String(row.created_at),
  };
}
