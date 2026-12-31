import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { SqliteDatabase } from "@overlord/core/adapters/sqlite-database";
import { migrate } from "@overlord/core/adapters/sqlite-migrations";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import { EXECUTION_MIGRATIONS } from "@overlord/core/adapters/sqlite-schema";
import type { Work } from "@overlord/core/domain";
import { RegistryInstructions, registryAgentDefinitions } from "../src/registry-agents.js";
import { registryHttp } from "../src/http/registry.js";
import { builtinRuntimes } from "../src/runtimes.js";
import { createOverlordServer } from "../src/http/server.js";

async function databasePath(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "overlord-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "execution.db");
}

function open(t: TestContext, path: string) {
  const database = new SqliteDatabase(path);
  t.after(() => database.close());
  return { database, registry: new SqliteRegistryRepository(database, builtinRuntimes) };
}

/** A database as the release before the registry became the only catalog left it. */
function beforeUnification(path: string) {
  const db = new Database(path);
  migrate(db, EXECUTION_MIGRATIONS.slice(0, 3));
  const profile = (id: string, extra: object) =>
    db
      .prepare("INSERT INTO agent_profiles VALUES (?,?)")
      .run(id, JSON.stringify({ id, name: id, instructions: "", enabled: true, ...extra }));
  const released = (id: string, version: number, instructions: string, extra: object = {}) => {
    const definition = {
      id,
      name: id,
      enabled: true,
      runtime: "claude",
      capabilities: ["terminal", "filesystem", "git"],
      settings: {},
      version,
      instructionsRef: `catalog:${id}:${version}`,
      ...extra,
    };
    db.prepare("INSERT INTO shared_agent_versions VALUES (?,?,?,?,?)").run(
      id,
      version,
      "fingerprint",
      JSON.stringify(definition),
      instructions,
    );
    return definition;
  };
  const work = (id: string, agent: object) =>
    db
      .prepare("INSERT INTO orchestration_works VALUES (?,?,?,?,?,?)")
      .run(
        id,
        "i",
        "manual",
        "issue",
        id,
        JSON.stringify({ id, status: "open", route: { agent } }),
      );
  return { db, profile, released, work };
}

const signal = new AbortController().signal;

test("console agents and their Works move into the registry and keep their instructions", async (t) => {
  const path = await databasePath(t);
  const old = beforeUnification(path);
  const settings = { model: "opus" };
  old.profile("developer", {
    name: "Developer",
    instructions: "Edited, not used by any Work yet",
    agentSelection: { provider: "claude", ...settings },
    skills: ["style"],
  });
  const first = old.released("developer", 1, "First", { settings });
  old.released("developer", 2, "Second", { settings, skills: ["style"] });
  old.profile("off", { enabled: false, instructions: "Off", agentSelection: null });
  // Longer than a registry agent's instructions could be before: it must still run.
  const long = "x".repeat(20000);
  old.profile("default", { instructions: long, agentSelection: null });
  old.work("w1", first);
  old.db.close();

  const { database, registry } = open(t, path);
  const snapshot = JSON.parse(
    database.connection
      .prepare("SELECT snapshot FROM orchestration_works WHERE id='w1'")
      .pluck()
      .get() as string,
  ) as Work;
  assert.equal(snapshot.route.agent.instructionsRef, "registry:developer:1");
  assert.equal(snapshot.route.agent.version, 1);
  const instructions = new RegistryInstructions(registry);
  assert.equal(await instructions.load(snapshot, signal), "First");

  const agents = new Map(registryAgentDefinitions(registry).map((agent) => [agent.id, agent]));
  const developer = agents.get("developer")!;
  assert.deepEqual(
    [developer.version, developer.enabled, developer.runtime, developer.settings],
    [3, true, "claude", settings],
  );
  const current = registry.get("agent", "developer", 3)!;
  assert.equal(current.instructions, "Edited, not used by any Work yet");
  assert.deepEqual(current.skills, [{ id: "style", version: "latest" }]);
  assert.equal(agents.get("off")!.enabled, false);
  assert.equal(agents.get("off")!.runtime, builtinRuntimes.defaultId);
  const general = { route: { agent: agents.get("default")! } } as unknown as Work;
  assert.equal(await instructions.load(general, signal), long);
});

test("an id the registry already has keeps its versions; the console agent follows them", async (t) => {
  const path = await databasePath(t);
  const old = beforeUnification(path);
  const specialist = { kind: "agent", id: "default", version: 1, state: "active" };
  old.db
    .prepare("INSERT INTO registry_entities VALUES ('agent','default',1,'active',?)")
    .run(JSON.stringify(specialist));
  old.profile("default", { instructions: "Mine", agentSelection: null });
  old.work("w1", old.released("default", 1, "Mine"));
  old.db.close();

  const { database, registry } = open(t, path);
  const snapshot = JSON.parse(
    database.connection.prepare("SELECT snapshot FROM orchestration_works").pluck().get() as string,
  ) as Work;
  assert.equal(snapshot.route.agent.instructionsRef, "registry:default:2");
  assert.equal(await new RegistryInstructions(registry).load(snapshot, signal), "Mine");
  assert.equal(registry.get("agent", "default", 1)!.state, "active");
});

test("the console saves agents as versions, disables them and deletes only unused ones", async (t) => {
  const { registry } = open(t, await databasePath(t));
  registry.ensureDefaultAgent();
  const named = [{ coordinator: "default", allowedAgents: [] as string[] }];
  const app = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: registryHttp(registry, builtinRuntimes, { profiles: () => named }),
      close: async () => {},
    },
  ]);
  t.after(() => app.close());
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
      method,
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const body = { name: "Research", role: "general", runtime: "codex", instructions: "One" };

  const created = await call("POST", "/registry/agents", body);
  assert.deepEqual([created.status, created.body.state], [201, "active"]);
  const route = `/registry/agents/${created.body.id as string}`;
  assert.equal((await call("PUT", route, body)).body.version, 1, "unchanged: no new version");
  const edited = await call("PUT", route, { ...body, instructions: "Two" });
  assert.equal(edited.body.version, 2);

  const missing = await call("PUT", route, { ...body, skills: [{ id: "none" }] });
  assert.equal(missing.status, 422);
  assert.equal(registry.list("agent").filter((a) => a.id === created.body.id).length, 2);

  await call("PUT", route, { ...body, instructions: "Two", enabled: false });
  const definition = () =>
    registryAgentDefinitions(registry).find((agent) => agent.id === created.body.id)!;
  assert.equal(definition().enabled, false);
  await call("PUT", route, { ...body, instructions: "Two" });
  assert.deepEqual([definition().enabled, definition().version], [true, 3]);

  assert.equal(
    (await call("PUT", "/registry/agents/default", { ...body, enabled: false })).status,
    409,
  );
  assert.equal(
    (await call("POST", "/registry/agents/default/1/state", { state: "retired" })).status,
    409,
  );
  assert.equal((await call("DELETE", "/registry/agents/default")).status, 409);

  named.push({ coordinator: "default", allowedAgents: [created.body.id as string] });
  assert.equal((await call("DELETE", route)).status, 409);
  const listed = await call("GET", "/registry/agents");
  assert.deepEqual((listed.body.usage as Record<string, unknown>)[created.body.id as string], {
    profiles: 1,
    works: 0,
  });
  named.pop();
  assert.equal((await call("DELETE", route)).status, 200);
  assert.equal((await call("DELETE", route)).status, 404);
});
