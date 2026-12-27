import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ApprovalEvent } from "@overlord/core/domain";
import { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";

const path = () => join(mkdtempSync(join(tmpdir(), "overlord-appr-")), "a.db");
const grant = (overrides: Partial<ApprovalEvent> = {}): ApprovalEvent => ({
  type: "approval.granted",
  workId: "w1",
  step: "plan",
  revision: 1,
  actor: "owner",
  at: "2026-12-22T10:00:00.000Z",
  ...overrides,
});

test("a decision is recorded once; a repeat or a contradiction returns the first", () => {
  const repo = onDatabase(path(), (db) => new SqliteApprovalRepository(db));
  const first = repo.record(grant());
  assert.equal(first.recorded, true);
  const again = repo.record(grant({ actor: "linear:user" }));
  assert.equal(again.recorded, false);
  assert.equal(again.event.actor, "owner");
  const contradiction = repo.record(grant({ type: "approval.rejected", note: "no" }));
  assert.equal(contradiction.recorded, false);
  assert.equal(contradiction.event.type, "approval.granted");
  repo.close();
});

test("a new revision, step or target is a new decision", () => {
  const repo = onDatabase(path(), (db) => new SqliteApprovalRepository(db));
  repo.record(grant());
  assert.equal(
    repo.record(grant({ revision: 2, type: "approval.rejected", note: "smaller" })).recorded,
    true,
  );
  assert.equal(repo.record(grant({ step: "requirements", revision: 1 })).recorded, true);
  assert.equal(repo.record(grant({ target: "t1" })).recorded, true);
  assert.equal(repo.find("w1", "plan", undefined, 1)?.type, "approval.granted");
  assert.equal(repo.find("w1", "plan", undefined, 2)?.note, "smaller");
  assert.equal(repo.find("w1", "plan", undefined, 3), undefined);
  assert.equal(repo.find("w2", "plan", undefined, 1), undefined);
  assert.equal(repo.list("w1").length, 4);
  repo.close();
});

test("decisions survive a restart and two connections agree on the first", () => {
  const file = path();
  const one = onDatabase(file, (db) => new SqliteApprovalRepository(db));
  const two = onDatabase(file, (db) => new SqliteApprovalRepository(db));
  one.record(grant());
  assert.equal(two.record(grant({ type: "approval.rejected" })).event.type, "approval.granted");
  one.close();
  two.close();
  const reopened = onDatabase(file, (db) => new SqliteApprovalRepository(db));
  assert.equal(reopened.find("w1", "plan", undefined, 1)?.type, "approval.granted");
  reopened.close();
});
