import assert from "node:assert/strict";
import test from "node:test";
import { SqliteDatabase } from "@overlord/core/adapters/sqlite-database";
import { SqliteHistoryRetention } from "@overlord/core/adapters/sqlite-retention";
import type { EnvironmentBlueprint } from "@overlord/core/domain";
import { blueprintTag, cacheVolumeName, DockerExecutionBackend } from "@overlord/docker";
import { LinearStore } from "@overlord/linear";
import { createDataRetention } from "../src/data-retention.js";

const old = "2026-01-01T00:00:00.000Z";
const recent = "2026-06-01T00:00:00.000Z";
const cutoff = "2026-03-01T00:00:00.000Z";

function history() {
  const database = new SqliteDatabase(":memory:");
  const db = database.connection;
  const insert = (table: string, values: Record<string, string | number | null>) =>
    db
      .prepare(
        `INSERT INTO ${table}(${Object.keys(values).join(",")}) VALUES (${Object.keys(values)
          .map(() => "?")
          .join(",")})`,
      )
      .run(...Object.values(values));
  const work = (id: string, status: string, closedAt: string | null) => {
    insert("orchestration_works", {
      id,
      integration_id: "linear",
      provider: "linear",
      resource_type: "issue",
      resource_id: id,
      snapshot: JSON.stringify({ id, status, closedAt }),
    });
    for (const [n, result] of [
      [1, "succeeded"],
      [2, "succeeded"],
      [3, "failed"],
    ] as const) {
      insert("orchestration_executions", {
        id: `${id}-${n}`,
        work_id: id,
        status: result,
        available_at: 0,
        record: "{}",
      });
      insert("orchestration_execution_outputs", { execution_id: `${id}-${n}`, output: "text" });
    }
    insert("trace_spans", { id, work_id: id, execution_id: `${id}-1`, record: "{}" });
    insert("orchestration_environments", {
      id,
      work_id: id,
      record: JSON.stringify({ instance: { state: "terminated" } }),
    });
    insert("orchestration_allocations", {
      execution_id: `${id}-1`,
      work_id: id,
      environment_id: id,
      status: "released",
    });
    insert("orchestration_environment_audit", { work_id: id, action: "a", reason: "r", at: old });
  };
  const event = (id: string, workId: string | null, payloadRef: string, receivedAt: string) => {
    db.prepare("INSERT OR IGNORE INTO orchestration_payloads VALUES (?,?)").run(payloadRef, "body");
    insert("orchestration_inbox", {
      id,
      integration_id: "linear",
      provider: "linear",
      provider_event_id: id,
      work_id: workId,
      record: JSON.stringify({ event: { payloadRef, receivedAt } }),
    });
  };
  const column = (sql: string) => db.prepare(sql).pluck().all() as string[];
  return { database, insert, work, event, column };
}

test("only Works closed before the cut-off lose their history", () => {
  const { database, insert, work, event, column } = history();
  work("expired", "completed", old);
  work("closed", "canceled", recent);
  work("open", "waiting", null);
  event("e1", "expired", "gone", old);
  event("e2", "expired", "shared", old);
  event("e3", "open", "shared", old);
  event("e4", null, "unrouted-old", old);
  event("e5", null, "unrouted-new", recent);
  insert("orchestration_environment_audit", { work_id: "", action: "a", reason: "old", at: old });
  insert("orchestration_environment_audit", {
    work_id: "",
    action: "a",
    reason: "new",
    at: recent,
  });
  const retention = new SqliteHistoryRetention(database);

  assert.deepEqual(retention.pruneHistory(cutoff), {
    traces: 1,
    outputs: 2,
    auditRows: 2,
    environments: 1,
    payloads: 2,
  });
  assert.deepEqual(column("SELECT work_id FROM trace_spans ORDER BY 1"), ["closed", "open"]);
  assert.deepEqual(
    column("SELECT execution_id FROM orchestration_execution_outputs ORDER BY 1"),
    ["closed-1", "closed-2", "closed-3", "expired-2", "open-1", "open-2", "open-3"],
    "the last successful answer stays",
  );
  assert.deepEqual(column("SELECT reference FROM orchestration_payloads ORDER BY 1"), [
    "shared",
    "unrouted-new",
  ]);
  assert.equal(column("SELECT id FROM orchestration_executions").length, 9);
  assert.equal(column("SELECT id FROM orchestration_inbox").length, 5);
  assert.deepEqual(retention.pruneHistory(cutoff), {
    traces: 0,
    outputs: 0,
    auditRows: 0,
    environments: 0,
    payloads: 0,
  });
  database.close();
});

