import { builtinRuntimes } from "../src/runtimes.js";
import assert from "node:assert/strict";
import test from "node:test";
import { BackendCatalog } from "../src/backend-catalog.js";
import { routingHttp } from "../src/routing-http.js";
import { createOverlordServer } from "../src/server.js";
import { spawnCheck, type SpawnCheckDeps } from "../src/spawn-check.js";
import { UnifiedWorkService } from "../src/unified-work.js";
import { fixture } from "./fixtures/engine.js";

const blueprint = {
  base: "node:24",
  initialize: [],
  setup: [],
  verify: [],
  timeoutMs: 600000,
  env: {},
  cache: false,
};
const caps = { exec: true, persistentVolume: true, cancellation: true };
// A backend whose key is not "docker" and that still needs a blueprint; and the reverse.
const catalog = () =>
  new BackendCatalog([
    {
      key: "pods",
      capabilities: { ...caps, blueprint: "required" },
      workspaceProvider: "pod-files",
      images: {
        check: async () => ({ state: "missing", missing: [] }),
        prepare: async () => {},
      },
    },
    {
      key: "docker",
      capabilities: { ...caps, blueprint: "unsupported" },
      workspaceProvider: "directory",
    },
  ]);

test("GET /backends lists key, capabilities and workspace provider of every backend", async () => {
  const f = await fixture();
  const server = createOverlordServer(f.store, { apiToken: "t" }, [
    {
      protectedRouter: routingHttp(f.configuration, f.repository, undefined, catalog()),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const put = async (definition: unknown) => {
    const revision = (await f.configuration.load()).revision;
    const response = await fetch(`${base}/definitions/environments/dev`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ expectedRevision: revision, definition }),
    });
    return { status: response.status, body: (await response.json()) as { error?: string } };
  };
  try {
    const listed = await fetch(`${base}/backends`, { headers });
    assert.deepEqual(await listed.json(), [
      {
        key: "pods",
        capabilities: { ...caps, blueprint: "required" },
        workspaceProvider: "pod-files",
      },
      {
        key: "docker",
        capabilities: { ...caps, blueprint: "unsupported" },
        workspaceProvider: "directory",
      },
    ]);

    // The blueprint is demanded by capability, not by the "docker" key.
    const base1 = { id: "dev", version: 1, capabilities: ["exec"], configuration: {} };
    const missing = await put({ ...base1, backend: "pods" });
    assert.match(missing.body.error ?? "", /blueprint/);
    assert.equal((await put({ ...base1, backend: "pods", blueprint })).status, 200);
    assert.equal((await put({ ...base1, backend: "docker" })).status, 200);
  } finally {
    await new Promise<void>((resolve) => server.server.close(() => resolve()));
    await server.close();
    await f.close();
  }
});

const checkDeps = (overrides: Partial<SpawnCheckDeps> = {}): SpawnCheckDeps => ({
  backends: catalog(),
  environment: (id) => ({
    id,
    backend: id,
    configuration: {},
    ...(id === "pods" ? { blueprint } : {}),
  }),
  agents: () => [{ id: "a", name: "A", enabled: true, provider: "claude" }],
  execution: () => ({ allowedCredentials: ["claude.login"], allowedActions: [] }),
  runtimes: builtinRuntimes,
  loggedIn: async () => true,
  githubConfigured: () => true,
  ...overrides,
});

test("the spawn check follows the blueprint capability, not the backend name", async () => {
  const signal = AbortSignal.timeout(5000);
  const required = await spawnCheck(checkDeps(), { environmentId: "pods" }, signal);
  assert.equal(required.checks.find((c) => c.id === "image")?.status, "problem");
  const without = await spawnCheck(
    checkDeps({ environment: (id) => ({ id, backend: "pods", configuration: {} }) }),
    { environmentId: "pods" },
    signal,
  );
  assert.equal(without.checks.find((c) => c.id === "environment")?.status, "problem");
  const unsupported = await spawnCheck(checkDeps(), { environmentId: "docker" }, signal);
  assert.equal(
    unsupported.checks.find((c) => c.id === "image"),
    undefined,
  );
  assert.equal(unsupported.checks.find((c) => c.id === "environment")?.status, "ok");
});

test("a Work pairs workspace and backend through the declared registration", async () => {
  const f = await fixture();
  try {
    const store = {
      ...f.configuration,
      load: async () => {
        const settings = await f.configuration.load();
        return {
          ...settings,
          workspaces: [
            ...settings.workspaces,
            { id: "pod-ws", version: 1, provider: "pod-files", isolation: "per_work" as const },
          ],
          environments: [
            ...settings.environments,
            {
              id: "pods",
              version: 1,
              backend: "pods",
              capabilities: ["exec"],
              configuration: {},
              blueprint,
            },
          ],
        };
      },
    } as typeof f.configuration;
    const service = new UnifiedWorkService(f.repository, store, undefined, undefined, catalog());
    const request = { prompt: "x", agentId: "developer", environmentId: "pods" };
    // Without an explicit workspace the one declared for the backend is chosen.
    const work = await service.create({ ...request, idempotencyKey: "p-1" });
    assert.equal(work.route.workspace.provider, "pod-files");
    // A workspace of another provider does not match the backend.
    await assert.rejects(
      service.create({ ...request, workspaceId: "empty", idempotencyKey: "p-2" }),
      /do not match/,
    );
  } finally {
    await f.close();
  }
});
