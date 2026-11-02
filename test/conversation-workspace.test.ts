import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConversationCoordinator, Store, WorkspaceRunner, type Project } from "@overlord/core";

test("conversation checkout survives turns and becomes issue task workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-conversation-workspace-"));
  const repository = join(root, "source");
  const store = new Store(join(root, "state.db"));
  try {
    execFileSync("git", ["init", "-b", "main", repository]);
    writeFileSync(join(repository, "README.md"), "workspace marker\n");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "start",
    ]);
    const project: Project = {
      id: "demo",
      repository,
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };
    store.saveProject(project);
    const runner = new WorkspaceRunner(
      join(root, "workspaces"),
      {
        async inspect() {
          return null;
        },
        async start() {
          throw new Error("Runtime should not start");
        },
        async stop() {},
      },
      {
        async run() {
          throw new Error("Agent should not start");
        },
      },
    );
    const paths: string[] = [];
    const platform = new ConversationCoordinator(
      store,
      {
        async runTurn(request, onEvent) {
          paths.push(request.workspace!);
          onEvent?.({
            type: "item.completed",
            item: { type: "command_execution", command: "secret", exit_code: 0 },
          });
          assert.equal(
            readFileSync(join(request.workspace!, "README.md"), "utf8").trim(),
            "workspace marker",
          );
          return { reply: "ready", threadId: "native-thread" };
        },
      },
      runner,
    );
    const request = { projectId: project.id, repository, baseBranch: "main", prompt: "inspect" };
    await platform.runTurn("linear:org:comment-thread", request, "first");
    await platform.runTurn("linear:org:comment-thread", request, "second");
    assert.equal(paths.length, 2);
    assert.equal(paths[0], paths[1]);
    const workspace = store.getConversationWorkspace("linear:org:comment-thread")!;
    assert.equal(workspace.path, paths[0]);
    assert.throws(
      () => store.ensureConversationWorkspace("linear:org:comment-thread", null, null),
      /mapping changed/,
    );
    assert.equal(
      store.getAgentSessionForConversation("linear:org:comment-thread")?.workspaceId,
      workspace.id,
    );
    assert.equal(store.listWorkspaceActions(workspace.id).length, 2);
    assert.doesNotMatch(store.listWorkspaceActions(workspace.id)[0].body, /secret/);
    store.promoteConversationWorkspace("linear:org:comment-thread", "linear:org:issue");
    const task = store.createTask(
      "demo",
      "change",
      "linear",
      "session",
      "delivery",
      "main",
      null,
      "linear:org:issue",
    );
    assert.equal(task.workspaceId, workspace.id);
    store.addEvent(
      task.id,
      null,
      "agent.action",
      JSON.stringify({ kind: "files", phase: "completed", label: "Modifica file" }),
    );
    assert.equal(store.listWorkspaceActions(workspace.id).length, 3);
    assert.equal(
      store.getAgentSessionForTask(task.id)?.id,
      store.getAgentSessionForConversation("linear:org:comment-thread")?.id,
    );
    assert.equal(store.getAgentSessionForTask(task.id)?.nativeId, "native-thread");
    assert.equal(store.getAgentSessionsForWorkspace(workspace.id).length, 1);
    assert.equal(await runner.prepare(workspace.id, project), paths[0]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("standalone conversation workspace expires without touching task workspaces", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-standalone-workspace-"));
  const store = new Store(join(root, "state.db"));
  const platform = new ConversationCoordinator(
    store,
    {
      async runTurn() {
        return { reply: "done", threadId: "native-thread" };
      },
    },
    {
      async prepareConversation(id) {
        const path = join(root, "workspaces", id, "repo");
        mkdirSync(path, { recursive: true });
        return path;
      },
      async dispose(path) {
        rmSync(join(path, ".."), { recursive: true, force: true });
      },
    },
  );
  try {
    await platform.runTurn("standalone:session", { prompt: "hello" }, "turn-1");
    const workspace = store.getConversationWorkspace("standalone:session")!;
    assert.equal(workspace.projectId, null);
    assert.equal(store.getWorkspaceRuntime(workspace.id)?.status, "stopped");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await platform.cleanupExpired(0);
    assert.equal(store.getConversationWorkspace("standalone:session"), null);
    assert.equal(store.getWorkspace(workspace.id)?.status, "archived");
    assert.equal(store.getConversationThread("standalone:session"), null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup claim resumes after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-cleanup-recovery-"));
  const database = join(root, "state.db");
  let store = new Store(database);
  try {
    const workspace = store.ensureConversationWorkspace("recover:session", null, null);
    assert.equal(store.claimConversationCleanup(workspace), true);
    store.close();
    store = new Store(database);
    store.recoverConversationRuntimes();
    assert.equal(store.getConversationWorkspace("recover:session")?.status, "planned");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("interrupted conversation releases workspace session after restart", () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-conversation-session-recovery-"));
  const database = join(root, "state.db");
  let store = new Store(database);
  try {
    store.ensureConversationWorkspace("recover:thread", null, null);
    store.claimConversationSession("recover:thread");
    store.close();
    store = new Store(database);
    store.recoverConversationRuntimes();
    assert.equal(store.getAgentSessionForConversation("recover:thread")?.status, "interrupted");
    store.claimConversationSession("recover:thread");
    store.releaseConversationSession("recover:thread");
    assert.equal(store.getAgentSessionForConversation("recover:thread")?.status, "idle");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
