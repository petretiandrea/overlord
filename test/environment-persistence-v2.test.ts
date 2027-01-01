import { openStores } from "./fixtures/sqlite.js";
import { forceStatus } from "./fixtures/work-status.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EnvironmentService, IngestEvent } from "@overlord/core/application";
import { CapacityUnavailable } from "@overlord/core/domain";
import { config, event } from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";

test("SQLite preserves workspace/environment definitions and allocations after restart; missing compute reprovisions same Work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-environment-v2-"));
  const database = join(directory, "state.db");
  let repository = openStores(database);
  const backend = new FakeBackend();
  const workspaces = new FakeWorkspaces();
  const makeService = () =>
    new EnvironmentService({
      stores: repository,
      backends: new Map([["compute-x", backend]]),
      workspaces,
      newId: randomUUID,
      hash: (input) => input,
    });
  let service = makeService();
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const first = await service.allocate(workId, "execution-1", AbortSignal.timeout(5000));
    await service.release("execution-1", AbortSignal.timeout(5000));
    await service.close();
    repository.close();
    repository = openStores(database);
    service = makeService();
    const reused = await service.allocate(workId, "execution-2", AbortSignal.timeout(5000));
    assert.equal(reused.environment.id, first.environment.id);
    assert.equal(repository.environments.getEnvironment(first.environment.id)?.definition.id, "go");
    assert.deepEqual(reused.workspace, first.workspace);
    backend.resources.delete(reused.environment.id);
    await service.reconcile(AbortSignal.timeout(5000));
    assert.equal(repository.environments.getAllocation("execution-2")?.status, "failed");
    const next = await service.allocate(workId, "execution-3", AbortSignal.timeout(5000));
    assert.notEqual(next.environment.id, first.environment.id);
    assert.equal(next.workspace.id, first.workspace.id);
    assert.equal(repository.works.listWorks().length, 1);
    assert.equal(repository.works.listInputs(workId).length, 1);
    assert.ok(
      repository.environments
        .listEnvironmentAudit(workId)
        .some((audit) => audit.reason === "Provider resource absent"),
    );
  } finally {
    await service.close();
    repository.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite leases fence stale writes and only expired claims can be reclaimed", () => {
  const repository = openStores(":memory:");
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const first = { workId, owner: "first" };
    const second = { workId, owner: "second" };
    assert.equal(repository.environments.acquireEnvironmentLease(first, 1000, 2000), true);
    assert.equal(repository.environments.acquireEnvironmentLease(second, 1500, 2500), false);
    assert.equal(repository.environments.acquireEnvironmentLease(second, 2000, 3000), true);
    repository.environments.releaseEnvironmentLease(first);
    assert.equal(repository.environments.renewEnvironmentLease(second, 2100, 4000), true);
    assert.equal(repository.environments.renewEnvironmentLease(first, 2100, 4000), false);
    const workspace = {
      id: "workspace",
      workId,
      definitionId: "alpha",
      location: "location",
      artifactRef: null,
    };
    assert.throws(
      () => repository.environments.saveWorkspaceInstance(workspace, first, 2100),
      /lease lost/,
    );
    repository.environments.saveWorkspaceInstance(workspace, second, 2100);
    assert.equal(repository.environments.getWorkspaceInstance(workId)?.id, workspace.id);
  } finally {
    repository.close();
  }
});

test("restart cleans abandoned provisioning, failed cleanup and owned orphans without deleting workspace", async () => {
  const repository = openStores(":memory:");
  const backend = new FakeBackend();
  const workspaces = new FakeWorkspaces();
  let now = Date.now();
  const service = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", backend]]),
    workspaces,
    newId: randomUUID,
    hash: (input) => input,
    clock: () => now,
  });
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const allocation = await service.allocate(workId, "execution", AbortSignal.timeout(5000));
    const record = repository.environments.getEnvironment(allocation.environment.id)!;
    record.instance.state = "provisioning";
    const deadLease = { workId, owner: "dead-worker" };
    assert.equal(repository.environments.acquireEnvironmentLease(deadLease, now, now + 1000), true);
    repository.environments.saveEnvironment(record, deadLease, now);
    now += 1001;
    const report = await service.reconcile(AbortSignal.timeout(5000));
    assert.deepEqual(report.terminated, [record.instance.id]);
    assert.equal(backend.resources.size, 0);
    assert.ok(repository.environments.getWorkspaceInstance(workId));
    assert.equal(workspaces.data.get(workId), "checkout");
    assert.equal(repository.environments.getAllocation("execution")?.status, "failed");
  } finally {
    await service.close();
    repository.close();
  }
});