test("a processed webhook loses its payload and is still refused when replayed", () => {
  const store = new LinearStore(":memory:");
  store.receiveWebhook("done", "first");
  store.receiveWebhook("pending", "second");
  store.markWebhookDone("done");
  assert.equal(store.prunePayloads(new Date(Date.now() - 60_000).toISOString()), 0);
  assert.equal(store.prunePayloads(new Date(Date.now() + 60_000).toISOString()), 1);
  assert.equal(store.receiveWebhook("another-id", "first"), false);
  assert.deepEqual(store.pendingWebhooks(), [{ deliveryId: "pending", payload: "second" }]);
  store.close();
});

const blueprint = (step: string): EnvironmentBlueprint => ({
  base: "node:22",
  initialize: [step],
  setup: [],
  verify: [],
  timeoutMs: 1000,
  env: {},
  cache: true,
});

test("unused blueprint images are removed with their cache volumes, what is in use stays", async () => {
  const [used, unused, busy] = ["used", "unused", "busy"].map((step) =>
    blueprintTag(blueprint(step)),
  );
  const calls: string[] = [];
  const backend = new DockerExecutionBackend("owner", "/unused", async (args) => {
    if (args[1] === "ls")
      return { exitCode: 0, output: [used, unused, busy, "overlord-blueprint:<none>"].join("\n") };
    calls.push(args.join(" "));
    return args[2] === cacheVolumeName("owner", busy)
      ? { exitCode: 1, output: "volume is in use" }
      : { exitCode: 0, output: "" };
  });
  const removed = await backend.pruneImages([blueprint("used")], AbortSignal.timeout(1000));
  assert.deepEqual(removed, [unused]);
  assert.deepEqual(calls, [
    `volume rm ${cacheVolumeName("owner", unused)}`,
    `image rm ${unused}`,
    `volume rm ${cacheVolumeName("owner", busy)}`,
  ]);
});

test("data retention runs when enabled, at most once an hour", async () => {
  let enabled = false;
  let now = Date.parse(recent);
  const passes: string[] = [];
  const kept: number[] = [];
  const run = createDataRetention({
    settings: () => ({ enabled, afterMs: 86_400_000 }),
    history: {
      pruneHistory: (before) => {
        passes.push(before);
        return { traces: 0, outputs: 0, auditRows: 0, environments: 0, payloads: 0 };
      },
    },
    inboxes: [],
    works: { listWorks: () => [] },
    environments: () => [{ blueprint: blueprint("used") }, {}],
    catalog: {
      list: () => [
        {
          key: "docker",
          images: {
            prune: async (keep: readonly EnvironmentBlueprint[]) => {
              kept.push(keep.length);
              return [];
            },
          },
        } as never,
      ],
    },
    clock: () => now,
  });
  const signal = AbortSignal.timeout(1000);
  await run(signal);
  assert.equal(passes.length, 0);
  enabled = true;
  await run(signal);
  await run(signal);
  now += 3_600_000;
  await run(signal);
  assert.deepEqual(passes, ["2026-05-31T00:00:00.000Z", "2026-05-31T01:00:00.000Z"]);
  assert.deepEqual(kept, [1, 1]);
});
