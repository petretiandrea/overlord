import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { EnvironmentService, IngestEvent } from "@overlord/core/application";
import {
  SameWorkEnvironmentReuse,
  BoundedEnvironmentTimeouts,
  IsolatedWorkMaterialization,
  type ScheduledExecution,
  type Work,
} from "@overlord/core/domain";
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

const signal = () => AbortSignal.timeout(5000);
function fixture(mode: "per_work" | "per_execution" = "per_work") {
  let next = 0;
  let now = Date.parse("2026-11-09T10:00:00Z");
  const ids = () => `id-${++next}`;
  const source = new MemoryIngestionRepository();
  const settings = config();
  profileRuntime(settings, {
    environmentLifecycle: { mode, idleTimeoutMs: 1000, maxLifetimeMs: 10000 },
  });
  new IngestEvent(memoryStores(source), settings, ids).execute(event());
  const work = source.works[0];
  const repository = new MemoryEnvironmentRepository();
  repository.works.set(work.id, work);
  const backend = new FakeBackend();
  const workspaces = new FakeWorkspaces();
  const service = new EnvironmentService({
    stores: memoryStores(repository),
    backends: new Map([["compute-x", backend]]),
    workspaces,
    newId: ids,
    hash: (text) => text,
    clock: () => now,
  });
  return {
    work,
    repository,
    backend,
    workspaces,
    service,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

test("per_work reuses only same healthy compatible Work and rejects parallel/stale executions", async () => {
  const { service, work, backend, repository } = fixture();
  const first = await service.allocate(work.id, "exec-1", signal());
  assert.equal(
    (await service.allocate(work.id, "exec-1", signal())).environment.id,
    first.environment.id,
  );
  await assert.rejects(service.allocate(work.id, "exec-2", signal()), /active allocation/);
  await service.release("exec-1", signal());
  const next = await service.allocate(work.id, "exec-2", signal());
  assert.equal(first.environment.id, next.environment.id);
  assert.equal(backend.provisions, 1);
  await service.release("exec-1", signal()); // stale release is inert
  assert.equal(repository.getEnvironment(next.environment.id)?.instance.state, "busy");
  const other: Work = {
    ...structuredClone(work),
    id: "other-work",
    resource: { ...work.resource, id: "other-issue" },
  };
  repository.works.set(other.id, other);
  const independent = await service.allocate(other.id, "other-exec", signal());
  assert.notEqual(independent.environment.id, first.environment.id);
  await assert.rejects(service.allocate(work.id, "exec-1", signal()), /not active/);
  await service.close();
});

test("a Task takes the Work's free environment when the workspace is not shared, and compute of its own otherwise", async () => {
  // Kubernetes and SSH cannot share a workspace: Tasks take turns, so one Pod serves the Work and its Tasks.
  const serial = fixture();
  serial.workspaces.shares = false;
  const own = await serial.service.allocate(serial.work.id, "work-exec", signal());
  await serial.service.release("work-exec", signal());
  const task = await serial.service.allocate(serial.work.id, "task-exec", signal(), "verify");
  assert.equal(task.environment.id, own.environment.id);
  assert.equal(serial.backend.provisions, 1);
  assert.equal(serial.repository.getAllocation("task-exec")?.taskId, "verify");
  // A Work execution that arrives while the Task holds it gets compute of its own; the Task's is left alone.
  const alongside = await serial.service.allocate(serial.work.id, "work-exec-2", signal());
  assert.notEqual(alongside.environment.id, own.environment.id);
  assert.equal(serial.repository.getEnvironment(own.environment.id)?.instance.state, "busy");
  await serial.service.release("work-exec-2", signal());
  await serial.service.release("task-exec", signal());
  assert.equal(serial.repository.getEnvironment(own.environment.id)?.instance.state, "idle");
  // A Task that arrives while the Work's environment is busy gets compute of its own, as before.
  const busy = await serial.service.allocate(serial.work.id, "work-exec-3", signal());
  const aside = await serial.service.allocate(serial.work.id, "task-exec-2", signal(), "docs");
  assert.notEqual(aside.environment.id, busy.environment.id);
  await serial.service.close();

  // A provider that shares the workspace keeps one environment per Task, so Tasks can run in parallel.
  const parallel = fixture();
  parallel.workspaces.shares = true;
  const base = await parallel.service.allocate(parallel.work.id, "work-exec", signal());
  await parallel.service.release("work-exec", signal());
  const other = await parallel.service.allocate(parallel.work.id, "task-exec", signal(), "verify");
  assert.notEqual(other.environment.id, base.environment.id);
  await parallel.service.close();
});

test("where the backend runs executions side by side, Tasks and the Work share one environment that goes idle with the last", async () => {
  const { service, work, backend, workspaces, repository } = fixture();
  workspaces.shares = false;
  backend.concurrentExec = true;
  assert.equal(service.runsTasksInParallel(work), true);
  const base = await service.allocate(work.id, "work-exec", signal());
  const verify = await service.allocate(work.id, "verify-exec", signal(), "verify");
  const docs = await service.allocate(work.id, "docs-exec", signal(), "docs");
  assert.equal(verify.environment.id, base.environment.id);
  assert.equal(docs.environment.id, base.environment.id);
  assert.equal(backend.provisions, 1);
  // One execution at a time per Task, even though the compute is shared.
  await assert.rejects(service.allocate(work.id, "verify-exec-2", signal(), "verify"), /active/);
  // Releasing or aborting one execution leaves the others running in the same environment.
  await service.release("work-exec", signal());
  assert.equal(repository.getEnvironment(base.environment.id)?.instance.state, "busy");
  await service.abortAllocation("docs-exec", signal());
  assert.equal(repository.getEnvironment(base.environment.id)?.instance.state, "busy");
  assert.equal(repository.getAllocation("docs-exec")?.status, "released");
  await service.release("verify-exec", signal());
  assert.equal(repository.getEnvironment(base.environment.id)?.instance.state, "idle");
  assert.equal(backend.resources.size, 1);
  // A fresh-compute lifecycle cannot share: one execution per environment.
  const fresh = fixture("per_execution");
  fresh.workspaces.shares = false;
  fresh.backend.concurrentExec = true;
  assert.equal(fresh.service.runsTasksInParallel(fresh.work), false);
  await fresh.service.close();
  await service.close();
});

test("per_execution always provisions fresh compute while retaining workspace and Work", async () => {
  const { service, work, workspaces, backend, repository } = fixture("per_execution");
  const first = await service.allocate(work.id, "exec-1", signal());
  workspaces.data.set(work.id, "dirty files");
  await service.release("exec-1", signal());
  assert.equal(backend.resources.size, 0);
  const next = await service.allocate(work.id, "exec-2", signal());
  assert.notEqual(next.environment.id, first.environment.id);
  assert.deepEqual(next.workspace, first.workspace);
  assert.equal(workspaces.data.get(work.id), "dirty files");
  assert.equal(repository.getWork(work.id)?.id, work.id);
  await service.release("exec-2", signal());
  await service.close();
});

test("idle expiry destroys compute, then reprovisions same Work without losing dirty checkout", async () => {
  const { service, work, advance, workspaces } = fixture();
  const first = await service.allocate(work.id, "exec-1", signal());
  await service.release("exec-1", signal());
  workspaces.data.set(work.id, "patch");
  advance(1000);
  assert.deepEqual((await service.reconcile(signal())).terminated, [first.environment.id]);
  const next = await service.allocate(work.id, "exec-2", signal());
  assert.notEqual(next.environment.id, first.environment.id);
  assert.equal(next.workspace.id, first.workspace.id);
  assert.equal(workspaces.data.get(work.id), "patch");
  await service.close();
});

test("a canceled Work's environment is left to its run while that run's lease is alive", async () => {
  const { service, work, repository, now } = fixture();
  const first = await service.allocate(work.id, "exec-1", signal());
  const state = () => repository.getEnvironment(first.environment.id)?.instance.state;
  let expiresAt = new Date(now() + 1000).toISOString();
  repository.getExecution = (id) =>
    ({ id, status: "running", lease: { owner: "controller", expiresAt } }) as ScheduledExecution;
  repository.works.set(work.id, { ...work, status: "canceled" });
  await service.reconcile(signal());
  assert.equal(state(), "busy");
  // Nobody renews it: the run is gone, so its compute is stopped here.
  expiresAt = new Date(now() - 1).toISOString();
  await service.reconcile(signal());
  assert.equal(state(), "terminated");
  await service.close();
});

test("maximum lifetime and missing provider compute fail active allocations and permit new attempts", async () => {
  const { service, work, advance, repository, backend } = fixture();
  const first = await service.allocate(work.id, "exec-1", signal());
  advance(10000);
  await service.reconcile(signal());
  assert.equal(repository.getAllocation("exec-1")?.status, "failed");
  assert.equal(repository.getEnvironment(first.environment.id)?.instance.state, "terminated");
  const next = await service.allocate(work.id, "exec-2", signal());
  backend.resources.delete(next.environment.id);
  await service.reconcile(signal());
  assert.equal(repository.getAllocation("exec-2")?.status, "failed");
  await service.allocate(work.id, "exec-3", signal());
  await service.close();
});

test("incompatible fingerprint is retired, unsafe scopes and busy/unhealthy instances cannot be reused", async () => {
  const { service, work, repository, now } = fixture();
  const first = await service.allocate(work.id, "exec-1", signal());
  await service.release("exec-1", signal());
  const record = repository.environments.get(first.environment.id)!;
  const request = {
    work,
    executionId: "exec-2",
    fingerprint: record.instance.fingerprint,
    workspaceId: first.workspace.id,
    now: now(),
  };
  const reuse = new SameWorkEnvironmentReuse();
  assert.equal(reuse.canReuse(record, request).allowed, true);
  for (const mutation of [
    { ...record, workId: "other" },
    {
      ...record,
      instance: { ...record.instance, scope: { ...record.instance.scope, tenantId: "other" } },
    },
    { ...record, instance: { ...record.instance, state: "busy" as const } },
    { ...record, instance: { ...record.instance, state: "unhealthy" as const } },
  ])
    assert.equal(reuse.canReuse(mutation, request).allowed, false);
  repository.works.get(work.id)!.route.environment.version++;
  const next = await service.allocate(work.id, "exec-2", signal());
  assert.notEqual(next.environment.id, first.environment.id);
  await service.close();
});

test("concurrent allocation is serialized across asynchronous provider calls", async () => {
  const { service, work, backend } = fixture();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let arrived!: () => void;
  const entered = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  backend.provisionGate = async () => {
    arrived();
    await gate;
  };
  const first = service.allocate(work.id, "exec-1", signal());
  await entered;
  await assert.rejects(service.allocate(work.id, "exec-2", signal()), /already in progress/);
  resume();
  await first;
  assert.equal(backend.provisions, 1);
  await service.close();
});

test("failed destroy is durable and retried; managed orphans are removed", async () => {
  const { service, work, backend, repository } = fixture("per_execution");
  const first = await service.allocate(work.id, "exec-1", signal());
  backend.failDestroy = true;
  await assert.rejects(service.release("exec-1", signal()), /Destroy failed/);
  assert.equal(repository.getEnvironment(first.environment.id)?.instance.state, "terminating");
  backend.failDestroy = false;
  backend.resources.set("orphan", { ...first.environment, id: "orphan" });
  const report = await service.reconcile(signal());
  assert.deepEqual(report.orphans, ["orphan"]);
  assert.equal(backend.resources.size, 0);
  assert.equal(repository.getEnvironment(first.environment.id)?.instance.state, "terminated");
  assert.ok(repository.audits.some((audit) => audit.action === "orphan.terminate"));
  await service.close();
});

test("missing workspace fails closed without cloning over lost work", async () => {
  const { service, work, workspaces } = fixture();
  await service.allocate(work.id, "exec-1", signal());
  await service.release("exec-1", signal());
  workspaces.data.delete(work.id);
  await assert.rejects(service.allocate(work.id, "exec-2", signal()), /manual recovery/);
  assert.equal(workspaces.materializations, 1);
  await service.close();
});

test("lease fencing prevents stale provider completion from overwriting new owner state", async () => {
  const { service, work, backend, repository, advance, now } = fixture();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let arrived!: () => void;
  const entered = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  backend.provisionGate = async () => {
    arrived();
    await gate;
  };
  const allocation = service.allocate(work.id, "exec-1", signal());
  await entered;
  advance(31000);
  const replacement = { workId: work.id, owner: "replacement" };
  assert.equal(repository.acquireEnvironmentLease(replacement, now(), now() + 30000), true);
  resume();
  await assert.rejects(allocation, /lease lost/);
  assert.equal(repository.getAllocation("exec-1")?.status, "allocating");
  repository.releaseEnvironmentLease(replacement);
  await service.reconcile(signal());
  assert.equal(backend.resources.size, 0);
  await service.close();
});

test("unsupported capabilities fail before materializing workspace", async () => {
  const { service, work, backend, workspaces } = fixture();
  backend.capabilities = () => ({
    exec: true,
    blueprint: "unsupported" as const,
    persistentVolume: false,
    cancellation: true,
    concurrentExec: false,
  });
  await assert.rejects(service.allocate(work.id, "exec-1", signal()), /persistent_volume/);
  assert.equal(workspaces.materializations, 0);
  await service.close();
});

test("effective backend defaults/enforcement changes invalidate idle reuse", async () => {
  const { service, work, backend } = fixture();
  const first = await service.allocate(work.id, "first", signal());
  await service.release("first", signal());
  backend.configurationKey = () => "new-enforcement-version";
  const next = await service.allocate(work.id, "second", signal());
  assert.notEqual(first.environment.id, next.environment.id);
  await service.close();
});

test("materialization and timeout policies validate explicit isolation and bounds", () => {
  const { work } = fixture();
  const policy = new IsolatedWorkMaterialization();
  assert.equal(policy.decide(work, null).action, "materialize");
  assert.equal(
    policy.decide(work, {
      id: "workspace",
      workId: "other",
      definitionId: "alpha",
      location: "path",
      artifactRef: null,
    }).action,
    "reject",
  );
  assert.throws(
    () => new BoundedEnvironmentTimeouts({ operationMs: 0, leaseMs: 30000, cleanupMs: 30000 }),
    /Environment timeouts/,
  );
  assert.equal(new BoundedEnvironmentTimeouts().limits().leaseMs, 30000);
});

test("a failing inspect is reported with its cause for the controller log, and the audit keeps a generic reason", async () => {
  const { service, work, backend, repository } = fixture();
  const first = await service.allocate(work.id, "exec-1", signal());
  backend.inspect = async () => {
    throw new Error('pods "overlord-env-1" is forbidden: User cannot get resource');
  };
  const report = await service.reconcile(signal());
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].instanceId, first.environment.id);
  assert.equal(report.errors[0].reason, "Environment reconciliation failed; retry required");
  assert.match(report.errors[0].cause!, /^Error: pods .* is forbidden/);
  assert.ok(
    repository.audits.every((audit) => !/forbidden/.test(JSON.stringify(audit))),
    "the cause stays out of the audit trail",
  );
  await service.close();
});

