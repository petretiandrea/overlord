import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import express from "express";
import { createServer } from "node:http";
import { z } from "zod";
import {
  trustedAgentContext,
  type AgentRunRequest,
  type ExternalActionPublisher,
} from "@overlord/core/application";
import type { ExternalAction, Work } from "@overlord/core/domain";
import type { Provider } from "@overlord/provider";
import { ProviderRegistry, providersHttp } from "../src/providers/registry.js";
import type { ProviderHost } from "@overlord/provider";
import { repositoryTools } from "../src/repository-tools.js";
import { WorkTools } from "../src/work/tools.js";
import { LinearProvider } from "@overlord/linear";
import { fixture } from "./fixtures/engine.js";

const published: string[] = [];
const publisher: ExternalActionPublisher = {
  supports: () => true,
  async publish(action) {
    published.push(action.integrationId);
    return { actionId: action.id };
  },
} as ExternalActionPublisher;

/** A tracker the engine has never heard of: everything it offers is declared here. */
const tracker: Provider = {
  id: "tracker",
  descriptor: {
    name: "Tracker",
    channel: {
      title: "Tracker mentions",
      usersLabel: "Allowed users",
      replyWhere: "ticket",
      ruleLabel: "Tracker mentions",
    },
  },
  config: {
    outbound: z.strictObject({
      id: z.string(),
      provider: z.literal("tracker"),
      site: z.url(),
    }),
  },
  work: (host) => ({
    owns: (work) => work.resource.provider === "tracker",
    writeCredential: "tracker.write",
    mcp: {
      instructions: "Tracker: its MCP server is connected.",
      available: () => host.execution().allowedCredentials.includes("tracker.read"),
      forward: async (work) => Response.json({ work: work.id }),
    },
    sourceLink: async () => ({ reference: "TRK-1", url: "https://tracker.test/TRK-1" }),
  }),
  outbound: (_host, integrations) => integrations.map((entry) => [entry.id, publisher]),
};

// The one registration: everything below derives from it.
const providers = new ProviderRegistry().register(tracker);

const work = {
  id: "work",
  status: "in_progress",
  integrationId: "tracker:acme",
  resource: { provider: "tracker", type: "ticket", id: "1" },
  route: { repositoryHints: [], environment: { capabilities: ["exec"] } },
} as unknown as Work;

const hostWith = (allowedCredentials: string[]) =>
  ({
    publishers: new Map(),
    execution: () => ({ allowedCredentials }),
  }) as unknown as ProviderHost;