test("failed release transaction preserves active allocation and busy compute for safe retry", async () => {
  const repository = openStores(":memory:");
  const service = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (input) => input,
  });
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const allocated = await service.allocate(workId, "execution", AbortSignal.timeout(5000));
    const save = repository.environments.saveAllocation.bind(repository.environments);
    repository.environments.saveAllocation = (allocation, lease, now) => {
      if (allocation.status === "released") throw new Error("Simulated disk failure");
      save(allocation, lease, now);
    };
    await assert.rejects(
      service.release("execution", AbortSignal.timeout(5000)),
      /Simulated disk failure/,
    );
    assert.equal(repository.environments.getAllocation("execution")?.status, "active");
    assert.equal(
      repository.environments.getEnvironment(allocated.environment.id)?.instance.state,
      "busy",
    );
    await assert.rejects(
      service.allocate(workId, "other-execution", AbortSignal.timeout(5000)),
      /active allocation/,
    );
    repository.environments.saveAllocation = save;
    await service.release("execution", AbortSignal.timeout(5000));
    assert.equal(
      repository.environments.getEnvironment(allocated.environment.id)?.instance.state,
      "idle",
    );
  } finally {
    await service.close();
    repository.close();
  }
});

test("leases and active allocations are keyed by Work and Task; the workspace is the Work's only", () => {
  const repository = openStores(":memory:");
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const own = { workId, owner: "own" };
    const api = { workId, taskId: "api", owner: "api-worker" };
    const db = { workId, taskId: "db", owner: "db-worker" };
    assert.equal(repository.environments.acquireEnvironmentLease(own, 1000, 2000), true);
    assert.equal(repository.environments.acquireEnvironmentLease(api, 1000, 2000), true);
    assert.equal(repository.environments.acquireEnvironmentLease(db, 1000, 2000), true);
    assert.equal(
      repository.environments.acquireEnvironmentLease({ ...api, owner: "other" }, 1500, 2500),
      false,
      "the same Task cannot be leased twice",
    );

    const workspace = (id: string) => ({
      id,
      workId,
      definitionId: "alpha",
      location: `location-${id}`,
      artifactRef: null,
    });
    repository.environments.saveWorkspaceInstance(workspace("own-ws"), own, 1100);
    assert.equal(repository.environments.getWorkspaceInstance(workId)?.id, "own-ws");
    assert.throws(
      () => repository.environments.saveWorkspaceInstance(workspace("second-ws"), own, 1100),
      /UNIQUE/,
      "one workspace per Work",
    );

    repository.environments.releaseEnvironmentLease(api);
    assert.equal(repository.environments.renewEnvironmentLease(api, 1200, 3000), false);
    assert.equal(repository.environments.renewEnvironmentLease(db, 1200, 3000), true);
    assert.equal(repository.environments.renewEnvironmentLease(own, 1200, 3000), true);
  } finally {
    repository.close();
  }
});

test("an environment can hold one active allocation per Task of a Work", async () => {
  const repository = openStores(":memory:");
  const service = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (input) => input,
  });
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const own = await service.allocate(workId, "own-1", AbortSignal.timeout(5000));
    assert.equal(own.allocation.status, "active");
    const api = { workId, taskId: "api", owner: "api-worker" };
    assert.equal(
      repository.environments.acquireEnvironmentLease(api, Date.now(), Date.now() + 10_000),
      true,
    );
    const allocation = (executionId: string, status: "active" | "released" = "active") => ({
      executionId,
      workId,
      taskId: "api",
      environmentId: own.environment.id,
      status,
    });
    repository.environments.saveAllocation(allocation("api-1"), api, Date.now());
    assert.equal(repository.environments.getAllocation("api-1")?.taskId, "api");
    assert.equal(repository.environments.getAllocation("own-1")?.taskId, undefined);
    assert.throws(
      () => repository.environments.saveAllocation(allocation("api-2"), api, Date.now()),
      /UNIQUE/,
    );
    repository.environments.saveAllocation(allocation("api-1", "released"), api, Date.now());
    repository.environments.saveAllocation(allocation("api-2"), api, Date.now());
    assert.equal(repository.environments.getAllocation("api-2")?.status, "active");
    assert.throws(
      () =>
        repository.environments.saveAllocation(
          { ...allocation("x"), taskId: "db" },
          api,
          Date.now(),
        ),
      /ownership mismatch/,
    );
  } finally {
    await service.close();
    repository.close();
  }
});

