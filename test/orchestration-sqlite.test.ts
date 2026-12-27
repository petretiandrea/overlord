import { openStores } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { IngestEvent } from "@overlord/core/application";
import { config, event } from "./fixtures/orchestration.js";

test("concurrent worker connections produce one Work and exactly one input per delivery", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-ingest-concurrent-"));
  const path = join(directory, "state.db");
  openStores(path).close();
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    const { randomUUID } = require("node:crypto");
    (async () => {
      const { IngestEvent } = await import("@overlord/core/application");
      const { SqliteDatabase } = await import("@overlord/core/adapters/sqlite-database");
      const { sqliteStores } = await import("@overlord/core/adapters/sqlite-stores");
      const database = new SqliteDatabase(workerData.path);
      const repository = sqliteStores(database);
      try {
        const ingest = new IngestEvent(repository, workerData.config, randomUUID);
        const duplicate = ingest.execute({ ...workerData.event, id: randomUUID() }).duplicate;
        ingest.execute({ ...workerData.event, id: randomUUID(), providerEventId: "next-" + workerData.index });
        parentPort.postMessage({ duplicate });
      } finally { database.close(); }
    })().catch((error) => { throw error; });
  `;
  try {
    const jobs = Array.from(
      { length: 4 },
      (_, index) =>
        new Promise<{ duplicate: boolean }>((resolve, reject) => {
          const worker = new Worker(source, {
            eval: true,
            workerData: { index, path, config: config(), event: event() },
          });
          let result: { duplicate: boolean } | undefined;
          worker.on("message", (value: { duplicate: boolean }) => {
            result = value;
          });
          worker.once("error", reject);
          worker.once("exit", (code) =>
            code === 0 && result ? resolve(result) : reject(new Error(`Worker exited ${code}`)),
          );
        }),
    );
    const results = await Promise.allSettled(jobs);
    const successful = results.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    assert.equal(successful.filter((result) => !result.duplicate).length, 1);
    const repository = openStores(path);
    try {
      assert.equal(repository.works.listWorks().length, 1);
      const inputs = repository.works.listInputs(repository.works.listWorks()[0].id);
      assert.deepEqual(
        inputs.map((input) => input.sequence),
        [1, 2, 3, 4, 5],
      );
      assert.equal(repository.inbox.listEvents().length, 5);
    } finally {
      repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite atomically deduplicates deliveries across connections and persists work/input/session after restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-ingest-"));
  const path = join(directory, "state.db");
  const first = openStores(path);
  const second = openStores(path);
  try {
    const one = new IngestEvent(first, config(), randomUUID);
    const two = new IngestEvent(second, config(), randomUUID);
    const result = one.execute(event());
    assert.equal(two.execute(event({ id: "other-internal-id" })).duplicate, true);
    const next = two.execute(event({ id: "next", providerEventId: "next" }));
    assert.equal(result.record.workId, next.record.workId);
    assert.deepEqual(
      first.works.listInputs(result.record.workId!).map((item) => item.sequence),
      [1, 2],
    );
    assert.equal(first.works.listWorks().length, 1);
    const independent = two.execute(
      event({
        id: "third",
        providerEventId: "third",
        resource: { provider: "linear", type: "issue", id: "another-issue" },
      }),
    );
    assert.notEqual(result.record.workId, independent.record.workId);
  } finally {
    first.close();
    second.close();
  }
  const reopened = openStores(path);
  try {
    assert.equal(reopened.works.listWorks().length, 2);
    const work = reopened.works.listWorks()[0];
    assert.equal(reopened.sessions.getSession(work.id)?.runtime, "runtime-x");
    assert.equal(reopened.works.listInputs(work.id).length, 2);
    assert.equal(reopened.inbox.listEvents().length, 3);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite rolls back failed ingestion including work, session and event", () => {
  const repository = openStores(":memory:");
  try {
    const append = repository.works.appendInput.bind(repository.works);
    repository.works.appendInput = () => {
      throw new Error("disk failure");
    };
    const ingest = new IngestEvent(repository, config(), randomUUID);
    assert.throws(() => ingest.execute(event()), /disk failure/);
    assert.deepEqual(repository.works.listWorks(), []);
    assert.deepEqual(repository.inbox.listEvents(), []);
    repository.works.appendInput = append;
    assert.equal(ingest.execute(event()).duplicate, false);
    assert.equal(repository.works.listInputs(repository.works.listWorks()[0].id).length, 1);
  } finally {
    repository.close();
  }
});

test("delivery identity includes integration and provider; resource identity never uses display", () => {
  const repository = openStores(":memory:");
  const settings = config();
  settings.integrations.push({ ...settings.integrations[0], id: "second" });
  settings.intakeRules.push({ ...settings.intakeRules[0], id: "second", integrationId: "second" });
  const ingest = new IngestEvent(repository, settings, randomUUID);
  try {
    const first = ingest.execute(event());
    const second = ingest.execute(event({ id: "second", integrationId: "second" }));
    assert.notEqual(first.record.workId, second.record.workId);
    assert.equal(repository.works.listWorks().length, 2);
  } finally {
    repository.close();
  }
});
