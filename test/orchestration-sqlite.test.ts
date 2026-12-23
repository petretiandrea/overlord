import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { IngestEvent } from "@overlord/core/application";
import { SqliteIngestionRepository } from "@overlord/core/adapters/sqlite-ingestion";
import { config, event } from "./fixtures/orchestration.js";

test("concurrent worker connections produce one Work and exactly one input per delivery", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-ingest-concurrent-"));
  const path = join(directory, "state.db");
  new SqliteIngestionRepository(path).close();
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    const { randomUUID } = require("node:crypto");
    (async () => {
      const { IngestEvent } = await import("@overlord/core/application");
      const { SqliteIngestionRepository } = await import("@overlord/core/adapters/sqlite-ingestion");
      const repository = new SqliteIngestionRepository(workerData.path);
      try {
        const ingest = new IngestEvent(repository, workerData.config, randomUUID);
        const duplicate = ingest.execute({ ...workerData.event, id: randomUUID() }).duplicate;
        ingest.execute({ ...workerData.event, id: randomUUID(), providerEventId: "next-" + workerData.index });
        parentPort.postMessage({ duplicate });
      } finally { repository.close(); }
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
    const repository = new SqliteIngestionRepository(path);
    try {
      assert.equal(repository.listWorks().length, 1);
      const inputs = repository.listInputs(repository.listWorks()[0].id);
      assert.deepEqual(
        inputs.map((input) => input.sequence),
        [1, 2, 3, 4, 5],
      );
      assert.equal(repository.listEvents().length, 5);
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
  const first = new SqliteIngestionRepository(path);
  const second = new SqliteIngestionRepository(path);
  try {
    const one = new IngestEvent(first, config(), randomUUID);
    const two = new IngestEvent(second, config(), randomUUID);
    const result = one.execute(event());
    assert.equal(two.execute(event({ id: "other-internal-id" })).duplicate, true);
    const next = two.execute(event({ id: "next", providerEventId: "next" }));
    assert.equal(result.record.workId, next.record.workId);
    assert.deepEqual(
      first.listInputs(result.record.workId!).map((item) => item.sequence),
      [1, 2],
    );
    assert.equal(first.listWorks().length, 1);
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
  const reopened = new SqliteIngestionRepository(path);
  try {
    assert.equal(reopened.listWorks().length, 2);
    const work = reopened.listWorks()[0];
    assert.equal(reopened.getSession(work.id)?.runtime, "runtime-x");
    assert.equal(reopened.listInputs(work.id).length, 2);
    assert.equal(reopened.listEvents().length, 3);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite rolls back failed ingestion including work, session and event", () => {
  const repository = new SqliteIngestionRepository(":memory:");
  try {
    const append = repository.appendInput.bind(repository);
    repository.appendInput = () => {
      throw new Error("disk failure");
    };
    const ingest = new IngestEvent(repository, config(), randomUUID);
    assert.throws(() => ingest.execute(event()), /disk failure/);
    assert.deepEqual(repository.listWorks(), []);
    assert.deepEqual(repository.listEvents(), []);
    repository.appendInput = append;
    assert.equal(ingest.execute(event()).duplicate, false);
    assert.equal(repository.listInputs(repository.listWorks()[0].id).length, 1);
  } finally {
    repository.close();
  }
});

test("delivery identity includes integration and provider; resource identity never uses display", () => {
  const repository = new SqliteIngestionRepository(":memory:");
  const settings = config();
  settings.integrations.push({ ...settings.integrations[0], id: "second" });
  settings.intakeRules.push({ ...settings.intakeRules[0], id: "second", integrationId: "second" });
  const ingest = new IngestEvent(repository, settings, randomUUID);
  try {
    const first = ingest.execute(event());
    const second = ingest.execute(event({ id: "second", integrationId: "second" }));
    assert.notEqual(first.record.workId, second.record.workId);
    assert.equal(repository.listWorks().length, 2);
  } finally {
    repository.close();
  }
});