test("an execution refused for lack of room allocates again under the same ID", async () => {
  const repository = openStores(":memory:");
  const backend = new FakeBackend();
  const provision = backend.provision.bind(backend);
  let full = true;
  backend.provision = async (spec, signal) => {
    if (full) throw new CapacityUnavailable("quota is full");
    return provision(spec, signal);
  };
  const service = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", backend]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (input) => input,
  });
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    await assert.rejects(service.allocate(workId, "exec-1", AbortSignal.timeout(5000)), /quota/);
    assert.equal(repository.environments.getAllocation("exec-1")?.status, "failed");
    full = false;
    const again = await service.allocate(workId, "exec-1", AbortSignal.timeout(5000));
    assert.equal(again.allocation.status, "active");
    assert.equal(
      repository.environments.getAllocation("exec-1")?.environmentId,
      again.environment.id,
    );
  } finally {
    await service.close();
    repository.close();
  }
});

test("two Tasks of one Work run in separate environments that share the Work's workspace", async () => {
  const repository = openStores(":memory:");
  const backend = new FakeBackend();
  const workspaces = new FakeWorkspaces();
  const service = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", backend]]),
    workspaces,
    newId: randomUUID,
    hash: (input) => input,
  });
  const signal = () => AbortSignal.timeout(5000);
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    const [api, db, own] = await Promise.all([
      service.allocate(workId, "api-1", signal(), "api"),
      service.allocate(workId, "db-1", signal(), "db"),
      service.allocate(workId, "own-1", signal()),
    ]);
    const ids = new Set([api, db, own].map((a) => a.environment.id));
    assert.equal(ids.size, 3, "one environment per Task");
    assert.equal(backend.resources.size, 3);
    assert.equal(
      new Set([api, db, own].map((a) => a.workspace.id)).size,
      1,
      "one workspace for the Work",
    );
    assert.equal(workspaces.materializations, 1, "materialized once, not once per Task");
    assert.equal(service.workspace(workId)?.id, own.workspace.id);
    assert.equal(repository.environments.getEnvironment(api.environment.id)?.taskId, "api");
    assert.equal(repository.environments.getEnvironment(own.environment.id)?.taskId, undefined);

    // One active allocation per Task, not per Work.
    await assert.rejects(
      service.allocate(workId, "api-2", signal(), "api"),
      /already has an active allocation/,
    );

    // Releasing one Task leaves the others running.
    await service.release("api-1", signal());
    assert.equal(repository.environments.getAllocation("api-1")?.status, "released");
    assert.equal(repository.environments.getAllocation("db-1")?.status, "active");
    assert.equal(repository.environments.getAllocation("own-1")?.status, "active");
    const again = await service.allocate(workId, "api-2", signal(), "api");
    assert.equal(again.workspace.id, api.workspace.id, "the workspace is the Work's");

    // The same execution id cannot be reused for another Task.
    await assert.rejects(
      service.allocate(workId, "db-1", signal(), "api"),
      /not active for this Work/,
    );
  } finally {
    await service.close();
    repository.close();
  }
});

test("closing a Work stops the environments of every Task", async () => {
  const repository = openStores(":memory:");
  const backend = new FakeBackend();
  const service = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", backend]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash: (input) => input,
  });
  const signal = () => AbortSignal.timeout(5000);
  try {
    const workId = new IngestEvent(repository, config(), randomUUID).execute(event()).record
      .workId!;
    await service.allocate(workId, "api-1", signal(), "api");
    await service.allocate(workId, "own-1", signal());
    await service.release("api-1", signal());
    await service.release("own-1", signal());
    const work = repository.works.getWork(workId)!;
    forceStatus(work, "completed");
    repository.works.saveWorkState(work);
    await service.finalizeWork(workId, signal());
    assert.equal(backend.resources.size, 0);
    assert.ok(
      repository.environments
        .listEnvironments(workId)
        .every((record) => record.instance.state === "terminated"),
    );
  } finally {
    await service.close();
    repository.close();
  }
});
