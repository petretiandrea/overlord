import { builtinRuntimes } from "../src/runtimes.js";
import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import { createOverlordServer } from "../src/server.js";
import { registryHttp } from "../src/registry-http.js";
import { fixture } from "./fixtures/engine.js";

const files = `kind: skill
id: checklist
name: Checklist
description: Review checklist
body: Check the diff against the requirements.
---
kind: tool
id: github
name: GitHub
toolKind: overlord
---
kind: agent
id: reviewer
name: Reviewer
role: review
runtime: claude
instructions: Review the diff.
capabilities: [code-review]
skills: [{ id: checklist }]
tools: [{ id: github }]
`;

test("definitions import from YAML, activate, export back and are found by role", async () => {
  const f = await fixture();
  const registry = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-rh-")), "r.db"),
    (db) => new SqliteRegistryRepository(db, builtinRuntimes),
  );
  const server = createOverlordServer(f.store, { apiToken: "t" }, [
    { protectedRouter: registryHttp(registry, builtinRuntimes), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const send = (method: string, path: string, body?: unknown) =>
    fetch(url + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  try {
    const imported = await send("POST", "/registry/import", { yaml: files });
    assert.equal(imported.status, 201);
    assert.equal(((await imported.json()) as { created: unknown[] }).created.length, 3);

    // Activate in dependency order; the agent needs its references active first.
    assert.equal(
      (await send("POST", "/registry/agents/reviewer/1/state", { state: "active" })).status,
      422,
    );
    assert.equal(
      (await send("POST", "/registry/skills/checklist/1/state", { state: "active" })).status,
      200,
    );
    assert.equal(
      (await send("POST", "/registry/tools/github/1/state", { state: "active" })).status,
      200,
    );
    assert.equal(
      (await send("POST", "/registry/agents/reviewer/1/state", { state: "active" })).status,
      200,
    );
    assert.equal(
      (await send("POST", "/registry/agents/reviewer/1/state", { state: "draft" })).status,
      422,
    );
    assert.equal(
      (await send("POST", "/registry/skills/checklist/1/state", { state: "retired" })).status,
      200,
    );
    assert.equal(
      (await send("POST", "/registry/skills/checklist/1/state", { state: "active" })).status,
      409,
    );

    const found = (await (await send("GET", "/registry/agents/find?role=review")).json()) as {
      agents: { id: string }[];
    };
    assert.deepEqual(
      found.agents.map((a) => a.id),
      ["reviewer"],
    );
    assert.deepEqual(
      (
        (await (await send("GET", "/registry/agents/find?role=build")).json()) as {
          agents: unknown[];
        }
      ).agents,
      [],
    );
    assert.equal((await send("GET", "/registry/agents/find?runtime=gpt")).status, 422);

    const exported = await send("GET", "/registry/agents/reviewer/export");
    assert.match(exported.headers.get("content-type") ?? "", /yaml/);
    const text = await exported.text();
    assert.match(text, /kind: agent/);
    assert.doesNotMatch(text, /^(version|state):/m);
    // The exported file imports again as the next draft version.
    const again = (await (await send("POST", "/registry/import", { yaml: text })).json()) as {
      created: { version: number }[];
    };
    assert.equal(again.created[0].version, 2);

    assert.equal((await send("GET", "/registry/agents/nope")).status, 404);
    assert.equal((await send("GET", "/registry/robots")).status, 422);
    const drafts = (await (await send("GET", "/registry/agents?state=draft")).json()) as {
      entities: unknown[];
    };
    assert.equal(drafts.entities.length, 1);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
    registry.close();
  }
});

test("an import with any invalid document stores nothing", async () => {
  const f = await fixture();
  const registry = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-rh2-")), "r.db"),
    (db) => new SqliteRegistryRepository(db, builtinRuntimes),
  );
  const server = createOverlordServer(f.store, { apiToken: "t" }, [
    { protectedRouter: registryHttp(registry, builtinRuntimes), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const post = (yaml: string) =>
    fetch("http://127.0.0.1:" + address.port + "/registry/import", {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify({ yaml }),
    });
  try {
    assert.equal(
      (
        await post(
          "kind: skill\nid: ok\nname: Ok\ndescription: d\nbody: b\n---\nkind: skill\nid: Bad Id\n",
        )
      ).status,
      422,
    );
    assert.equal(registry.list("skill").length, 0);
    assert.equal(
      (await post("kind: skill\nversion: 3\nid: ok\nname: Ok\ndescription: d\nbody: b\n")).status,
      422,
    );
    assert.equal((await post("foo: [unclosed")).status, 422);
    assert.equal(registry.list("skill").length, 0);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
    registry.close();
  }
});
