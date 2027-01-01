import assert from "node:assert/strict";
import test from "node:test";
import { KubeError, KubernetesWorkspaces } from "@overlord/kubernetes";
import type { WorkspaceManager } from "@overlord/core/application";
import type { Work, WorkspaceDefinition } from "@overlord/core/domain";
import { FakeKube } from "./fixtures/kube-fake.js";

const definition: WorkspaceDefinition = {
  id: "repo",
  provider: "kubernetes",
} as WorkspaceDefinition;
const work = (id = "work-1") => ({ id, route: { workspace: definition } }) as unknown as Work;
const signal = () => AbortSignal.timeout(5000);

function setup(options: Partial<ConstructorParameters<typeof KubernetesWorkspaces>[2]> = {}) {
  const kube = new FakeKube();
  const workspaces = new KubernetesWorkspaces(kube, "owner-a", {
    size: "10Gi",
    accessMode: "ReadWriteOnce",
    ...options,
  });
  return { kube, workspaces };
}

test("materialize creates one PVC per Work from the configuration and is idempotent", async () => {
  const { kube, workspaces } = setup({ storageClass: "fast", size: "20Gi" });
  const first = await workspaces.materialize(work(), definition, signal());
  const second = await workspaces.materialize(work(), definition, signal());
  assert.equal(kube.pvcs.size, 1);
  const pvc = [...kube.pvcs.values()][0];
  assert.equal(pvc.spec.storageClassName, "fast");
  assert.deepEqual(pvc.spec.accessModes, ["ReadWriteOnce"]);
  assert.equal(pvc.spec.resources.requests.storage, "20Gi");
  assert.equal(pvc.metadata.labels["overlord.io/archived"], "false");
  assert.equal(first.location, pvc.metadata.name);
  assert.equal(first.state, "ready");
  assert.equal(first.workId, "work-1");
  assert.deepEqual(second, first);
});

test("archive marks the PVC without deleting it and restore brings it back", async () => {
  const { kube, workspaces } = setup();
  const workspace = await workspaces.materialize(work(), definition, signal());
  const archived = await workspaces.archive(work(), workspace, signal());
  const [pvc] = [...kube.pvcs.values()];
  assert.equal(pvc.metadata.labels["overlord.io/archived"], "true");
  assert.equal(kube.pvcs.size, 1);
  assert.equal(archived.state, "archived");
  assert.equal(archived.location, workspace.location);
  const restored = await workspaces.restore(work(), archived, signal());
  assert.equal(pvc.metadata.labels["overlord.io/archived"], "false");
  assert.equal(restored?.state, "ready");
  assert.equal(restored?.artifactRef, null);
});

test("restore finds the existing claim; a missing one is an infrastructure failure", async () => {
  const { kube, workspaces } = setup();
  const workspace = await workspaces.materialize(work(), definition, signal());
  assert.deepEqual(await workspaces.restore(work(), workspace, signal()), workspace);
  kube.pvcs.clear();
  await assert.rejects(workspaces.restore(work(), workspace, signal()), { code: "infrastructure" });
});

test("a claim of another owner or definition is refused", async () => {
  const { kube, workspaces } = setup();
  await workspaces.materialize(work(), definition, signal());
  const other = new KubernetesWorkspaces(kube, "owner-b", {
    size: "1Gi",
    accessMode: "ReadWriteOnce",
  });
  await assert.rejects(other.materialize(work(), definition, signal()), {
    code: "policy_denied",
  });
  await assert.rejects(
    workspaces.materialize(work(), { ...definition, id: "other" } as WorkspaceDefinition, signal()),
    { code: "policy_denied" },
  );
});

test("finalize checks the claim and never deletes it", async () => {
  const { kube, workspaces } = setup();
  await workspaces.materialize(work(), definition, signal());
  await workspaces.finalize(work(), signal());
  assert.equal(kube.pvcs.size, 1);
  assert.ok(!kube.calls.includes("deletePvc"));
  kube.pvcs.clear();
  await assert.rejects(workspaces.finalize(work(), signal()), { code: "infrastructure" });
});

test("a PVC workspace is not shared across Task environments", () => {
  const { workspaces } = setup();
  assert.equal((workspaces as WorkspaceManager).sharesAcrossEnvironments?.(work()) ?? false, false);
});

test("a full storage quota makes the Work wait instead of failing", async () => {
  const { kube, workspaces } = setup();
  kube.createPvc = async () => {
    throw new KubeError(
      403,
      'persistentvolumeclaims "overlord-ws-x" is forbidden: exceeded quota: overlord-agents',
    );
  };
  await assert.rejects(workspaces.materialize(work(), definition, signal()), (error: Error) => {
    assert.equal(error.name, "CapacityUnavailable");
    assert.match(error.message, /free the folder of a closed Work/);
    return true;
  });
  kube.createPvc = async () => {
    throw new KubeError(403, "forbidden: User cannot create persistentvolumeclaims");
  };
  await assert.rejects(workspaces.materialize(work("work-2"), definition, signal()), {
    name: "KubeError",
  });
});
