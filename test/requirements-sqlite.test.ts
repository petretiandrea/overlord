import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RequirementError } from "@overlord/core/domain";
import { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";

const NOW = "2026-12-22T10:00:00.000Z";
const path = () => join(mkdtempSync(join(tmpdir(), "overlord-req-")), "r.db");
const counter = () => {
  let n = 0;
  return () => `r${++n}`;
};

test("requirements persist per Work in order and survive a restart", () => {
  const file = path();
  let repo = onDatabase(file, (db) => new SqliteRequirementRepository(db, counter()));
  repo.propose("w1", [{ text: "Login redirects to Google" }, { text: "Tests and lint pass" }], NOW);
  repo.propose("w2", [{ text: "Another Work's requirement" }], NOW);
  repo.update("w1", "r1", { status: "done", evidence: "ran it" }, "agent", NOW);
  repo.close();
  repo = onDatabase(file, (db) => new SqliteRequirementRepository(db, counter()));
  assert.deepEqual(
    repo.list("w1").map((r) => [r.id, r.status]),
    [
      ["r1", "done"],
      ["r2", "open"],
    ],
  );
  assert.equal(repo.list("w2").length, 1);
  assert.equal(repo.list("nope").length, 0);
  repo.close();
});

test("a rejected update changes nothing", () => {
  const repo = onDatabase(path(), (db) => new SqliteRequirementRepository(db, counter()));
  repo.propose("w1", [{ text: "Errors are shown to the user" }], NOW);
  assert.throws(
    () => repo.update("w1", "r1", { status: "done" }, "agent", NOW),
    (error) => error instanceof RequirementError && error.code === "evidence_required",
  );
  assert.equal(repo.list("w1")[0].status, "open");
  repo.close();
});

test("flagging a requirement marks the Tasks that serve it without changing the plan revision", () => {
  const plans = onDatabase(path(), (db) => new SqliteTaskRepository(db));
  plans.editPlan(
    "w1",
    0,
    [
      { op: "add_task", id: "a", title: "A", requirementIds: ["r1"] },
      { op: "add_task", id: "b", title: "B" },
    ],
    NOW,
  );
  const flagged = plans.flagForRequirement("w1", "r1", NOW);
  assert.equal(flagged.revision, 1);
  assert.deepEqual(
    plans.getPlan("w1").tasks.map((t) => t.flags),
    [["maybe_stale"], []],
  );
  plans.close();
});
