import { memoryStores } from "./fixtures/memory.js";
import { forceStatus } from "./fixtures/work-status.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { EnvironmentService, IngestEvent } from "@overlord/core/application";
import { EnvironmentError, ArchiveClosedWorkspaces } from "@overlord/core/domain";
import type { Work, WorkspaceInstance } from "@overlord/core/domain";
import { KubernetesWorkspaces } from "@overlord/kubernetes";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";
import {
  FakeBackend,
  FakeWorkspaces,
  MemoryEnvironmentRepository,
} from "./fixtures/environments.js";
import { FakeKube } from "./fixtures/kube-fake.js";

const signal = () => AbortSignal.timeout(10000);
const hour = 3_600_000;

class ReleasableWorkspaces extends FakeWorkspaces {
  readonly released: string[] = [];
  async archive(work: Work, workspace: WorkspaceInstance) {
    return { ...workspace, state: "archived" as const, artifactRef: `/archive/${work.id}` };
  }
  async release(work: Work) {
    this.released.push(work.id);
    this.data.delete(work.id);
  }
}

function fixture(releaseAfterMs = 24 * hour) {
  const source = new MemoryIngestionRepository();
  new IngestEvent(memoryStores(source), config(), randomUUID).execute(event());
  const work = source.works[0];
  const openStatus = work.status;
  delete work.route.policies.workspaceRetention;
  const repository = new MemoryEnvironmentRepository();
  repository.works.set(work.id, work);
  let now = Date.now();
  const workspaces = new ReleasableWorkspaces();
  const service = new EnvironmentService({
    stores: memoryStores(repository),
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces,
    newId: randomUUID,
    hash: (value) => value,
    clock: () => now,
    retention: new ArchiveClosedWorkspaces(hour, releaseAfterMs),
  });
  return {
    repository,
    service,
    work,
    workspaces,
    advance: (ms: number) => {
      now += ms;
    },
    reopen: () => {
      forceStatus(work, openStatus);
      work.closedAt = undefined;
    },
    close: () => {
      forceStatus(work, "completed");
      work.closedAt = new Date(now).toISOString();
    },
  };
}

test("a closed Work's workspace is archived, then released, and a reopened Work gets a new one", async () => {
  const { repository, service, work, workspaces, advance, close, reopen } = fixture();
  try {
    await service.allocate(work.id, "one", signal());
    await service.release("one", signal());
    await assert.rejects(service.releaseWorkspace(work.id, signal()), /Close Work/);
    close();
    await service.finalizeWork(work.id, signal());

    advance(2 * hour);
    let result = await service.retainClosedWorkspaces(signal());
    assert.deepEqual(result, { archived: [work.id], released: [], errors: [] });
    assert.equal(repository.getWorkspaceInstance(work.id)?.state, "archived");

    advance(25 * hour);
    result = await service.retainClosedWorkspaces(signal());
    assert.deepEqual(result, { archived: [], released: [work.id], errors: [] });
    assert.deepEqual(workspaces.released, [work.id]);
    assert.equal(repository.getWorkspaceInstance(work.id), null);
    assert.ok(
      service.auditLog(work.id).some((line) => line.action === "workspace.release"),
      "the release is audited",
    );

    reopen();
    const before = workspaces.materializations;
    await service.allocate(work.id, "two", signal());
    assert.equal(workspaces.materializations, before + 1);
  } finally {
    await service.close();
  }
});

test("a workspace that was not archived is never released, and nothing is released early", async () => {
  const { service, work, workspaces, advance, close } = fixture();
  try {
    await service.allocate(work.id, "one", signal());
    await service.release("one", signal());
    close();
    await service.finalizeWork(work.id, signal());
    await assert.rejects(service.releaseWorkspace(work.id, signal()), /Archive the workspace/);
    advance(2 * hour);
    await service.archiveWorkspace(work.id, signal());
    await assert.rejects(service.releaseWorkspace(work.id, signal()), /Within release period/);
    assert.deepEqual(workspaces.released, []);
    await service.releaseWorkspace(work.id, signal(), true);
    assert.deepEqual(workspaces.released, [work.id]);
  } finally {
    await service.close();
  }
});

test("the release policy needs an archived workspace of a closed Work without live compute", () => {
  const { work } = fixture();
  const policy = new ArchiveClosedWorkspaces(hour, 10 * hour);
  const workspace = {
    id: "ws",
    workId: work.id,
    definitionId: "alpha",
    location: "/repo",
    artifactRef: "/archive",
    state: "archived" as const,
  };
  const closedAt = new Date(0).toISOString();
  assert.equal(policy.release(work, workspace, false, 99 * hour).release, false, "Work still open");
  forceStatus(work, "completed");
  work.closedAt = closedAt;
  assert.equal(policy.release(work, workspace, true, 99 * hour).release, false, "live compute");
  assert.equal(policy.release(work, workspace, false, 9 * hour).release, false, "too early");
  assert.equal(policy.release(work, workspace, false, 10 * hour).release, true);
  assert.equal(
    policy.release(work, { ...workspace, artifactRef: null, state: "ready" }, false, 99 * hour)
      .release,
    false,
    "not archived",
  );
});

const definition = { id: "repo", provider: "kubernetes" } as never;
const k8sWork = { id: "work-1", route: { workspace: definition } } as unknown as Work;

test("Kubernetes release deletes only an archived claim and tolerates one that is gone", async () => {
  const kube = new FakeKube();
  const workspaces = new KubernetesWorkspaces(kube, "owner-a", {
    size: "10Gi",
    accessMode: "ReadWriteOnce",
  });
  const workspace = await workspaces.materialize(k8sWork, definition, signal());
  await assert.rejects(workspaces.release(k8sWork, workspace, signal()), (error: unknown) => {
    assert.ok(error instanceof EnvironmentError);
    return error.code === "conflict";
  });
  assert.equal(kube.pvcs.size, 1, "an active claim is kept");
  const archived = await workspaces.archive(k8sWork, workspace, signal());
  await workspaces.release(k8sWork, archived, signal());
  assert.equal(kube.pvcs.size, 0);
  await workspaces.release(k8sWork, archived, signal());
  const other = new KubernetesWorkspaces(kube, "owner-b", {
    size: "10Gi",
    accessMode: "ReadWriteOnce",
  });
  const foreign = await other.materialize(k8sWork, definition, signal());
  const foreignArchived = await other.archive(k8sWork, foreign, signal());
  await assert.rejects(workspaces.release(k8sWork, foreignArchived, signal()), {
    code: "policy_denied",
  });
  assert.equal(kube.pvcs.size, 1, "another owner's claim is kept");
});

test("freeing a closed Work's workspace archives and releases it at once, and refuses an open Work", async () => {
  const { repository, service, work, workspaces, close } = fixture();
  try {
    await service.allocate(work.id, "one", signal());
    await service.release("one", signal());
    await assert.rejects(service.freeWorkspace(work.id, signal()), /Close Work/);
    assert.deepEqual(workspaces.released, []);

    close();
    await service.finalizeWork(work.id, signal());
    await service.freeWorkspace(work.id, signal());
    assert.deepEqual(workspaces.released, [work.id]);
    assert.equal(repository.getWorkspaceInstance(work.id), null);
    const actions = service.auditLog(work.id).map((line) => line.action);
    assert.ok(actions.includes("workspace.archive") && actions.includes("workspace.release"));
    await assert.rejects(service.freeWorkspace(work.id, signal()), { code: "not_found" });
  } finally {
    await service.close();
  }
});
