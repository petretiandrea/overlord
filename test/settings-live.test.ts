import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DockerExecutionBackend } from "@overlord/docker";
import type { ExternalActionPublisher } from "@overlord/core/application";
import { LinearProvider } from "@overlord/linear";
import type { ProviderHost } from "@overlord/provider";
import { ProviderRegistry } from "../src/providers/registry.js";
import { fixture } from "./fixtures/engine.js";

const manual = (key: string) => ({
  prompt: "Research requested",
  agentId: "developer",
  workspaceId: "empty",
  environmentId: "docker",
  idempotencyKey: key,
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function change(f: Fixture, execution: Record<string, unknown>) {
  const { revision } = await f.configuration.load();
  await f.configuration.updateSettings((draft) => {
    Object.assign(draft.execution, execution);
  }, revision);
}

/** Keeps every agent run open until the returned function is called. */
function holdRuns(f: Fixture) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  f.runtime.run = async () => {
    await released;
    return { output: "done", handle: null };
  };
  return release;
}

async function waitFor(condition: () => boolean) {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await delay(10);
  assert.ok(condition(), "condition not reached");
}

const statuses = (f: Fixture, ids: string[]) =>
  ids.map((id) => f.repository.executions.listExecutions(id).at(-1)?.status);

test("the settings in force are the saved ones, replaced and never edited", async () => {
  const f = await fixture({ budget: { maxExecutions: 1 } });
  try {
    const before = f.configuration.execution();
    await change(f, {
      allowedActions: [],
      budget: undefined,
      maxConcurrent: 5,
      enabled: false,
      allowNetworkEgress: true,
    });
    const now = f.configuration.execution();
    assert.deepEqual(now.allowedActions, []);
    assert.equal(now.budget, undefined, "a removed limit goes away");
    assert.equal(now.maxConcurrent, 5);
    assert.equal(now.enabled, false);
    assert.equal(now.allowNetworkEgress, true);
    assert.deepEqual(f.configuration.pendingRestart(), []);
    assert.deepEqual(before.allowedActions, ["resource.comment"], "replaced, never edited");
    assert.throws(() => (now.allowedActions as string[]).push("resource.comment"), TypeError);
  } finally {
    await f.close();
  }
});

test("revoking an action denies it to the execution already running", async () => {
  const f = await fixture();
  try {
    let delivered = 0;
    f.publishers.set("manual", {
      deliveryGuarantee: "idempotent",
      supports: () => true,
      publish: async () => void delivered++,
    });
    const work = await f.service.create(manual("revocation"));
    const comment = (executionId: string, key: string) =>
      f.scheduler.performAction(
        executionId,
        {
          kind: "resource.comment",
          integrationId: work.integrationId,
          target: {
            provider: work.resource.provider,
            type: work.resource.type,
            id: work.resource.id,
          },
          attributes: { body: key },
          idempotencyKey: key,
        },
        AbortSignal.timeout(5000),
      );
    f.runtime.run = async (request) => {
      await comment(request.executionId, "allowed");
      await change(f, { allowedActions: [] });
      await assert.rejects(comment(request.executionId, "revoked"), /not authorized/);
      return { output: "done", handle: null };
    };
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(statuses(f, [work.id]), ["succeeded"]);
    assert.equal(delivered, 1);
  } finally {
    await f.close();
  }
});

test("a saved budget binds the next execution, and removing it lifts the limit", async () => {
  const f = await fixture();
  try {
    const work = await f.service.create(manual("budget"));
    const run = async () => {
      await f.scheduler.tick();
      await f.scheduler.drain();
    };
    await run();
    await change(f, { budget: { maxExecutions: 1 } });
    await f.commands.followUp(work.id, "Again", "again");
    await run();
    assert.match(f.repository.executions.listExecutions(work.id).at(-1)!.error!, /budget/);
    await change(f, { budget: undefined });
    await f.commands.followUp(work.id, "Once more", "once-more");
    await run();
    assert.equal(f.repository.executions.listExecutions(work.id).at(-1)!.status, "succeeded");
  } finally {
    await f.close();
  }
});

test("maxConcurrent applies to new starts and never stops a running execution", async () => {
  const f = await fixture({ maxConcurrent: 1 });
  try {
    const release = holdRuns(f);
    const create = async (key: string) => (await f.service.create(manual(key))).id;
    const first = [await create("one"), await create("two")];
    await f.scheduler.tick();
    await waitFor(() => f.runtime.calls.length === 1);
    await change(f, { maxConcurrent: 2 });
    await f.scheduler.tick();
    await waitFor(() => f.runtime.calls.length === 2);
    await change(f, { maxConcurrent: 1 });
    const third = await create("three");
    await f.scheduler.tick();
    assert.deepEqual(statuses(f, [...first, third]), ["running", "running", "queued"]);
    release();
    await f.scheduler.drain();
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(statuses(f, [...first, third]), ["succeeded", "succeeded", "succeeded"]);
  } finally {
    await f.close();
  }
});

test("a shorter lease leaves the running execution on the one it started with", async () => {
  const f = await fixture({ leaseMs: 3000 });
  try {
    const release = holdRuns(f);
    const { id } = await f.service.create(manual("lease"));
    await f.scheduler.tick();
    await waitFor(() => f.runtime.calls.length === 1);
    await change(f, { leaseMs: 1000 });
    const lease = () => f.repository.executions.listExecutions(id)[0].lease!.expiresAt;
    const claimed = lease();
    await waitFor(() => lease() !== claimed);
    // Renewed for the 3 s the heartbeat was built on, not the 1 s saved since.
    assert.ok(Date.parse(lease()) - Date.now() > 2000);
    release();
    await f.scheduler.drain();
    assert.deepEqual(statuses(f, [id]), ["succeeded"]);
  } finally {
    await f.close();
  }
});

test("revoking network access refuses the next allocation of an egress environment", () => {
  let allowed = true;
  const backend = new DockerExecutionBackend("owner", "/unused", undefined, {
    allowNetworkEgress: () => allowed,
  });
  const definition = {
    id: "docker",
    version: 1,
    backend: "docker",
    capabilities: ["exec"],
    configuration: {},
    network: "egress" as const,
    blueprint: {
      base: "node:22",
      initialize: [],
      setup: [],
      verify: [],
      timeoutMs: 60000,
      env: {},
      cache: false,
    },
  };
  assert.match(backend.configurationKey(definition), /"network":"bridge"/);
  allowed = false;
  assert.throws(() => backend.configurationKey(definition), /egress is not authorized/);
});

test("configured publishers follow the saved list and give back what they replaced", async () => {
  const f = await fixture();
  try {
    const builtIn = { supports: () => true } as unknown as ExternalActionPublisher;
    const publishers = new Map([["linear:org", builtIn]]);
    const host = { publishers } as unknown as ProviderHost;
    const registry = new ProviderRegistry().register(
      new LinearProvider("/unused", undefined as never),
    );
    const apply = () =>
      registry.applyOutbound(host, f.configuration.current().outboundIntegrations);
    f.configuration.onSave(apply);
    const save = async (ids: string[]) => {
      const { revision } = await f.configuration.load();
      await f.configuration.updateSettings((draft) => {
        draft.outboundIntegrations = ids.map((id) => ({
          id,
          provider: "linear" as const,
          tokenEnv: "LINEAR_TOKEN",
        }));
      }, revision);
    };
    await save(["extra", "linear:org"]);
    assert.deepEqual([...publishers.keys()].sort(), ["extra", "linear:org"]);
    assert.notEqual(publishers.get("linear:org"), builtIn);
    await save([]);
    assert.deepEqual([...publishers], [["linear:org", builtIn]]);
    assert.deepEqual(f.configuration.pendingRestart(), []);
  } finally {
    await f.close();
  }
});

test("switching execution off holds back new runs and lets the running one deliver", async () => {
  const f = await fixture();
  try {
    let delivered = 0;
    f.publishers.set("manual", {
      deliveryGuarantee: "idempotent",
      supports: () => true,
      publish: async () => void delivered++,
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    f.runtime.run = async (request) => {
      await released;
      const work = f.repository.works.getWork(
        f.repository.executions.getExecution(request.executionId)!.workId,
      )!;
      await f.scheduler.performAction(
        request.executionId,
        {
          kind: "resource.comment",
          integrationId: work.integrationId,
          target: {
            provider: work.resource.provider,
            type: work.resource.type,
            id: work.resource.id,
          },
          attributes: { body: "done" },
          idempotencyKey: request.executionId,
        },
        AbortSignal.timeout(5000),
      );
      return { output: "done", handle: null };
    };
    const first = await f.service.create(manual("first"));
    await f.scheduler.tick();
    await waitFor(() => statuses(f, [first.id])[0] === "running");
    await change(f, { enabled: false });
    const second = await f.service.create(manual("second"));
    await f.scheduler.tick();
    assert.deepEqual(statuses(f, [first.id, second.id]), ["running", "queued"]);

    release();
    await f.scheduler.drain();
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(statuses(f, [first.id, second.id]), ["succeeded", "queued"]);
    assert.equal(delivered, 1);

    await change(f, { enabled: true });
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.deepEqual(statuses(f, [second.id]), ["succeeded"]);
  } finally {
    await f.close();
  }
});
