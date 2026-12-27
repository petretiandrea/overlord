import { builtinRuntimes } from "../src/runtimes.js";
import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RegistryError } from "@overlord/core/domain";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";

const path = () => join(mkdtempSync(join(tmpdir(), "overlord-registry-")), "r.db");
const skill = (body = "Check the list") => ({
  kind: "skill",
  id: "checklist",
  name: "Checklist",
  description: "d",
  body,
});
const tool = { kind: "tool", id: "github", name: "GitHub", toolKind: "overlord" };
const agent = (overrides: Record<string, unknown> = {}) => ({
  kind: "agent",
  id: "reviewer",
  name: "Reviewer",
  role: "review",
  runtime: "claude",
  instructions: "Review it.",
  capabilities: ["code-review"],
  skills: [{ id: "checklist" }],
  tools: [{ id: "github" }],
  ...overrides,
});
const fails = (code: string, run: () => unknown) =>
  assert.throws(run, (error) => error instanceof RegistryError && error.code === code);

test("each create is the next draft version; versions are immutable and survive a restart", () => {
  const file = path();
  let repo = onDatabase(file, (db) => new SqliteRegistryRepository(db, builtinRuntimes));
  assert.equal(repo.create(skill()).version, 1);
  assert.equal(repo.create(skill("Changed")).version, 2);
  repo.setState("skill", "checklist", 1, "active");
  repo.close();
  repo = onDatabase(file, (db) => new SqliteRegistryRepository(db, builtinRuntimes));
  assert.equal(repo.get("skill", "checklist", 1)?.state, "active");
  assert.equal(repo.get("skill", "checklist")?.version, 2);
  assert.equal((repo.get("skill", "checklist", 1) as { body: string }).body, "Check the list");
  assert.equal(repo.list("skill", "active").length, 1);
  assert.equal(repo.get("skill", "nope"), undefined);
  repo.close();
});

test("an agent can be activated only when its references resolve", () => {
  const repo = onDatabase(path(), (db) => new SqliteRegistryRepository(db, builtinRuntimes));
  repo.create(agent());
  fails("unknown_reference", () => repo.setState("agent", "reviewer", 1, "active"));
  repo.create(skill());
  repo.create(tool);
  // A draft is not a candidate for "latest": still unresolved until it is activated.
  fails("unknown_reference", () => repo.setState("agent", "reviewer", 1, "active"));
  repo.setState("skill", "checklist", 1, "active");
  repo.setState("tool", "github", 1, "active");
  assert.equal(repo.setState("agent", "reviewer", 1, "active").state, "active");
  const resolved = repo.resolveAgent("reviewer");
  assert.deepEqual([resolved.skills[0].version, resolved.tools[0].version], [1, 1]);
  repo.close();
});

test("state transitions are one-way and retiring keeps the version readable", () => {
  const repo = onDatabase(path(), (db) => new SqliteRegistryRepository(db, builtinRuntimes));
  repo.create(skill());
  repo.setState("skill", "checklist", 1, "active");
  repo.setState("skill", "checklist", 1, "retired");
  fails("invalid_transition", () => repo.setState("skill", "checklist", 1, "active"));
  fails("invalid", () => repo.setState("skill", "checklist", 9, "active"));
  assert.equal(repo.get("skill", "checklist", 1)?.state, "retired");
  repo.close();
});

test("agents are found among active versions and invalid input stores nothing", () => {
  const repo = onDatabase(path(), (db) => new SqliteRegistryRepository(db, builtinRuntimes));
  repo.create(skill());
  repo.create(tool);
  repo.setState("skill", "checklist", 1, "active");
  repo.setState("tool", "github", 1, "active");
  repo.create(agent());
  repo.create(
    agent({
      id: "builder",
      role: "build",
      runtime: "codex",
      capabilities: ["edit"],
      skills: [],
      tools: [],
    }),
  );
  repo.setState("agent", "reviewer", 1, "active");
  repo.setState("agent", "builder", 1, "active");
  assert.deepEqual(
    repo.find({ role: "build" }).map((a) => a.id),
    ["builder"],
  );
  assert.deepEqual(
    repo.find({}).map((a) => a.id),
    ["builder", "reviewer"],
  );
  fails("invalid", () => repo.create({ kind: "agent", id: "x" }));
  assert.equal(repo.list("agent").length, 2);
  repo.close();
});
