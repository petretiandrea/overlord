import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Coordinator, Store, type TaskRunner } from "@overlord/core";
import { createAgentSettingsIntegration } from "../src/agent-settings.js";
import { createOverlordServer } from "../src/server.js";

test("agent settings manage global skills without exposing them publicly", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-agent-settings-"));
  const store = new Store(join(root, "state.db"));
  const runner: TaskRunner = {
    async prepare() {
      return root;
    },
    async inspectWorkspace() {
      return null;
    },
    async execute() {
      return { summary: "", checks: [] };
    },
    async stopWorkspace() {},
    async dispose() {},
  };
  const coordinator = new Coordinator([], store, runner);
  const app = createOverlordServer(coordinator, store, { apiToken: "admin" }, [
    createAgentSettingsIntegration(root, async () => [
      { id: "gpt-model", efforts: ["medium", "high"], defaultEffort: "medium", isDefault: true },
    ]),
  ]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/agent/skills`)).status, 401);
    assert.equal((await fetch(`${base}/agent/models`)).status, 401);
    const headers = { authorization: "Bearer admin", "content-type": "application/json" };
    assert.deepEqual(await (await fetch(`${base}/agent/models`, { headers })).json(), {
      provider: "codex",
      models: [
        { id: "gpt-model", efforts: ["medium", "high"], defaultEffort: "medium", isDefault: true },
      ],
    });
    const saved = await fetch(`${base}/agent/skills/review-code`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ description: "Review code", instructions: "Read changes first." }),
    });
    assert.equal(saved.status, 200);
    const skill = await readFile(
      join(root, "codex-home", "skills", "review-code", "SKILL.md"),
      "utf8",
    );
    assert.match(skill, /name: review-code/);
    assert.match(skill, /Read changes first/);
    assert.equal(
      ((await (await fetch(`${base}/agent/skills`, { headers })).json()) as unknown[]).length,
      1,
    );
    assert.equal(
      (
        await fetch(`${base}/agent/skills/..%2Fescape`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ description: "bad", instructions: "bad" }),
        })
      ).status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/agent/skills/review-code`, { method: "DELETE", headers })).status,
      200,
    );
    assert.deepEqual(await (await fetch(`${base}/agent/skills`, { headers })).json(), []);
    assert.equal(
      (
        await fetch(`${base}/agent/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "overlord_linear",
            type: "http",
            url: "https://example.com/mcp",
          }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/agent/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify({ name: "docs", type: "http", url: "http://example.com/mcp" }),
        })
      ).status,
      400,
    );
  } finally {
    await app.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