async function listen(app: express.Express) {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: "http://127.0.0.1:" + port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("a registered provider is described to the console", async () => {
  const app = express();
  app.use(providersHttp(providers).protectedRouter);
  const server = await listen(app);
  try {
    const body = await (await fetch(server.url + "/providers")).json();
    assert.deepEqual(body, { providers: [{ id: "tracker", ...tracker.descriptor }] });
  } finally {
    await server.close();
  }
});

test("its settings are validated by its own schema, then drive its publisher", async () => {
  const f = await fixture();
  try {
    f.configuration.onValidate((next) => providers.checkSettings(next));
    const host = hostWith([]);
    f.configuration.onSave(() =>
      providers.applyOutbound(host, f.configuration.current().outboundIntegrations),
    );
    const save = async (entry: Record<string, unknown>, channel = "tracker") => {
      const { revision } = await f.configuration.load();
      await f.configuration.updateSettings((draft) => {
        draft.outboundIntegrations = [entry as { id: string; provider: string }];
        draft.execution.channels = { [channel]: { reply: true, allowedUsers: ["ada"] } };
      }, revision);
    };
    const entry = { id: "tracker:acme", provider: "tracker", site: "https://tracker.test" };
    await assert.rejects(save({ ...entry, site: "nowhere" }), /site/);
    await assert.rejects(save({ ...entry, provider: "unknown" }), /No outbound provider/);
    await assert.rejects(save(entry, "unknown"), /No channel/);
    assert.equal(host.publishers.size, 0);
    await save(entry);
    await host.publishers
      .get("tracker:acme")!
      .publish({ integrationId: "tracker:acme" } as ExternalAction, AbortSignal.timeout(1000));
    assert.deepEqual(published, ["tracker:acme"]);
  } finally {
    await f.close();
  }
});

test("its Works get its MCP server, only while the policy allows it", async () => {
  const allowed: string[] = ["tracker.read"];
  const host = hostWith(allowed);
  const execution = {
    id: "execution",
    workId: work.id,
    status: "running",
    lease: { expiresAt: new Date(Date.now() + 60000).toISOString() },
  };
  const stores = {
    works: { getWork: () => work },
    executions: { getExecution: () => execution },
    environments: { getWorkspaceInstance: () => null },
  };
  const app = express();
  const server = await listen(app);
  const tools = repositoryTools({
    stores: stores as never,
    repositories: {} as never,
    url: () => server.url,
    mcp: (entry) => providers.mcp(host, entry),
  });
  app.use(tools.executionRouter);
  try {
    const grant = tools.issue(execution.id);
    assert.equal(grant.mcpServers?.[0].url, server.url + "/execution-mcp/tracker");
    assert.match(
      trustedAgentContext({ work } as AgentRunRequest, grant),
      /Tracker: its MCP server is connected/,
    );
    const call = (path: string) =>
      fetch(server.url + path, {
        method: "POST",
        headers: { authorization: "Bearer " + grant.token, "content-type": "application/json" },
        body: "{}",
      });
    assert.deepEqual(await (await call("/execution-mcp/tracker")).json(), { work: work.id });
    assert.equal((await call("/execution-mcp/other")).status, 403);
    allowed.length = 0;
    assert.equal((await call("/execution-mcp/tracker")).status, 403);
    assert.equal(tools.issue(execution.id).mcpServers, undefined);
    assert.equal(providers.mayWriteBack(host, work), false);
  } finally {
    await tools.close();
    await server.close();
  }
});

test("its source item is referenced by the pull request of the Work", async () => {
  const host = hostWith([]);
  const actions: { kind: string; attributes: Record<string, string> }[] = [];
  const execution = {
    id: "execution",
    workId: work.id,
    status: "running",
    lease: { expiresAt: new Date(Date.now() + 60000).toISOString() },
  };
  const checkout = {
    id: "checkout",
    status: "ready",
    fullName: "acme/app",
    repository: "https://github.com/acme/app.git",
    branch: "work",
    ref: "main",
    initialHead: "a",
    publishedHead: "b",
  };
  const workTools = new WorkTools({
    stores: {
      uow: { transaction: (run: () => unknown) => run() },
      works: { getWork: () => structuredClone(work), saveWorkState: () => {} },
      executions: { getExecution: () => execution },
    } as never,
    resources: { workspace: () => ({ repositories: [checkout] }) } as never,
    scheduler: () =>
      ({
        performAction: async (_id: string, action: (typeof actions)[number]) => {
          actions.push(action);
          return { actionId: "a", url: "https://github.com/acme/app/pull/1" };
        },
      }) as never,
    source: (entry) => providers.sourceLink(host, entry),
  });
  const receipt = await workTools.call(
    execution.id,
    "create_pull_request",
    { checkoutId: checkout.id, title: "Fix", body: "Done" },
    AbortSignal.timeout(1000),
  );
  assert.equal((receipt as { linkedToSource: boolean }).linkedToSource, true);
  assert.equal(actions[0].attributes.title, "TRK-1: Fix");
  assert.match(actions[0].attributes.body, /\[TRK-1\]\(https:\/\/tracker\.test\/TRK-1\)/);
  assert.deepEqual(
    actions.map((action) => action.kind),
    ["pull_request.ensure", "resource.link"],
  );
});

test("src/ names no tracker or chat outside the provider list and the reply settings", () => {
  // The reply settings (config/) and the built-in channel helpers (providers/) still name their destinations.
  const allowed = /^(provider-plugins\.ts|config\/|providers\/(replies|channel-events)\.ts)/;
  const files = readdirSync(new URL("../src/", import.meta.url), { recursive: true })
    .map(String)
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !allowed.test(file));
  assert.ok(files.includes("main.ts") && files.includes("work/tools.ts"));
  for (const file of files) {
    const source = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /["'`](linear|slack)["'`:.]/, file);
  }
});

test("Linear offers its MCP read-only unless writing is allowed", async () => {
  const provider = new LinearProvider("/unused", undefined as never);
  const modes: [string, boolean][] = [];
  (provider as unknown as { managed: unknown }).managed = {
    executionMcpRequest: async (organization: string, _init: RequestInit, readOnly: boolean) => {
      modes.push([organization, readOnly]);
      return new Response();
    },
  };
  const policy = { allowedCredentials: [] as string[], allowedActions: [] as string[] };
  const registry = new ProviderRegistry().register(provider);
  const host = { execution: () => policy } as unknown as ProviderHost;
  const issue = {
    integrationId: "linear:org",
    resource: { provider: "linear", type: "issue", id: "i" },
  } as Work;
  assert.equal(registry.mcp(host, issue), undefined, "linear.read is required");
  policy.allowedCredentials = ["linear.read"];
  assert.equal(registry.mcp(host, work), undefined, "a Work of another provider");
  await registry.mcp(host, issue)!.forward({});
  policy.allowedCredentials.push("linear.write");
  await registry.mcp(host, issue)!.forward({});
  policy.allowedActions.push("linear.mcp");
  await registry.mcp(host, issue)!.forward({});
  assert.deepEqual(modes, [
    ["org", true],
    ["org", true],
    ["org", false],
  ]);
});
