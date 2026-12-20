import assert from "node:assert/strict";
import test from "node:test";
import { routingHttp } from "../src/routing-http.js";
import { createOverlordServer } from "../src/server.js";
import { fixture } from "./fixtures/engine.js";

test("saving a Docker environment rejects legacy configuration and a missing blueprint", async () => {
  const f = await fixture();
  const server = createOverlordServer(f.store, { apiToken: "t" }, [
    {
      protectedRouter: routingHttp(f.configuration, f.repository, undefined, f.backends),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const put = async (definition: unknown) => {
    const revision = (await f.configuration.load()).revision;
    const response = await fetch(`http://127.0.0.1:${address.port}/definitions/environments/dev`, {
      method: "PUT",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: revision, definition }),
    });
    return { status: response.status, body: (await response.json()) as { error?: string } };
  };
  const blueprint = {
    base: "node:24",
    initialize: [],
    setup: [],
    verify: [],
    timeoutMs: 600000,
    env: {},
    cache: false,
  };
  const base = { id: "dev", version: 1, backend: "docker", capabilities: ["exec"] };
  try {
    const legacy = await put({
      ...base,
      configuration: { image: "node:24", user: "1000:1000" },
      blueprint,
    });
    assert.equal(legacy.status, 422);
    assert.match(legacy.body.error ?? "", /image/);
    const missing = await put({ ...base, configuration: { user: "1000:1000" } });
    assert.match(missing.body.error ?? "", /blueprint/);
    const ok = await put({ ...base, configuration: { user: "1000:1000" }, blueprint });
    assert.equal(ok.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.server.close(() => resolve()));
    await server.close();
    await f.close();
  }
});
