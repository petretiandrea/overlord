import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PlanError } from "@overlord/core/domain";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";

const NOW = "2026-12-22T10:00:00.000Z";

function database() {
  const dir = mkdtempSync(join(tmpdir(), "overlord-tasks-"));
  return {
    path: join(dir, "tasks.db"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("a Work without a plan has an empty plan at revision 0", () => {
  const db = database();
  const repo = onDatabase(db.path, (db) => new SqliteTaskRepository(db));
  assert.deepEqual(repo.getPlan("w1"), { workId: "w1", revision: 0, tasks: [] });
  repo.close();
  db.cleanup();
});

test("plan edits persist, keep task order and survive a restart", () => {
  const db = database();
  let repo = onDatabase(db.path, (db) => new SqliteTaskRepository(db));
  repo.editPlan(
    "w1",
    0,
    [
      { op: "add_task", id: "a", title: "Schema" },
      { op: "add_task", id: "b", title: "API", dependsOn: ["a"] },
    ],
    NOW,
  );
  repo.moveTask("w1", "a", "running", NOW);
  repo.close();
  repo = onDatabase(db.path, (db) => new SqliteTaskRepository(db));
  const plan = repo.getPlan("w1");
  assert.equal(plan.revision, 1);
  assert.deepEqual(
    plan.tasks.map((t) => [t.id, t.status]),
    [
      ["a", "running"],
      ["b", "pending"],
    ],
  );
  assert.equal(repo.getPlan("other").tasks.length, 0);
  repo.close();
  db.cleanup();
});

test("progress does not change the revision, so an agent's edit is not made stale by it", () => {
  const db = database();
  const repo = onDatabase(db.path, (db) => new SqliteTaskRepository(db));
  repo.editPlan("w1", 0, [{ op: "add_task", id: "a", title: "A" }], NOW);
  repo.moveTask("w1", "a", "running", NOW);
  const next = repo.editPlan("w1", 1, [{ op: "add_task", id: "b", title: "B" }], NOW);
  assert.equal(next.revision, 2);
  assert.equal(next.tasks.find((t) => t.id === "a")?.status, "running");
  repo.close();
  db.cleanup();
});

test("two connections cannot overwrite each other: the second writer gets stale_revision", () => {
  const db = database();
  const one = onDatabase(db.path, (db) => new SqliteTaskRepository(db));
  const two = onDatabase(db.path, (db) => new SqliteTaskRepository(db));
  one.editPlan("w1", 0, [{ op: "add_task", id: "a", title: "A" }], NOW);
  assert.throws(
    () => two.editPlan("w1", 0, [{ op: "add_task", id: "b", title: "B" }], NOW),
    (error) =>
      error instanceof PlanError &&
      error.code === "stale_revision" &&
      error.plan?.tasks.length === 1,
  );
  const retried = two.editPlan("w1", 1, [{ op: "add_task", id: "b", title: "B" }], NOW);
  assert.deepEqual(
    retried.tasks.map((t) => t.id),
    ["a", "b"],
  );
  one.close();
  two.close();
  db.cleanup();
});

test("a rejected batch writes nothing", () => {
  const db = database();
  const repo = onDatabase(db.path, (db) => new SqliteTaskRepository(db));
  repo.editPlan("w1", 0, [{ op: "add_task", id: "a", title: "A" }], NOW);
  assert.throws(() =>
    repo.editPlan(
      "w1",
      1,
      [
        { op: "add_task", id: "b", title: "B" },
        { op: "set_depends_on", id: "a", dependsOn: ["b"] },
        { op: "set_depends_on", id: "b", dependsOn: ["a"] },
      ],
      NOW,
    ),
  );
  assert.equal(repo.getPlan("w1").revision, 1);
  assert.equal(repo.getPlan("w1").tasks.length, 1);
  repo.close();
  db.cleanup();
});
