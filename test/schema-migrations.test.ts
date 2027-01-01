import { onDatabase, openStores } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import { migrate, type Migration } from "@overlord/core/adapters/sqlite-migrations";
import { EXECUTION_MIGRATIONS } from "@overlord/core/adapters/sqlite-schema";
import { validateProfile } from "@overlord/core/domain";
import { builtinRuntimes } from "../src/runtimes.js";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { LinearStore } from "@overlord/linear";

async function temporary(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "overlord-schema-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A database as release 1.43.4 left it: its tables, no schema version, some rows. */
async function released(path: string, schema: string, rows: string): Promise<void> {
  const db = new Database(path);
  db.exec(await readFile(new URL(`./fixtures/${schema}`, import.meta.url), "utf8"));
  db.exec(rows);
  db.close();
}

function inspect(path: string) {
  const db = new Database(path, { readonly: true });
  const version = db.pragma("user_version", { simple: true }) as number;
  const objects = db
    .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all() as string[];
  db.close();
  return { version, objects };
}

test("an unversioned execution database is upgraded without losing data", async (t) => {
  const directory = await temporary(t);
  const path = join(directory, "execution.db");
  const work = { id: "w1", status: "open" };
  const task = { id: "t1", status: "ready" };
  const execution = { id: "e1", workId: "w1", status: "succeeded", output: 'Done: "é"\nnext' };
  await released(
    path,
    "schema-1.43.4-execution.sql",
    `INSERT INTO agent_profiles VALUES ('default', '{"id":"default","name":"Mine"}');
     INSERT INTO orchestration_works VALUES ('w1','i','manual','issue','1','${JSON.stringify(work)}');
     INSERT INTO orchestration_executions VALUES
       ('e1','w1','succeeded',0,NULL,NULL,'${JSON.stringify(execution)}','');
     INSERT INTO orchestration_plans VALUES ('w1', 3, '2026-12-25T00:00:00Z');
     INSERT INTO orchestration_tasks VALUES ('w1','t1',0,'ready','${JSON.stringify(task)}');`,
  );
  const before = inspect(path);
  assert.equal(before.version, 0);

  const agents = onDatabase(path, (db) => new SqliteRegistryRepository(db, builtinRuntimes));
  const executions = openStores(path);
  const plans = onDatabase(path, (db) => new SqliteTaskRepository(db));
  assert.equal(agents.get("agent", "default")?.name, "Mine");
  assert.deepEqual(executions.works.getWork("w1"), work);
  assert.deepEqual(executions.works.listWorks(["open"]), [work]);
  // The output moved to its own table and still comes back with the execution.
  assert.deepEqual(executions.executions.getExecution("e1"), execution);
  assert.equal(
    executions.database.connection
      .prepare("SELECT json_type(record, '$.output') FROM orchestration_executions")
      .pluck()
      .get(),
    null,
  );
  assert.deepEqual(plans.getPlan("w1"), { workId: "w1", revision: 3, tasks: [task] });
  agents.close();
  executions.close();
  plans.close();

  const after = inspect(path);
  assert.equal(after.version, 5);
  assert.deepEqual(
    before.objects.filter((name) => !after.objects.includes(name)),
    [],
  );
  const fresh = join(directory, "fresh.db");
  onDatabase(fresh, (db) => new SqliteRegistryRepository(db, builtinRuntimes)).close();
  assert.deepEqual(inspect(fresh), inspect(path));
});

test("an unversioned Linear state database is upgraded without losing data", async (t) => {
  const path = join(await temporary(t), "state.db");
  await released(
    path,
    "schema-1.43.4-state.sql",
    "INSERT INTO credentials VALUES ('org','access','refresh',42);",
  );
  const before = inspect(path);

  const store = new LinearStore(path);
  assert.deepEqual(store.getCredential("org"), {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: 42,
  });
  store.close();

  assert.deepEqual(inspect(path), {
    version: 4,
    objects: [
      ...before.objects,
      "linear_webhook_inbox_body",
      "linear_webhook_inbox_pending",
    ].sort(),
  });
});

test("saved channels, webhooks and schedules keep running through Teams and Intake rules", async (t) => {
  const path = join(await temporary(t), "execution.db");
  const [baseline, liveQueries] = EXECUTION_MIGRATIONS;
  const db = new Database(path);
  t.after(() => db.close());
  migrate(db, [baseline, liveQueries]);
  const route = { agentId: "developer", environmentId: "go" };
  const preset = {
    id: "backend",
    version: 2,
    name: "Backend",
    autonomy: { pr: "ask" },
    allowedAgents: ["reviewer"],
    coordinator: "developer",
    defaultEnvironment: "go",
  };
  db.prepare("INSERT INTO orchestration_profiles VALUES ('backend', 2, ?)").run(
    JSON.stringify(preset),
  );
  db.prepare("INSERT INTO settings_sections VALUES ('execution', 1, ?, '')").run(
    JSON.stringify({
      maxFollowUps: 7,
      channels: { github: { ...route, allowedUsers: ["alice"] }, slack: { ...route } },
      webhooks: [{ id: "sentry", ...route, environmentId: "python", workspaceId: "empty" }],
      schedules: [{ id: "weekly", ...route, profileId: "backend" }],
    }),
  );

  migrate(db, EXECUTION_MIGRATIONS);

  const records = (table: string) =>
    (db.prepare(`SELECT record FROM ${table} ORDER BY id, version`).pluck().all() as string[]).map(
      (record) => JSON.parse(record) as Record<string, unknown>,
    );
  assert.deepEqual(
    records("orchestration_intake_rules").map((rule) => [rule.integrationId, rule.profileId]),
    [
      ["github", "intake-github"],
      ["schedule:weekly", "backend"],
      ["slack", "intake-github"],
      ["webhook:sentry", "intake-webhook-sentry"],
    ].sort((a, b) => a[0].localeCompare(b[0])),
  );
  const teams = records("orchestration_profiles");
  assert.deepEqual(teams[0], preset, "a Team that already says the same is used as it is");
  const webhook = teams.find((team) => team.id === "intake-webhook-sentry")!;
  assert.equal(validateProfile(webhook).defaultEnvironment, "python");
  assert.equal(webhook.maxFeedbackCorrections, 7);
  const saved = db
    .prepare("SELECT value FROM settings_sections WHERE section='execution'")
    .pluck()
    .get() as string;
  assert.doesNotMatch(saved, /agentId|environmentId|workspaceId|profileId/);
  assert.match(saved, /alice/);
});

const create: Migration = (db) => db.exec("CREATE TABLE notes (id TEXT)");
const addColumn: Migration = (db) =>
  db.exec("ALTER TABLE notes ADD COLUMN body TEXT NOT NULL DEFAULT ''");

async function memory(t: TestContext) {
  const db = new Database(join(await temporary(t), "test.db"));
  t.after(() => db.close());
  const columns = () =>
    db.prepare("SELECT name FROM pragma_table_info('notes')").pluck().all() as string[];
  const version = () => db.pragma("user_version", { simple: true });
  return { db, columns, version };
}

test("only the pending steps run, in order, and once", async (t) => {
  const { db, columns, version } = await memory(t);
  migrate(db, [create]);
  db.exec("INSERT INTO notes VALUES ('n1')");
  migrate(db, [create, addColumn]);
  migrate(db, [create, addColumn]);
  assert.equal(version(), 2);
  assert.deepEqual(columns(), ["id", "body"]);
  assert.deepEqual(db.prepare("SELECT * FROM notes").all(), [{ id: "n1", body: "" }]);
});

test("a failing step leaves the database at its previous version", async (t) => {
  const { db, columns, version } = await memory(t);
  migrate(db, [create]);
  const broken: Migration = () => {
    throw new Error("broken step");
  };
  assert.throws(() => migrate(db, [create, addColumn, broken]), /broken step/);
  assert.equal(version(), 1);
  assert.deepEqual(columns(), ["id"]);
});

test("a database from a newer release is refused and left alone", async (t) => {
  const { db, version } = await memory(t);
  migrate(db, [create, addColumn]);
  assert.throws(() => migrate(db, [create]), /schema version 2, newer than the 1/);
  assert.equal(version(), 2);
});