test("a failing inventory is reported with the cause and the backend it concerns", async () => {
  const { service, backend, repository } = fixture();
  backend.listManaged = async () => {
    throw new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
  };
  const report = await service.reconcile(signal());
  assert.equal(report.errors.length, 1);
  assert.equal(
    report.errors[0].reason,
    "Managed resource inventory/cleanup failed; retry required",
  );
  assert.match(report.errors[0].cause!, /^Error: Cannot connect to the Docker daemon/);
  assert.ok(
    repository.audits.every((audit) => !/Docker daemon/.test(JSON.stringify(audit))),
    "the cause stays out of the audit trail",
  );
  await service.close();
});

test("an outage is audited when it starts, not at every reconciliation", async () => {
  const { service, backend, repository } = fixture();
  const list = backend.listManaged;
  const down = async () => {
    throw new Error("unreachable");
  };
  const failures = () =>
    repository.audits.filter((audit) => JSON.stringify(audit).includes("inventory.failed")).length;
  backend.listManaged = down;
  await service.reconcile(signal());
  await service.reconcile(signal());
  assert.equal(failures(), 1);
  backend.listManaged = list;
  await service.reconcile(signal());
  backend.listManaged = down;
  await service.reconcile(signal());
  assert.equal(failures(), 2, "a new outage is a new row");
  await service.close();
});
