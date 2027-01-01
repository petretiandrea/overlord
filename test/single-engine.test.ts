import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LinearAdapter, LinearExecutionPublisher, type LinearAgentClient } from "@overlord/linear";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";
import { unifiedWorkHttp } from "../src/http/work.js";
import { createLinearIntake } from "@overlord/linear";
import { createOverlordServer } from "../src/http/server.js";
import { event } from "./fixtures/orchestration.js";
import { partial } from "./fixtures/partial.js";
import { forceStatus } from "./fixtures/work-status.js";

import { fixture } from "./fixtures/engine.js";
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
      const failed = f.repository.works.getWork(work.id)!;
      forceStatus(failed, status);
      f.repository.works.saveWorkState(failed);
      f.runtime.run = async () => ({ output: "fixed", handle: null });
      await f.commands.followUp(work.id, "Retry with corrected CI", "corrected-ci");
      await f.commands.followUp(work.id, "Retry with corrected CI", "corrected-ci");
      await f.scheduler.tick();
      await f.scheduler.drain();
      await f.scheduler.tick();
      await f.scheduler.drain();
      assert.equal(f.runtime.calls.length, 2);
      assert.match(f.runtime.calls[1].request.context, /Research requested/);
      assert.match(f.runtime.calls[1].request.context, /Retry with corrected CI/);
      assert.equal(f.repository.sessions.getExecutionSession(work.id).consumedThrough, 2);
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
      /Invalid Work request/,
    );
    assert.equal(f.repository.works.listWorks().length, 1);
  } finally {
    await f.close();
  }
});

test("intake takes a manual start as chosen: no Intake rule, and only an identical replay returns the Work", async () => {
  const f = await fixture();
  try {
    const request = { ...manual, repositoryHints: ["acme/api", "acme/api"] };
    const work = await f.service.create(request);
    assert.equal(work.route.profileId, "manual");
    assert.equal(work.route.ruleId, undefined);
    assert.equal((await f.service.create(request)).id, work.id);
    for (const changed of [{ prompt: "Changed" }, { repositoryHints: ["acme/web"] }])
      await assert.rejects(f.service.create({ ...request, ...changed }), /already used/);
    assert.equal(f.repository.works.listWorks().length, 1);
    assert.equal(f.repository.works.listInputs(work.id).length, 1);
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
    await assert.rejects(f.service.create({ ...manual, prompt: "Changed" }), /already used/);
    await f.commands.followUp(first.id, "Continue research", "follow-one");
    await f.commands.followUp(first.id, "Continue research", "follow-one");
    assert.equal(f.repository.works.listInputs(first.id).length, 2);
    f.linearStore.saveCredential("org", "fixture", null, null);
    const bridge = createLinearIntake(f.linearHost(), f.linearStore);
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
        partial<LinearAgentClient>({
          async getSession() {
            return {
              id: "session",
              issue: {
                id: "issue",
                identifier: "OVL-1",
                url: "https://linear.app/team/issue/OVL-1",
                title: "Fix",
                description: "Fix issue",
                team: { id: "team" },
                project: null,
              },
            };
          },
        }),
    );
    const payload = {
      type: "AgentSessionEvent",
      action: "created",
      organizationId: "org",
      agentSession: { id: "session", issue: { id: "issue" } },
      promptContext: "Fix issue",
    };
    // No acknowledgement/provider network call in test.
    const answered: string[] = [];
    adapter.executionClient = async () =>
      ({
        async createActivity(_session: string, kind: string) {
          answered.push("activity:" + kind);
        },
        async createProjectComment() {
          answered.push("project-comment");
        },
        async createIssueCommentWithId() {
          answered.push("issue-comment");
        },
        async addSessionExternalUrl() {},
      }) as unknown as Awaited<ReturnType<LinearAdapter["executionClient"]>>;
    await bridge.ingest(payload, "delivery-one", adapter);
    await bridge.ingest(payload, "delivery-one", adapter);
    const issue = f.repository.works.findWork("linear:org", {
      provider: "linear",
      type: "issue",
      id: "issue",
    })!;
    assert.ok(issue);
    assert.equal(f.repository.works.listInputs(issue.id).length, 1);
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
    assert.equal(f.repository.works.listWorks().length, 3);
    await f.configuration.updateRouting(
      (settings) => {
        settings.intakeRules[0].priority = 71;
      },
      (await f.configuration.load()).revision,
    );
    await f.commands.followUp(issue.id, "Follow-up", "follow-linear");
    assert.equal(f.repository.works.getWork(issue.id)?.route.profileVersion, 1);
    for (let i = 0; i < 6; i++) {
      await f.scheduler.tick();
      await f.scheduler.drain();
    }
    assert.equal(f.runtime.calls.length, 5);
    // The Linear requests are answered where they were made: the session (start and follow-up) and the project thread.
    assert.deepEqual([...answered].sort(), [
      "activity:response",
      "activity:response",
      "activity:thought",
      "project-comment",
    ]);
    assert.ok(f.repository.works.listWorks().every((work) => work.status === "waiting"));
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
    assert.equal(f.repository.works.getWork(issue.id)?.status, "canceled");
  } finally {
    await adapter?.close();
    await f.close();
  }
});

