import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Coordinator } from "@overlord/core";
import { LinearAdapter } from "@overlord/linear";
import { LinearStore } from "@overlord/linear";
import { WorkspaceRunner } from "@overlord/core";
import { DevContainerEnvironment } from "@overlord/devcontainer";
import { Store } from "@overlord/core";
import { CodexAgent } from "@overlord/codex";

test("Linear follow-up waits for created session task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-adapter-"));
  const store = new Store(join(dir, "state.db"));
  const linearStore = new LinearStore(join(dir, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  const coordinator = new Coordinator(
    [
      {
        id: "project",
        repository: "https://example.com/repo.git",
        baseBranch: "main",
        recipePath: "overlord.yaml",
        maxConcurrentRuns: 1,
        publishPullRequest: false,
      },
    ],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DevContainerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
    async () => null,
  );
  await coordinator.stop();
  let releaseAcknowledgement: () => void = () => {};
  const acknowledgement = new Promise<void>((resolve) => {
    releaseAcknowledgement = resolve;
  });
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    [{ projectId: "project", linearProjectId: "linear-project" }],
    {},
    undefined,
    () => ({
      async createActivity(_sessionId, _type, body) {
        if (body.startsWith("Request received")) await acknowledgement;
      },
      async getSession() {
        return {
          id: "session-1",
          issue: {
            id: "issue-1",
            identifier: "ISS-1",
            title: "Fix",
            description: "Details",
            url: "https://example.com/issue",
            team: { id: "team-1" },
            project: { id: "linear-project" },
          },
        };
      },
      async setExternalUrls() {},
      async getOrganizationId() {
        return "org-1";
      },
    }),
  );
  try {
    assert.equal(
      adapter.receiveWebhook(
        "created",
        JSON.stringify({
          type: "AgentSessionEvent",
          action: "created",
          organizationId: "org-1",
          agentSession: { id: "session-1" },
          promptContext: "Initial task",
        }),
      ),
      true,
    );
    assert.equal(
      adapter.receiveWebhook(
        "prompted",
        JSON.stringify({
          type: "AgentSessionEvent",
          action: "prompted",
          organizationId: "org-1",
          agentSession: { id: "session-1" },
          agentActivity: { body: "More detail" },
        }),
      ),
      true,
    );
    assert.equal(store.getTaskBySource("linear", "session-1"), null);
    releaseAcknowledgement();
    for (
      let i = 0;
      i < 50 && store.getRuns(store.getTaskBySource("linear", "session-1")?.id ?? "").length < 2;
      i++
    )
      await delay(10);
    const task = store.getTaskBySource("linear", "session-1");
    assert.ok(task);
    assert.deepEqual(
      store.getRuns(task.id).map((run) => run.prompt),
      ["Initial task\n\nIssue ISS-1: Fix\nDetails", "More detail"],
    );
  } finally {
    releaseAcknowledgement();
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear response omits container-only file links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-links-"));
  const store = new Store(join(dir, "state.db"));
  const linearStore = new LinearStore(join(dir, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  linearStore.bindLinearSession("session-1", "org-1");
  const task = store.createTask("project", "Review", "linear", "session-1", "task-1");
  store.addEvent(task.id, null, "run.completed", "See [publisher](/workspaces/repo/pub.go:10)");
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DevContainerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
    async () => null,
  );
  await coordinator.stop();
  const sent: string[] = [];
  const adapter = new LinearAdapter(coordinator, store, linearStore, [], {}, undefined, () => ({
    async createActivity(_sessionId, _type, body) {
      sent.push(body);
    },
    async getSession() {
      throw new Error("unused");
    },
    async setExternalUrls() {},
    async getOrganizationId() {
      return "org-1";
    },
  }));

  try {
    for (let attempt = 0; attempt < 50 && sent.length === 0; attempt += 1) await delay(10);
    assert.deepEqual(sent, ["See publisher"]);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
