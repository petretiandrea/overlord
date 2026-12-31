import assert from "node:assert/strict";
import test from "node:test";
import { monitoringHttp, STUCK_AFTER_MS } from "../src/http/monitoring.js";
import { createOverlordServer } from "../src/http/server.js";
import { fixture } from "./fixtures/engine.js";

async function serve(f: Awaited<ReturnType<typeof fixture>>) {
  const server = createOverlordServer({ apiToken: "api" }, [
    monitoringHttp({
      stores: f.repository,
      scheduler: f.scheduler,
      reconciliation: () => ({ staleForMs: 2000, errors: 1 }),
      backends: () => [{ key: "docker", problems: 0 }],
      logins: async () => [{ runtime: "codex", ready: false }],
      tokens: ["api", "scrape"],
    }),
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  return {
    close: () => server.close(),
    get: (path: string, token?: string) =>
      fetch(url + path, token ? { headers: { Authorization: "Bearer " + token } } : {}),
  };
}

test("a scheduler whose every tick fails turns /health into a 503", async (t) => {
  let now = Date.now();
  const f = await fixture({}, () => ({ clock: () => now }));
  const http = await serve(f);
  t.after(async () => {
    await http.close();
    await f.close();
  });
  const health = async () => {
    const response = await http.get("/health");
    const body = (await response.json()) as { ok: boolean; engine: Record<string, number> };
    return { status: response.status, ...body };
  };

  // Before the engine starts, as while a cluster is being reconciled.
  assert.equal((await health()).status, 200);

  await f.scheduler.tick();
  assert.equal((await health()).engine.lastSuccessfulTickAgeSeconds, 0);

  t.mock.method(f.repository.works, "listWorks", () => {
    throw new Error("database is broken");
  });
  t.mock.method(console, "error", () => {});
  now += STUCK_AFTER_MS;
  await f.scheduler.tick();
  assert.equal((await health()).status, 200, "one failing minute is still within the threshold");

  now += 1000;
  await f.scheduler.tick();
  const stuck = await health();
  assert.equal(stuck.status, 503);
  assert.equal(stuck.ok, false);
  assert.equal(stuck.engine.lastSuccessfulTickAgeSeconds, (STUCK_AFTER_MS + 1000) / 1000);
  assert.equal((await http.get("/health/live")).status, 200);
  assert.match(
    await (await http.get("/metrics", "api")).text(),
    /^overlord_scheduler_tick_failures_total [1-9]/m,
  );
});

test("/metrics needs a token and reports what waits for the owner", async (t) => {
  const f = await fixture();
  const http = await serve(f);
  t.after(async () => {
    await http.close();
    await f.close();
  });

  assert.equal((await http.get("/metrics")).status, 401);
  assert.equal((await http.get("/metrics", "wrong")).status, 401);
  assert.equal((await http.get("/metrics", "api")).status, 200);
  const response = await http.get("/metrics", "scrape");
  assert.match(response.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/);
  const text = await response.text();
  for (const line of [
    'overlord_works{status="needs_attention"} 0',
    'overlord_outbox_actions{status="failed"} 0',
    'overlord_runtime_login_ready{runtime="codex"} 0',
    'overlord_backend_preflight_problems{backend="docker"} 0',
    "overlord_reconcile_errors 1",
    "overlord_reconcile_last_completed_age_seconds 2",
  ])
    assert.ok(text.split("\n").includes(line), line);
});
