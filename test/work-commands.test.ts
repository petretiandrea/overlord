import assert from "node:assert/strict";
import test from "node:test";
import { ExecutionFailure } from "@overlord/core/domain";
import { createEngineLoop } from "../src/engine-loop.js";
import { createOverlordServer } from "../src/http/server.js";
import { workCommandsHttp } from "../src/http/work.js";
import { WorkCommands } from "../src/work/commands.js";
import { fixture } from "./fixtures/engine.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Commands over the fixture's engine; `fixEnvironment` saves a newer version of the Works' environment. */
async function setup() {
  const f = await fixture();
  let version: number | undefined;
  const commands = new WorkCommands({
    works: f.repository.works,
    configuration: {
      load: async () => {
        const settings = structuredClone(await f.configuration.load());
        if (version) settings.environments[0].version = version;
        return settings;
      },
    },
    scheduler: f.scheduler,
    intake: f.service,
  });
  const create = async (profileId?: string) =>
    f.service.create({
      prompt: "First request",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      ...(profileId && { profileId }),
    });
  const run = async () => {
    await f.scheduler.tick();
    await f.scheduler.drain();
  };
  const work = (id: string) => f.repository.works.getWork(id)!;
  const fail = () => {
    f.runtime.run = async () => {
      throw new ExecutionFailure("task", "boom");
    };
  };
  const succeed = () => {
    f.runtime.run = async () => ({ output: "done", handle: null });
  };
  succeed();
  return {
    f,
    commands,
    create,
    run,
    work,
    fail,
    succeed,
    fixEnvironment: () => (version = 2),
  };
}

const migrations = (f: Fixture, id: string) => f.scheduler.migrations(id).length;

test("retry reopens a closed Work on the current version of its environment", async () => {
  const s = await setup();
  try {
    const { id } = await s.create("alpha");
    await s.run();
    s.commands.close(id);
    await s.run();
    s.fixEnvironment();

    await s.commands.retry(id);

    assert.equal(s.work(id).status, "waiting");
    assert.equal(s.work(id).route.environment.version, 2);
    assert.equal(migrations(s.f, id), 1);
  } finally {
    await s.f.close();
  }
});

test("retry after an environment fix runs the latest failed input on the new version", async () => {
  const s = await setup();
  try {
    const { id } = await s.create("alpha");
    s.fail();
    await s.run();
    await s.commands.followUp(id, "Second request", "second");
    await s.run();
    assert.ok(["failed", "needs_attention"].includes(s.work(id).status), s.work(id).status);
    s.fixEnvironment();
    s.succeed();

    await s.commands.retry(id);
    await s.run();

    assert.equal(s.work(id).route.environment.version, 2);
    const last = s.f.repository.executions.listExecutions(id).at(-1)!;
    assert.equal(last.status, "succeeded");
    assert.equal(last.inputWatermark, s.f.repository.works.listInputs(id).at(-1)!.sequence);
  } finally {
    await s.f.close();
  }
});

test("retry keeps the Work's environment when no Profile can re-snapshot it, and says why", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const s = await setup();
  try {
    // A manual Work started without a Profile has none to migrate from.
    const { id } = await s.create();
    await s.run();
    s.commands.close(id);
    s.fixEnvironment();

    await s.commands.retry(id);

    assert.equal(s.work(id).status, "waiting");
    assert.equal(s.work(id).route.environment.version, 1);
    assert.equal(migrations(s.f, id), 0);
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /Profile not found/);
  } finally {
    await s.f.close();
  }
});

test("retry does not migrate when the environment is unchanged", async () => {
  const s = await setup();
  try {
    const { id } = await s.create("alpha");
    await s.run();
    s.commands.close(id);

    await s.commands.retry(id);

    assert.equal(s.work(id).status, "waiting");
    assert.equal(migrations(s.f, id), 0);
  } finally {
    await s.f.close();
  }
});

test("command routes answer with the outcome of each command", async () => {
  const s = await setup();
  const server = createOverlordServer({ apiToken: "t" }, [
    { protectedRouter: workCommandsHttp(s.commands), close: async () => {} },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const post = async (path: string, body: object = {}) =>
    (
      await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: "POST",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    ).status;
  try {
    const { id } = await s.create("alpha");
    const command = (name: string, body?: object) =>
      post(`/orchestration/works/${id}/${name}`, body);

    assert.equal(await command("retry"), 409, "an open Work is not retried");
    assert.equal(await command("cancel"), 202);
    assert.equal(s.work(id).status, "canceled");
    assert.equal(await command("retry"), 202);
    assert.equal(await command("close"), 202);
    assert.equal(s.work(id).status, "completed");
    assert.equal(await command("migrate"), 422);
    assert.equal(await command("migrate", { profileId: "missing" }), 404);
    assert.equal(await post(`/work/${id}/turns`, { prompt: "  " }), 422);
    assert.equal(await post(`/work/${id}/turns`, { prompt: "More" }), 202);
    assert.equal(s.work(id).status, "waiting");
    for (const name of ["cancel", "close", "retry"])
      assert.equal(await post(`/orchestration/works/unknown/${name}`), 404, name);
    assert.equal(await post("/work/unknown/turns", { prompt: "More" }), 404);
  } finally {
    await server.close();
    await s.f.close();
  }
});

test("the engine loop runs queued turns until it is closed, without any HTTP server", async () => {
  const s = await setup();
  const engine = createEngineLoop({
    resources: s.f.resources,
    scheduler: s.f.scheduler,
    retentionEnabled: () => false,
    pruneData: async () => {},
  });
  try {
    const { id } = await s.create();
    await engine.start();
    await s.f.scheduler.drain();
    assert.equal(s.work(id).status, "waiting");
    assert.equal(s.f.repository.executions.listExecutions(id)[0].status, "succeeded");
  } finally {
    await engine.close();
    await s.f.close();
  }
});
