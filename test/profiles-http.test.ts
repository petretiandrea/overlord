import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteProfileRepository } from "@overlord/core/adapters/sqlite-profiles";
import { createOverlordServer } from "../src/server.js";
import { profilesHttp } from "../src/profiles-http.js";
import { fixture } from "./fixtures/engine.js";

test("profiles and intake rules are managed over HTTP and every PUT is a new version", async () => {
  const f = await fixture();
  const profiles = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-ph-")), "p.db"),
    (db) => new SqliteProfileRepository(db),
  );
  const server = createOverlordServer(f.store, { apiToken: "t" }, [
    { protectedRouter: profilesHttp(profiles), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const send = (method: string, path: string, body?: unknown) =>
    fetch(url + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const profile = {
    name: "Careful",
    coordinator: "planner",
    defaultEnvironment: "docker",
    allowedAgents: ["developer"],
    autonomy: { plan: "approve" },
  };
  try {
    assert.equal((await send("GET", "/profiles/careful")).status, 404);
    const first = (await (await send("PUT", "/profiles/careful", profile)).json()) as {
      id: string;
      version: number;
    };
    assert.deepEqual([first.id, first.version], ["careful", 1]);
    const second = (await (
      await send("PUT", "/profiles/careful", { ...profile, maxParallelTasks: 3 })
    ).json()) as { version: number };
    assert.equal(second.version, 2);
    assert.equal(
      ((await (await send("GET", "/profiles/careful?version=1")).json()) as { version: number })
        .version,
      1,
    );
    assert.equal((await send("GET", "/profiles/careful?version=x")).status, 404);
    // The console sends version 0 for a new Team; the repository assigns the real one.
    const fresh = (await (
      await send("PUT", "/profiles/fresh", { ...profile, version: 0 })
    ).json()) as {
      version: number;
    };
    assert.equal(fresh.version, 1);
    const list = (await (await send("GET", "/profiles")).json()) as { profiles: unknown[] };
    assert.equal(list.profiles.length, 2);
    const bad = await send("PUT", "/profiles/bold", { ...profile, autonomy: { merge: "auto" } });
    assert.equal(bad.status, 422);
    assert.match(((await bad.json()) as { error: string }).error, /merge cannot be auto/);
    assert.equal((await send("GET", "/profiles/bold")).status, 404);

    const rule = {
      enabled: true,
      integrationId: "linear:main",
      match: { team: "core" },
      priority: 1,
      profileId: "careful",
    };
    assert.equal(
      (await send("PUT", "/intake-rules/core", { ...rule, profileId: "ghost" })).status,
      422,
    );
    assert.equal((await send("PUT", "/intake-rules/core", { ...rule, extra: 1 })).status, 422);
    const saved = (await (await send("PUT", "/intake-rules/core", rule)).json()) as {
      version: number;
    };
    assert.equal(saved.version, 1);
    const rules = (await (await send("GET", "/intake-rules")).json()) as {
      rules: { id: string }[];
    };
    assert.deepEqual(
      rules.rules.map((r) => r.id),
      ["core"],
    );
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
    profiles.close();
  }
});
