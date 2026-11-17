import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { AgentStore } from "@overlord/core";
import { IngestEvent, EnvironmentService } from "@overlord/core/application";
import { SqliteEnvironmentRepository } from "@overlord/core/adapters/sqlite-environments";
import { createOrchestrationIntegration } from "../src/orchestration.js";
import { FileBindingConfigurationStore } from "../src/orchestration-config-store.js";
import { orchestrationConfigSchema } from "../src/orchestration-config.js";
import { createOverlordServer } from "../src/server.js";
import { config, event } from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";

test("phase 2 API authenticates allocations/releases, exposes durable resources, and keeps agent execution disabled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-environment-api-"));
  const database = join(directory, "state.db");
  const store = new AgentStore(database);
  const repository = new SqliteEnvironmentRepository(database);
  const resources = new EnvironmentService(
    repository,
    new Map([["compute-x", new FakeBackend()]]),
    new FakeWorkspaces(),
    randomUUID,
    (input) => input,
  );
  const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record.workId!;
  const settings = orchestrationConfigSchema.parse({
    ...config(),
    environmentManagement: { enabled: true },
  });
  const configPath = join(directory, "orchestration.json");
  await writeFile(configPath, JSON.stringify(settings));
  const extension = createOrchestrationIntegration(
    database,
    settings,
    resources,
    undefined,
    undefined,
    new FileBindingConfigurationStore(configPath, settings),
  );
  const app = createOverlordServer(store, { apiToken: "admin" }, [extension]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { Authorization: "Bearer admin", "Content-Type": "application/json" };
    const endpoint = `${base}/orchestration/works/${workId}/allocations`;
    assert.equal((await fetch(endpoint, { method: "POST" })).status, 401);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: "{}" })).status, 400);
    assert.equal(
      (
        await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ executionId: "first" }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ executionId: "second" }),
        })
      ).status,
      409,
    );
    assert.equal(
      (await fetch(`${base}/orchestration/allocations/first/release`, { method: "POST", headers }))
        .status,
      200,
    );
    const allocated = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ executionId: "second" }),
    });
    assert.equal(allocated.status, 200);
    const list = (await (
      await fetch(`${base}/orchestration/environments`, { headers })
    ).json()) as unknown[];
    assert.equal(list.length, 1);
    const status = await (await fetch(`${base}/orchestration/status`, { headers })).json();
    assert.deepEqual(status, {
      phase: 4,
      executionEnabled: false,
      environmentManagementEnabled: true,
    });
    const detail = (await (
      await fetch(`${base}/orchestration/works/${workId}`, { headers })
    ).json()) as { workspace: { workId: string }; environments: unknown[] };
    assert.equal(detail.workspace.workId, workId);
    assert.equal(detail.environments.length, 1);
    assert.equal(
      (await fetch(`${base}/orchestration/reconcile`, { method: "POST", headers })).status,
      200,
    );
    for (const [method, endpoint] of [
      ["GET", "/orchestration/configuration"],
      ["GET", "/orchestration/scopes"],
      ["GET", "/orchestration/workspaces"],
      ["PUT", "/orchestration/bindings/alpha"],
      ["POST", "/orchestration/scopes/release"],
      ["POST", `/orchestration/works/${workId}/archive`],
      [
        "POST",
        `/orchestration/environments/${(list[0] as { instance: { id: string } }).instance.id}/terminate`,
      ],
    ]) {
      assert.equal((await fetch(`${base}${endpoint}`, { method })).status, 401);
    }
    const update = (body: unknown) =>
      fetch(`${base}/orchestration/bindings/alpha`, {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
      });
    assert.equal((await update({})).status, 400);
    assert.equal(
      (
        await update({
          expectedRevision: 1,
          binding: { ...settings.bindings[0], agentId: "missing" },
        })
      ).status,
      422,
    );
    assert.equal(
      (await update({ expectedRevision: 1, binding: { ...settings.bindings[0], priority: 101 } }))
        .status,
      200,
    );
    assert.equal(
      (await update({ expectedRevision: 1, binding: settings.bindings[0] })).status,
      409,
    );
    const current = await (await fetch(`${base}/orchestration/configuration`, { headers })).json();
    assert.equal(current.configuration.revision, 2);
    assert.equal(current.editable, true);
    const pinned = await (await fetch(`${base}/orchestration/works/${workId}`, { headers })).json();
    assert.equal(pinned.work.route.bindingVersion, 1);
    assert.equal(
      (await (await fetch(`${base}/orchestration/workspaces`, { headers })).json()).length,
      1,
    );
    assert.deepEqual(await (await fetch(`${base}/orchestration/scopes`, { headers })).json(), []);
    const terminate = `${base}/orchestration/environments/${(list[0] as { instance: { id: string } }).instance.id}/terminate`;
    assert.equal((await fetch(terminate, { method: "POST", headers, body: "{}" })).status, 409);
    assert.equal(
      (await fetch(terminate, { method: "POST", headers, body: '{"force":true}' })).status,
      200,
    );
    assert.equal(
      (await fetch(`${base}/orchestration/scopes/release`, { method: "POST", headers, body: "{}" }))
        .status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/orchestration/scopes/release`, {
          method: "POST",
          headers,
          body: JSON.stringify({ key: "missing", principalId: "p", tenantId: "t" }),
        })
      ).status,
      404,
    );
    assert.equal(
      (await fetch(`${base}/orchestration/works/${workId}/archive`, { method: "POST", headers }))
        .status,
      503,
    );
  } finally {
    await app.close();
    repository.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
