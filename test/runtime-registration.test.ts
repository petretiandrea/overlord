import { memoryStores } from "./fixtures/memory.js";
import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import {
  EnvironmentService,
  ExecutionScheduler,
  IngestEvent,
  type Command,
} from "@overlord/core/application";
import { defaultExecutionConfig, RuntimeCatalog, ScopedCredentials } from "@overlord/core/domain";
import { runtimeHttp } from "../src/http/runtime.js";
import { builtinRuntimes, createRuntimes } from "../src/runtimes.js";
import { createOverlordServer } from "../src/http/server.js";
import { spawnCheck } from "../src/spawn-check.js";
import { BackendCatalog } from "../src/backend-catalog.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { MemoryExecutionRepository } from "./fixtures/executions.js";
import { parrotRuntime } from "./fixtures/fake-runtime.js";
import { registryHttp } from "../src/http/registry.js";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

// The one registration: everything below derives from it.
const catalog = new RuntimeCatalog([...builtinRuntimes.all(), parrotRuntime]);

test("a registered runtime is offered, validated and connected without further code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-runtime-"));
  const registry = onDatabase(
    join(dir, "registry.db"),
    (db) => new SqliteRegistryRepository(db, catalog),
  );
  const runtimes = createRuntimes(catalog, dir);
  const app = createOverlordServer({ apiToken: "admin" }, [
    runtimeHttp(runtimes),
    { protectedRouter: registryHttp(registry, catalog), close: async () => {} },
  ]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method,
        headers: { authorization: "Bearer admin", "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: (await response.json()) as never };
    };
    const saveAgent = async (runtime: string, chosen: Record<string, unknown> = {}) =>
      (
        await call("POST", "/registry/agents", {
          name: "Polly",
          role: "general",
          runtime,
          ...chosen,
        })
      ).status;

    assert.equal(await saveAgent("parrot", { settings: { tone: "chatty" } }), 201);
    assert.equal(await saveAgent("parrot", { settings: { tone: "rude" } }), 422);
    assert.equal(await saveAgent("parrot", { effort: "high" }), 422);
    assert.equal(await saveAgent("unregistered"), 422);

    const definition = {
      kind: "agent",
      id: "polly",
      name: "Polly",
      role: "review",
      runtime: "parrot",
      instructions: "Repeat.",
    };
    assert.equal(registry.create(definition).kind, "agent");
    assert.throws(() => registry.create({ ...definition, effort: "high" }), /no effort setting/);
    assert.deepEqual(
      registry.find({ runtime: "parrot" }).map((agent) => agent.name),
      ["Polly"],
      "only the agent saved from the console: a draft is not offered yet",
    );

    const readiness = () =>
      spawnCheck(
        {
          backends: new BackendCatalog(),
          environment: () => ({ id: "env", backend: "docker", configuration: {} }),
          agents: () => [{ id: "a", name: "A", enabled: true, provider: "parrot" }],
          runtimes: catalog,
          execution: () => ({ allowedCredentials: ["parrot.login"], allowedActions: [] }),
          loggedIn: (id) => runtimes.instance(id)!.login.ready(),
          githubConfigured: () => false,
        },
        { environmentId: "env" },
        AbortSignal.timeout(5000),
      );
    const login = async () => (await readiness()).checks.find((c) => c.id === "login-parrot")!;
    assert.equal((await login()).status, "problem");
    const saved = await call("PUT", "/runtimes/parrot/credentials", { value: "polly-token" });
    assert.equal(saved.status, 200);
    assert.equal((await login()).status, "ok");

    const listed = (await call("GET", "/runtimes")).body as {
      runtimes: { id: string; name: string; credential: string; status: object }[];
    };
    const parrot = listed.runtimes.find((entry) => entry.id === "parrot")!;
    assert.equal(parrot.name, "Parrot");
    assert.equal(parrot.credential, "parrot.login");
    assert.deepEqual(parrot.status, { connected: true, workId: null });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a registered runtime runs, one execution at a time when its login says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-runtime-"));
  const source = new MemoryIngestionRepository();
  new IngestEvent(memoryStores(source), config(), randomUUID).execute(event());
  const repository = new MemoryExecutionRepository();
  const works = [0, 1].map((index) => {
    const work = structuredClone(source.works[0]);
    work.id = `work-${index}`;
    work.resource = { ...work.resource, id: `issue-${index}` };
    work.route.agent.runtime = "parrot";
    (work.route.environment as { network: string }).network = "egress";
    repository.works.set(work.id, work);
    repository.sessions.set(work.id, {
      ...source.sessions[0],
      id: `session-${index}`,
      workId: work.id,
      consumedThrough: 0,
      instructionsSnapshot: null,
      handleEnvironmentId: null,
    });
    repository.inputs.push({
      ...source.inputs[0],
      id: randomUUID(),
      eventId: randomUUID(),
      workId: work.id,
    });
    return work;
  });

  const runtimes = createRuntimes(catalog, dir);
  await runtimes.instance("parrot")!.login.save!("polly-token");
  const commands: Command[] = [];
  const authorized: string[] = [];
  const gate = Promise.withResolvers<void>();
  const policy = { allowedCredentials: ["parrot.login"] };
  const resources = new EnvironmentService({
    stores: memoryStores(repository),
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (value) => value,
  });
  const scheduler = new ExecutionScheduler({
    stores: memoryStores(repository),
    resources,
    runtimes: runtimes.start({
      execute: async (_request, command) => {
        commands.push(command);
        await gate.promise;
        return { exitCode: 0, output: "squawk polly-token" };
      },
      authorize: (credential) => {
        new ScopedCredentials().authorize(credential, {
          ...defaultExecutionConfig,
          ...policy,
        });
        authorized.push(credential);
      },
      gitIdentity: async () => null,
      tools: () => undefined,
    }),
    publishers: new Map(),
    instructions: { load: async () => "instructions" },
    newId: randomUUID,
    config: {
      ...structuredClone(defaultExecutionConfig),
      maxConcurrent: 3,
      allowNetworkEgress: true,
    },
    loginLeases: runtimes.leases,
  });
  try {
    await scheduler.tick();
    for (let i = 0; i < 200 && commands.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const executions = works.map((work) => repository.listExecutions(work.id)[0]);
    assert.equal(commands.length, 1);
    assert.equal(
      executions.find((execution) => execution.status === "queued")?.decision,
      "waiting for Parrot login",
    );

    gate.resolve();
    await scheduler.drain();
    await scheduler.tick();
    await scheduler.drain();
    assert.equal(commands.length, 2);
    assert.deepEqual(authorized, ["parrot.login", "parrot.login"]);
    assert.ok(repository.listExecutions().every((execution) => execution.status === "succeeded"));
  } finally {
    gate.resolve();
    await scheduler.close();
    await resources.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("core names no runtime", () => {
  const root = join(import.meta.dirname, "..", "packages", "core", "src");
  const names = new RegExp(
    builtinRuntimes
      .all()
      .map(({ id }) => id)
      .join("|"),
    "i",
  );
  const offenders = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && names.test(readFileSync(join(root, file), "utf8")),
  );
  assert.deepEqual(offenders, []);
});
