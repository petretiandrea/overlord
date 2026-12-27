import { onDatabase, openStores } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { AgentStore } from "@overlord/core";
import { SharedAgentCatalog } from "@overlord/core/adapters/shared-agents";
import { IngestEvent } from "@overlord/core/application";
import { snapshotProfile } from "@overlord/core/domain";
import { DatabaseConfigurationStore } from "../src/orchestration-config-store.js";
import { orchestrationConfigSchema } from "../src/orchestration-config.js";
import { createOverlordServer } from "../src/server.js";
import { config, event } from "./fixtures/orchestration.js";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "overlord-agents-"));
  const database = join(directory, "execution.db");
  const path = join(directory, "orchestration.json");
  const store = onDatabase(database, (db) => new AgentStore(db));
  store.saveAgent({
    id: "developer",
    name: "Developer",
    instructions: "Initial trusted instructions",
    agentSelection: { provider: "codex", model: "gpt-6", effort: "high" },
    enabled: true,
  });
  const catalog = onDatabase(database, (db) => new SharedAgentCatalog(db, store, path, "codex"));
  catalog.profiles = () => [{ coordinator: "developer", allowedAgents: [] }];
  const settings = orchestrationConfigSchema.parse({ ...config(), agents: catalog.definitions() });
  await writeFile(path, JSON.stringify({ ...settings, agents: [] }));
  const configuration = onDatabase(database, (db) =>
    DatabaseConfigurationStore.open(db, settings, () => catalog.definitions()),
  );
  const repository = openStores(database);
  return {
    directory,
    path,
    database,
    store,
    catalog,
    settings,
    configuration,
    repository,
    async close() {
      repository.close();
      configuration.close();
      catalog.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
test("the skills of an agent are part of its version: giving it one makes a new version that lists it", async () => {
  const f = await fixture();
  try {
    const before = f.catalog.definitions().find((agent) => agent.id === "developer")!;
    assert.equal(before.skills, undefined);
    const agent = f.store.getAgent("developer")!;
    f.store.saveAgent({ ...agent, skills: ["tdd", "grilling"] });
    const after = f.catalog.definitions().find((entry) => entry.id === "developer")!;
    assert.equal(after.version, before.version + 1);
    assert.deepEqual(after.skills, ["tdd", "grilling"]);
    assert.equal(
      f.catalog.definitions().find((entry) => entry.id === "developer")!.version,
      after.version,
      "an unchanged agent keeps its version",
    );
  } finally {
    await f.close();
  }
});

test("canonical agent edits create immutable future versions; existing work retains instructions and model", async () => {
  const f = await fixture();
  try {
    const routed = new IngestEvent(f.repository, await f.configuration.load(), randomUUID).execute(
      event(),
    );
    const work = f.repository.works.getWork(routed.record.workId!)!;
    assert.equal(
      await f.catalog.load(work, AbortSignal.timeout(5000)),
      "Initial trusted instructions",
    );
    const before = f.store.getAgent("developer")!;
    f.store.saveAgent({
      ...before,
      name: "Reviewer",
      instructions: "Changed instructions",
      agentSelection: null,
    });
    const next = await f.configuration.load();
    const future = snapshotProfile(next.profiles[0], next, "test");
    assert.equal(future.outcome, "routed");
    if (future.outcome !== "routed") throw new Error("Missing route");
    assert.ok(future.route.agent.version > work.route.agent.version);
    assert.equal(future.route.agent.name, "Reviewer");
    assert.deepEqual(future.route.agent.settings, {});
    assert.equal(
      await f.catalog.load(work, AbortSignal.timeout(5000)),
      "Initial trusted instructions",
    );
    assert.equal(work.route.agent.settings?.model, "gpt-6");
    f.store.saveAgent({ ...f.store.getAgent("developer")!, enabled: false });
    const disabled = await f.configuration.load();
    assert.equal(snapshotProfile(disabled.profiles[0], disabled, "test").outcome, "unroutable");
    assert.throws(() => f.catalog.assertCanDelete("developer"), /rules|Work/);
    assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")).agents, []);
  } finally {
    await f.close();
  }
});
test("Agenti API and routing use same IDs and names without another registry", async () => {
  const f = await fixture();
  const app = createOverlordServer(f.store, { apiToken: "fixture" }, [
    {
      agentUsage: (id) => f.catalog.usage(id),
      beforeDeleteAgent: (id) => f.catalog.assertCanDelete(id),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
  try {
    const created = await fetch(base + "/agents", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Research",
        instructions: "Research carefully",
        agentSelection: null,
        enabled: true,
      }),
    });
    assert.equal(created.status, 201);
    const agent = (await created.json()) as { id: string };
    assert.equal(
      (await f.configuration.load()).agents.find((entry) => entry.id === agent.id)?.name,
      "Research",
    );
    const renamed = await fetch(base + "/agents/" + agent.id, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        name: "Analisi",
        instructions: "Analyze",
        agentSelection: null,
        enabled: true,
      }),
    });
    assert.equal(renamed.status, 200);
    assert.equal(
      (await f.configuration.load()).agents.find((entry) => entry.id === agent.id)?.name,
      "Analisi",
    );
    const withSkills = await fetch(base + "/agents/" + agent.id, {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: "Analisi", instructions: "Analyze", skills: ["tdd"] }),
    });
    assert.deepEqual(((await withSkills.json()) as { skills: string[] }).skills, ["tdd"]);
    assert.deepEqual(
      (await f.configuration.load()).agents.find((entry) => entry.id === agent.id)?.skills,
      ["tdd"],
      "the routed definition carries the skills",
    );
    const badSkill = await fetch(base + "/agents/" + agent.id, {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: "Analisi", skills: ["../evil"] }),
    });
    assert.equal(badSkill.status, 422);
    assert.equal(
      (await fetch(base + "/agents/" + agent.id, { method: "DELETE", headers })).status,
      200,
    );
    assert.equal(
      (await fetch(base + "/agents/developer", { method: "DELETE", headers })).status,
      409,
    );
    assert.equal(
      (
        await fetch(base + "/agents", {
          headers,
          method: "POST",
          body: JSON.stringify({ name: "Invalid", projectId: "repo" }),
        })
      ).status,
      422,
    );
  } finally {
    await app.close();
    await f.close();
  }
});
