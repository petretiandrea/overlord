import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { AgentStore } from "@overlord/core";
import { EnvironmentService, ExecutionScheduler } from "@overlord/core/application";
import { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import {
  LinearAdapter,
  LinearStore,
  LinearExecutionPublisher,
  type LinearAgentClient,
} from "@overlord/linear";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";
import { FileBindingConfigurationStore } from "../src/orchestration-config-store.js";
import { orchestrationConfigSchema } from "../src/orchestration-config.js";
import { UnifiedWorkService, unifiedWorkHttp } from "../src/unified-work.js";
import { createLinearIntake } from "../src/unified-linear.js";
import { createOverlordServer } from "../src/server.js";
import { config } from "./fixtures/orchestration.js";
import { event } from "./fixtures/orchestration.js";
import { FakeBackend } from "./fixtures/environments.js";
import { FakeRuntime } from "./fixtures/executions.js";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "overlord-single-"));
  const database = join(directory, "state.db");
  const path = join(directory, "orchestration.json");
  const raw = config();
  raw.agents[0].runtime = "runtime-x";
  raw.workspaces = [
    {
      id: "empty",
      version: 1,
      provider: "directory",
      isolation: "per_work",
    },
  ];
  raw.environments = [
    { id: "docker", version: 1, backend: "docker", capabilities: ["exec"], configuration: {} },
  ];
  raw.integrations.push({
    id: "manual",
    provider: "manual",
    eventTypes: ["work.requested", "input.received"],
    createWorkOn: ["work.requested"],
  });
  raw.integrations[0].id = "linear:org";
  raw.integrations[0].eventTypes = ["work.requested", "input.received", "work.cancel.requested"];
  raw.bindings = [
    {
      ...raw.bindings[0],
      integrationId: "linear:org",
      workspaceId: "empty",
      environmentId: "docker",
      match: {},
    },
  ];
  const settings = orchestrationConfigSchema.parse({
    ...raw,
    environmentManagement: { enabled: true },
    execution: { enabled: true, allowedCredentials: ["linear.write"] },
  });
  await writeFile(path, JSON.stringify(settings));
  const configuration = new FileBindingConfigurationStore(path, settings);
  const repository = new SqliteExecutionRepository(database);
  const store = new AgentStore(database);
  const linearStore = new LinearStore(database);
  const files = new DirectoryWorkspaces(join(directory, "files"), join(directory, "archives"));
  const resources = new EnvironmentService(
    repository,
    new Map([["docker", new FakeBackend("docker")]]),
    files,
    randomUUID,
    (value) => value,
  );
  const runtime = new FakeRuntime();
  const scheduler = new ExecutionScheduler(
    repository,
    resources,
    new Map([["runtime-x", runtime]]),
    new Map(),
    {
      async load() {
        return "Trusted instructions";
      },
    },
    randomUUID,
    settings.execution,
  );
  const service = new UnifiedWorkService(repository, configuration, scheduler);
  return {
    directory,
    database,
    path,
    settings,
    configuration,
    repository,
    store,
    linearStore,
    files,
    resources,
    runtime,
    scheduler,
    service,
    async close() {
      await scheduler.close();
      linearStore.close();
      repository.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
const manual = {
  prompt: "Research requested",
  agentId: "developer",
  workspaceId: "empty",
  environmentId: "docker",
  idempotencyKey: "request-one",
};

for (const status of ["failed", "needs_attention"] as const)
  test(`new input resumes ${status} Work and includes failed context once`, async () => {
    const f = await fixture();
    try {
      const work = await f.service.create(manual);
      f.runtime.run = async () => {
        throw new ExecutionFailure("task", "CI failed");
      };
      await f.scheduler.tick();
      await f.scheduler.drain();
      const failed = f.repository.getWork(work.id)!;
      failed.status = status;
      f.repository.saveWorkState(failed);
      f.runtime.run = async () => ({ output: "fixed", handle: null });
      await f.service.followUp(work.id, "Retry with corrected CI", "corrected-ci");
      await f.service.followUp(work.id, "Retry with corrected CI", "corrected-ci");
      await f.scheduler.tick();
      await f.scheduler.drain();
      await f.scheduler.tick();
      await f.scheduler.drain();
      assert.equal(f.runtime.calls.length, 2);
      assert.match(f.runtime.calls[1].request.context, /Research requested/);
      assert.match(f.runtime.calls[1].request.context, /Retry with corrected CI/);
      assert.equal(f.repository.getExecutionSession(work.id).consumedThrough, 2);
    } finally {
      await f.close();
    }
  });

test("manual Work needs objective, agent and environment; storage resolves automatically and request fields are strict", async () => {
  const f = await fixture();
  try {
    const request = {
      prompt: manual.prompt,
      agentId: manual.agentId,
      environmentId: manual.environmentId,
      idempotencyKey: manual.idempotencyKey,
    };
    const work = await f.service.create(request);
    assert.equal(work.route.workspace.id, "empty");
    assert.equal(work.resource.title, request.prompt);
    assert.equal(f.runtime.calls.length, 0);
    await assert.rejects(
      f.service.create({ ...request, outcome: "pull-request" }),
      /Richiesta lavoro non valida/,
    );
    assert.equal(f.repository.listWorks().length, 1);
  } finally {
    await f.close();
  }
});

test("manual and signed-normalized Linear use one durable scheduler, pin routes and preserve files", async () => {
  const f = await fixture();
  let adapter: LinearAdapter | undefined;
  try {
    const first = await f.service.create(manual);
    assert.equal((await f.service.create(manual)).id, first.id);
    await assert.rejects(f.service.create({ ...manual, prompt: "Changed" }), /già usata/);
    await f.service.followUp(first.id, "Continue research", "follow-one");
    await f.service.followUp(first.id, "Continue research", "follow-one");
    assert.equal(f.repository.listInputs(first.id).length, 2);
    f.linearStore.saveCredential("org", "fixture", null, null);
    const bridge = createLinearIntake(f.service, f.linearStore, new Map());
    adapter = new LinearAdapter(
      f.linearStore,
      {
        clientId: "fixture",
        clientSecret: "fixture",
        redirectUri: "https://example.com/linear/callback",
      },
      bridge,
      undefined,
      () =>
        ({
          async getSession() {
            return {
              id: "session",
              issue: {
                id: "issue",
                identifier: "OVL-1",
                title: "Fix",
                description: "Fix issue",
                team: { id: "team" },
                project: null,
              },
            };
          },
        }) as LinearAgentClient,
    );
    const payload = {
      type: "AgentSessionEvent",
      action: "created",
      organizationId: "org",
      agentSession: { id: "session", issue: { id: "issue" } },
      promptContext: "Fix issue",
    };
    // No acknowledgement/provider network call in test.
    adapter.executionClient = async () =>
      ({ async createActivity() {}, async addSessionExternalUrl() {} }) as Awaited<
        ReturnType<LinearAdapter["executionClient"]>
      >;
    await bridge.ingest(payload, "delivery-one", adapter);
    await bridge.ingest(payload, "delivery-one", adapter);
    const issue = f.repository.findWork("linear:org", {
      provider: "linear",
      type: "issue",
      id: "issue",
    })!;
    assert.ok(issue);
    assert.equal(f.repository.listInputs(issue.id).length, 1);
    await bridge.ingest(
      {
        type: "AppUserNotification",
        action: "projectCommentMention",
        organizationId: "org",
        notification: {
          projectId: "project",
          commentId: "thread",
          comment: { body: "Review project" },
        },
      },
      "delivery-mention",
      adapter,
    );
    assert.equal(f.repository.listWorks().length, 3);
    await f.configuration.update("alpha", { ...f.settings.bindings[0], priority: 71 }, 1);
    await f.service.followUp(issue.id, "Follow-up", "follow-linear");
    assert.equal(f.repository.getWork(issue.id)?.route.bindingVersion, 1);
    for (let i = 0; i < 6; i++) {
      await f.scheduler.tick();
      await f.scheduler.drain();
    }
    assert.equal(f.runtime.calls.length, 5);
    assert.ok(f.repository.listWorks().every((work) => work.status === "waiting"));
    const workspace = f.resources.workspace(first.id)!;
    await writeFile(join(workspace.location, "dirty.txt"), "preserved");
    const archived = await f.files.archive(first, workspace, AbortSignal.timeout(5000));
    const restored = await f.files.restore(first, archived, AbortSignal.timeout(5000));
    assert.equal(await readFile(join(restored.location, "dirty.txt"), "utf8"), "preserved");
    await assert.rejects(
      f.files.archive({ ...first, id: "other" }, workspace, AbortSignal.timeout(5000)),
      /ownership/,
    );
    adapter.executionSession = async () => {
      throw new Error("Cancellation fetched provider");
    };
    await bridge.ingest(
      { ...payload, action: "prompted", agentActivity: { signal: "stop" } },
      "stop",
      adapter,
    );
    assert.equal(f.repository.getWork(issue.id)?.status, "canceled");
  } finally {
    await adapter?.close();
    await f.close();
  }
});

test("single-engine HTTP requires auth, retires old routes and stores manual input without invoking runtime", async () => {
  const f = await fixture();
  const server = createOverlordServer(f.store, { apiToken: "fixture" }, [
    { protectedRouter: unifiedWorkHttp(f.service, f.resources), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
  try {
    assert.equal((await fetch(url + "/work")).status, 401);
    for (const path of ["/trigger-rules", "/tasks"]) {
      assert.equal((await fetch(url + path, { headers })).status, 404);
    }
    const created = await fetch(url + "/work", {
      method: "POST",
      headers,
      body: JSON.stringify(manual),
    });
    assert.equal(created.status, 202);
    const work = (await created.json()) as { id: string };
    assert.equal((await fetch(url + "/work/" + work.id, { headers })).status, 200);
    const rows = (await (await fetch(url + "/work", { headers })).json()) as {
      id: string;
      title: string;
      pendingInputs: number;
    }[];
    assert.equal(rows.find((row) => row.id === work.id)?.pendingInputs, 1);
    assert.equal(rows.find((row) => row.id === work.id)?.title, manual.prompt);
    assert.equal(f.runtime.calls.length, 0);
    assert.equal(
      (
        await fetch(url + "/work", {
          method: "POST",
          headers,
          body: JSON.stringify({ ...manual, agentId: "missing" }),
        })
      ).status,
      422,
    );
    assert.equal((await fetch(url + "/history/works", { headers })).status, 404);
    const missing = event({
      id: "unassigned",
      integrationId: "linear:org",
      providerEventId: "unassigned",
      context: { project: "elsewhere" },
    });
    await f.configuration.update(
      "alpha",
      { ...f.settings.bindings[0], match: { project: "project-only" } },
      1,
    );
    assert.equal(
      (await f.service.ingest(missing, JSON.stringify(missing))).record.status,
      "unroutable",
    );
    assert.equal(
      ((await (await fetch(url + "/routing/unassigned", { headers })).json()) as unknown[]).length,
      1,
    );
    await f.configuration.update("alpha", f.settings.bindings[0], 2);
    assert.equal(
      (
        await fetch(url + "/routing/events/unassigned/retry", {
          method: "POST",
          headers,
          body: "{}",
        })
      ).status,
      202,
    );
    assert.equal(
      ((await (await fetch(url + "/routing/unassigned", { headers })).json()) as unknown[]).length,
      0,
    );
    assert.equal(
      (
        await fetch(url + "/routing/events/unassigned/retry", {
          method: "POST",
          headers,
          body: "{}",
        })
      ).status,
      200,
    );
    assert.equal(
      f.repository.listInputs(f.repository.findWork("linear:org", missing.resource)!.id).length,
      1,
    );
  } finally {
    await server.close();
    await f.close();
  }
});

test("OAuth Linear reply ledger prevents duplicate and uncertain writes", async () => {
  const f = await fixture();
  let calls = 0;
  try {
    const client = {
      async createActivity() {
        calls++;
      },
      async createIssueCommentWithId() {
        calls++;
      },
      async createProjectComment() {
        calls++;
      },
    };
    const publisher = new LinearExecutionPublisher(
      "org",
      f.linearStore,
      async () => client as never,
    );
    const action: ExternalAction = {
      id: randomUUID(),
      integrationId: "linear:org",
      workId: "work",
      executionId: "execution",
      kind: "resource.comment",
      target: { provider: "linear", type: "issue", id: "issue" },
      idempotencyKey: "reply",
      attributes: { body: "Result" },
    };
    await publisher.publish(action, AbortSignal.timeout(5000));
    await publisher.publish(action, AbortSignal.timeout(5000));
    assert.equal(calls, 1);
    const uncertain = new LinearExecutionPublisher(
      "org",
      f.linearStore,
      async () =>
        ({
          ...client,
          async createIssueCommentWithId() {
            calls++;
            throw new Error("response lost");
          },
        }) as never,
    );
    const next = { ...action, id: randomUUID() };
    await assert.rejects(uncertain.publish(next, AbortSignal.timeout(5000)), /response lost/);
    await assert.rejects(uncertain.publish(next, AbortSignal.timeout(5000)), /uncertain/);
    assert.equal(calls, 2);
  } finally {
    await f.close();
  }
});

test("production root constructs one execution scheduler and no previous execution workers", async () => {
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  for (const retired of [
    "Coordinator",
    "ConversationCoordinator",
    "WorkspaceRunner",
    "CodexAgent",
    "WorkService",
  ]) {
    assert.doesNotMatch(main, new RegExp("new " + retired + "\\("));
  }
  assert.equal(main.match(/new ExecutionScheduler\(/g)?.length, 1);
  assert.match(main, /createLinearIntake/);
  assert.match(main, /unifiedWorkHttp/);
});

test("Linear inbox commits before bridge processing and never calls previous worker", async () => {
  const f = await fixture();
  const forbidden = () => {
    throw new Error("Previous worker invoked");
  };
  let called = 0;
  const adapter = new LinearAdapter(
    f.linearStore,
    {
      clientId: "fixture",
      clientSecret: "fixture",
      redirectUri: "https://example.com/linear/callback",
    },
    {
      async installed() {},
      cancel: forbidden,
      async ingest(_payload, delivery) {
        assert.ok(f.linearStore.pendingWebhooks().some((entry) => entry.deliveryId === delivery));
        called++;
        await f.service.ingest(
          event({ integrationId: "linear:org", providerEventId: delivery }),
          "fixture",
        );
      },
    },
  );
  try {
    assert.equal(adapter.receiveWebhook("delivery", "{}"), true);
    assert.equal(adapter.receiveWebhook("delivery", "{}"), false);
    const deadline = Date.now() + 5000;
    while ((called !== 1 || f.linearStore.hasPendingWebhooks()) && Date.now() < deadline)
      await delay(20);
    assert.equal(called, 1);
    assert.equal(f.linearStore.hasPendingWebhooks(), false);
    assert.equal(f.repository.listWorks().length, 1);
  } finally {
    await adapter.close();
    await f.close();
  }
});

test("new OAuth organization becomes rule input before first work event", async () => {
  const f = await fixture();
  try {
    const bridge = createLinearIntake(f.service, f.linearStore, new Map());
    await bridge.installed!("new-org");
    await bridge.installed!("new-org");
    const updated = await f.configuration.load();
    assert.equal(updated.integrations.filter((entry) => entry.id === "linear:new-org").length, 1);
    assert.equal(updated.revision, 2);
    assert.equal(f.repository.listWorks().length, 0);
  } finally {
    await f.close();
  }
});

test("Linear session links exact Work; failed link retries without duplicating input or execution", async () => {
  const f = await fixture();
  f.linearStore.saveCredential("org", "fixture", null, null);
  const bridge = createLinearIntake(f.service, f.linearStore, new Map());
  const links: { session: string; label: string; url: string }[] = [];
  let activities = 0;
  const adapter = new LinearAdapter(
    f.linearStore,
    {
      clientId: "fixture",
      clientSecret: "fixture",
      redirectUri: "https://overlord.example/linear/callback?discard=this",
    },
    bridge,
    undefined,
    () =>
      ({
        async getSession(id: string) {
          return {
            id,
            issue: {
              id: "issue",
              identifier: "OVL-1",
              title: "Fix",
              description: "Fix",
              team: { id: "team" },
              project: null,
            },
          };
        },
      }) as LinearAgentClient,
  );
  adapter.executionClient = async () =>
    ({
      async createActivity() {
        activities++;
      },
      async addSessionExternalUrl(session: string, link: { label: string; url: string }) {
        links.push({ session, ...link });
        if (links.length === 1) throw Error("Temporary provider failure");
      },
    }) as Awaited<ReturnType<LinearAdapter["executionClient"]>>;
  const payload = {
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org",
    agentSession: { id: "session", issue: { id: "issue" } },
    promptContext: "Fix issue",
  };
  try {
    await assert.rejects(bridge.ingest(payload, "first", adapter), /Temporary provider failure/);
    const work = f.repository.listWorks()[0];
    assert.equal(f.repository.listInputs(work.id).length, 1);
    await bridge.ingest(payload, "first", adapter);
    assert.equal(f.repository.listWorks().length, 1);
    assert.equal(f.repository.listInputs(work.id).length, 1);
    assert.equal(activities, 1);
    assert.equal(links.length, 2);
    assert.deepEqual(links[1], {
      session: "session",
      label: "Apri Overlord",
      url: "https://overlord.example/app/dashboard?work=" + work.id,
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtime.calls.length, 1);
    await bridge.ingest(
      { ...payload, agentSession: { id: "session-two", issue: { id: "issue" } } },
      "second",
      adapter,
    );
    assert.equal(links.at(-1)?.session, "session-two");
    assert.equal(links.at(-1)?.url, links[0].url);
    const before = links.length;
    await bridge.ingest(
      { ...payload, action: "prompted", agentActivity: { signal: "stop" } },
      "stop",
      adapter,
    );
    assert.equal(links.length, before);
  } finally {
    await adapter.close();
    await f.close();
  }
});

test("fresh Linear prompt resumes same closed Work; stale deliveries and duplicates never restart it", async () => {
  const f = await fixture();
  f.linearStore.saveCredential("org", "fixture", null, null);
  const replies: { sessionId: string; type: string; body: string }[] = [];
  const bridge = createLinearIntake(f.service, f.linearStore, new Map());
  const adapter = new LinearAdapter(
    f.linearStore,
    {
      clientId: "fixture",
      clientSecret: "fixture",
      redirectUri: "https://example.com/linear/callback",
    },
    bridge,
    undefined,
    () =>
      ({
        async getSession(id: string) {
          return {
            id,
            issue: {
              id: "issue",
              identifier: "OVL-1",
              title: "Fix",
              description: "Fix",
              team: { id: "team" },
              project: null,
            },
          };
        },
      }) as LinearAgentClient,
  );
  adapter.executionClient = async () =>
    ({
      async createActivity(sessionId: string, type: string, body: string) {
        replies.push({ sessionId, type, body });
      },
      async addSessionExternalUrl() {},
    }) as Awaited<ReturnType<LinearAdapter["executionClient"]>>;
  const payload = (sessionId: string, action = "created") => ({
    type: "AgentSessionEvent",
    action,
    organizationId: "org",
    agentSession: { id: sessionId, issue: { id: "issue" } },
    promptContext: "Fix issue",
  });
  try {
    await bridge.ingest(payload("first"), "first-delivery", adapter);
    await f.scheduler.tick();
    await f.scheduler.drain();
    const work = f.repository.listWorks()[0];
    assert.equal(f.runtime.calls.length, 1);
    f.scheduler.closeWork(work.id);
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.repository.getExecutionSession(work.id).status, "closed");
    await bridge.ingest(
      { ...payload("first", "prompted"), webhookTimestamp: Date.parse(work.createdAt) - 1000 },
      "late-prompt",
      adapter,
    );
    assert.equal(replies.at(-1)?.type, "error");
    assert.match(replies.at(-1)!.body, /precedente|precede|nuovo messaggio/);
    assert.equal(f.repository.getWork(work.id)?.status, "completed");
    assert.equal(f.repository.listInputs(work.id).length, 1);
    await bridge.ingest(payload("first", "prompted"), "second-delivery", adapter);
    await bridge.ingest(payload("first", "prompted"), "second-delivery", adapter);
    assert.equal(f.repository.listWorks().length, 1);
    assert.equal(f.repository.getWork(work.id)?.status, "waiting");
    assert.equal(f.repository.getWork(work.id)?.closedAt, null);
    assert.deepEqual(f.repository.getWork(work.id)?.route, work.route);
    assert.equal(f.repository.getExecutionSession(work.id).consumedThrough, 1);
    assert.equal(f.repository.listInputs(work.id).length, 2);
    assert.equal(replies.length, 3);
    assert.equal(replies.at(-1)?.type, "thought");
    assert.equal(replies.at(-1)?.sessionId, "first");
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtime.calls.length, 2);
    assert.equal(f.repository.getExecutionSession(work.id).consumedThrough, 2);
    f.scheduler.cancelWork(work.id);
    await f.scheduler.tick();
    await f.scheduler.drain();
    // A duplicate webhook cannot reopen again after later cancellation.
    await bridge.ingest(payload("first", "prompted"), "second-delivery", adapter);
    assert.equal(f.repository.getWork(work.id)?.status, "canceled");
    const current = await f.configuration.load();
    await f.configuration.update(
      "alpha",
      { ...current.bindings[0], enabled: false },
      current.revision,
    );
    adapter.executionSession = async (id) => ({
      id,
      issue: {
        id: "another-issue",
        identifier: "OVL-2",
        title: "Fix",
        description: "Fix",
        team: { id: "team" },
        project: null,
      },
    });
    await bridge.ingest(
      {
        ...payload("unassigned"),
        agentSession: { id: "unassigned", issue: { id: "another-issue" } },
      },
      "no-rule",
      adapter,
    );
    assert.equal(replies.at(-1)?.type, "error");
    assert.match(
      replies.at(-1)!.body,
      /Nessuna regola|No binding|No matching binding|Controlla Regole/,
    );
    assert.equal(f.repository.listWorks().length, 1);
  } finally {
    await adapter.close();
    await f.close();
  }
});
