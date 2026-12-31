import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { api, onUnauthorized, stream } from "../ui/src/api.js";
import { createPoller, type PollState } from "../ui/src/poll.js";
import { readSystemHealth, systemStatus } from "../ui/src/status.js";

/** Reads that the test settles one at a time, and every state the poller reports. */
function harness(options: Partial<Parameters<typeof createPoller<string>>[2]> = {}) {
  const reads: PromiseWithResolvers<string>[] = [];
  const states: PollState<string>[] = [];
  const poller = createPoller<string>(
    () => {
      reads.push(Promise.withResolvers<string>());
      return reads.at(-1)!.promise;
    },
    (state) => states.push(state),
    { intervalMs: 5, ...options },
  );
  return { reads, states, poller, last: () => states.at(-1)! };
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await sleep(5);
  assert.ok(condition(), "condition not reached");
}

test("a failed read keeps the last value as stale, and the next success clears the error", async () => {
  const { reads, poller, last } = harness();
  reads[0].resolve("first");
  await until(() => reads.length === 2);
  reads[1].reject(new Error("boom"));
  await until(() => reads.length === 3);
  assert.equal(last().data, "first");
  assert.equal(last().error, "boom");
  reads[2].resolve("second");
  await until(() => last().data === "second");
  assert.equal(last().error, "");
  poller.stop();
});

test("an older read never overwrites a newer one, and nothing is reported after stop", async () => {
  const { reads, states, poller, last } = harness({ intervalMs: 10_000 });
  void poller.refresh();
  reads[1].resolve("new");
  reads[0].resolve("old");
  await sleep(5);
  assert.deepEqual(
    states.map((state) => state.data),
    ["new"],
  );
  void poller.refresh();
  poller.stop();
  reads[2].resolve("late");
  await sleep(5);
  assert.equal(last().data, "new");
});

test("a read that never answers counts as failed and is retried", async () => {
  const { reads, poller, last } = harness({ timeoutMs: 10 });
  await until(() => reads.length === 2);
  assert.equal(last().error, "The server did not answer");
  poller.stop();
});

test("polling starts only when the live feed ends", async () => {
  const feed = Promise.withResolvers<void>();
  let push: (value: string) => void = () => {};
  const { reads, poller, last } = harness({
    subscribe: (next) => {
      push = next;
      return feed.promise;
    },
  });
  push("live");
  await sleep(15);
  assert.equal(reads.length, 0);
  assert.equal(last().data, "live");
  feed.reject(new Error("dropped"));
  await until(() => reads.length === 1);
  reads[0].resolve("polled");
  await until(() => last().data === "polled");
  poller.stop();
});

test("a 401 from a request or a stream asks for a new sign-in; other failures do not", async (t) => {
  let status = 500;
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status }));
  Object.assign(globalThis, { sessionStorage: { getItem: () => null } });
  t.after(() => Reflect.deleteProperty(globalThis, "sessionStorage"));
  let asked = 0;
  const unsubscribe = onUnauthorized(() => asked++);
  await assert.rejects(api("/work"));
  assert.equal(asked, 0);
  status = 401;
  await assert.rejects(api("/work"));
  await assert.rejects(stream("/work/a/events", () => {}, new AbortController().signal));
  assert.equal(asked, 2);
  unsubscribe();
  await assert.rejects(api("/work"));
  assert.equal(asked, 2);
});

test("the status dot is green only after a successful check of a healthy, running engine", async (t) => {
  let healthStatus = 200;
  t.mock.method(globalThis, "fetch", async (path: string) =>
    path === "/health"
      ? new Response("{}", { status: healthStatus })
      : Response.json({ enabled: true, draining: false }),
  );
  Object.assign(globalThis, { sessionStorage: { getItem: () => null } });
  t.after(() => Reflect.deleteProperty(globalThis, "sessionStorage"));
  const state = (data: Awaited<ReturnType<typeof readSystemHealth>>, error = "") =>
    systemStatus({ data, error, updatedAt: 0 });
  const healthy = await readSystemHealth();
  assert.equal(state(healthy).tone, "ok");
  assert.equal(state(healthy, "boom").tone, "down");
  assert.equal(state({ ...healthy, enabled: false }).tone, "warn");
  assert.equal(state({ ...healthy, draining: true }).tone, "warn");
  assert.equal(systemStatus({ data: undefined, error: "", updatedAt: 0 }).tone, "unknown");
  healthStatus = 503;
  assert.equal(state(await readSystemHealth()).label, "System unhealthy");
});
