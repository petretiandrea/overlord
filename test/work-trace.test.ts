import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ScheduledExecution, TraceSpan } from "@overlord/core/domain";
import { Tracer, createFailureLogger } from "@overlord/core/application";
import { openStores } from "./fixtures/sqlite.js";
import { buildTrace, duration, taskDurations } from "../ui/src/trace.js";

const at = (ms: number) => new Date(ms).toISOString();
const execution = (values: Partial<ScheduledExecution>) =>
  ({
    id: "e1",
    inputWatermark: 1,
    attempt: 1,
    status: "succeeded",
    createdAt: at(0),
    finishedAt: null,
    error: null,
    ...values,
  }) as ScheduledExecution;
const span = (values: Partial<TraceSpan>): TraceSpan => ({
  id: randomUUID(),
  workId: "w",
  executionId: "e1",
  parentId: null,
  kind: "phase",
  name: "Agent",
  status: "ok",
  startedAt: 0,
  endedAt: 1000,
  ...values,
});

test("spans survive the database, and a span saved again replaces itself in place", () => {
  const stores = openStores(":memory:");
  try {
    const tracer = new Tracer(stores.traces, () => 5000, randomUUID, createFailureLogger([]));
    const ids = { workId: "w", executionId: "e1", kind: "phase" as const };
    const first = tracer.start({ ...ids, name: "Environment", startedAt: 1000 });
    tracer.start({ ...ids, name: "Agent" });
    tracer.end(first);
    assert.deepEqual(
      stores.traces.listSpans("w").map((s) => [s.name, s.status, s.endedAt]),
      [
        ["Environment", "ok", 5000],
        ["Agent", "running", null],
      ],
    );
    tracer.endOpen("e1", "failed");
    assert.deepEqual(
      stores.traces.listSpans("w").map((s) => s.status),
      ["ok", "failed"],
    );
    tracer.discard("e1");
    assert.deepEqual(stores.traces.listSpans("w"), []);
  } finally {
    stores.close();
  }
});

test("a trace that cannot be written is logged and never fails the caller", () => {
  const logged: string[] = [];
  const broken = () => {
    throw new Error("disk full");
  };
  const tracer = new Tracer(
    { saveSpan: broken, listExecutionSpans: broken } as never,
    Date.now,
    randomUUID,
    createFailureLogger([], (line) => logged.push(line)),
  );
  tracer.end(tracer.start({ workId: "w", executionId: "e1", kind: "phase", name: "Agent" }));
  tracer.endOpen("e1", "failed");
  assert.equal(logged.length, 3);
});

test("executions that overlap share a time axis and a long pause starts another", () => {
  const clusters = buildTrace(
    [
      execution({ id: "a", taskId: "t1" }),
      execution({ id: "b", taskId: "t2", attempt: 2, status: "failed", error: "boom" }),
      execution({ id: "c", inputWatermark: 2 }),
    ],
    [
      span({ executionId: "a", startedAt: 0, endedAt: 10_000 }),
      span({ executionId: "b", startedAt: 5_000, endedAt: 8_000, status: "failed" }),
      span({ executionId: "c", startedAt: 4_000_000, endedAt: null, status: "running" }),
    ],
    new Map([["t1", "Write the API"]]),
    4_002_000,
  );
  assert.deepEqual(
    clusters.map((cluster) => cluster.groups.map((group) => group.title)),
    [["Write the API", "t2 · attempt 2"], ["Turn 2"]],
  );
  assert.equal(clusters[0].end, 10_000);
  assert.equal(clusters[0].groups[1].rows[0].error, "boom");
  assert.equal(clusters[1].groups[0].rows[0].ms, 2000, "a running step grows with the clock");
});

test("an execution from before steps were recorded shows its durations without positions", () => {
  const [cluster] = buildTrace(
    [execution({ timings: { environmentMs: 4000, agentMs: 61_000 } })],
    [],
    new Map(),
    0,
  );
  assert.deepEqual(
    cluster.groups[0].rows.map((row) => [row.name, row.start, row.ms]),
    [
      ["Environment", null, 4000],
      ["Agent", null, 61_000],
    ],
  );
  assert.deepEqual(buildTrace([execution({})], [], new Map(), 0), []);
});

test("durations read at every scale, and a Task adds up its attempts", () => {
  assert.deepEqual([0, 400, 59_600, 250_000, 7_260_000].map(duration), [
    "0s",
    "<1s",
    "1m 0s",
    "4m 10s",
    "2h 1m",
  ]);
  const done = execution({ taskId: "t", finishedAt: at(30_000) });
  assert.equal(taskDurations([done, done, execution({ taskId: "u" })]).get("t"), "1m 0s");
});

test("agent time that no step covers is shown apart, counting parallel calls once", () => {
  const [cluster] = buildTrace(
    [execution({})],
    [
      span({ id: "agent", startedAt: 0, endedAt: 60_000 }),
      span({ parentId: "agent", name: "Read", startedAt: 10_000, endedAt: 30_000 }),
      span({ parentId: "agent", name: "Grep", startedAt: 20_000, endedAt: 40_000 }),
    ],
    new Map(),
    60_000,
  );
  const other = cluster.groups[0].rows[0].children.at(-1)!;
  assert.deepEqual([other.name, other.ms], ["Model and other time", 30_000]);
});
