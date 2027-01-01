import type { Work } from "@overlord/core/domain";
import type { CheckoutOperations } from "@overlord/core/application";
import type { McpServer } from "../src/providers/mcp.js";
import { openStores } from "./fixtures/sqlite.js";
import { partial } from "./fixtures/partial.js";
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  EnvironmentService,
  ExecutionScheduler,
  IngestEvent,
  WorkRepositories,
} from "@overlord/core/application";
import { defaultExecutionConfig, ExplicitExternalWrites } from "@overlord/core/domain";
import { repositoryTools } from "../src/repository-tools.js";
import { WorkTools } from "../src/work/tools.js";
import { config, event, profileRuntime } from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime } from "./fixtures/executions.js";

test("scoped MCP attaches multiple repositories and creates separate authorized PRs on request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-tools-"));
  const repository = openStores(join(directory, "execution.db"));
  const resources = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (value) => createHash("sha256").update(value).digest("hex"),
  });
  const calls: string[] = [];
  const service = new WorkRepositories(
    repository,
    resources,
    {
      async list() {
        return ["acme/backend", "acme/frontend", "other/backend"].map((fullName) => ({
          fullName,
          cloneUrl: "https://github.com/" + fullName + ".git",
          defaultBranch: "main",
        }));
      },
    },
    partial<CheckoutOperations>({
      async checkout(_id, checkout) {
        calls.push(checkout.fullName);
        if (checkout.ref === "feature/not-created-yet") throw Error("Base ref does not exist");
        return { initialHead: "a".repeat(40) };
      },
      async published() {
        return { head: "b".repeat(40) };
      },
    }),
    (value) => createHash("sha256").update(value).digest("hex"),
  );
  const app = express();
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const tools = repositoryTools({
    stores: repository,
    repositories: service,
    url: () => "http://127.0.0.1:" + address.port,
    actions: new WorkTools({
      stores: repository,
      resources,
      scheduler: () => scheduler,
      source: async () => null,
      publication: (e, c, g) => service.confirmPublished(e, c, g),
    }),
    rules: async (checkouts) => "Rules of " + checkouts.map((entry) => entry.fullName).join(),
    github: {
      available: () => true,
      async issue(selected) {
        assert.ok(selected.startsWith("https://github.com/acme/"));
        return { token: "fixture-app-token", expiresAt: Date.now() + 60000 };
      },
    },
  });
  app.use(tools.executionRouter);
  app.use(tools.protectedRouter);
  let token = "";
  const rpc = (method: string, params: unknown = {}, bearer = token) =>
    fetch("http://127.0.0.1:" + address.port + "/execution-tools", {
      method: "POST",
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const runtime = new FakeRuntime();
  const settings = config();
  const workId = new IngestEvent(repository, settings, randomUUID).execute(event()).record.workId!;
  runtime.run = async (request) => {
    const grant = tools.issue(request.executionId);
    token = grant.token;
    assert.equal(grant.mcpServers, undefined);
    assert.equal(
      (
        await fetch("http://127.0.0.1:" + address.port + "/execution-mcp/linear", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
        })
      ).status,
      403,
    );
    assert.equal((await rpc("tools/list", {}, "admin-token")).status, 401);
    assert.equal((await (await rpc("initialize")).json()).result.serverInfo.name, "overlord");
    // The console's catalog lists what agents are served: without checks, nothing is conditional.
    const served = (await (await rpc("tools/list")).json()).result.tools;
    const catalog = await fetch("http://127.0.0.1:" + address.port + "/execution-tool-catalog");
    assert.deepEqual((await catalog.json()).tools, served);
    const credential = async (selected: string) =>
      fetch(grant.githubCredentialsUrl!, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ repository: selected }),
      });
    assert.equal((await credential("acme/backend")).status, 403);
    const invoke = async (name: string, args = {}) =>
      (await (await rpc("tools/call", { name, arguments: args })).json()).result;
    assert.equal(
      JSON.parse((await invoke("list_repositories", { query: "frontend" })).content[0].text).length,
      1,
    );
    assert.equal((await invoke("checkout_repository", { repository: "backend" })).isError, true);
    assert.equal(calls.length, 0);
    assert.equal(
      (
        await invoke("checkout_repository", {
          repository: "acme/backend",
          ref: "feature/not-created-yet",
        })
      ).isError,
      true,
    );
    const pending = JSON.parse((await invoke("list_checkouts")).content[0].text)[0];
    assert.equal(pending.status, "preparing");
    assert.equal((await credential("acme/backend")).status, 200);
    const checkout = JSON.parse(
      (await invoke("checkout_repository", { repository: "acme/backend" })).content[0].text,
    );
    assert.match(checkout.path, /^\/workspace\/repos\/backend-/);
    assert.equal(checkout.ref, "main");
    assert.equal(checkout.status, "ready");
    assert.equal(checkout.repositoryRules, "Rules of acme/backend");
    await invoke("checkout_repository", { repository: "frontend" });
    assert.equal(
      (await invoke("checkout_repository", { repository: "acme/backend", ref: "different" }))
        .isError,
      true,
    );
    await invoke("checkout_repository", { repository: "acme/backend" });
    const checkouts = JSON.parse((await invoke("list_checkouts")).content[0].text);
    const lease = await credential("acme/backend");
    assert.equal(lease.headers.get("cache-control"), "no-store");
    assert.equal((await lease.json()).token, "fixture-app-token");
    assert.equal((await credential("acme/frontend")).status, 200);
    assert.equal((await credential("other/backend")).status, 403);
    assert.equal(checkouts.length, 2);
    for (const entry of checkouts) {
      assert.notEqual(
        (
          await invoke("create_pull_request", {
            checkoutId: entry.id,
            title: "Verified changes",
            body: "Result",
          })
        ).isError,
        true,
      );
    }
    grant.release();
    assert.equal((await credential("acme/backend")).status, 401);
    assert.equal((await rpc("tools/list")).status, 401);
    token = tools.issue(request.executionId).token;
    return { output: "done", handle: null };
  };
  const scheduler = new ExecutionScheduler({
    stores: repository,
    resources,
    runtimes: new Map([["runtime-x", runtime]]),
    publishers: new Map([
      [
        "github",
        {
          deliveryGuarantee: "idempotent" as const,
          supports: () => true,
          async publish() {
            return { externalId: randomUUID(), url: "https://github.com/acme/backend/pull/1" };
          },
        },
      ],
    ]),
    instructions: {
      async load() {
        return "trusted";
      },
    },
    newId: randomUUID,
    config: { ...structuredClone(defaultExecutionConfig), allowedActions: ["pull_request.ensure"] },
  });
  try {
    await scheduler.tick();
    await scheduler.drain();
    assert.equal(
      repository.executions.listExecutions()[0].status,
      "succeeded",
      repository.executions.listExecutions()[0].error ?? undefined,
    );
    assert.equal((await rpc("tools/list")).status, 401);
    const intents = repository.outbox.listOutbox();
    assert.equal(intents.length, 2);
    assert.equal(new Set(intents.map((entry) => entry.action.idempotencyKey)).size, 2);
    assert.equal(repository.environments.getWorkspaceInstance(workId)?.repositories?.length, 2);
    const policy = new ExplicitExternalWrites();
    for (const intent of intents)
      policy.authorize(
        intent.action,
        repository.works.getWork(workId)!,
        { ...structuredClone(defaultExecutionConfig), allowedActions: ["pull_request.ensure"] },
        resources.workspace(workId),
      );
    assert.throws(
      () =>
        policy.authorize(
          {
            ...intents[0].action,
            attributes: {
              ...intents[0].action.attributes,
              repository: "https://github.com/other/escape.git",
            },
          },
          repository.works.getWork(workId)!,
          { ...structuredClone(defaultExecutionConfig), allowedActions: ["pull_request.ensure"] },
          resources.workspace(workId),
        ),
      /scope mismatch/,
    );
  } finally {
    await scheduler.close();
    await resources.close();
    await tools.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    repository.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("official Linear MCP works alongside durable plan and linked PR tools", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-work-tools-"));
  const repository = openStores(join(directory, "execution.db"));
  const resources = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (value) => createHash("sha256").update(value).digest("hex"),
  });
  let pushedNatively = false;
  const service = new WorkRepositories(
    repository,
    resources,
    {
      async list() {
        return [
          {
            fullName: "acme/backend",
            cloneUrl: "https://github.com/acme/backend.git",
            defaultBranch: "main",
          },
        ];
      },
    },
    partial<CheckoutOperations>({
      async checkout() {
        return { initialHead: "a".repeat(40) };
      },
      async published() {
        if (!pushedNatively) throw Error("Branch not published");
        return { head: "b".repeat(40) };
      },
    }),
    (value) => createHash("sha256").update(value).digest("hex"),
  );
  const actions: import("@overlord/core/domain").ExternalAction[] = [];
  const publisher: import("@overlord/core/application").ExternalActionPublisher = {
    deliveryGuarantee: "idempotent",
    supports: () => true,
    async publish(action) {
      actions.push(action);
      return {
        externalId: "1",
        ...(action.kind === "pull_request.ensure"
          ? { url: "https://github.com/acme/backend/pull/1" }
          : {}),
      };
    },
  };
  const runtime = new FakeRuntime();
  const settings = config();
  settings.integrations[0].id = "linear:org";
  settings.intakeRules[0].integrationId = "linear:org";
  profileRuntime(settings, { postExecution: { comment: true } });
  const workId = new IngestEvent(repository, settings, randomUUID).execute(
    event({ integrationId: "linear:org" }),
  ).record.workId!;
  const scheduler = new ExecutionScheduler({
    stores: repository,
    resources,
    runtimes: new Map([["runtime-x", runtime]]),
    publishers: new Map([
      ["github", publisher],
      ["linear:org", publisher],
    ]),
    instructions: {
      async load() {
        return "trusted";
      },
    },
    newId: randomUUID,
    config: {
      ...structuredClone(defaultExecutionConfig),
      maxConcurrent: 1,
      allowedActions: [
        "resource.comment",
        "resource.link",
        "resource.update",
        "pull_request.ensure",
      ],
    },
  });
  const issue = {
    id: repository.works.getWork(workId)!.resource.id,
    identifier: "OVL-1",
    title: "Task",
    description: "Task description",
    url: "https://linear.app/test/issue/OVL-1",
    teamId: "team",
    state: { id: "open", name: "Todo", type: "unstarted" },
  };
  const workTools = new WorkTools({
    stores: repository,
    resources,
    scheduler: () => scheduler,
    source: async () => ({ reference: issue.identifier, url: issue.url, provider: "Linear" }),
    publication: (e, c, g) => service.confirmPublished(e, c, g),
  });
  const app = express(),
    server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const linearRequests: RequestInit[] = [];
  const linear = (work: Work): McpServer => ({
    name: "linear",
    label: "Linear",
    instructions: "Linear MCP is connected.",
    async forward(init) {
      assert.equal(work.integrationId, "linear:org");
      linearRequests.push(init);
      if (init.method === "GET")
        return new Response(
          'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      const body = JSON.parse(String(init.body));
      assert.equal(new Headers(init.headers).get("authorization"), null);
      if (body.params?.name === "failed_authorization")
        return new Response("provider-secret-token", {
          status: 401,
          headers: { "www-authenticate": "Bearer private-challenge" },
        });
      const result =
        body.method === "initialize"
          ? {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "Linear", version: "1" },
            }
          : body.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "create_issue",
                    inputSchema: { type: "object", properties: { title: { type: "string" } } },
                  },
                ],
              }
            : {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      identifier: "OVL-2",
                      url: "https://linear.app/test/issue/OVL-2",
                    }),
                  },
                ],
              };
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result },
        { headers: { "mcp-session-id": "session-one" } },
      );
    },
  });
  const tools = repositoryTools({
    stores: repository,
    repositories: service,
    url: () => url,
    actions: workTools,
    mcp: (work) => (work.integrationId === "linear:org" ? linear(work) : undefined),
  });
  app.use(tools.executionRouter);
  let token = "";
  const rpc = async (method: string, params = {}) =>
    fetch(url + "/execution-tools", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  runtime.run = async (request) => {
    const grant = tools.issue(request.executionId);
    token = grant.token;
    try {
      const listed = (await (await rpc("tools/list")).json()).result.tools;
      assert.ok(!listed.some((tool: { name: string }) => tool.name.startsWith("linear_")));
      const linearUrl = grant.mcpServers![0].url;
      assert.equal(linearUrl, url + "/execution-mcp/linear");
      const linearRpc = async (method: string, session?: string) =>
        fetch(linearUrl, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
            ...(session ? { "mcp-session-id": session } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method,
            params:
              method === "tools/call"
                ? { name: "create_issue", arguments: { title: "Nested module tags" } }
                : {},
          }),
        });
      assert.equal((await linearRpc("initialize")).headers.get("mcp-session-id"), "session-one");
      assert.equal(
        (await (await linearRpc("tools/list", "session-one")).json()).result.tools[0].name,
        "create_issue",
      );
      assert.equal((await linearRpc("tools/call", "foreign-session")).status, 403);
      assert.match(
        (await (await linearRpc("tools/call", "session-one")).json()).result.content[0].text,
        /OVL-2/,
      );
      const streamed = await fetch(linearUrl, {
        headers: { Authorization: "Bearer " + token, "mcp-session-id": "session-one" },
      });
      assert.match(await streamed.text(), /notifications\/tools\/list_changed/);
      const denied = await fetch(linearUrl, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "mcp-session-id": "session-one",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "failed_authorization" },
        }),
      });
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get("www-authenticate"), null);
      const error = await denied.text();
      assert.match(error, /App installation and permissions in Overlord/);
      assert.doesNotMatch(error, /provider-secret-token|private-challenge/);
      const invoke = async (name: string, args = {}) =>
        (await (await rpc("tools/call", { name, arguments: args })).json()).result;
      const call = async (name: string, args = {}) => {
        const result = await invoke(name, args);
        assert.notEqual(result.isError, true, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      assert.equal(
        (await invoke("update_work_plan", { steps: [] })).isError,
        true,
        "the old tool is gone",
      );
      const check = {
        command: "node --test fixture",
        status: "passed",
        summary: "Fixture check completed successfully",
      };
      const verified = await call("record_verification", check);
      assert.equal((await call("record_verification", check)).id, verified.id);
      await call("record_verification", {
        command: "docker compose smoke",
        status: "not_run",
        summary: "Docker not part of this simulated runtime",
      });
      assert.equal((await call("get_work_progress")).verifications.length, 2);
      const checkout = await call("checkout_repository", { repository: "acme/backend" });
      const pr = {
        checkoutId: checkout.id,
        title: "Dependency checker",
        body: "Verified changes",
      };
      assert.equal((await invoke("create_pull_request", pr)).isError, true);
      pushedNatively = true;
      const receipt = await call("create_pull_request", pr);
      assert.equal(receipt.url, "https://github.com/acme/backend/pull/1");
      assert.equal(receipt.linkedToSource, true);
      assert.equal((await call("create_pull_request", pr)).actionId, receipt.actionId);
      await assert.rejects(
        scheduler.performAction(
          request.executionId,
          {
            kind: "resource.update",
            integrationId: "linear:org",
            target: { provider: "linear", type: "issue", id: "foreign" },
            attributes: { stateId: "doing" },
            idempotencyKey: "foreign",
          },
          AbortSignal.timeout(1000),
        ),
        /scope mismatch/,
      );
      assert.equal(actions.filter((action) => action.kind === "pull_request.ensure").length, 1);
      assert.equal(actions.filter((action) => action.kind === "resource.link").length, 1);
      assert.match(
        actions.find((action) => action.kind === "pull_request.ensure")!.attributes.body,
        /https:\/\/linear.app\/test\/issue\/OVL-1/,
      );
      assert.equal(
        (
          await fetch(linearUrl, {
            method: "DELETE",
            headers: { Authorization: "Bearer " + token, "mcp-session-id": "session-one" },
          })
        ).status,
        204,
      );
      assert.equal((await linearRpc("tools/list", "session-one")).status, 403);
      return { output: "PR: " + receipt.url, handle: null };
    } finally {
      grant.release();
    }
  };
  try {
    await scheduler.tick();
    await scheduler.drain();
    assert.equal(
      repository.executions.listExecutions()[0].status,
      "succeeded",
      repository.executions.listExecutions()[0].error ?? undefined,
    );
    assert.equal(repository.works.getWork(workId)?.status, "waiting");
    const restarted = openStores(join(directory, "execution.db"));
    assert.equal(restarted.works.getWork(workId)?.verifications?.length, 2);
    restarted.close();
    await assert.rejects(
      workTools.call(
        repository.executions.listExecutions()[0].id,
        "record_verification",
        { command: "late", status: "passed", summary: "Recorded after the execution ended" },
        AbortSignal.timeout(1000),
      ),
      /Active execution required/,
    );
    assert.equal(
      repository.outbox
        .listOutbox()
        .filter((record) => record.action.kind === "pull_request.ensure").length,
      1,
    );
    assert.equal(
      repository.outbox.listOutbox().find((record) => record.action.kind === "pull_request.ensure")
        ?.status,
      "succeeded",
    );
    assert.equal((await rpc("tools/list")).status, 401);
    const before = linearRequests.length;
    assert.equal(
      (
        await fetch(url + "/execution-mcp/linear", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).status,
      401,
    );
    assert.equal(linearRequests.length, before);
    await scheduler.tick();
    await scheduler.drain();
    assert.equal(actions.filter((action) => action.kind === "resource.comment").length, 1);
  } finally {
    await scheduler.close();
    await resources.close();
    await tools.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    repository.close();
    await rm(directory, { recursive: true, force: true });
  }
});
