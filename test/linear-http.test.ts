import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { AgentStore } from "@overlord/core";
import {
  createLinearIntegration,
  createManagedLinearIntegration,
  LinearStore,
  LinearAdapter,
  type LinearIntake,
  type LinearAgentClient,
} from "@overlord/linear";
import { createOverlordServer } from "../src/server.js";

test("official MCP authenticates as installed App, refreshes token and restricts destination/read-only endpoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-linear-mcp-"));
  const store = new LinearStore(join(directory, "state.db"));
  store.saveCredential("org", "expired-token", "refresh-token", Date.now() - 1000);
  const seen: {
    url: string;
    authorization: string | null;
    redirect: RequestRedirect | undefined;
  }[] = [];
  const request = (async (url, init) => {
    if (String(url) === "https://api.linear.app/oauth/token")
      return Response.json({
        access_token: "fresh-app-token",
        refresh_token: "new-refresh",
        expires_in: 3600,
        token_type: "Bearer",
      });
    seen.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization"),
      redirect: init?.redirect,
    });
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "create_issue" }] } });
  }) as typeof fetch;
  const adapter = new LinearAdapter(
    store,
    { clientId: "app", clientSecret: "app-secret", redirectUri: "https://example.com/callback" },
    { async installed() {}, cancel() {}, async ingest() {} },
    request,
  );
  try {
    const response = await adapter.executionMcpRequest(
      "org",
      {
        method: "POST",
        headers: { authorization: "Bearer untrusted-client-value" },
        body: '{"method":"tools/list"}',
      },
      false,
    );
    assert.equal((await response.json()).result.tools[0].name, "create_issue");
    await adapter.executionMcpRequest("org", { method: "POST" }, true);
    assert.deepEqual(seen, [
      {
        url: "https://mcp.linear.app/mcp",
        authorization: "Bearer fresh-app-token",
        redirect: "error",
      },
      {
        url: "https://mcp.linear.app/mcp/readonly",
        authorization: "Bearer fresh-app-token",
        redirect: "error",
      },
    ]);
    await assert.rejects(
      adapter.executionMcpRequest("other-org", {}, false),
      /installation token missing/,
    );
    assert.equal(seen.length, 2);
  } finally {
    await adapter.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Linear accepts signed fresh payload durably, deduplicates and exposes no mapping API", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-linear-http-"));
  const db = join(directory, "state.db");
  const agents = onDatabase(join(directory, "execution.db"), (db) => new AgentStore(db));
  const ledger = new LinearStore(db);
  let calls = 0;
  const intake: LinearIntake = {
    async installed() {},
    cancel() {},
    async ingest(_payload, delivery) {
      assert.ok(ledger.pendingWebhooks().some((entry) => entry.deliveryId === delivery));
      calls++;
    },
  };
  const integration = createLinearIntegration(
    db,
    {
      clientId: "fixture",
      clientSecret: "fixture",
      redirectUri: "https://example.com/linear/callback",
      webhookSecret: "secret",
    },
    intake,
  );
  const app = createOverlordServer(agents, { apiToken: "fixture" }, [integration]);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const send = (
    payload: string,
    signature = createHmac("sha256", "secret").update(payload).digest("hex"),
  ) =>
    fetch(base + "/linear/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Linear-Signature": signature,
        "Linear-Delivery": "delivery",
      },
      body: payload,
    });
  try {
    const payload = JSON.stringify({ webhookTimestamp: Date.now(), type: "fixture" });
    assert.equal((await send(payload, "invalid")).status, 401);
    assert.equal((await send(JSON.stringify({ webhookTimestamp: 1 }))).status, 401);
    assert.equal((await send("{")).status, 400);
    assert.deepEqual(await (await send(payload)).json(), { accepted: true });
    assert.deepEqual(await (await send(payload)).json(), { accepted: false });
    const deadline = Date.now() + 3000;
    while ((calls !== 1 || ledger.hasPendingWebhooks()) && Date.now() < deadline) await delay(20);
    assert.equal(calls, 1);
    assert.equal(ledger.hasPendingWebhooks(), false);
    assert.equal((await fetch(base + "/linear/status")).status, 401);
    assert.equal(
      (await fetch(base + "/linear/mappings", { headers: { Authorization: "Bearer fixture" } }))
        .status,
      404,
    );
  } finally {
    await app.close();
    ledger.close();
    agents.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("OAuth registration persists credentials and notifies only core intake", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-linear-oauth-"));
  const store = new LinearStore(join(directory, "state.db"));
  const installed: string[] = [];
  const intake: LinearIntake = {
    async installed(id) {
      installed.push(id);
    },
    cancel() {},
    async ingest() {},
  };
  const request = (async () =>
    Response.json({
      access_token: "fixture-token",
      refresh_token: "fixture-refresh",
      expires_in: 3600,
      token_type: "Bearer",
    })) as typeof fetch;
  const client = {
    async getOrganizationId() {
      return "org";
    },
    async getOrganizationName() {
      return "Org";
    },
    async getCatalog() {
      return { teams: [], projects: [] };
    },
    async getSession() {
      return { id: "session", issue: null };
    },
  } satisfies LinearAgentClient;
  const adapter = new LinearAdapter(
    store,
    {
      clientId: "fixture",
      clientSecret: "fixture",
      redirectUri: "https://example.com/linear/callback",
    },
    intake,
    request,
    () => client,
  );
  try {
    const url = new URL(adapter.installationUrl());
    assert.equal(url.searchParams.get("actor"), "app");
    const state = url.searchParams.get("state")!;
    assert.equal(await adapter.completeInstallation(state, "code"), "org");
    assert.deepEqual(installed, ["org"]);
    assert.equal(store.getCredential("org")?.accessToken, "fixture-token");
    await assert.rejects(adapter.completeInstallation(state, "code"), /Invalid OAuth state/);
  } finally {
    await adapter.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Linear app settings expose connection state without secrets or model labels", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-linear-settings-"));
  const agents = onDatabase(join(directory, "execution.db"), (db) => new AgentStore(db));
  const managed = await createManagedLinearIntegration(join(directory, "state.db"), directory, {
    async installed() {},
    cancel() {},
    async ingest() {},
  });
  const app = createOverlordServer(agents, { apiToken: "fixture" }, [managed]);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
  try {
    const configured = await fetch(base + "/linear/config", {
      method: "POST",
      headers,
      body: JSON.stringify({
        publicUrl: "https://example.com",
        clientId: "client",
        clientSecret: "private-client-secret",
        webhookSecret: "private-webhook-secret",
      }),
    });
    assert.equal(configured.status, 200);
    const pasted = await fetch(base + "/linear/config", {
      method: "POST",
      headers,
      body: JSON.stringify({
        publicUrl: "Overlord.Example.com/app/integrations?tab=linear",
        clientId: "client",
        clientSecret: "private-client-secret",
        webhookSecret: "private-webhook-secret",
      }),
    });
    assert.equal(pasted.status, 200);
    assert.equal(
      ((await (await fetch(base + "/linear/config", { headers })).json()) as { publicUrl: string })
        .publicUrl,
      "https://overlord.example.com",
      "a pasted address is stored as its origin",
    );
    const plain = await fetch(base + "/linear/config", {
      method: "POST",
      headers,
      body: JSON.stringify({
        publicUrl: "http://overlord.example.com",
        clientId: "client",
        clientSecret: "private-client-secret",
        webhookSecret: "private-webhook-secret",
      }),
    });
    assert.equal(plain.status, 422);
    assert.match(await plain.text(), /must start with https:\/\//);
    const result = await (await fetch(base + "/linear/config", { headers })).json();
    assert.equal(result.configured, true);
    assert.equal(result.hasClientSecret, true);
    assert.equal(JSON.stringify(result).includes("private-"), false);
    assert.equal(result.models, undefined);
    assert.equal(
      JSON.parse(await readFile(join(directory, "linear-app.json"), "utf8")).clientSecret,
      "private-client-secret",
    );
    assert.equal(
      (await fetch(base + "/linear/models", { method: "PUT", headers, body: "{}" })).status,
      404,
    );
  } finally {
    await app.close();
    agents.close();
    await rm(directory, { recursive: true, force: true });
  }
});
