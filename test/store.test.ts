import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../src/store.js";

test("deduplicates source and follow-up; enforces one active run per task", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-store-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "first", "linear", "session-1", "delivery-1");
    assert.equal(store.createTask("app", "first", "linear", "session-1", "delivery-1").id, task.id);
    assert.equal(store.getRuns(task.id).length, 1);
    const first = store.claimRun(new Map([["app", 1]]));
    assert.ok(first);
    const followup = store.addInstruction(task.id, "second", "delivery-2");
    assert.equal(store.addInstruction(task.id, "second", "delivery-2").id, followup.id);
    assert.equal(store.claimRun(new Map([["app", 1]])), null);
    store.finishRun(first.id, "completed", "done", null);
    assert.equal(store.claimRun(new Map([["app", 1]]))?.id, followup.id);
    store.cancelTask(task.id);
    assert.equal(store.getTask(task.id)?.status, "cancelled");
    assert.ok(store.getEvents(task.id).length >= 4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("marks interrupted run failed but keeps task available for follow-up", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-store-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "work", "api", null, "key");
    assert.equal(store.createTask("app", "work", "api", null, "key").id, task.id);
    store.claimRun(new Map([["app", 1]]));
    store.failInterruptedRuns();
    assert.equal(store.getTask(task.id)?.status, "failed");
    assert.equal(store.addInstruction(task.id, "retry", "retry-key").status, "queued");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancel does not overwrite completed task", () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-store-"));
  const store = new Store(join(dir, "state.db"));
  try {
    const task = store.createTask("app", "work", "api", null, "key");
    const run = store.claimRun(new Map([["app", 1]]));
    assert.ok(run);
    store.finishRun(run.id, "completed", "done", null);
    const eventsBefore = store.getEvents(task.id).length;
    store.cancelTask(task.id);
    assert.equal(store.getTask(task.id)?.status, "completed");
    assert.equal(store.getEvents(task.id).length, eventsBefore);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
