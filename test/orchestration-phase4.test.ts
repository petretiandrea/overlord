import { onDatabase, openStores } from "./fixtures/sqlite.js";
import { forceStatus } from "./fixtures/work-status.js";
import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EnvironmentService, IngestEvent } from "@overlord/core/application";
import { ArchiveClosedWorkspaces, validateProfile, type Work } from "@overlord/core/domain";
import { DatabaseConfigurationStore } from "../src/config/orchestration-config-store.js";
import {
  orchestrationConfigSchema,
  type OrchestrationSettings,
} from "../src/config/orchestration-config.js";
import {
  config,
  event,
  MemoryIngestionRepository,
  profileRuntime,
} from "./fixtures/orchestration.js";
import {
  FakeBackend,
  FakeWorkspaces,
  MemoryEnvironmentRepository,
} from "./fixtures/environments.js";

const signal = () => AbortSignal.timeout(10000);
function fixture() {
  const source = new MemoryIngestionRepository();
  const settings = config();
  profileRuntime(settings, {
    environmentLifecycle: {
      mode: "persistent",
      persistent: { key: "scope", principalId: "developer" },
      idleTimeoutMs: 1000,
      maxLifetimeMs: 10000,
    },
  });
  new IngestEvent(memoryStores(source), settings, randomUUID).execute(event());
  const work = source.works[0];
  const repository = new MemoryEnvironmentRepository();
  repository.works.set(work.id, work);
  const backend = new FakeBackend();
  let now = Date.now();
  const service = new EnvironmentService({
    stores: memoryStores(repository),
    backends: new Map([["compute-x", backend]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (value) => value,
    clock: () => now,
  });
  return {
    repository,
    service,
    work,
    backend,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("persistent reuses same Work, retains completed compute within TTL and fences scope transfer", async () => {
  const { repository, service, work, backend, advance } = fixture();
  try {
    const first = await service.allocate(work.id, "one", signal());
    assert.equal(first.environment.scope.principalId, "developer");
    await service.release("one", signal());
    const second = await service.allocate(work.id, "two", signal());
    assert.equal(second.environment.id, first.environment.id);
    await service.release("two", signal());
    forceStatus(work, "completed");
    work.closedAt = new Date().toISOString();
    repository.works.set(work.id, work);
    await service.finalizeWork(work.id, signal());
    assert.equal(backend.resources.size, 1);
    assert.deepEqual((await service.reconcile(signal())).terminated, []);
    const other: Work = { ...structuredClone(work), id: "other", status: "open" };
    repository.works.set(other.id, other);
    await assert.rejects(service.allocate(other.id, "three", signal()), /cross-work reuse denied/);
    assert.throws(
      () =>
        service.releaseScope({
          key: "scope",
          principalId: "developer",
          tenantId: work.integrationId,
        }),
      /terminate compute/,
    );
    advance(1000);
    assert.deepEqual((await service.reconcile(signal())).terminated, [first.environment.id]);
    // Expiry does not transfer ownership implicitly.
    await assert.rejects(service.allocate(other.id, "three", signal()), /cross-work reuse denied/);
    service.releaseScope({ key: "scope", principalId: "developer", tenantId: work.integrationId });
    assert.equal(service.scopes().length, 0);
    const transferred = await service.allocate(other.id, "three", signal());
    assert.notEqual(transferred.environment.id, first.environment.id);
    assert.equal(service.scopes()[0].workId, other.id);
  } finally {
    await service.close();
  }
});

test("persistent principal and tenant isolate ownership; cancellation destroys compute", async () => {
  const { repository, service, work } = fixture();
  try {
    const first = await service.allocate(work.id, "one", signal());
    await assert.rejects(
      service.terminateEnvironment(first.environment.id, signal()),
      /explicit force/,
    );
    await service.terminateEnvironment(first.environment.id, signal(), true);
    assert.equal(repository.getAllocation("one")?.status, "failed");
    const other = structuredClone(work);
    other.id = "other";
    other.route.policies.environmentLifecycle.persistent!.principalId = "reviewer";
    repository.works.set(other.id, other);
    const second = await service.allocate(other.id, "two", signal());
    await service.release("two", signal());
    forceStatus(other, "canceled");
    repository.works.set(other.id, other);
    await service.finalizeWork(other.id, signal());
    assert.equal(repository.getEnvironment(second.environment.id)?.instance.state, "terminated");
    const tenant = structuredClone(work);
    tenant.id = "third";
    tenant.integrationId = "other-tenant";
    repository.works.set(tenant.id, tenant);
    await service.allocate(tenant.id, "three", signal());
    assert.equal(service.scopes().length, 3);
    await assert.rejects(service.archiveWorkspace(tenant.id, signal(), true), /Close Work/);
  } finally {
    await service.close();
  }
});

test("SQLite independent connections arbitrate scope claims and preserve them through restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-scopes-"));
  const path = join(directory, "state.db");
  const first = openStores(path);
  const second = openStores(path);
  try {
    const workId = new IngestEvent(first, config(), randomUUID).execute(event()).record.workId!;
    const otherId = new IngestEvent(first, config(), randomUUID).execute(
      event({
        id: "other-event",
        providerEventId: "other-delivery",
        resource: { provider: "linear", type: "issue", id: "other" },
      }),
    ).record.workId!;
    const scope = {
      key: "scope",
      principalId: "principal",
      tenantId: "tenant",
      workId,
      createdAt: new Date().toISOString(),
    };
    assert.equal(first.environments.claimPersistentScope(scope), true);
    assert.equal(second.environments.claimPersistentScope({ ...scope, workId: otherId }), false);
    assert.equal(second.environments.claimPersistentScope(scope), true);
    assert.equal(
      second.environments.claimPersistentScope({
        ...scope,
        principalId: "separate",
        workId: otherId,
      }),
      true,
    );
    const lease = { workId, owner: "writer" };
    first.environments.acquireEnvironmentLease(lease, 1, 100);
    assert.throws(
      () => second.environments.deletePersistentScope(scope, { workId, owner: "stale" }, 2),
      /lease lost/,
    );
    assert.equal(second.environments.listPersistentScopes().length, 2);
    const reopened = openStores(path);
    try {
      assert.equal(reopened.environments.listPersistentScopes()[0].workId, workId);
    } finally {
      reopened.close();
    }
  } finally {
    first.close();
    second.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("retention requires terminal closure time and no live compute; the Profile override takes precedence", () => {
  const { work } = fixture();
  const workspace = {
    id: "ws",
    workId: work.id,
    definitionId: "alpha",
    location: "/repo",
    artifactRef: null,
  };
  const policy = new ArchiveClosedWorkspaces(100);
  assert.equal(policy.decide(work, workspace, false, 1000).archive, false);
  forceStatus(work, "completed");
  work.closedAt = new Date(0).toISOString();
  assert.equal(policy.decide(work, workspace, true, 1000).archive, false);
  assert.equal(policy.decide(work, workspace, false, 1000).archive, true);
  work.route.policies.workspaceRetention = { archiveAfterMs: 2000 };
  assert.equal(policy.decide(work, workspace, false, 1000).archive, false);
  assert.equal(
    policy.decide(work, { ...workspace, artifactRef: "/archive" }, false, 3000).archive,
    false,
  );
});

test("configuration store CAS, concurrent writers and pinned Work snapshots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-config-store-"));
  const path = join(directory, "settings.db");
  const settings = orchestrationConfigSchema.parse(config());
  const store = onDatabase(path, (db) => DatabaseConfigurationStore.open(db, settings));
  const other = onDatabase(path, (db) => DatabaseConfigurationStore.open(db, settings));
  const repository = new MemoryIngestionRepository();
  const ingest = new IngestEvent(memoryStores(repository), settings, randomUUID);
  ingest.execute(event());
  const change = (settings: OrchestrationSettings) => {
    settings.environments[0].version++;
  };
  try {
    const results = await Promise.allSettled([
      store.updateRouting(change, 1),
      other.updateRouting(change, 1),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal((await store.load()).revision, 2);
    await assert.rejects(store.updateRouting(change, 1), /revision changed/);
    ingest.replaceConfiguration(await store.load());
    ingest.execute(event({ id: "next", providerEventId: "next" }));
    assert.equal(repository.works.length, 1);
    assert.equal(repository.works[0].route.profileVersion, 1);
    const next = await store.updateRouting(change, 2);
    assert.equal(next.revision, 3);
    // A routing change cannot reach the security perimeter; the settings API can, with a trace.
    await assert.rejects(
      store.updateRouting((draft) => {
        draft.execution.allowNetworkEgress = true;
      }, 3),
      /cannot change/,
    );
    const changed = await store.updateSettings((draft) => {
      draft.execution.allowNetworkEgress = true;
    }, 3);
    assert.equal(changed.revision, 4);
    assert.deepEqual(store.pendingRestart(), [], "network access applies live");
    assert.equal(store.audit(1)[0].section, "execution");
  } finally {
    store.close();
    other.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a Profile validates scoped lifetime; remote backends need a matching workspace provider", () => {
  const lifecycle = { mode: "persistent", idleTimeoutMs: 1000, maxLifetimeMs: 10000 };
  const profile = (environmentLifecycle: Record<string, unknown>) =>
    validateProfile({ ...config().profiles[0], runtime: { environmentLifecycle } });
  assert.throws(() => profile(lifecycle), /Persistent requires/);
  const scoped = { ...lifecycle, persistent: { key: "scope", principalId: "principal" } };
  assert.equal(profile(scoped).runtime?.environmentLifecycle?.mode, "persistent");
  assert.throws(() => profile({ ...scoped, maxLifetimeMs: 2592000001 }), /Persistent requires/);
  assert.throws(
    () => profile({ ...scoped, mode: "per_work" }),
    /Persistent scope requires persistent mode/,
  );
  const settings = orchestrationConfigSchema.parse(config());
  settings.sshBackends = [
    {
      id: "remote",
      destination: "overlord@host",
      port: 22,
      identityFileEnv: "SSH_KEY",
      knownHostsFileEnv: "SSH_HOSTS",
      workspaceRoot: "/srv/overlord",
      dockerSocket: "unix:///var/run/docker.sock",
    },
  ];
  settings.environments[0].backend = "remote";
  assert.equal(orchestrationConfigSchema.safeParse(settings).success, false);
  settings.workspaces[0].provider = "remote";
  assert.equal(orchestrationConfigSchema.safeParse(settings).success, true);
});
