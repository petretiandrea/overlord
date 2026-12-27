import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteProfileRepository } from "@overlord/core/adapters/sqlite-profiles";

const path = () => join(mkdtempSync(join(tmpdir(), "overlord-profiles-")), "p.db");
const profile = (overrides: Record<string, unknown> = {}) => ({
  id: "careful",
  name: "Careful",
  coordinator: "planner",
  defaultEnvironment: "docker",
  allowedAgents: ["developer"],
  autonomy: { plan: "approve" },
  ...overrides,
});

test("saving a Profile creates versions and older ones stay readable", () => {
  const repo = onDatabase(path(), (db) => new SqliteProfileRepository(db));
  assert.equal(repo.saveProfile(profile()).version, 1);
  const second = repo.saveProfile(profile({ budget: { maxExecutions: 10 } }));
  assert.equal(second.version, 2);
  assert.equal(repo.getProfile("careful")?.version, 2);
  assert.equal(repo.getProfile("careful", 1)?.budget, undefined);
  assert.deepEqual(repo.getProfile("careful", 2)?.budget, { maxExecutions: 10 });
  assert.equal(repo.getProfile("nope"), undefined);
  repo.saveProfile(profile({ id: "bold", name: "Bold" }));
  assert.deepEqual(
    repo.listProfiles().map((p) => [p.id, p.version]),
    [
      ["bold", 1],
      ["careful", 2],
    ],
  );
  repo.close();
});

test("an invalid Profile is rejected and nothing is stored", () => {
  const repo = onDatabase(path(), (db) => new SqliteProfileRepository(db));
  assert.throws(
    () => repo.saveProfile(profile({ autonomy: { merge: "auto" } })),
    /merge cannot be auto/,
  );
  assert.equal(repo.listProfiles().length, 0);
  repo.close();
});

test("rules are versioned, need an existing Profile and survive a restart", () => {
  const file = path();
  let repo = onDatabase(file, (db) => new SqliteProfileRepository(db));
  const rule = {
    id: "linear-core",
    enabled: true,
    integrationId: "linear:main",
    match: { team: "core" },
    priority: 1,
    profileId: "careful",
  };
  assert.throws(() => repo.saveRule(rule), /missing Profile/);
  repo.saveProfile(profile());
  assert.equal(repo.saveRule(rule).version, 1);
  assert.equal(repo.saveRule({ ...rule, priority: 2 }).version, 2);
  assert.throws(() => repo.saveRule({ ...rule, id: " " }), /needs id/);
  repo.close();
  repo = onDatabase(file, (db) => new SqliteProfileRepository(db));
  assert.deepEqual(
    repo.listRules().map((r) => [r.id, r.version, r.priority]),
    [["linear-core", 2, 2]],
  );
  repo.close();
});
