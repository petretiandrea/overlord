import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { ConversationCoordinator, Coordinator, RepositoryResolver } from "@overlord/core";
import { LinearAdapter } from "@overlord/linear";
import { LinearStore } from "@overlord/linear";
import { WorkspaceRunner } from "@overlord/core";
import { DockerEnvironment } from "@overlord/docker";
import { Store } from "@overlord/core";
import { CodexAgent } from "@overlord/codex";

test("new Linear session for same issue reuses existing project workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-reassigned-"));
  const database = join(dir, "state.db");
  const store = new Store(database);
  const linearStore = new LinearStore(database);
  linearStore.saveCredential("org-1", "token", null, null);
  const project = {
    id: "repo",
    repository: "https://github.com/acme/repo.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  store.saveProject(project);
  const coordinator = new Coordinator([project], store, {
    async prepare() {
      throw new Error("Existing checkout must be reused");
    },
    async inspectWorkspace() {
      return null;
    },
    async execute() {
      throw new Error("No runtime in routing test");
    },
    async stopWorkspace() {},
    async dispose() {},
  });
  await coordinator.stop();
  const previous = store.createTask(
    project.id,
    "Previous request",
    "linear",
    "old-session",
    "old-delivery",
    "main",
    null,
    "linear:org-1:issue-68",
    "feature/sbr-68",
    "project-execution",
  );
  store.setWorkspace(previous.id, join(dir, "old-repo"));
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    [{ projectId: project.id, teamId: "team-1" }],
    {},
    undefined,
    () => ({
      async createActivity() {},
      async getSession() {
        return {
          id: "new-session",
          issue: {
            id: "issue-68",
            identifier: "SBR-68",
            title: "Poll events",
            description: "Continue work",
            url: "https://linear.app/issue/SBR-68",
            team: { id: "team-1" },
            project: null,
            labels: [],
            linkedPullRequests: [],
            branchName: "feature/sbr-68",
          },
        };
      },
    }),
    undefined,
    {
      async runTurn() {
        throw new Error("Conversation must not create a second worktree");
      },
    },
  );
  try {
    adapter.receiveWebhook(
      "new-delivery",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        organizationId: "org-1",
        agentSession: { id: "new-session" },
        promptContext: "Continue SBR-68",
      }),
    );
    for (let i = 0; i < 100 && !store.getTaskBySource("linear", "new-session"); i++)
      await delay(10);
    const task = store.getTaskBySource("linear", "new-session");
    assert.ok(task);
    assert.equal(task.workspaceId, previous.workspaceId);
    assert.equal(task.requiredEnvironment, "project-execution");
    assert.equal(linearStore.pendingWebhooks().length, 0);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear exploratory issue stays conversational until repository and runtime are needed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-exploratory-"));
  const path = join(dir, "state.db");
  const store = new Store(path);
  const linearStore = new LinearStore(path);
  linearStore.saveCredential("org-1", "token", null, null);
  const project = {
    id: "backend",
    repository: "https://github.com/acme/backend.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  store.saveProject(project);
  const coordinator = new Coordinator(
    [project],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  const resolver = new RepositoryResolver({
    listProjects: () => coordinator.listProjects(),
    registerProject: () => {},
  });
  const requests: { prompt: string; projectId?: string; source?: { type: string; id: string } }[] =
    [];
  let finishFirst: () => void = () => {};
  const firstCanFinish = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const conversations = new ConversationCoordinator(
    store,
    {
      async runTurn(request, onEvent) {
        requests.push({
          prompt: request.prompt,
          projectId: request.projectId,
          source: request.source,
        });
        onEvent?.({ type: "turn.started" });
        if (requests.length === 1) await firstCanFinish;
        return request.projectId && !request.prompt.includes("Explore mapped")
          ? {
              reply: "Avvio analisi nel repository.",
              threadId: "thread-1",
              environmentRequest: {
                kind: "project-execution",
                title: "Analizza backend",
                description: "Esamina codice e test.",
              },
            }
          : { reply: `Analisi ${requests.length}`, threadId: "thread-1" };
      },
    },
    {
      async prepareConversation(workspaceId) {
        const workspace = join(dir, "work", workspaceId, "repo");
        mkdirSync(workspace, { recursive: true });
        return workspace;
      },
      async dispose() {},
    },
  );
  const replies: string[] = [];
  const progress: string[] = [];
  let selections = 0;
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    [],
    {},
    undefined,
    () => ({
      async createActivity(_sessionId, type, body) {
        if (type === "response") replies.push(body);
        else progress.push(body);
      },
      async getSession(sessionId) {
        return {
          id: sessionId,
          issue: {
            id:
              sessionId === "session-3"
                ? "issue-88"
                : sessionId === "session-4"
                  ? "issue-89"
                  : "issue-87",
            identifier:
              sessionId === "session-3"
                ? "SBR-88"
                : sessionId === "session-4"
                  ? "SBR-89"
                  : "SBR-87",
            title: "Esplora alternative",
            description: "Valuta opzioni",
            url: "https://linear.app/acme/issue/SBR-87",
            team: { id: "team-1" },
            project: { id: "unmapped" },
            labels: ["session-3", "session-4"].includes(sessionId) ? ["repo:backend"] : [],
            linkedPullRequests: [],
          },
        };
      },
      async requestProjectSelection() {
        selections++;
      },
      async requestRepositorySelection() {
        selections++;
      },
      async setExternalUrls() {},
      async getOrganizationId() {
        return "org-1";
      },
    }),
    resolver,
    conversations,
  );
  const send = (deliveryId: string, action: string, prompt: string, sessionId = "session-1") =>
    adapter.receiveWebhook(
      deliveryId,
      JSON.stringify({
        type: "AgentSessionEvent",
        action,
        organizationId: "org-1",
        agentSession: { id: sessionId },
        ...(action === "created" ? { promptContext: prompt } : { agentActivity: { body: prompt } }),
      }),
    );
  try {
    send("created", "created", "Explore SBR-87");
    send("follow-up", "prompted", "Confronta le opzioni");
    for (let i = 0; i < 100 && !progress.includes("Agente analizza il task"); i++) await delay(10);
    assert.ok(progress.includes("Agente analizza il task"));
    assert.equal(replies.length, 0);
    finishFirst();
    for (let i = 0; i < 100 && replies.length < 2; i++) await delay(10);
    assert.deepEqual(replies, ["Analisi 1", "Analisi 2"]);
    assert.deepEqual(requests[0].source, { type: "linear", id: "session-1" });
    assert.equal(selections, 0);
    assert.equal(store.getTaskBySource("linear", "session-1"), null);
    const workspace = store.getConversationWorkspace("linear:org-1:session-1");
    assert.ok(workspace?.path);
    assert.equal(workspace.projectId, null);

    send("unknown-repo", "prompted", "repo: acme/missing");
    for (let i = 0; i < 100 && selections < 1; i++) await delay(10);
    assert.equal(selections, 1);
    assert.equal(requests.length, 2);

    send("repo", "prompted", "acme/backend");
    for (let i = 0; i < 100 && !store.getTaskBySource("linear", "session-1"); i++) await delay(10);
    const task = store.getTaskBySource("linear", "session-1");
    assert.ok(task);
    assert.equal(task.workspaceId, workspace.id);
    assert.equal(task.requiredEnvironment, "project-execution");
    assert.equal(requests[2].projectId, "backend");
    assert.equal(selections, 1);
    assert.equal(replies[2], "Avvio analisi nel repository.");

    linearStore.savePendingRoute("session-2", "issue-87", "Explore older session", "repository");
    send("legacy-follow-up", "prompted", "Continua senza repository", "session-2");
    for (let i = 0; i < 100 && replies.length < 4; i++) await delay(10);
    assert.equal(replies[3], "Analisi 4");
    assert.equal(linearStore.getPendingRoute("session-2"), null);
    assert.ok(store.getConversationWorkspace("linear:org-1:session-2")?.path);

    send("mapped-created", "created", "Explore mapped", "session-3");
    for (let i = 0; i < 100 && replies.length < 5; i++) await delay(10);
    assert.equal(replies[4], "Analisi 5");
    assert.equal(requests[4].projectId, "backend");
    assert.equal(store.getTaskBySource("linear", "session-3"), null);
    const mappedWorkspace = store.getConversationWorkspace("linear:org-1:session-3");
    assert.ok(mappedWorkspace?.path);
    send("mapped-execute", "prompted", "Implementa ora", "session-3");
    for (let i = 0; i < 100 && !store.getTaskBySource("linear", "session-3"); i++) await delay(10);
    const mappedTask = store.getTaskBySource("linear", "session-3");
    assert.ok(mappedTask);
    assert.equal(mappedTask.workspaceId, mappedWorkspace.id);
    assert.equal(
      store.getAgentSessionForTask(mappedTask.id)?.id,
      store.getAgentSessionForConversation("linear:org-1:session-3")?.id,
    );

    linearStore.saveCommentMention(
      "comment-4",
      "Approved runtime",
      "reply-4",
      "issue-89",
      "Implement",
      "Do work",
    );
    send("approved-created", "created", "Implement approved request", "session-4");
    for (let i = 0; i < 100 && !store.getTaskBySource("linear", "session-4"); i++) await delay(10);
    assert.ok(store.getTaskBySource("linear", "session-4"));
    assert.equal(store.getConversationWorkspace("linear:org-1:session-4"), null);
  } finally {
    finishFirst();
    await adapter.close();
    await coordinator.stop();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
      },
    ],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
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
    { models: ["gpt-6.1-sol"] },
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
            labels: [
              "overlord:provider/codex",
              "overlord:model/gpt-6.1-sol",
              "overlord:effort/high",
            ],
            linkedPullRequests: ["https://github.com/acme/repo/pull/1012"],
          },
        };
      },
      async setExternalUrls() {},
      async requestProjectSelection() {},
      async requestRepositorySelection() {},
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
    assert.deepEqual(task.agentSelection, {
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "high",
    });
    assert.deepEqual(
      store.getRuns(task.id).map((run) => run.prompt),
      [
        "Initial task\n\nIssue ISS-1: Fix\nDetails\n\nLinked PR: https://github.com/acme/repo/pull/1012",
        "More detail\n\nLinked PR: https://github.com/acme/repo/pull/1012",
      ],
    );
    adapter.receiveWebhook(
      "created-second",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        organizationId: "org-1",
        agentSession: { id: "session-2" },
        promptContext: "Second delegation",
      }),
    );
    for (let i = 0; i < 50 && !store.getTaskBySource("linear", "session-2"); i++) await delay(10);
    const second = store.getTaskBySource("linear", "session-2");
    assert.ok(second);
    assert.notEqual(second.id, task.id);
    assert.equal(second.workspaceId, task.workspaceId);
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
  store.addEvent(task.id, null, "artifact.pr", "https://github.com/acme/repo/pull/1");
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const sent: string[] = [];
  const urls: string[] = [];
  const adapter = new LinearAdapter(coordinator, store, linearStore, [], {}, undefined, () => ({
    async createActivity(_sessionId, _type, body) {
      sent.push(body);
    },
    async getSession() {
      throw new Error("unused");
    },
    async setExternalUrls(_sessionId, links) {
      urls.push(...links.map((link) => link.url));
    },
    async requestProjectSelection() {},
    async requestRepositorySelection() {},
    async getOrganizationId() {
      return "org-1";
    },
  }));

  try {
    for (let attempt = 0; attempt < 50 && (sent.length === 0 || urls.length === 0); attempt += 1)
      await delay(10);
    assert.deepEqual(sent, ["See publisher"]);
    assert.deepEqual(urls, ["https://github.com/acme/repo/pull/1"]);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear receives workspace lifecycle and concise Codex actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-progress-"));
  const database = join(dir, "state.db");
  const store = new Store(database);
  const linearStore = new LinearStore(database);
  linearStore.saveCredential("org-1", "token", null, null);
  linearStore.bindLinearSession("session-1", "org-1");
  const task = store.createTask("project", "Review", "linear", "session-1", "task-1");
  const events = [
    ["run.started", ""],
    ["run.progress", "repository.clone"],
    ["run.progress", "container.provisioning:60"],
    [
      "agent.event",
      JSON.stringify({
        type: "item.started",
        item: { type: "command_execution", command: "GH_TOKEN=secret git push origin branch" },
      }),
    ],
    [
      "agent.event",
      JSON.stringify({
        type: "item.completed",
        item: { type: "file_change", changes: [{ path: "a" }, { path: "b" }] },
      }),
    ],
    ["workspace.cleaning", "private/path"],
    ["workspace.archived", ""],
    ["runtime.stopped", ""],
  ] as const;
  for (const [type, body] of events) store.addEvent(task.id, null, type, body);
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const sent: { type: string; body: string }[] = [];
  const adapter = new LinearAdapter(coordinator, store, linearStore, [], {}, undefined, () => ({
    async createActivity(_sessionId, type, body) {
      sent.push({ type, body });
    },
    async getSession() {
      throw new Error("unused");
    },
    async setExternalUrls() {},
    async requestProjectSelection() {},
    async requestRepositorySelection() {},
    async getOrganizationId() {
      return "org-1";
    },
  }));

  try {
    for (let attempt = 0; attempt < 100 && sent.length < events.length; attempt++) await delay(10);
    assert.deepEqual(sent, [
      { type: "thought", body: "Task avviato" },
      { type: "thought", body: "Clonazione repository Git condiviso" },
      { type: "thought", body: "Ambiente in preparazione da 60s" },
      { type: "action", body: "Agente pubblica branch" },
      { type: "action", body: "Agente modifica 2 file" },
      { type: "thought", body: "Arresto container e rimozione worktree" },
      { type: "thought", body: "Workspace archiviato; branch conservato" },
      { type: "thought", body: "Dev Container fermato" },
    ]);
    assert.equal(linearStore.pendingLinearEvents().length, 0);
    assert.equal(JSON.stringify(sent).includes("secret"), false);
    assert.equal(JSON.stringify(sent).includes("private/path"), false);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear asks for project, validates choice, and reuses issue route", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-routing-"));
  const store = new Store(join(dir, "state.db"));
  const linearStore = new LinearStore(join(dir, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  const projects = ["alpha", "beta"].map((id) => ({
    id,
    repository: `https://example.com/${id}.git`,
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  }));
  const coordinator = new Coordinator(
    projects,
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const selections: string[][] = [];
  const adapter = new LinearAdapter(coordinator, store, linearStore, [], {}, undefined, () => ({
    async createActivity() {},
    async requestProjectSelection(_sessionId, ids) {
      selections.push(ids);
    },
    async requestRepositorySelection() {},
    async getSession(sessionId) {
      return {
        id: sessionId,
        issue: {
          id: "issue-1",
          identifier: "ISS-1",
          branchName: "dev/iss-1-fix",
          title: "Fix",
          description: "Details",
          url: "https://example.com/issue",
          team: { id: "team-1" },
          project: null,
          labels: [],
        },
      };
    },
    async setExternalUrls() {},
    async getOrganizationId() {
      return "org-1";
    },
  }));
  const send = (id: string, sessionId: string, action: string, body?: string) => {
    adapter.receiveWebhook(
      id,
      JSON.stringify({
        type: "AgentSessionEvent",
        action,
        organizationId: "org-1",
        agentSession: { id: sessionId },
        promptContext: "Initial task",
        agentActivity: body ? { content: { type: "prompt", body } } : undefined,
      }),
    );
  };
  const until = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++) await delay(10);
    assert.ok(condition());
  };
  try {
    send("created-1", "session-1", "created");
    await until(() => selections.length === 1);
    assert.deepEqual(selections[0], ["alpha", "beta"]);
    assert.equal(store.getTaskBySource("linear", "session-1"), null);
    const reopenedPending = new LinearStore(join(dir, "state.db"));
    assert.equal(
      reopenedPending.getPendingRoute("session-1")?.prompt,
      "Initial task\n\nIssue ISS-1: Fix\nDetails",
    );
    reopenedPending.close();

    send("invalid", "session-1", "prompted", "unknown");
    await until(() => selections.length === 2);
    assert.equal(store.getTaskBySource("linear", "session-1"), null);

    send("selected", "session-1", "prompted", "beta");
    await until(() => Boolean(store.getTaskBySource("linear", "session-1")));
    assert.equal(store.getTaskBySource("linear", "session-1")?.projectId, "beta");
    assert.equal(
      store.getWorkspace(store.getTaskBySource("linear", "session-1")!.workspaceId)?.initialBranch,
      "dev/iss-1-fix",
    );
    assert.equal(linearStore.getIssueRoute("org-1", "issue-1"), "beta");
    const reopenedRoute = new LinearStore(join(dir, "state.db"));
    assert.equal(reopenedRoute.getIssueRoute("org-1", "issue-1"), "beta");
    reopenedRoute.close();

    send("created-2", "session-2", "created");
    await until(() => Boolean(store.getTaskBySource("linear", "session-2")));
    assert.equal(store.getTaskBySource("linear", "session-2")?.projectId, "beta");
    assert.equal(
      store.getTaskBySource("linear", "session-2")?.workspaceId,
      store.getTaskBySource("linear", "session-1")?.workspaceId,
    );
    assert.equal(selections.length, 2);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear repo hint imports matching GitHub repository before creating task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-discovery-"));
  const store = new Store(join(dir, "state.db"));
  const linearStore = new LinearStore(join(dir, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const repositorySelections: string[][] = [];
  const resolver = new RepositoryResolver(
    {
      listProjects: () => coordinator.listProjects(),
      registerProject: (project) => {
        store.saveProject(project);
        coordinator.upsertProject(project);
      },
    },
    {
      async listRepositories() {
        return [
          {
            fullName: "acme/new-repo",
            cloneUrl: "https://github.com/acme/new-repo.git",
            defaultBranch: "develop",
          },
          {
            fullName: "acme/another-repo",
            cloneUrl: "https://github.com/acme/another-repo.git",
            defaultBranch: "main",
          },
        ];
      },
    },
  );
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    [],
    {},
    undefined,
    () => ({
      async createActivity() {},
      async getSession(sessionId) {
        return {
          id: sessionId,
          issue: {
            id:
              sessionId === "session-1"
                ? "issue-1"
                : sessionId === "session-2"
                  ? "issue-2"
                  : "issue-3",
            identifier: "ISS-1",
            branchName: "dev/iss-1-build-feature",
            title: "Build feature",
            description: "Build feature",
            url: "https://example.com/issue",
            team: { id: "team-1" },
            project:
              sessionId === "session-1"
                ? null
                : {
                    id: "linear-project",
                    name: sessionId === "session-2" ? "another-repo" : "unknown",
                  },
            labels: [],
            linkedPullRequests:
              sessionId === "session-1" ? ["https://github.com/acme/new-repo/pull/1012"] : [],
          },
        };
      },
      async setExternalUrls() {},
      async requestProjectSelection() {
        assert.fail("Repository should resolve without selection");
      },
      async requestRepositorySelection(_sessionId, repositories) {
        repositorySelections.push(repositories);
      },
      async getOrganizationId() {
        return "org-1";
      },
    }),
    resolver,
  );
  try {
    adapter.receiveWebhook(
      "created-1",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        organizationId: "org-1",
        agentSession: { id: "session-1" },
        promptContext: "Build feature",
      }),
    );
    for (let attempt = 0; attempt < 100 && !store.getTaskBySource("linear", "session-1"); attempt++)
      await delay(10);
    assert.equal(store.getTaskBySource("linear", "session-1")?.projectId, "acme-new-repo");
    assert.equal(
      store.getWorkspace(store.getTaskBySource("linear", "session-1")!.workspaceId)?.initialBranch,
      "dev/iss-1-build-feature",
    );
    assert.equal(store.listProjects()[0]?.baseBranch, "develop");
    assert.equal(linearStore.getIssueRoute("org-1", "issue-1"), "acme-new-repo");

    adapter.receiveWebhook(
      "created-2",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        organizationId: "org-1",
        agentSession: { id: "session-2" },
        promptContext: "Build feature",
      }),
    );
    for (let attempt = 0; attempt < 100 && !store.getTaskBySource("linear", "session-2"); attempt++)
      await delay(10);
    assert.equal(store.getTaskBySource("linear", "session-2")?.projectId, "acme-another-repo");

    adapter.receiveWebhook(
      "created-3",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        organizationId: "org-1",
        agentSession: { id: "session-3" },
        promptContext: "Original request",
      }),
    );
    for (let attempt = 0; attempt < 100 && repositorySelections.length < 1; attempt++)
      await delay(10);
    assert.deepEqual(repositorySelections[0], ["acme/another-repo", "acme/new-repo"]);
    assert.equal(store.getTaskBySource("linear", "session-3"), null);
    assert.equal(linearStore.getPendingRoute("session-3")?.kind, "repository");

    const respond = (deliveryId: string, body: string) =>
      adapter.receiveWebhook(
        deliveryId,
        JSON.stringify({
          type: "AgentSessionEvent",
          action: "prompted",
          organizationId: "org-1",
          agentSession: { id: "session-3" },
          agentActivity: { content: { body } },
        }),
      );
    respond("invalid-3", "other/missing");
    for (let attempt = 0; attempt < 100 && repositorySelections.length < 2; attempt++)
      await delay(10);
    assert.equal(store.getTaskBySource("linear", "session-3"), null);
    respond("selected-3", "repo: acme/new-repo");
    for (let attempt = 0; attempt < 100 && !store.getTaskBySource("linear", "session-3"); attempt++)
      await delay(10);
    assert.equal(store.getTaskBySource("linear", "session-3")?.projectId, "acme-new-repo");
    assert.equal(linearStore.getIssueRoute("org-1", "issue-3"), "acme-new-repo");
    assert.match(store.getTaskBySource("linear", "session-3")?.prompt ?? "", /Original request/);
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear parent repository overrides stale route and retargets existing session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-parent-route-"));
  const store = new Store(join(dir, "state.db"));
  const linearStore = new LinearStore(join(dir, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  const projects = ["wrong", "right"].map((id) => ({
    id,
    repository: `https://github.com/acme/${id}.git`,
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  }));
  const coordinator = new Coordinator(
    projects,
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const resolver = new RepositoryResolver({
    listProjects: () => coordinator.listProjects(),
    registerProject: (project) => coordinator.upsertProject(project),
  });
  const parent =
    '<parent-issue identifier="ISS-1"><description>[repo: https://github.com/acme/right](https://github.com/acme/right)</description></parent-issue>';
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    [{ projectId: "wrong", linearProjectId: "linear-project" }],
    {},
    undefined,
    () => ({
      async createActivity() {},
      async getSession(sessionId) {
        return {
          id: sessionId,
          issue: {
            id: sessionId === "existing" ? "issue-old" : "issue-new",
            identifier: "ISS-2",
            branchName: "overlord/iss-2",
            title: "Change",
            description: "Implement change",
            url: "https://example.com/issue",
            team: { id: "team-1" },
            project: { id: "linear-project" },
            labels: [],
            linkedPullRequests: [],
          },
        };
      },
      async setExternalUrls() {},
      async requestProjectSelection() {
        assert.fail("Expected repository route");
      },
      async requestRepositorySelection() {
        assert.fail("Expected repository route");
      },
      async getOrganizationId() {
        return "org-1";
      },
    }),
    resolver,
  );
  try {
    linearStore.saveIssueRoute("org-1", "issue-new", "wrong");
    adapter.receiveWebhook(
      "new",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        organizationId: "org-1",
        agentSession: { id: "new-session" },
        promptContext: parent,
      }),
    );
    for (let i = 0; i < 100 && !store.getTaskBySource("linear", "new-session"); i++)
      await delay(10);
    assert.equal(store.getTaskBySource("linear", "new-session")?.projectId, "right");
    assert.equal(linearStore.getIssueRoute("org-1", "issue-new"), "right");

    const old = store.createTask(
      "wrong",
      parent,
      "linear",
      "existing",
      "initial",
      "main",
      null,
      "linear:org-1:issue-old",
      "overlord/iss-2",
    );
    store.finishRun(store.getRuns(old.id)[0].id, "completed", "done", null);
    linearStore.saveIssueRoute("org-1", "issue-old", "wrong");
    adapter.receiveWebhook(
      "follow-up",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "prompted",
        organizationId: "org-1",
        agentSession: { id: "existing" },
        agentActivity: { body: "Continue" },
      }),
    );
    for (let i = 0; i < 100 && store.getRuns(old.id).length < 2; i++) await delay(10);
    const rerouted = store.getTask(old.id)!;
    assert.equal(rerouted.projectId, "right");
    assert.notEqual(rerouted.workspaceId, old.workspaceId);
    assert.equal(store.getWorkspace(rerouted.workspaceId)?.projectId, "right");
    assert.match(store.getRuns(old.id)[1].prompt, /Repository routing corrected/);
    assert.match(store.getRuns(old.id)[1].prompt, /Continue/);
    assert.equal(linearStore.getIssueRoute("org-1", "issue-old"), "right");
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear prompt resumes a stopped session instead of staying in thinking", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-resume-"));
  const store = new Store(join(dir, "state.db"));
  const linearStore = new LinearStore(join(dir, "state.db"));
  linearStore.saveCredential("org-1", "token", null, null);
  const project = {
    id: "repo",
    repository: "https://github.com/acme/repo.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  const coordinator = new Coordinator(
    [project],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const task = store.createTask("repo", "Initial", "linear", "session-1", "initial");
  const activities: string[] = [];
  const adapter = new LinearAdapter(coordinator, store, linearStore, [], {}, undefined, () => ({
    async createActivity(_sessionId, _type, body) {
      activities.push(body);
    },
    async getSession() {
      return {
        id: "session-1",
        issue: {
          id: "issue-1",
          identifier: "ISS-1",
          title: "Task",
          description: "Details",
          url: "https://example.com/issue",
          team: { id: "team-1" },
          project: null,
          labels: [],
          linkedPullRequests: [],
        },
      };
    },
    async setExternalUrls() {},
    async requestProjectSelection() {},
    async requestRepositorySelection() {},
    async getOrganizationId() {
      return "org-1";
    },
  }));
  try {
    adapter.receiveWebhook(
      "stop",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "prompted",
        organizationId: "org-1",
        agentSession: { id: "session-1" },
        agentActivity: { signal: "stop" },
      }),
    );
    assert.equal(store.getTask(task.id)?.status, "cancelled");
    assert.equal(linearStore.isLinearSessionStopped("session-1"), true);
    adapter.receiveWebhook(
      "resume",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "prompted",
        organizationId: "org-1",
        agentSession: { id: "session-1" },
        agentActivity: { body: "Continue" },
      }),
    );
    for (let i = 0; i < 100 && store.getRuns(task.id).length < 2; i++) await delay(10);
    assert.equal(store.getTask(task.id)?.status, "queued");
    assert.equal(store.getRuns(task.id)[1]?.prompt, "Continue");
    assert.equal(linearStore.isLinearSessionStopped("session-1"), false);
    assert.ok(activities.includes("Richiesta ricevuta"));
    store.cancelTask(task.id);
    adapter.receiveWebhook(
      "resume-after-abort",
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "prompted",
        organizationId: "org-1",
        agentSession: { id: "session-1" },
        agentActivity: { body: "Retry after abort" },
      }),
    );
    for (let i = 0; i < 100 && store.getRuns(task.id).length < 3; i++) await delay(10);
    assert.equal(store.getRuns(task.id)[2]?.prompt, "Retry after abort");
    assert.equal(store.getTask(task.id)?.status, "queued");
  } finally {
    await adapter.close();
    linearStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
