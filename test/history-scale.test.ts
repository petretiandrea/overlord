import assert from "node:assert/strict";
import test from "node:test";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { createOverlordServer } from "../src/http/server.js";
import { unifiedWorkHttp } from "../src/http/work.js";
import { fixture } from "./fixtures/engine.js";
import { seedClosedWorks } from "./fixtures/history.js";

const request = (key: string) => ({
  prompt: "Research " + key,
  agentId: "developer",
  workspaceId: "empty",
  environmentId: "docker",
  idempotencyKey: key,
});

test("a tick reads no more records when closed Works pile up", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const work = await f.service.create(request("open"));
  await f.scheduler.tick();
  await f.scheduler.drain();
  await f.scheduler.tick();
  await f.scheduler.drain();
  const reads = async () => {
    const parse = t.mock.method(JSON, "parse");
    await f.scheduler.tick();
    const count = parse.mock.callCount();
    parse.mock.restore();
    return count;
  };
  const before = await reads();
  seedClosedWorks(f.repository, f.repository.works.getWork(work.id)!, 50);
  assert.equal(await reads(), before);
  assert.equal(f.runtime.calls.length, 1);
});

test("list endpoints return one page, newest first, with the cursor of the next", async (t) => {
  const f = await fixture();
  const server = createOverlordServer({ apiToken: "t" }, [
    { protectedRouter: unifiedWorkHttp(f.service, f.resources, f.planView), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.server.close();
    await f.close();
  });
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const get = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      headers: { Authorization: "Bearer t" },
    });
    return {
      status: response.status,
      next: response.headers.get("x-next-cursor"),
      body: (await response.json()) as never,
    };
  };
  const ids: string[] = [];
  for (const key of ["a", "b", "c"]) ids.push((await f.service.create(request(key))).id);
  f.scheduler.closeWork(ids[0]);
  const listed = (body: { id: string }[]) => body.map((row) => row.id);

  const first = await get("/work?limit=2");
  assert.deepEqual(listed(first.body), [ids[2], ids[1]]);
  assert.ok(first.next);
  const last = await get(`/work?limit=2&cursor=${first.next}`);
  assert.deepEqual(listed(last.body), [ids[0]]);
  assert.equal(last.next, null);
  assert.deepEqual(listed((await get("/work?state=closed")).body), [ids[0]]);
  assert.deepEqual(listed((await get("/work?state=open")).body), [ids[2], ids[1]]);
  for (const query of ["limit=0", "limit=501", "cursor=x", "state=any"])
    assert.equal((await get("/work?" + query)).status, 422, query);

  // The totals of /usage cover every Work, not only the page.
  seedClosedWorks(f.repository, f.repository.works.getWork(ids[1])!, 2);
  const usage = await get("/usage?limit=1");
  const report = usage.body as { total: { executions: number }; works: unknown[] };
  assert.equal(report.total.executions, 6);
  assert.equal(report.works.length, 1);
  assert.ok(usage.next);
});

test("no query of the engine's timers walks a whole history table", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  await f.service.create(request("open"));
  const db = f.repository.database.connection;
  const prepare = db.prepare.bind(db);
  const statements = new Set<string>();
  const spy = t.mock.method(db, "prepare", (sql: string) => {
    statements.add(sql);
    return prepare(sql);
  });
  await f.scheduler.tick();
  await f.scheduler.drain();
  await f.scheduler.tick();
  f.repository.environments.listUnsettledEnvironments();
  f.repository.executions.countExecutionsByStatus("queued");
  f.repository.inbox.countUnroutableEvents();
  new SqliteTaskRepository(f.repository.database).worksWithRunningTasks();
  spy.mock.restore();

  const scans = [...statements].flatMap((sql) => {
    if (!/^\s*SELECT/.test(sql)) return [];
    const parameters = Array<number>(sql.split("?").length - 1).fill(1);
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as { detail: string }[];
    // A scan of a partial index only visits the rows the index holds: the live ones.
    return plan
      .map((step) => step.detail)
      .filter((detail) => detail.startsWith("SCAN "))
      .filter((detail) => !/_(unclosed|live)$/.test(detail))
      .map((detail) => `${detail} <- ${sql}`);
  });
  assert.deepEqual(scans, []);
});
