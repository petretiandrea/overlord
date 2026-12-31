import assert from "node:assert/strict";
import test from "node:test";
import { createOverlordServer } from "../src/http/server.js";
import { unifiedWorkHttp } from "../src/http/work.js";
import { fixture } from "./fixtures/engine.js";

test("work events stream pushes changes and diff is refused when nothing is running", async () => {
  const f = await fixture();
  const server = createOverlordServer({ apiToken: "t" }, [
    { protectedRouter: unifiedWorkHttp(f.service, f.resources, f.planView), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer t" };
  const abort = new AbortController();
  try {
    const work = await f.service.create({
      prompt: "Stream me",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "live-1",
    });
    assert.equal((await fetch(base + "/work/nope/events", { headers })).status, 404);
    const diff = await fetch(base + `/work/${work.id}/diff`, { headers });
    assert.equal(diff.status, 409);

    const response = await fetch(base + `/work/${work.id}/events`, {
      headers,
      signal: abort.signal,
    });
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const next = async () => {
      let text = "";
      while (!text.includes("\n\n")) {
        const chunk = await reader.read();
        assert.ok(!chunk.done);
        text += decoder.decode(chunk.value);
      }
      return JSON.parse(text.replace(/^data: /, "").trim());
    };
    const first = await next();
    assert.equal(first.work.id, work.id);
    assert.equal(first.executions.length, 0);

    await f.scheduler.tick();
    await f.scheduler.drain();
    let latest = await next();
    while (latest.work.status !== "waiting") latest = await next();
    assert.equal(latest.executions.at(-1).status, "succeeded");
  } finally {
    abort.abort();
    await server.close();
    await f.close();
  }
});
