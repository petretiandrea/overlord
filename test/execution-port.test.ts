import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { Server } from "node:http";
import express from "express";
import { AgentStore } from "@overlord/core";
import { createOverlordServer } from "../src/server.js";

function listen(server: Server): Promise<string> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve("http://127.0.0.1:" + (server.address() as { port: number }).port),
    ),
  );
}

function extensions() {
  const executionRouter = express.Router();
  executionRouter.post("/execution-tools", (_req, res) => res.json({ ok: "tools" }));
  const publicRouter = express.Router();
  publicRouter.post("/webhooks/test", (_req, res) => res.json({ ok: "webhook" }));
  return [{ executionRouter, publicRouter, close: async () => {} }];
}

test("with an execution port, execution routes answer only there and the main port gives 404", async () => {
  const store = onDatabase(":memory:", (db) => new AgentStore(db));
  const app = createOverlordServer(store, { apiToken: "t", executionPort: 4100 }, extensions());
  assert.ok(app.executionServer);
  const main = await listen(app.server);
  const execution = await listen(app.executionServer);
  try {
    assert.equal((await fetch(main + "/execution-tools", { method: "POST" })).status, 404);
    const onExecution = await fetch(execution + "/execution-tools", { method: "POST" });
    assert.equal(onExecution.status, 200);
    assert.deepEqual(await onExecution.json(), { ok: "tools" });
    // UI, API and webhooks stay on the main port only.
    assert.equal((await fetch(main + "/webhooks/test", { method: "POST" })).status, 200);
    assert.equal((await fetch(execution + "/webhooks/test", { method: "POST" })).status, 404);
    assert.equal((await fetch(execution + "/agents")).status, 404);
    assert.equal((await fetch(execution + "/health")).status, 404);
    assert.equal((await fetch(main + "/agents")).status, 401);
  } finally {
    await app.close();
    store.close();
  }
});

test("without an execution port everything stays on the single port", async () => {
  const store = onDatabase(":memory:", (db) => new AgentStore(db));
  const app = createOverlordServer(store, { apiToken: "t" }, extensions());
  assert.equal(app.executionServer, undefined);
  const main = await listen(app.server);
  try {
    const response = await fetch(main + "/execution-tools", { method: "POST" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: "tools" });
    assert.equal((await fetch(main + "/webhooks/test", { method: "POST" })).status, 200);
  } finally {
    await app.close();
    store.close();
  }
});
