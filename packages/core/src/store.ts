import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { AgentSelection, Project, Recipe, Task, TaskStatus, Workspace } from "./types.js";
import type { ConversationTurnResult } from "./agent.js";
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

export interface RunAttachment {
  runId: string;
  owner: string | null;
  leaseUntil: number;
  consumedBytes: number;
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
  workspaceId: string;
  taskId: string;
  provider: string;
  resourceId: string | null;
  status:
    | "starting"
    | "ready"
    | "suspended"
    | "unverified"
    | "failed"
    | "stop_requested"
    | "stopping"
    | "stopped"
    | "cleanup_failed";
  error: string | null;
  updatedAt: string;
}

export interface AgentSessionRecord {
  id: string;
  parentId: string | null;
  workspaceId: string | null;
  taskId: string | null;
  conversationKey: string | null;
  provider: string;
  runtimeProvider: string | null;
  nativeId: string | null;
  status: "idle" | "running" | "interrupted" | "closed";
  createdAt: string;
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
        workspace_id TEXT,
        prompt TEXT NOT NULL,
        agent_selection TEXT,
        required_environment TEXT,
        status TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT,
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
      CREATE TABLE IF NOT EXISTS run_attachments (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        owner TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        consumed_bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        affinity_key TEXT,
        conversation_key TEXT UNIQUE,
        path TEXT,
        start_ref TEXT,
        initial_branch TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_repositories (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        repository TEXT NOT NULL,
        checkout_path TEXT NOT NULL,
        branch TEXT,
        role TEXT NOT NULL CHECK(role IN ('primary','attached')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, repository)
      );
      CREATE TABLE IF NOT EXISTS conversation_sessions (
        session_key TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_turns (
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (session_key, turn_key)
      );
      CREATE TABLE IF NOT EXISTS conversation_run_events (
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (session_key, turn_key, sequence)
      );
      CREATE TABLE IF NOT EXISTS conversation_run_attachments (
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        owner TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        consumed_bytes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_key, turn_key)
      );
      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        workspace_id TEXT,
        task_id TEXT UNIQUE,
        conversation_key TEXT UNIQUE,
        provider TEXT NOT NULL,
        runtime_provider TEXT,
        native_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_events_by_workspace
        ON workspace_events(workspace_id,id);
    `);
    this.migrateWorkspaces();
    this.migrateAgentSessions();
  }

  private migrateWorkspaces(): void {
    this.db.transaction(() => {
      const workspaceColumns = this.db.pragma("table_info(workspaces)") as {
        name: string;
        notnull: number;
      }[];
      if (!workspaceColumns.some((column) => column.name === "affinity_key"))
        this.db.exec("ALTER TABLE workspaces ADD COLUMN affinity_key TEXT");
      if (workspaceColumns.find((column) => column.name === "project_id")?.notnull) {
        this.db.exec(`
          CREATE TABLE workspaces_new (
            id TEXT PRIMARY KEY, project_id TEXT, affinity_key TEXT,
            conversation_key TEXT UNIQUE, path TEXT, start_ref TEXT,
            initial_branch TEXT NOT NULL, status TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          INSERT INTO workspaces_new
          (id,project_id,affinity_key,path,start_ref,initial_branch,status,created_at,updated_at)
          SELECT id,project_id,affinity_key,path,start_ref,initial_branch,status,created_at,updated_at
          FROM workspaces;
          DROP TABLE workspaces;
          ALTER TABLE workspaces_new RENAME TO workspaces;
        `);
      } else if (!workspaceColumns.some((column) => column.name === "conversation_key")) {
        this.db.exec("ALTER TABLE workspaces ADD COLUMN conversation_key TEXT");
      }
      const taskColumns = this.db.pragma("table_info(tasks)") as { name: string }[];
      if (!taskColumns.some((column) => column.name === "agent_selection"))
        this.db.exec("ALTER TABLE tasks ADD COLUMN agent_selection TEXT");
      if (!taskColumns.some((column) => column.name === "required_environment"))
        this.db.exec("ALTER TABLE tasks ADD COLUMN required_environment TEXT");
      if (!taskColumns.some((column) => column.name === "workspace_id"))
        this.db.exec("ALTER TABLE tasks ADD COLUMN workspace_id TEXT");
      const hasLegacyPath = taskColumns.some((column) => column.name === "workspace");
      const rows = this.db
        .prepare(
          `SELECT id,project_id,workspace_id,created_at,updated_at${hasLegacyPath ? ",workspace" : ""}
           FROM tasks WHERE workspace_id IS NULL`,
        )
        .all() as {
        id: string;
        project_id: string;
        workspace_id: string | null;
        created_at: string;
        updated_at: string;
        workspace?: string | null;
      }[];
      for (const row of rows) {
        const project = this.db
          .prepare("SELECT configuration FROM projects WHERE id=?")
          .get(row.project_id) as { configuration: string } | undefined;
        let startRef: string | null = null;
        if (project) {
          try {
            startRef = parseProject(JSON.parse(project.configuration)).baseBranch;
          } catch {
            // Legacy task remains recoverable when its project config is invalid.
          }
        }
        this.db
          .prepare(
            `INSERT INTO workspaces
             (id,project_id,path,start_ref,initial_branch,status,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?)`,
          )
          .run(
            row.id,
            row.project_id,
            row.workspace ?? null,
            startRef,
            `overlord/${row.id}`,
            row.workspace ? "ready" : "planned",
            row.created_at,
            row.updated_at,
          );
        this.db.prepare("UPDATE tasks SET workspace_id=? WHERE id=?").run(row.id, row.id);
      }
      if (hasLegacyPath) this.db.exec("ALTER TABLE tasks DROP COLUMN workspace");
      const taskSchema = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get() as { sql: string };
      this.db.exec("DROP INDEX IF EXISTS tasks_workspace");
      if (/workspace_id\s+TEXT\s+UNIQUE/i.test(taskSchema.sql)) {
        this.db.exec(`
          CREATE TABLE tasks_new (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            workspace_id TEXT,
            prompt TEXT NOT NULL,
            agent_selection TEXT,
            required_environment TEXT,
            status TEXT NOT NULL,
            source_type TEXT NOT NULL,
            source_id TEXT,
            recipe_snapshot TEXT,
            thread_id TEXT,
            result TEXT,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(source_type, source_id)
          );
          INSERT INTO tasks_new
          SELECT id,project_id,workspace_id,prompt,agent_selection,required_environment,status,source_type,source_id,
                 recipe_snapshot,thread_id,result,error,created_at,updated_at FROM tasks;
          DROP TABLE tasks;
          ALTER TABLE tasks_new RENAME TO tasks;
        `);
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS tasks_workspace ON tasks(workspace_id)");
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS workspaces_affinity ON workspaces(project_id,affinity_key) WHERE affinity_key IS NOT NULL",
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS workspaces_conversation ON workspaces(conversation_key) WHERE conversation_key IS NOT NULL",
      );

      const runtimeTable = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtimes'")
        .get();
      if (runtimeTable) {
        const runtimeColumns = this.db.pragma("table_info(runtimes)") as { name: string }[];
        if (runtimeColumns.some((column) => column.name === "task_id")) {
          this.db.exec(`
            CREATE TABLE runtimes_new (
              workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
              provider TEXT NOT NULL,
              resource_id TEXT,
              status TEXT NOT NULL,
              error TEXT,
              updated_at TEXT NOT NULL
            );
            INSERT INTO runtimes_new
            SELECT t.workspace_id,r.provider,r.resource_id,r.status,r.error,r.updated_at
            FROM runtimes r JOIN tasks t ON t.id=r.task_id;
            DROP TABLE runtimes;
            ALTER TABLE runtimes_new RENAME TO runtimes;
          `);
        }
      } else {
        this.db.exec(`
          CREATE TABLE runtimes (
            workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
            provider TEXT NOT NULL,
            resource_id TEXT,
            status TEXT NOT NULL,
            error TEXT,
            updated_at TEXT NOT NULL
          );
        `);
      }
    })();
  }

  close(): void {
    this.db.close();
  }

  private migrateAgentSessions(): void {
    this.db.transaction(() => {
      const sessionColumns = this.db.pragma("table_info(agent_sessions)") as { name: string }[];
      if (!sessionColumns.some((column) => column.name === "parent_id"))
        this.db.exec("ALTER TABLE agent_sessions ADD COLUMN parent_id TEXT");
      const runColumns = this.db.pragma("table_info(runs)") as { name: string }[];
      if (!runColumns.some((column) => column.name === "agent_session_id"))
        this.db.exec("ALTER TABLE runs ADD COLUMN agent_session_id TEXT");
      const taskRows = this.db
        .prepare(
          "SELECT id,workspace_id,agent_selection,thread_id,created_at,updated_at FROM tasks",
        )
        .all() as {
        id: string;
        workspace_id: string | null;
        agent_selection: string | null;
        thread_id: string | null;
        created_at: string;
        updated_at: string;
      }[];
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO agent_sessions
         (id,workspace_id,task_id,provider,runtime_provider,native_id,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      );
      for (const row of taskRows) {
        if (
          row.workspace_id &&
          this.db
            .prepare("SELECT 1 FROM agent_sessions WHERE workspace_id=? LIMIT 1")
            .get(row.workspace_id)
        )
          continue;
        const conversation = row.workspace_id
          ? (this.db
              .prepare(
                `SELECT c.session_key,c.thread_id FROM conversation_sessions c
                 JOIN workspaces w ON w.conversation_key=c.session_key WHERE w.id=?`,
              )
              .get(row.workspace_id) as { session_key: string; thread_id: string } | undefined)
          : undefined;
        if (conversation) {
          insert.run(
            randomUUID(),
            row.workspace_id,
            row.id,
            "codex",
            null,
            conversation.thread_id,
            "idle",
            row.created_at,
            row.updated_at,
          );
          this.db
            .prepare("UPDATE agent_sessions SET conversation_key=? WHERE task_id=?")
            .run(conversation.session_key, row.id);
          continue;
        }
        const selection = row.agent_selection
          ? (JSON.parse(row.agent_selection) as AgentSelection)
          : null;
        insert.run(
          randomUUID(),
          row.workspace_id,
          row.id,
          selection?.provider ?? "codex",
          null,
          row.thread_id,
          "idle",
          row.created_at,
          row.updated_at,
        );
      }
      const conversations = this.db
        .prepare("SELECT session_key,thread_id FROM conversation_sessions")
        .all() as { session_key: string; thread_id: string }[];
      const insertConversation = this.db.prepare(
        `INSERT OR IGNORE INTO agent_sessions
         (id,conversation_key,provider,native_id,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      );
      for (const row of conversations) {
        const now = new Date().toISOString();
        insertConversation.run(
          randomUUID(),
          row.session_key,
          "codex",
          row.thread_id,
          "idle",
          now,
          now,
        );
      }
      this.db.exec(`UPDATE runs SET agent_session_id=(
        SELECT id FROM agent_sessions WHERE agent_sessions.task_id=runs.task_id
      ) WHERE agent_session_id IS NULL`);
    })();
  }

  getAgentSessionForTask(taskId: string): AgentSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT s.* FROM tasks t JOIN agent_sessions s ON s.workspace_id=t.workspace_id
         WHERE t.id=?
         ORDER BY CASE WHEN s.status='closed' THEN 1 ELSE 0 END,
           CASE WHEN s.conversation_key IS NOT NULL THEN 0 ELSE 1 END,s.created_at,s.id LIMIT 1`,
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? agentSessionFromRow(row) : null;
  }

  getAgentSessionForConversation(sessionKey: string): AgentSessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM agent_sessions WHERE conversation_key=?")
      .get(sessionKey) as Record<string, unknown> | undefined;
    return row ? agentSessionFromRow(row) : null;
  }

  getConversationWorkspace(sessionKey: string): Workspace | null {
    const row = this.db
      .prepare("SELECT * FROM workspaces WHERE conversation_key=?")
      .get(sessionKey) as Record<string, unknown> | undefined;
    return row ? workspaceFromRow(row) : null;
  }

  ensureConversationWorkspace(
    sessionKey: string,
    projectId: string | null,
    baseBranch: string | null,
    branchName?: string,
  ): Workspace {
    return this.db.transaction(() => {
      const existing = this.getConversationWorkspace(sessionKey);
      if (existing) {
        if (existing.status === "cleaning" || existing.status === "archived")
          throw new Error("Conversation workspace unavailable during cleanup");
        if (existing.projectId && existing.projectId !== projectId)
          throw new Error("Conversation project mapping changed");
        if (projectId && !existing.projectId)
          this.db
            .prepare(
              "UPDATE workspaces SET project_id=?,start_ref=?,initial_branch=?,updated_at=? WHERE id=?",
            )
            .run(
              projectId,
              baseBranch,
              branchName || existing.initialBranch,
              new Date().toISOString(),
              existing.id,
            );
        return this.getConversationWorkspace(sessionKey)!;
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO workspaces
           (id,project_id,conversation_key,path,start_ref,initial_branch,status,created_at,updated_at)
           VALUES (?,?,?,NULL,?,?,'planned',?,?)`,
        )
        .run(id, projectId, sessionKey, baseBranch, branchName || `overlord/${id}`, now, now);
      this.db
        .prepare("UPDATE agent_sessions SET workspace_id=?,updated_at=? WHERE conversation_key=?")
        .run(id, now, sessionKey);
      return this.getConversationWorkspace(sessionKey)!;
    })();
  }

  setConversationWorkspacePath(sessionKey: string, path: string): void {
    this.db.transaction(() => {
      const workspace = this.getConversationWorkspace(sessionKey);
      if (!workspace || workspace.status === "archived")
        throw new Error("Conversation workspace unavailable");
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE workspaces SET path=?,status='ready',updated_at=? WHERE id=?")
        .run(path, now, workspace.id);
      this.db
        .prepare("UPDATE agent_sessions SET workspace_id=?,updated_at=? WHERE conversation_key=?")
        .run(workspace.id, now, sessionKey);
    })();
  }

  promoteConversationWorkspace(sessionKey: string, affinityKey: string): Workspace {
    return this.db.transaction(() => {
      const workspace = this.getConversationWorkspace(sessionKey);
      if (!workspace?.projectId || !workspace.path || workspace.status !== "ready")
        throw new Error("Conversation workspace unavailable for handoff");
      if (workspace.affinityKey && workspace.affinityKey !== affinityKey)
        throw new Error("Conversation workspace already handed off");
      this.db
        .prepare("UPDATE workspaces SET affinity_key=?,updated_at=? WHERE id=?")
        .run(affinityKey, new Date().toISOString(), workspace.id);
      return this.getConversationWorkspace(sessionKey)!;
    })();
  }

  setConversationRuntime(
    sessionKey: string,
    status: RuntimeRecord["status"],
    error: string | null = null,
  ): void {
    this.db.transaction(() => {
      const workspace = this.getConversationWorkspace(sessionKey);
      if (!workspace) throw new Error("Conversation workspace not found");
      const now = new Date().toISOString();
      const hasTask = this.db
        .prepare("SELECT 1 FROM tasks WHERE workspace_id=? LIMIT 1")
        .get(workspace.id);
      if (!hasTask)
        this.db
          .prepare(
            `INSERT INTO runtimes (workspace_id,provider,resource_id,status,error,updated_at)
             VALUES (?,'base-container',?,?,?,?)
             ON CONFLICT(workspace_id) DO UPDATE SET provider=excluded.provider,
               resource_id=excluded.resource_id,status=excluded.status,error=excluded.error,
               updated_at=excluded.updated_at`,
          )
          .run(workspace.id, workspace.id, status, error, now);
      this.db
        .prepare(
          "UPDATE agent_sessions SET runtime_provider='base-container',updated_at=? WHERE conversation_key=?",
        )
        .run(now, sessionKey);
      this.db
        .prepare(
          "INSERT INTO workspace_events (workspace_id,type,body,created_at) VALUES (?,?,?,?)",
        )
        .run(workspace.id, `runtime.${status}`, error ?? "base-container", now);
    })();
  }

  suspendBaseRuntime(workspaceId: string): void {
    const changed = this.db
      .prepare(
        "UPDATE runtimes SET status='suspended',updated_at=? WHERE workspace_id=? AND provider='base-container' AND status='ready'",
      )
      .run(new Date().toISOString(), workspaceId);
    if (changed.changes) this.addWorkspaceEvent(workspaceId, "runtime.suspended", "base-container");
  }

  listWorkspaceEvents(workspaceId: string): {
    id: number;
    type: string;
    body: string;
    createdAt: string;
  }[] {
    const rows = this.db
      .prepare(
        "SELECT id,type,body,created_at FROM workspace_events WHERE workspace_id=? AND type!='agent.action' ORDER BY id",
      )
      .all(workspaceId) as { id: number; type: string; body: string; created_at: string }[];
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      body: row.body,
      createdAt: row.created_at,
    }));
  }

  addWorkspaceEvent(workspaceId: string, type: string, body: string): void {
    this.db
      .prepare("INSERT INTO workspace_events (workspace_id,type,body,created_at) VALUES (?,?,?,?)")
      .run(workspaceId, type, body, new Date().toISOString());
  }

  listWorkspaceActions(workspaceId: string): {
    id: string;
    taskId: string | null;
    runId: string | null;
    body: string;
    createdAt: string;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT 'task:' || e.id AS id,e.task_id AS task_id,e.run_id AS run_id,
                e.body,e.created_at
         FROM events e JOIN tasks t ON t.id=e.task_id
         WHERE t.workspace_id=? AND e.type='agent.action'
         UNION ALL
         SELECT 'conversation:' || id AS id,NULL AS task_id,NULL AS run_id,body,created_at
         FROM workspace_events WHERE workspace_id=? AND type='agent.action'
         ORDER BY created_at DESC,id DESC LIMIT 200`,
      )
      .all(workspaceId, workspaceId) as {
      id: string;
      task_id: string | null;
      run_id: string | null;
      body: string;
      created_at: string;
    }[];
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      runId: row.run_id,
      body: row.body,
      createdAt: row.created_at,
    }));
  }

  recoverConversationRuntimes(): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE workspaces SET status=CASE WHEN path IS NULL THEN 'planned' ELSE 'ready' END WHERE status='cleaning' AND conversation_key IS NOT NULL",
        )
        .run();
      const rows = this.db
        .prepare(
          "SELECT workspace_id FROM runtimes WHERE provider='base-container' AND status='starting'",
        )
        .all() as { workspace_id: string }[];
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE agent_sessions SET status='interrupted',updated_at=?
           WHERE conversation_key IS NOT NULL AND status='running'
             AND NOT EXISTS (
               SELECT 1 FROM runs r JOIN tasks t ON t.id=r.task_id
               WHERE t.workspace_id=agent_sessions.workspace_id AND r.status='running'
             )`,
        )
        .run(now);
      for (const row of rows) {
        this.db
          .prepare(
            "UPDATE runtimes SET status='unverified',error=?,updated_at=? WHERE workspace_id=?",
          )
          .run("Overlord restarted during conversation", now, row.workspace_id);
        this.db
          .prepare(
            "INSERT INTO workspace_events (workspace_id,type,body,created_at) VALUES (?,?,?,?)",
          )
          .run(row.workspace_id, "runtime.recovered", "Interrupted conversation", now);
      }
    })();
  }

  expiredConversationWorkspaces(retainHours: number): Workspace[] {
    const cutoff = new Date(Date.now() - retainHours * 3_600_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT w.* FROM workspaces w
         LEFT JOIN runtimes r ON r.workspace_id=w.id
         WHERE w.conversation_key IS NOT NULL AND w.status IN ('planned','ready')
           AND w.updated_at<? AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.workspace_id=w.id)
           AND (r.status IS NULL OR r.status!='starting')`,
      )
      .all(cutoff) as Record<string, unknown>[];
    return rows.map(workspaceFromRow);
  }

  claimConversationCleanup(workspace: Workspace): boolean {
    return (
      this.db
        .prepare(
          `UPDATE workspaces SET status='cleaning',updated_at=?
           WHERE id=? AND conversation_key IS NOT NULL AND updated_at=?
             AND status IN ('planned','ready')
             AND NOT EXISTS (SELECT 1 FROM tasks WHERE workspace_id=?)
             AND NOT EXISTS (
               SELECT 1 FROM runtimes WHERE workspace_id=? AND status='starting'
             )`,
        )
        .run(
          new Date().toISOString(),
          workspace.id,
          workspace.updatedAt,
          workspace.id,
          workspace.id,
        ).changes === 1
    );
  }

  finishConversationCleanup(workspaceId: string): void {
    this.db.transaction(() => {
      const workspace = this.getWorkspace(workspaceId);
      const key = this.db
        .prepare("SELECT conversation_key FROM workspaces WHERE id=?")
        .get(workspaceId) as { conversation_key: string | null } | undefined;
      if (!workspace || workspace.status !== "cleaning" || !key?.conversation_key)
        throw new Error("Conversation workspace cleanup state changed");
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE workspaces SET path=NULL,conversation_key=NULL,status='archived',updated_at=? WHERE id=?",
        )
        .run(now, workspaceId);
      this.db
        .prepare(
          "UPDATE agent_sessions SET conversation_key=NULL,status='closed',updated_at=? WHERE workspace_id=? AND conversation_key IS NOT NULL",
        )
        .run(now, workspaceId);
      this.db
        .prepare("DELETE FROM conversation_sessions WHERE session_key=?")
        .run(key.conversation_key);
      this.db
        .prepare("DELETE FROM conversation_run_attachments WHERE session_key=?")
        .run(key.conversation_key);
      this.db.prepare("DELETE FROM runtimes WHERE workspace_id=?").run(workspaceId);
      this.db.prepare("DELETE FROM workspace_repositories WHERE workspace_id=?").run(workspaceId);
      this.db
        .prepare(
          "INSERT INTO workspace_events (workspace_id,type,body,created_at) VALUES (?,?,?,?)",
        )
        .run(workspaceId, "workspace.archived", "Conversation retention expired", now);
    })();
  }

  releaseConversationCleanup(workspace: Workspace): void {
    this.db
      .prepare("UPDATE workspaces SET status='ready',updated_at=? WHERE id=? AND status='cleaning'")
      .run(workspace.updatedAt, workspace.id);
  }

  getAgentSessionsForWorkspace(workspaceId: string): AgentSessionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM agent_sessions WHERE workspace_id=? ORDER BY created_at,id")
        .all(workspaceId) as Record<string, unknown>[]
    ).map(agentSessionFromRow);
  }

  setAgentSessionStatus(taskId: string, status: AgentSessionRecord["status"]): void {
    const session = this.getAgentSessionForTask(taskId);
    if (!session) throw new Error("Agent session not found");
    if (status === "closed") {
      const otherTask = this.getTasksForWorkspace(session.workspaceId!).some(
        (task) => task.id !== taskId && task.status !== "cancelled",
      );
      if (otherTask) status = "idle";
    }
    this.db
      .prepare("UPDATE agent_sessions SET status=?,updated_at=? WHERE id=?")
      .run(status, new Date().toISOString(), session.id);
  }

  claimConversationSession(sessionKey: string): void {
    this.db.transaction(() => {
      const workspace = this.getConversationWorkspace(sessionKey);
      if (!workspace) throw new Error("Conversation workspace not found");
      let session = this.getAgentSessionForConversation(sessionKey);
      if (!session) {
        const now = new Date().toISOString();
        this.db
          .prepare(
            `INSERT INTO agent_sessions
             (id,workspace_id,conversation_key,provider,status,created_at,updated_at)
             VALUES (?,?,?,'codex','idle',?,?)`,
          )
          .run(randomUUID(), workspace.id, sessionKey, now, now);
        session = this.getAgentSessionForConversation(sessionKey);
      }
      const claimed = this.db
        .prepare(
          `UPDATE agent_sessions SET status='running',updated_at=?
           WHERE id=? AND status IN ('idle','interrupted')
             AND NOT EXISTS (
               SELECT 1 FROM runs r JOIN tasks t ON t.id=r.task_id
               WHERE t.workspace_id=? AND r.status='running'
             )`,
        )
        .run(new Date().toISOString(), session!.id, workspace.id);
      if (claimed.changes !== 1) throw new Error("Workspace agent session busy");
    })();
  }

  releaseConversationSession(sessionKey: string): void {
    this.db
      .prepare(
        "UPDATE agent_sessions SET status='idle',updated_at=? WHERE conversation_key=? AND status='running'",
      )
      .run(new Date().toISOString(), sessionKey);
  }

  setAgentSessionProvider(taskId: string, provider: string): void {
    this.db.transaction(() => {
      const current = this.getAgentSessionForTask(taskId);
      if (!current) throw new Error("Agent session not found");
      if (current.provider === provider) return;
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE agent_sessions SET provider=?,native_id=NULL,updated_at=? WHERE id=?")
        .run(provider, now, current.id);
      this.db
        .prepare("UPDATE tasks SET thread_id=NULL,updated_at=? WHERE workspace_id=?")
        .run(now, current.workspaceId);
      if (current.conversationKey)
        this.db
          .prepare("DELETE FROM conversation_sessions WHERE session_key=?")
          .run(current.conversationKey);
      this.db
        .prepare("UPDATE runs SET agent_session_id=? WHERE task_id=? AND status='running'")
        .run(current.id, taskId);
    })();
  }

  getConversationThread(sessionKey: string): string | null {
    const session = this.getAgentSessionForConversation(sessionKey);
    if (session && session.provider !== "codex") return null;
    if (session?.nativeId) return session.nativeId;
    const row = this.db
      .prepare("SELECT thread_id FROM conversation_sessions WHERE session_key=?")
      .get(sessionKey) as { thread_id: string } | undefined;
    return row?.thread_id ?? null;
  }

  saveConversationThread(sessionKey: string, threadId: string): void {
    this.db.transaction(() => {
      const previous = this.getAgentSessionForConversation(sessionKey);
      if (previous?.provider !== "codex" && previous?.workspaceId)
        this.db
          .prepare("UPDATE tasks SET thread_id=NULL,updated_at=? WHERE workspace_id=?")
          .run(new Date().toISOString(), previous.workspaceId);
      this.db
        .prepare(
          "INSERT INTO conversation_sessions VALUES (?,?) ON CONFLICT(session_key) DO UPDATE SET thread_id=excluded.thread_id",
        )
        .run(sessionKey, threadId);
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO agent_sessions
       (id,conversation_key,provider,native_id,status,created_at,updated_at)
       VALUES (?,?,?,?,'idle',?,?)
       ON CONFLICT(conversation_key) DO UPDATE SET native_id=excluded.native_id,
         provider='codex',updated_at=excluded.updated_at`,
        )
        .run(randomUUID(), sessionKey, "codex", threadId, now, now);
      const workspace = this.getConversationWorkspace(sessionKey);
      if (workspace)
        this.db
          .prepare("UPDATE agent_sessions SET workspace_id=? WHERE conversation_key=?")
          .run(workspace.id, sessionKey);
    })();
  }

  getConversationTurn(sessionKey: string, turnKey: string): ConversationTurnResult | null {
    const row = this.db
      .prepare("SELECT result FROM conversation_turns WHERE session_key=? AND turn_key=?")
      .get(sessionKey, turnKey) as { result: string } | undefined;
    return row ? (JSON.parse(row.result) as ConversationTurnResult) : null;
  }

  getConversationRunEvents(sessionKey: string, turnKey: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT body FROM conversation_run_events WHERE session_key=? AND turn_key=? ORDER BY sequence",
        )
        .all(sessionKey, turnKey) as { body: string }[]
    ).map((row) => row.body);
  }

  getConversationRunAttachment(sessionKey: string, turnKey: string): RunAttachment | null {
    const row = this.db
      .prepare("SELECT * FROM conversation_run_attachments WHERE session_key=? AND turn_key=?")
      .get(sessionKey, turnKey) as Record<string, unknown> | undefined;
    return row
      ? {
          runId: `${sessionKey}:${turnKey}`,
          owner: row.owner as string | null,
          leaseUntil: Number(row.lease_until),
          consumedBytes: Number(row.consumed_bytes),
        }
      : null;
  }

  claimConversationRunAttachment(
    sessionKey: string,
    turnKey: string,
    owner: string,
    leaseMs: number,
  ): RunAttachment | null {
    const now = Date.now();
    return this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO conversation_run_attachments (session_key,turn_key) VALUES (?,?)",
        )
        .run(sessionKey, turnKey);
      const updated = this.db
        .prepare(
          "UPDATE conversation_run_attachments SET owner=?,lease_until=? WHERE session_key=? AND turn_key=? AND (owner IS NULL OR owner=? OR lease_until<=?)",
        )
        .run(owner, now + leaseMs, sessionKey, turnKey, owner, now);
      return updated.changes === 1 ? this.getConversationRunAttachment(sessionKey, turnKey) : null;
    })();
  }

  renewConversationRunAttachment(
    sessionKey: string,
    turnKey: string,
    owner: string,
    leaseMs: number,
  ): boolean {
    return (
      this.db
        .prepare(
          "UPDATE conversation_run_attachments SET lease_until=? WHERE session_key=? AND turn_key=? AND owner=?",
        )
        .run(Date.now() + leaseMs, sessionKey, turnKey, owner).changes === 1
    );
  }

  commitConversationRunLine(
    sessionKey: string,
    turnKey: string,
    owner: string,
    consumedBytes: number,
    write: () => void,
  ): void {
    if (!Number.isSafeInteger(consumedBytes) || consumedBytes < 0)
      throw new Error("Invalid Run stream offset");
    this.db.transaction(() => {
      const attachment = this.getConversationRunAttachment(sessionKey, turnKey);
      if (!attachment || attachment.owner !== owner || attachment.leaseUntil <= Date.now())
        throw new Error("Run attachment lease lost");
      if (consumedBytes < attachment.consumedBytes) throw new Error("Run stream moved backwards");
      write();
      this.db
        .prepare(
          "UPDATE conversation_run_attachments SET consumed_bytes=? WHERE session_key=? AND turn_key=? AND owner=?",
        )
        .run(consumedBytes, sessionKey, turnKey, owner);
    })();
  }

  resetConversationRunCheckpoint(sessionKey: string, turnKey: string, owner: string): void {
    const updated = this.db
      .prepare(
        "UPDATE conversation_run_attachments SET consumed_bytes=0 WHERE session_key=? AND turn_key=? AND owner=?",
      )
      .run(sessionKey, turnKey, owner);
    if (updated.changes !== 1) throw new Error("Run attachment lease lost");
  }

  releaseConversationRunAttachment(sessionKey: string, turnKey: string, owner: string): void {
    this.db
      .prepare(
        "UPDATE conversation_run_attachments SET owner=NULL,lease_until=0 WHERE session_key=? AND turn_key=? AND owner=?",
      )
      .run(sessionKey, turnKey, owner);
  }

  replaceConversationRunEventsFrom(
    sessionKey: string,
    turnKey: string,
    sequence: number,
    body: string,
  ): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM conversation_run_events WHERE session_key=? AND turn_key=? AND sequence>=?",
        )
        .run(sessionKey, turnKey, sequence);
      this.db
        .prepare(
          "INSERT INTO conversation_run_events (session_key,turn_key,sequence,body) VALUES (?,?,?,?)",
        )
        .run(sessionKey, turnKey, sequence, body);
    })();
  }

  saveConversationTurn(sessionKey: string, turnKey: string, result: ConversationTurnResult): void {
    this.db.transaction(() => {
      if (result.threadId) this.saveConversationThread(sessionKey, result.threadId);
      this.db
        .prepare("INSERT OR IGNORE INTO conversation_turns VALUES (?,?,?)")
        .run(sessionKey, turnKey, JSON.stringify(result));
      this.db
        .prepare("DELETE FROM conversation_run_events WHERE session_key=? AND turn_key=?")
        .run(sessionKey, turnKey);
    })();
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
    startRef: string | null = null,
    agentSelection: AgentSelection | null = null,
    affinityKey: string | null = null,
    branchName: string | null = null,
    requiredEnvironment: "project-execution" | null = null,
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
          existing.sourceId !== sourceId ||
          JSON.stringify(existing.agentSelection) !== JSON.stringify(agentSelection) ||
          (existing.requiredEnvironment ?? null) !== requiredEnvironment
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
      if (affinityKey !== null && !affinityKey.trim())
        throw new Error("Invalid workspace affinity key");
      let workspaceId = affinityKey
        ? (
            this.db
              .prepare(
                "SELECT id FROM workspaces WHERE project_id=? AND affinity_key=? AND status IN ('planned','ready')",
              )
              .get(projectId, affinityKey) as { id: string } | undefined
          )?.id
        : undefined;
      const now = new Date().toISOString();
      if (!workspaceId) {
        if (affinityKey)
          this.db
            .prepare(
              "UPDATE workspaces SET affinity_key=NULL WHERE project_id=? AND affinity_key=?",
            )
            .run(projectId, affinityKey);
        workspaceId = randomUUID();
        this.db
          .prepare(
            `INSERT INTO workspaces
             (id,project_id,affinity_key,path,start_ref,initial_branch,status,created_at,updated_at)
             VALUES (?,?,?,NULL,?,?,'planned',?,?)`,
          )
          .run(
            workspaceId,
            projectId,
            affinityKey,
            startRef,
            branchName ?? `overlord/${id}`,
            now,
            now,
          );
      }
      this.db
        .prepare(
          "INSERT INTO tasks (id,project_id,workspace_id,prompt,agent_selection,required_environment,status,source_type,source_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          projectId,
          workspaceId,
          prompt,
          agentSelection && JSON.stringify(agentSelection),
          requiredEnvironment,
          "queued",
          sourceType,
          sourceId,
          now,
          now,
        );
      const session = this.db
        .prepare(
          `SELECT id,task_id FROM agent_sessions WHERE workspace_id=? AND status!='closed'
           ORDER BY CASE WHEN conversation_key IS NOT NULL THEN 0 ELSE 1 END,created_at,id LIMIT 1`,
        )
        .get(workspaceId) as { id: string; task_id: string | null } | undefined;
      if (session) {
        if (!session.task_id)
          this.db
            .prepare("UPDATE agent_sessions SET task_id=?,updated_at=? WHERE id=?")
            .run(id, now, session.id);
      } else {
        this.db
          .prepare(
            `INSERT INTO agent_sessions
             (id,workspace_id,task_id,provider,status,created_at,updated_at)
             VALUES (?,?,?,?,'idle',?,?)`,
          )
          .run(randomUUID(), workspaceId, id, agentSelection?.provider ?? "codex", now, now);
      }
      this.insertRun(id, prompt, idempotencyKey, now);
      this.addEvent(id, null, "task.queued", "");

      return this.getTask(id)!;
    })();
  }

  addInstruction(
    taskId: string,
    prompt: string,
    idempotencyKey: string,
    resumeCancelled = false,
  ): Run {
    return this.db.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) throw new Error("Task not found");
      if (task.status === "cancelled" && !resumeCancelled) throw new Error("Task cancelled");
      if (task.status === "cancelled" && resumeCancelled) {
        const active = this.db
          .prepare("SELECT 1 FROM runs WHERE task_id=? AND status='running' LIMIT 1")
          .get(taskId);
        if (active) throw new Error("Task cancellation in progress");
      }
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

  retargetTask(
    taskId: string,
    projectId: string,
    startRef: string,
    affinityKey: string,
    branchName: string,
  ): Task {
    return this.db.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) throw new Error("Task not found");
      if (task.projectId === projectId) return task;
      if (task.status !== "completed" && task.status !== "failed")
        throw new Error("Cannot reroute active task");
      const active = this.db
        .prepare("SELECT 1 FROM runs WHERE task_id=? AND status IN ('queued','running') LIMIT 1")
        .get(taskId);
      if (active) throw new Error("Cannot reroute task with active runs");
      const now = new Date().toISOString();
      const existing = this.db
        .prepare(
          "SELECT id FROM workspaces WHERE project_id=? AND affinity_key=? AND status IN ('planned','ready')",
        )
        .get(projectId, affinityKey) as { id: string } | undefined;
      const workspaceId = existing?.id ?? randomUUID();
      if (!existing)
        this.db
          .prepare(
            `INSERT INTO workspaces
             (id,project_id,affinity_key,path,start_ref,initial_branch,status,created_at,updated_at)
             VALUES (?,?,?,NULL,?,?,'planned',?,?)`,
          )
          .run(workspaceId, projectId, affinityKey, startRef, branchName, now, now);
      this.db.prepare("UPDATE agent_sessions SET task_id=NULL WHERE task_id=?").run(taskId);
      this.db
        .prepare(
          "UPDATE tasks SET project_id=?,workspace_id=?,thread_id=NULL,updated_at=? WHERE id=?",
        )
        .run(projectId, workspaceId, now, taskId);
      this.db
        .prepare(
          `INSERT INTO agent_sessions
           (id,workspace_id,task_id,provider,status,created_at,updated_at)
           VALUES (?,?,?,?,'idle',?,?)`,
        )
        .run(randomUUID(), workspaceId, taskId, task.agentSelection?.provider ?? "codex", now, now);
      this.addEvent(taskId, null, "task.rerouted", projectId);
      return this.getTask(taskId)!;
    })();
  }

  private insertRun(taskId: string, prompt: string, key: string, now: string): Run {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO runs
         (id,task_id,agent_session_id,prompt,status,idempotency_key,created_at,updated_at)
         VALUES (?,?,(SELECT id FROM agent_sessions WHERE workspace_id=(SELECT workspace_id FROM tasks WHERE id=?) AND status!='closed' ORDER BY CASE WHEN conversation_key IS NOT NULL THEN 0 ELSE 1 END,created_at,id LIMIT 1),?,?,?,?,?)`,
      )
      .run(id, taskId, taskId, prompt, "queued", key, now, now);

    return this.getRun(id)!;
  }

  getTask(id: string): Task | null {
    const row = this.db
      .prepare(
        "SELECT t.*,w.path AS workspace_path FROM tasks t JOIN workspaces w ON w.id=t.workspace_id WHERE t.id=?",
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? taskFromRow(row) : null;
  }

  listTasks(limit = 100): Task[] {
    return (
      this.db
        .prepare(
          "SELECT t.*,w.path AS workspace_path FROM tasks t JOIN workspaces w ON w.id=t.workspace_id ORDER BY t.updated_at DESC,t.id DESC LIMIT ?",
        )
        .all(limit) as Record<string, unknown>[]
    ).map(taskFromRow);
  }

  getTaskBySource(sourceType: string, sourceId: string): Task | null {
    const row = this.db
      .prepare("SELECT id FROM tasks WHERE source_type=? AND source_id=?")
      .get(sourceType, sourceId) as { id: string } | undefined;
    return row ? this.getTask(row.id) : null;
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    return row ? workspaceFromRow(row) : null;
  }

  attachWorkspaceRepository(
    workspaceId: string,
    repository: string,
    checkoutPath: string,
    branch: string | null,
    role: "primary" | "attached",
  ): void {
    if (!this.getWorkspace(workspaceId)) throw new Error("Workspace not found");
    if (!repository || (checkoutPath !== "/workspace" && !checkoutPath.startsWith("/workspace/")))
      throw new Error("Invalid workspace repository binding");
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workspace_repositories
       (workspace_id,repository,checkout_path,branch,role,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(workspace_id,repository) DO UPDATE SET
       checkout_path=excluded.checkout_path,branch=excluded.branch,role=excluded.role,
       updated_at=excluded.updated_at`,
      )
      .run(workspaceId, repository, checkoutPath, branch, role, now, now);
  }

  listWorkspaceRepositories(workspaceId: string): {
    repository: string;
    checkoutPath: string;
    branch: string | null;
    role: "primary" | "attached";
  }[] {
    return this.db
      .prepare(
        "SELECT repository,checkout_path AS checkoutPath,branch,role FROM workspace_repositories WHERE workspace_id=? ORDER BY role DESC,repository",
      )
      .all(workspaceId) as {
      repository: string;
      checkoutPath: string;
      branch: string | null;
      role: "primary" | "attached";
    }[];
  }

  getWorkspaceForTask(taskId: string): Workspace | null {
    const row = this.db
      .prepare("SELECT w.* FROM workspaces w JOIN tasks t ON t.workspace_id=w.id WHERE t.id=?")
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? workspaceFromRow(row) : null;
  }

  getWorkspaceByAffinity(projectId: string, affinityKey: string): Workspace | null {
    const row = this.db
      .prepare("SELECT * FROM workspaces WHERE project_id=? AND affinity_key=? AND status='ready'")
      .get(projectId, affinityKey) as Record<string, unknown> | undefined;
    return row ? workspaceFromRow(row) : null;
  }

  getTaskForWorkspace(workspaceId: string): Task | null {
    const row = this.db
      .prepare("SELECT id FROM tasks WHERE workspace_id=? ORDER BY created_at DESC LIMIT 1")
      .get(workspaceId) as { id: string } | undefined;
    return row ? this.getTask(row.id) : null;
  }

  getTasksForWorkspace(workspaceId: string): Task[] {
    const rows = this.db
      .prepare("SELECT id FROM tasks WHERE workspace_id=? ORDER BY created_at")
      .all(workspaceId) as { id: string }[];
    return rows.map((row) => this.getTask(row.id)!);
  }

  listWorkspaces(limit = 100): Workspace[] {
    return (
      this.db
        .prepare("SELECT * FROM workspaces ORDER BY updated_at DESC,id DESC LIMIT ?")
        .all(limit) as Record<string, unknown>[]
    ).map(workspaceFromRow);
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    return row ? runFromRow(row) : null;
  }

  getRunAttachment(runId: string): RunAttachment | null {
    const row = this.db.prepare("SELECT * FROM run_attachments WHERE run_id=?").get(runId) as
      Record<string, unknown> | undefined;
    return row
      ? {
          runId,
          owner: row.owner as string | null,
          leaseUntil: Number(row.lease_until),
          consumedBytes: Number(row.consumed_bytes),
        }
      : null;
  }

  claimRunAttachment(runId: string, owner: string, leaseMs: number): RunAttachment | null {
    const now = Date.now();
    return this.db.transaction(() => {
      if (this.getRun(runId)?.status !== "running") return null;
      this.db.prepare("INSERT OR IGNORE INTO run_attachments (run_id) VALUES (?)").run(runId);
      const updated = this.db
        .prepare(
          "UPDATE run_attachments SET owner=?,lease_until=? WHERE run_id=? AND (owner IS NULL OR owner=? OR lease_until<=?)",
        )
        .run(owner, now + leaseMs, runId, owner, now);
      return updated.changes === 1 ? this.getRunAttachment(runId) : null;
    })();
  }

  renewRunAttachment(runId: string, owner: string, leaseMs: number): boolean {
    return (
      this.db
        .prepare(
          "UPDATE run_attachments SET lease_until=? WHERE run_id=? AND owner=? AND EXISTS (SELECT 1 FROM runs WHERE id=? AND status='running')",
        )
        .run(Date.now() + leaseMs, runId, owner, runId).changes === 1
    );
  }

  releaseRunAttachment(runId: string, owner: string): void {
    this.db
      .prepare("UPDATE run_attachments SET owner=NULL,lease_until=0 WHERE run_id=? AND owner=?")
      .run(runId, owner);
  }

  commitRunLine(runId: string, owner: string, consumedBytes: number, write: () => void): void {
    if (!Number.isSafeInteger(consumedBytes) || consumedBytes < 0)
      throw new Error("Invalid Run stream offset");
    this.db.transaction(() => {
      const attachment = this.getRunAttachment(runId);
      if (!attachment || attachment.owner !== owner || attachment.leaseUntil <= Date.now())
        throw new Error("Run attachment lease lost");
      if (consumedBytes < attachment.consumedBytes) throw new Error("Run stream moved backwards");
      write();
      this.db
        .prepare("UPDATE run_attachments SET consumed_bytes=? WHERE run_id=? AND owner=?")
        .run(consumedBytes, runId, owner);
    })();
  }

  resetRunCheckpoint(runId: string, owner: string): void {
    const updated = this.db
      .prepare("UPDATE run_attachments SET consumed_bytes=0 WHERE run_id=? AND owner=?")
      .run(runId, owner);
    if (updated.changes !== 1) throw new Error("Run attachment lease lost");
  }

  getRuns(taskId: string): Run[] {
    return (
      this.db
        .prepare("SELECT * FROM runs WHERE task_id=? ORDER BY created_at,id")
        .all(taskId) as Record<string, unknown>[]
    ).map(runFromRow);
  }

  getEvents(taskId: string, after = 0, includeRaw = true): TaskEvent[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM events WHERE task_id=? AND id>?
          ${includeRaw ? "" : "AND type!='agent.event'"} ORDER BY id`,
        )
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
    const row = this.db
      .prepare(
        "SELECT r.*,t.id AS task_id FROM runtimes r JOIN tasks t ON t.workspace_id=r.workspace_id WHERE t.id=?",
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row
      ? {
          workspaceId: String(row.workspace_id),
          taskId: String(row.task_id),
          provider: String(row.provider),
          resourceId: row.resource_id as string | null,
          status: row.status as RuntimeRecord["status"],
          error: row.error as string | null,
          updatedAt: String(row.updated_at),
        }
      : null;
  }

  getWorkspaceRuntime(workspaceId: string): Omit<RuntimeRecord, "taskId"> | null {
    const row = this.db.prepare("SELECT * FROM runtimes WHERE workspace_id=?").get(workspaceId) as
      Record<string, unknown> | undefined;
    return row
      ? {
          workspaceId: String(row.workspace_id),
          provider: String(row.provider),
          resourceId: row.resource_id as string | null,
          status: row.status as RuntimeRecord["status"],
          error: row.error as string | null,
          updatedAt: String(row.updated_at),
        }
      : null;
  }

  runtimeProviderForWorkspacePath(workspace: string): string | null {
    const row = this.db
      .prepare(
        "SELECT r.provider FROM runtimes r JOIN workspaces w ON w.id=r.workspace_id WHERE w.path=?",
      )
      .get(workspace) as { provider: string } | undefined;
    return row?.provider ?? null;
  }

  runtimesToReconcile(terminalOnly = false): {
    workspace: string;
    taskStatus: TaskStatus;
    runtime: RuntimeRecord;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT w.path AS workspace,
                CASE WHEN EXISTS (SELECT 1 FROM tasks live WHERE live.workspace_id=w.id AND live.status!='cancelled')
                     THEN 'completed' ELSE 'cancelled' END AS task_status,
                MIN(t.id) AS task_id
         FROM runtimes r
         JOIN workspaces w ON w.id=r.workspace_id
         JOIN tasks t ON t.workspace_id=w.id
         WHERE w.path IS NOT NULL
           AND r.status IN ('ready','starting','unverified','stop_requested','stopping')
           ${terminalOnly ? "AND NOT EXISTS (SELECT 1 FROM tasks active WHERE active.workspace_id=w.id AND active.status IN ('queued','running'))" : ""}
         GROUP BY w.id`,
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
    const workspace = this.getWorkspaceForTask(taskId);
    if (!workspace) throw new Error("Workspace not found");
    this.db
      .prepare(
        `INSERT INTO runtimes (workspace_id,provider,resource_id,status,error,updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           provider=excluded.provider,
           resource_id=excluded.resource_id,
           status=excluded.status,
           error=excluded.error,
           updated_at=excluded.updated_at`,
      )
      .run(workspace.id, provider, resourceId, status, error, new Date().toISOString());
    this.db
      .prepare("UPDATE agent_sessions SET runtime_provider=?,updated_at=? WHERE workspace_id=?")
      .run(provider, new Date().toISOString(), workspace.id);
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
        const workspaceActive = this.db
          .prepare(
            "SELECT 1 FROM runs r JOIN tasks t ON t.id=r.task_id WHERE t.workspace_id=(SELECT workspace_id FROM tasks WHERE id=?) AND r.status='running' LIMIT 1",
          )
          .get(row.task_id);
        if (workspaceActive) continue;
        const conversationActive = this.db
          .prepare(
            `SELECT 1 FROM agent_sessions WHERE workspace_id=(SELECT workspace_id FROM tasks WHERE id=?)
             AND conversation_key IS NOT NULL AND status='running' LIMIT 1`,
          )
          .get(row.task_id);
        if (conversationActive) continue;

        const now = new Date().toISOString();
        this.db
          .prepare("UPDATE runs SET status='running',updated_at=? WHERE id=?")
          .run(now, row.id);
        this.db
          .prepare("UPDATE tasks SET status='running',error=NULL,updated_at=? WHERE id=?")
          .run(now, row.task_id);
        this.db
          .prepare(
            `UPDATE agent_sessions SET status='running',updated_at=?
             WHERE id=(SELECT agent_session_id FROM runs WHERE id=?)`,
          )
          .run(now, row.id);
        this.addEvent(String(row.task_id), String(row.id), "run.started", "");

        return this.getRun(String(row.id));
      }

      return null;
    })();
  }

  setWorkspace(taskId: string, workspace: string | null): void {
    const current = this.getWorkspaceForTask(taskId);
    if (!current) throw new Error("Workspace not found");
    this.db
      .prepare("UPDATE workspaces SET path=?,status=?,updated_at=? WHERE id=?")
      .run(workspace, workspace ? "ready" : "archived", new Date().toISOString(), current.id);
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

  replaceDefaultRecipe(taskId: string, recipe: Recipe): void {
    this.db
      .prepare(
        "UPDATE tasks SET recipe_snapshot=? WHERE id=? AND json_extract(recipe_snapshot, '$.environment.type') IN ('devcontainer-default','docker-default')",
      )
      .run(JSON.stringify(recipe), taskId);
  }

  terminalTasksWithWorkspace(): Task[] {
    return (
      this.db
        .prepare(
          `SELECT t.*,w.path AS workspace_path FROM tasks t
           JOIN workspaces w ON w.id=t.workspace_id
           WHERE w.path IS NOT NULL AND t.id=(SELECT id FROM tasks WHERE workspace_id=w.id ORDER BY recipe_snapshot IS NULL, created_at DESC LIMIT 1)
             AND NOT EXISTS (SELECT 1 FROM tasks active WHERE active.workspace_id=w.id AND active.status IN ('queued','running'))`,
        )
        .all() as Record<string, unknown>[]
    ).map(taskFromRow);
  }

  claimWorkspaceCleanup(task: Task, provider: string): boolean {
    return this.db.transaction(() => {
      const workspace = this.getWorkspaceForTask(task.id);
      if (!workspace?.path || workspace.path !== task.workspace) return false;
      const info = this.db
        .prepare(
          `UPDATE workspaces SET status='cleaning',updated_at=? WHERE id=? AND path=? AND updated_at=?
           AND status IN ('ready','cleaning') AND NOT EXISTS (
             SELECT 1 FROM tasks WHERE workspace_id=? AND status IN ('queued','running')
           )`,
        )
        .run(
          new Date().toISOString(),
          workspace.id,
          workspace.path,
          workspace.updatedAt,
          workspace.id,
        );
      if (info.changes !== 1) return false;
      this.setRuntime(task.id, provider, "stopping", this.getRuntime(task.id)?.resourceId ?? null);
      return true;
    })();
  }

  releaseWorkspaceCleanup(taskId: string, workspace: string): void {
    const current = this.getWorkspaceForTask(taskId);
    if (!current) return;
    this.db
      .prepare(
        "UPDATE workspaces SET status='ready',updated_at=? WHERE id=? AND path=? AND status='cleaning'",
      )
      .run(new Date().toISOString(), current.id, workspace);
  }

  finishWorkspaceCleanup(taskId: string, workspace: string, provider: string): void {
    this.db.transaction(() => {
      const current = this.getWorkspaceForTask(taskId);
      if (!current) throw new Error("Workspace not found");
      const info = this.db
        .prepare(
          "UPDATE workspaces SET path=NULL,affinity_key=NULL,status='archived',updated_at=? WHERE id=? AND path=? AND status='cleaning'",
        )
        .run(new Date().toISOString(), current.id, workspace);
      if (info.changes !== 1) throw new Error("Workspace changed during cleanup");
      this.db.prepare("DELETE FROM workspace_repositories WHERE workspace_id=?").run(current.id);
      this.setRuntime(taskId, provider, "stopped");
      this.db
        .prepare("UPDATE agent_sessions SET status='closed',updated_at=? WHERE workspace_id=?")
        .run(new Date().toISOString(), current.id);
    })();
  }

  setThreadId(taskId: string, threadId: string): void {
    this.db.transaction(() => {
      const session = this.getAgentSessionForTask(taskId);
      if (!session) throw new Error("Agent session not found");
      this.db
        .prepare("UPDATE tasks SET thread_id=?,updated_at=? WHERE id=?")
        .run(threadId, new Date().toISOString(), taskId);
      this.db
        .prepare("UPDATE agent_sessions SET native_id=?,updated_at=? WHERE id=?")
        .run(threadId, new Date().toISOString(), session.id);
    })();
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
      this.db.prepare("UPDATE workspaces SET updated_at=? WHERE id=?").run(now, task.workspaceId);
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
      this.setAgentSessionStatus(run.taskId, "interrupted");
    }
    for (const row of rows) {
      const run = this.getRun(row.id)!;
      tasks.push(this.getTask(run.taskId)!);
    }
    return tasks;
  }

  runningRuns(): Run[] {
    return (
      this.db
        .prepare("SELECT * FROM runs WHERE status='running' ORDER BY created_at,id")
        .all() as Record<string, unknown>[]
    ).map(runFromRow);
  }
}