test("single-engine HTTP requires auth, retires old routes and stores manual input without invoking runtime", async () => {
  const f = await fixture();
  const server = createOverlordServer({ apiToken: "fixture" }, [
    { protectedRouter: unifiedWorkHttp(f.service, f.resources, f.planView), close: async () => {} },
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
    await f.configuration.updateRouting((settings) => {
      settings.intakeRules[0].match = { project: "project-only" };
    }, 1);
    assert.equal(
      (await f.service.ingest(missing, JSON.stringify(missing))).record.status,
      "unroutable",
    );
    assert.equal(
      ((await (await fetch(url + "/routing/unassigned", { headers })).json()) as unknown[]).length,
      1,
    );
    for (let attempt = 0; attempt < 3; attempt++)
      assert.equal(
        (
          await fetch(url + "/routing/events/unassigned/retry", {
            method: "POST",
            headers,
            body: "{}",
          })
        ).status,
        409,
        "a request that still has no rule stays unassigned",
      );
    assert.equal(
      ((await (await fetch(url + "/routing/unassigned", { headers })).json()) as unknown[]).length,
      1,
      "reprocessing it again and again does not list the same request many times",
    );
    await f.configuration.updateRouting((settings) => {
      settings.intakeRules[0].match = {};
    }, 2);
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
      f.repository.works.listInputs(f.repository.works.findWork("linear:org", missing.resource)!.id)
        .length,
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
    let written = false;
    const uncertain = new LinearExecutionPublisher(
      "org",
      f.linearStore,
      async () =>
        ({
          ...client,
          async createIssueCommentWithId() {
            calls++;
            written = true;
            throw new Error("response lost");
          },
          async findIssueComment() {
            return written ? { issueId: "issue", body: "Result" } : null;
          },
        }) as never,
    );
    const next = { ...action, id: randomUUID() };
    await assert.rejects(uncertain.publish(next, AbortSignal.timeout(5000)), /response lost/);
    // The retry finds the comment on Linear instead of writing it again.
    await uncertain.publish(next, AbortSignal.timeout(5000));
    assert.equal(calls, 2);
  } finally {
    await f.close();
  }
});

test("production root constructs one execution scheduler and no previous execution workers", async () => {
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  // The root composes through wiring/: the scheduler and the Work routes are built there.
  const wiring = (
    await Promise.all(
      ["execution.ts", "work.ts"].map((file) =>
        readFile(new URL("../src/wiring/" + file, import.meta.url), "utf8"),
      ),
    )
  ).join("\n");
  const root = main + "\n" + wiring;
  for (const retired of [
    "Coordinator",
    "ConversationCoordinator",
    "WorkspaceRunner",
    "CodexAgent",
    "WorkService",
  ]) {
    assert.doesNotMatch(root, new RegExp("new " + retired + "\\("));
  }
  assert.equal(root.match(/new ExecutionScheduler\(/g)?.length, 1);
  assert.match(main, /createScheduler\(/);
  assert.ok(
    main.indexOf("server.listen(") < main.indexOf("await engine.start()"),
    "the listener comes up before the engine starts, so the startup probe is answered meanwhile",
  );
  assert.match(
    await readFile(new URL("../src/provider-plugins.ts", import.meta.url), "utf8"),
    /new LinearProvider\(/,
  );
  assert.match(
    await readFile(new URL("../packages/linear/src/provider.ts", import.meta.url), "utf8"),
    /createLinearIntake/,
  );
  assert.match(wiring, /unifiedWorkHttp/);
  assert.match(main, /wireWork\(/);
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
    // The delivery id is not signed: a replay with a new one is still the same webhook.
    assert.equal(adapter.receiveWebhook("replayed", "{}"), false);
    const deadline = Date.now() + 5000;
    while ((called !== 1 || f.linearStore.hasPendingWebhooks()) && Date.now() < deadline)
      await delay(20);
    assert.equal(called, 1);
    assert.equal(f.linearStore.hasPendingWebhooks(), false);
    assert.equal(f.repository.works.listWorks().length, 1);
  } finally {
    await adapter.close();
    await f.close();
  }
});

test("new OAuth organization becomes rule input before first work event", async () => {
  const f = await fixture();
  try {
    const bridge = createLinearIntake(f.linearHost(), f.linearStore);
    await bridge.installed!("new-org");
    await bridge.installed!("new-org");
    const updated = await f.configuration.load();
    assert.equal(updated.integrations.filter((entry) => entry.id === "linear:new-org").length, 1);
    assert.equal(updated.revision, 2);
    assert.equal(f.repository.works.listWorks().length, 0);
  } finally {
    await f.close();
  }
});

test("Linear session links exact Work; failed link retries without duplicating input or execution", async () => {
  const f = await fixture();
  f.linearStore.saveCredential("org", "fixture", null, null);
  const bridge = createLinearIntake(f.linearHost(), f.linearStore);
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
      partial<LinearAgentClient>({
        async getSession(id: string) {
          return {
            id,
            issue: {
              id: "issue",
              identifier: "OVL-1",
              url: "https://linear.app/team/issue/OVL-1",
              title: "Fix",
              description: "Fix",
              team: { id: "team" },
              project: null,
            },
          };
        },
      }),
  );
  adapter.executionClient = async () =>
    partial<Awaited<ReturnType<LinearAdapter["executionClient"]>>>({
      async createActivity() {
        activities++;
      },
      async addSessionExternalUrl(session: string, link: { label: string; url: string }) {
        links.push({ session, ...link });
        if (links.length === 1) throw Error("Temporary provider failure");
      },
    });
  const payload = {
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org",
    agentSession: { id: "session", issue: { id: "issue" } },
    promptContext: "Fix issue",
  };
  try {
    await assert.rejects(bridge.ingest(payload, "first", adapter), /Temporary provider failure/);
    const work = f.repository.works.listWorks()[0];
    assert.equal(f.repository.works.listInputs(work.id).length, 1);
    await bridge.ingest(payload, "first", adapter);
    assert.equal(f.repository.works.listWorks().length, 1);
    assert.equal(f.repository.works.listInputs(work.id).length, 1);
    assert.equal(activities, 1);
    assert.equal(links.length, 2);
    assert.deepEqual(links[1], {
      session: "session",
      label: "Open Overlord",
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
  const bridge = createLinearIntake(f.linearHost(), f.linearStore);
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
      partial<LinearAgentClient>({
        async getSession(id: string) {
          return {
            id,
            issue: {
              id: "issue",
              identifier: "OVL-1",
              url: "https://linear.app/team/issue/OVL-1",
              title: "Fix",
              description: "Fix",
              team: { id: "team" },
              project: null,
            },
          };
        },
      }),
  );
  adapter.executionClient = async () =>
    partial<Awaited<ReturnType<LinearAdapter["executionClient"]>>>({
      async createActivity(sessionId: string, type: string, body: string) {
        replies.push({ sessionId, type, body });
      },
      async addSessionExternalUrl() {},
    });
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
    const work = f.repository.works.listWorks()[0];
    assert.equal(f.runtime.calls.length, 1);
    f.scheduler.closeWork(work.id);
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.repository.sessions.getExecutionSession(work.id).status, "closed");
    await bridge.ingest(
      { ...payload("first", "prompted"), webhookTimestamp: Date.parse(work.createdAt) - 1000 },
      "late-prompt",
      adapter,
    );
    assert.equal(replies.at(-1)?.type, "error");
    assert.match(replies.at(-1)!.body, /before the Work was closed|new message/);
    assert.equal(f.repository.works.getWork(work.id)?.status, "completed");
    assert.equal(f.repository.works.listInputs(work.id).length, 1);
    await bridge.ingest(payload("first", "prompted"), "second-delivery", adapter);
    await bridge.ingest(payload("first", "prompted"), "second-delivery", adapter);
    assert.equal(f.repository.works.listWorks().length, 1);
    assert.equal(f.repository.works.getWork(work.id)?.status, "waiting");
    assert.equal(f.repository.works.getWork(work.id)?.closedAt, null);
    assert.deepEqual(f.repository.works.getWork(work.id)?.route, work.route);
    assert.equal(f.repository.sessions.getExecutionSession(work.id).consumedThrough, 1);
    assert.equal(f.repository.works.listInputs(work.id).length, 2);
    assert.equal(replies.length, 3);
    assert.equal(replies.at(-1)?.type, "thought");
    assert.equal(replies.at(-1)?.sessionId, "first");
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.equal(f.runtime.calls.length, 2);
    assert.equal(f.repository.sessions.getExecutionSession(work.id).consumedThrough, 2);
    f.scheduler.cancelWork(work.id);
    await f.scheduler.tick();
    await f.scheduler.drain();
    // A duplicate webhook cannot reopen again after later cancellation.
    await bridge.ingest(payload("first", "prompted"), "second-delivery", adapter);
    assert.equal(f.repository.works.getWork(work.id)?.status, "canceled");
    const current = await f.configuration.load();
    await f.configuration.updateRouting((settings) => {
      settings.intakeRules[0].enabled = false;
    }, current.revision);
    adapter.executionSession = async (id) => ({
      id,
      issue: {
        id: "another-issue",
        identifier: "OVL-2",
        url: "https://linear.app/team/issue/OVL-2",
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
    assert.match(replies.at(-1)!.body, /No intake rule|Check Rules/);
    assert.equal(f.repository.works.listWorks().length, 1);
  } finally {
    await adapter.close();
    await f.close();
  }
});

test("Linear Done completes the Work once its run is over; Canceled cancels it; other issues are left alone", async () => {
  const f = await fixture();
  f.linearStore.saveCredential("org", "fixture", null, null);
  const bridge = createLinearIntake(f.linearHost(), f.linearStore);
  const issue = (id: string) => ({
    id,
    identifier: "OVL-" + id,
    url: "https://linear.app/team/issue/OVL-" + id,
    title: "Fix",
    description: "Fix",
    team: { id: "team" },
    project: null,
  });
  const adapter = new LinearAdapter(
    f.linearStore,
    { clientId: "fixture", clientSecret: "fixture", redirectUri: "https://example.com/cb" },
    bridge,
    undefined,
    () =>
      partial<LinearAgentClient>({
        async getSession(id: string) {
          return { id, issue: issue(id === "s2" ? "issue-2" : "issue-1") };
        },
      }),
  );
  adapter.executionClient = async () =>
    partial<Awaited<ReturnType<LinearAdapter["executionClient"]>>>({
      async createActivity() {},
      async addSessionExternalUrl() {},
    });
  const created = (sessionId: string, issueId: string) => ({
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org",
    agentSession: { id: sessionId, issue: { id: issueId } },
    promptContext: "Fix issue",
  });
  const moved = (issueId: string, type: string, changed = true) => ({
    type: "Issue",
    action: "update",
    organizationId: "org",
    data: { id: issueId, state: { id: "state", type } },
    updatedFrom: changed ? { stateId: "before" } : { title: "old" },
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const running = new Promise<void>((resolve) => (entered = resolve));
  f.runtime.run = async () => {
    entered();
    await gate;
    return { output: "done", handle: null };
  };
  try {
    await bridge.ingest(created("s1", "issue-1"), "d1", adapter);
    await f.scheduler.tick();
    await running;
    const work = f.repository.works.listWorks()[0];
    // The agent itself often marks the issue Done before its run ends: the Work waits for the run.
    await bridge.ingest(moved("issue-1", "completed"), "d2", adapter);
    assert.notEqual(f.repository.works.getWork(work.id)?.status, "completed");
    assert.ok(f.repository.works.getWork(work.id)?.closeRequestedAt);
    release();
    await f.scheduler.drain();
    for (let round = 0; round < 3; round++) {
      await f.scheduler.tick();
      await f.scheduler.drain();
    }
    assert.equal(f.repository.executions.listExecutions(work.id)[0].status, "succeeded");
    assert.equal(f.repository.works.getWork(work.id)?.status, "completed");
    assert.equal(f.repository.works.listInputs(work.id).length, 1);
    // An update that does not change the state, or an issue without a Work, changes nothing.
    f.runtime.run = async () => ({ output: "done", handle: null });
    await bridge.ingest(created("s2", "issue-2"), "d3", adapter);
    await f.scheduler.tick();
    await f.scheduler.drain();
    const second = f.repository.works.listWorks().find((entry) => entry.id !== work.id)!;
    await bridge.ingest(moved("issue-2", "completed", false), "d4", adapter);
    await bridge.ingest(moved("issue-9", "completed"), "d5", adapter);
    assert.ok(!["completed", "canceled"].includes(f.repository.works.getWork(second.id)!.status));
    assert.equal(f.repository.works.getWork(second.id)?.closeRequestedAt, undefined);
    await bridge.ingest(moved("issue-2", "canceled"), "d6", adapter);
    assert.equal(f.repository.works.getWork(second.id)?.status, "canceled");
  } finally {
    await adapter.close();
    await f.close();
  }
});
