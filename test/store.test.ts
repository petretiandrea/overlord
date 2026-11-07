import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "@overlord/core";

test("Run attachment checkpoints events atomically and survives restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-run-attachment-"));
  const path = join(dir, "state.db");
  let store = new Store(path);
  try {
    const task = store.createTask("app", "work", "api", null, "attachment-key");
    const run = store.claimRun(new Map([["app", 1]]))!;
    assert.equal(store.claimRunAttachment(run.id, "first", 60_000)?.consumedBytes, 0);
    store.commitRunLine(run.id, "first", 12, () =>
      store.addEvent(task.id, run.id, "agent.event", "first"),
    );
    assert.throws(
      () =>
        store.commitRunLine(run.id, "first", 24, () => {
          store.addEvent(task.id, run.id, "agent.event", "rollback");
          throw new Error("write failed");
        }),
      /write failed/,
    );
    assert.equal(store.getRunAttachment(run.id)?.consumedBytes, 12);
    assert.equal(store.getEvents(task.id).filter((event) => event.body === "rollback").length, 0);
    assert.equal(store.claimRunAttachment(run.id, "second", 60_000), null);
    store.releaseRunAttachment(run.id, "first");
    store.close();
    store = new Store(path);
    assert.equal(store.claimRunAttachment(run.id, "second", 60_000)?.consumedBytes, 12);
    assert.throws(() => store.commitRunLine(run.id, "first", 20, () => {}), /lease lost/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deduplicates source and follow-up; enforces one active run per task", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-store-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "first", "linear", "session-1", "delivery-1");
    assert.equal(store.createTask("app", "first", "linear", "session-1", "delivery-1").id, task.id);
    assert.equal(store.getRuns(task.id).length, 1);
    const first = store.claimRun(new Map([["app", 1]]));
    assert.ok(first);
    const followup = store.addInstruction(task.id, "second", "delivery-2");
    assert.equal(store.addInstruction(task.id, "second", "delivery-2").id, followup.id);
    assert.equal(store.claimRun(new Map([["app", 1]])), null);
    store.finishRun(first.id, "completed", "done", null);
    assert.equal(store.claimRun(new Map([["app", 1]]))?.id, followup.id);
    store.cancelTask(task.id);
    assert.equal(store.getTask(task.id)?.status, "cancelled");
    assert.ok(store.getEvents(task.id).length >= 4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("marks interrupted run failed but keeps task available for follow-up", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-store-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "work", "api", null, "key");
    assert.equal(store.createTask("app", "work", "api", null, "key").id, task.id);
    store.claimRun(new Map([["app", 1]]));
    store.failInterruptedRuns();
    assert.equal(store.getTask(task.id)?.status, "failed");
    assert.equal(store.addInstruction(task.id, "retry", "retry-key").status, "queued");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancel does not overwrite completed task", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-store-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "work", "api", null, "key");
    const run = store.claimRun(new Map([["app", 1]]));
    assert.ok(run);
    store.finishRun(run.id, "completed", "done", null);
    const eventsBefore = store.getEvents(task.id).length;
    store.cancelTask(task.id);
    assert.equal(store.getTask(task.id)?.status, "completed");
    assert.equal(store.getEvents(task.id).length, eventsBefore);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime identity and failure survive store restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-runtime-store-"));
  const path = join(dir, "state.db");
  const store = new Store(path);
  const task = store.createTask("app", "work", "api", null, "runtime-key");
  store.setRuntime(task.id, "devcontainer", "starting");
  store.setRuntime(task.id, "devcontainer", "failed", null, "setup failed");
  store.close();

  const reopened = new Store(path);
  try {
    assert.equal(reopened.getRuntime(task.id)?.status, "failed");
    assert.equal(reopened.getRuntime(task.id)?.error, "setup failed");
    reopened.setRuntime(task.id, "devcontainer", "ready", "abc123");
    assert.equal(reopened.getRuntime(task.id)?.resourceId, "abc123");
    reopened.setRuntime(task.id, "devcontainer", "stopped");
    assert.equal(reopened.getRuntime(task.id)?.resourceId, null);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tasks share one workspace session and native thread across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-agent-sessions-"));
  const path = join(dir, "state.db");
  const store = new Store(path);
  try {
    const first = store.createTask(
      "app",
      "first",
      "linear",
      "session-1",
      "one",
      "main",
      null,
      "issue-1",
    );
    const second = store.createTask(
      "app",
      "second",
      "linear",
      "session-2",
      "two",
      "main",
      null,
      "issue-1",
    );
    assert.equal(first.workspaceId, second.workspaceId);
    const firstSession = store.getAgentSessionForTask(first.id)!;
    const secondSession = store.getAgentSessionForTask(second.id)!;
    assert.equal(firstSession.id, secondSession.id);
    store.setThreadId(first.id, "codex-thread-1");
    store.saveConversationThread("source:thread", "conversation-thread-1");
    store.close();

    const reopened = new Store(path);
    try {
      assert.equal(reopened.getAgentSessionForTask(first.id)?.nativeId, "codex-thread-1");
      assert.equal(reopened.getAgentSessionForTask(second.id)?.nativeId, "codex-thread-1");
      assert.equal(
        reopened.getAgentSessionForConversation("source:thread")?.nativeId,
        "conversation-thread-1",
      );
      assert.equal(reopened.getAgentSessionForTask(first.id)?.id, firstSession.id);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("provider switch resets native thread within workspace session", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-provider-switch-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "work", "api", null, "provider-switch");
    store.claimRun(new Map([["app", 1]]));
    store.setThreadId(task.id, "codex-thread");
    const prior = store.getAgentSessionForTask(task.id)!;
    store.setAgentSessionProvider(task.id, "acp");
    const next = store.getAgentSessionForTask(task.id)!;
    assert.equal(next.id, prior.id);
    assert.equal(next.provider, "acp");
    assert.equal(next.nativeId, null);
    assert.equal(store.getTask(task.id)?.threadId, null);
    assert.equal(store.getAgentSessionsForWorkspace(task.workspaceId).length, 1);
    store.setThreadId(task.id, "acp-thread");
    store.setAgentSessionProvider(task.id, "codex");
    assert.equal(store.getAgentSessionForTask(task.id)?.id, prior.id);
    assert.equal(store.getAgentSessionForTask(task.id)?.nativeId, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conversation and task turns cannot run together on shared workspace", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-shared-session-lock-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const key = "linear:org:comment";
    const workspace = store.ensureConversationWorkspace(key, "app", "main");
    store.setConversationWorkspacePath(key, join(dir, "repo"));
    store.promoteConversationWorkspace(key, "linear:org:issue");
    const task = store.createTask(
      "app",
      "work",
      "linear",
      "session",
      "delivery",
      "main",
      null,
      "linear:org:issue",
    );
    assert.equal(task.workspaceId, workspace.id);
    store.claimConversationSession(key);
    assert.equal(store.claimRun(new Map([["app", 1]])), null);
    store.releaseConversationSession(key);
    const run = store.claimRun(new Map([["app", 1]]));
    assert.ok(run);
    assert.throws(() => store.claimConversationSession(key), /busy/);
    store.finishRun(run.id, "completed", "done", null);
    store.releaseConversationSession(key);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace owns checkout and runtime across task runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-workspace-store-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "work", "api", null, "workspace-key", "main");
    assert.notEqual(task.workspaceId, task.id);
    assert.deepEqual(store.getWorkspace(task.workspaceId), {
      id: task.workspaceId,
      projectId: "app",
      affinityKey: null,
      path: null,
      startRef: "main",
      initialBranch: `overlord/${task.id}`,
      status: "planned",
      createdAt: task.createdAt,
      updatedAt: task.createdAt,
    });
    const path = join(dir, "repo");
    store.setWorkspace(task.id, path);
    store.setRuntime(task.id, "devcontainer", "ready", "container-1");
    assert.equal(store.getTask(task.id)?.workspace, path);
    assert.equal(store.getRuntime(task.id)?.workspaceId, task.workspaceId);
    const run = store.claimRun(new Map([["app", 1]]));
    assert.ok(run);
    store.finishRun(run.id, "completed", "done", null);
    assert.equal(store.claimWorkspaceCleanup(store.getTask(task.id)!, "devcontainer"), true);
    assert.equal(store.getWorkspace(task.workspaceId)?.status, "cleaning");
    store.finishWorkspaceCleanup(task.id, path, "devcontainer");
    assert.equal(store.getWorkspace(task.workspaceId)?.status, "archived");
    assert.equal(store.getTask(task.id)?.workspace, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issue affinity shares workspace and session while runs stay separate", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-issue-workspace-"));
  const path = join(dir, "state.db");
  const store = new Store(path);
  try {
    const first = store.createTask(
      "app",
      "first",
      "linear",
      "session-1",
      "delivery-1",
      "main",
      null,
      "linear:org:issue-1",
    );
    const limits = new Map([
      ["app", 2],
      ["other", 0],
    ]);
    const active = store.claimRun(limits);
    assert.equal(active?.taskId, first.id);
    const second = store.createTask(
      "app",
      "second",
      "linear",
      "session-2",
      "delivery-2",
      "main",
      null,
      "linear:org:issue-1",
    );
    const otherIssue = store.createTask(
      "app",
      "other",
      "linear",
      "session-3",
      "delivery-3",
      "main",
      null,
      "linear:org:issue-2",
    );
    const otherProject = store.createTask(
      "other",
      "other",
      "linear",
      "session-4",
      "delivery-4",
      "main",
      null,
      "linear:org:issue-1",
    );
    assert.equal(first.workspaceId, second.workspaceId);
    assert.equal(
      store.getAgentSessionForTask(first.id)?.id,
      store.getAgentSessionForTask(second.id)?.id,
    );
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.workspaceId, otherIssue.workspaceId);
    assert.notEqual(first.workspaceId, otherProject.workspaceId);
    assert.equal(store.getTasksForWorkspace(first.workspaceId).length, 2);
    assert.equal(store.getAgentSessionsForWorkspace(first.workspaceId).length, 1);
    store.setWorkspace(first.id, join(dir, "shared-repo"));
    assert.equal(
      store.terminalTasksWithWorkspace().some((task) => task.workspaceId === first.workspaceId),
      false,
    );
    assert.equal(store.claimWorkspaceCleanup(store.getTask(first.id)!, "devcontainer"), false);

    assert.equal(store.claimRun(limits)?.taskId, otherIssue.id);
    assert.equal(store.claimRun(limits), null);
    store.finishRun(active!.id, "completed", "done", null);
    assert.equal(store.claimRun(limits)?.taskId, second.id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("existing task workspace uniqueness migrates without losing tasks", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-workspace-unique-"));
  const path = join(dir, "state.db");
  const old = new Database(path);
  old.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT UNIQUE,
      prompt TEXT NOT NULL, agent_selection TEXT, status TEXT NOT NULL,
      source_type TEXT NOT NULL, source_id TEXT, recipe_snapshot TEXT, thread_id TEXT,
      result TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(source_type, source_id)
    );
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT, start_ref TEXT,
      initial_branch TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  old
    .prepare("INSERT INTO workspaces VALUES (?,?,?,?,?,?,?,?)")
    .run("existing-workspace", "app", null, "main", "overlord/existing", "planned", now, now);
  old
    .prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      "existing",
      "app",
      "existing-workspace",
      "work",
      null,
      "completed",
      "linear",
      "session-old",
      null,
      null,
      null,
      null,
      now,
      now,
    );
  old.close();

  const store = new Store(path);
  try {
    assert.equal(store.getTask("existing")?.workspaceId, "existing-workspace");
    const first = store.createTask(
      "app",
      "first",
      "linear",
      "session-1",
      "delivery-1",
      "main",
      null,
      "linear:org:issue",
    );
    const second = store.createTask(
      "app",
      "second",
      "linear",
      "session-2",
      "delivery-2",
      "main",
      null,
      "linear:org:issue",
    );
    assert.equal(first.workspaceId, second.workspaceId);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy task paths and runtimes migrate into workspaces", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-workspace-migration-"));
  const path = join(dir, "state.db");
  const legacy = new Database(path);
  const now = new Date().toISOString();
  legacy.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, prompt TEXT NOT NULL,
      status TEXT NOT NULL, source_type TEXT NOT NULL, source_id TEXT,
      workspace TEXT, recipe_snapshot TEXT, thread_id TEXT, result TEXT,
      error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(source_type, source_id)
    );
    CREATE TABLE runtimes (
      task_id TEXT PRIMARY KEY, provider TEXT NOT NULL, resource_id TEXT,
      status TEXT NOT NULL, error TEXT, updated_at TEXT NOT NULL
    );
  `);
  legacy
    .prepare(
      `INSERT INTO tasks (id,project_id,prompt,status,source_type,workspace,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run("legacy-task", "app", "work", "failed", "api", join(dir, "repo"), now, now);
  legacy
    .prepare("INSERT INTO runtimes VALUES (?,?,?,?,?,?)")
    .run("legacy-task", "devcontainer", "container-1", "ready", null, now);
  legacy.close();

  const store = new Store(path);
  try {
    const task = store.getTask("legacy-task");
    assert.ok(task);
    assert.equal(task.workspaceId, "legacy-task");
    assert.equal(task.workspace, join(dir, "repo"));
    assert.equal(store.getWorkspace(task.workspaceId)?.status, "ready");
    assert.equal(store.getRuntime(task.id)?.workspaceId, task.workspaceId);
    assert.equal(store.getRuntime(task.id)?.resourceId, "container-1");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