function taskFromRow(row: Record<string, unknown>): Task {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    workspaceId: String(row.workspace_id),
    prompt: String(row.prompt),
    agentSelection: row.agent_selection
      ? (JSON.parse(String(row.agent_selection)) as AgentSelection)
      : null,
    ...(row.required_environment
      ? { requiredEnvironment: row.required_environment as "project-execution" }
      : {}),
    status: row.status as TaskStatus,
    sourceType: String(row.source_type),
    sourceId: row.source_id as string | null,
    workspace: row.workspace_path as string | null,
    threadId: row.thread_id as string | null,
    result: row.result as string | null,
    error: row.error as string | null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function workspaceFromRow(row: Record<string, unknown>): Workspace {
  return {
    id: String(row.id),
    projectId: row.project_id as string | null,
    affinityKey: row.affinity_key as string | null,
    path: row.path as string | null,
    startRef: row.start_ref as string | null,
    initialBranch: String(row.initial_branch),
    status: row.status as Workspace["status"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function agentSessionFromRow(row: Record<string, unknown>): AgentSessionRecord {
  return {
    id: String(row.id),
    parentId: row.parent_id as string | null,
    workspaceId: row.workspace_id as string | null,
    taskId: row.task_id as string | null,
    conversationKey: row.conversation_key as string | null,
    provider: String(row.provider),
    runtimeProvider: row.runtime_provider as string | null,
    nativeId: row.native_id as string | null,
    status: row.status as AgentSessionRecord["status"],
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
