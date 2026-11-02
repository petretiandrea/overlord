import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Coordinator, Store } from "@overlord/core";
import { createManagedLinearIntegration, linearAppManifestUrl } from "@overlord/linear";
import { createOverlordServer } from "../src/server.js";

test("Linear manifest points at Overlord callback and Agent webhook", () => {
  const url = new URL(linearAppManifestUrl("https://overlord.example.com"));
  const manifest = JSON.parse(url.searchParams.get("manifest") ?? "null") as {
    oauth: { redirect_uris: string[] };
    webhook: { url: string; resourceTypes: string[] };
  };
  assert.deepEqual(manifest.oauth.redirect_uris, ["https://overlord.example.com/linear/callback"]);
  assert.equal(manifest.webhook.url, "https://overlord.example.com/linear/webhook");
  assert.deepEqual(manifest.webhook.resourceTypes, ["AgentSessionEvent", "AppUserNotification"]);
  assert.throws(() => linearAppManifestUrl("http://example.com"), /HTTPS/);
});

test("Linear app config activates without restart and keeps secrets server-side", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-linear-auth-"));
  const store = new Store(join(dir, "state.db"));
  const coordinator = new Coordinator([], store, {
    async prepare() {
      throw new Error("Unexpected task");
    },
    async inspectWorkspace() {
      return null;
    },
    async execute() {
      throw new Error("Unexpected task");
    },
    async stopWorkspace() {},
    async dispose() {},
  });
  const integration = await createManagedLinearIntegration(
    coordinator,
    store,
    join(dir, "state.db"),
    dir,
    undefined,
    async () => [
      { id: "gpt-6.1-sol", efforts: ["medium", "high"], defaultEffort: "medium", isDefault: true },
    ],
  );
  const app = createOverlordServer(coordinator, store, { apiToken: "admin" }, [integration]);

  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/linear/config`)).status, 401);
    const headers = { authorization: "Bearer admin" };
    assert.equal((await fetch(`${base}/projects`, { headers })).status, 200);
    const before = await fetch(`${base}/linear/status`, { headers });
    assert.equal(before.status, 503);
    const saved = await fetch(`${base}/linear/config`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        publicUrl: "https://overlord.example.com",
        clientId: "client",
        clientSecret: "secret",
        webhookSecret: "webhook-secret",
      }),
    });
    assert.equal(saved.status, 200);
    const config = await (await fetch(`${base}/linear/config`, { headers })).json();
    assert.deepEqual(config, {
      configured: true,
      publicUrl: "https://overlord.example.com",
      clientId: "client",
      hasClientSecret: true,
      hasWebhookSecret: true,
      models: ["gpt-6.1-sol"],
      modelCatalog: [
        {
          id: "gpt-6.1-sol",
          efforts: ["medium", "high"],
          defaultEffort: "medium",
          isDefault: true,
        },
      ],
      automaticModels: true,
    });
    const install = await (await fetch(`${base}/linear/install-url`, { headers })).json();
    assert.equal(new URL(install.url).searchParams.get("actor"), "app");
    if (process.platform !== "win32")
      assert.equal(statSync(join(dir, "linear-app.json")).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(join(dir, "linear-app.json"), "utf8")).clientId, "client");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "linear-app.json"), "utf8")).models, []);
    const models = await fetch(`${base}/linear/models`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ models: ["gpt-6.1-sol"] }),
    });
    assert.equal(models.status, 200);
    assert.deepEqual(await models.json(), { models: ["gpt-6.1-sol"], created: 0 });
    assert.equal(
      JSON.parse(readFileSync(join(dir, "linear-app.json"), "utf8")).clientSecret,
      "secret",
    );
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
