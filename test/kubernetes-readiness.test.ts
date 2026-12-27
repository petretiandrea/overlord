import { builtinRuntimes } from "../src/runtimes.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentBlueprint } from "@overlord/core/domain";
import { KubernetesExecutionBackend } from "@overlord/kubernetes";
import { BackendCatalog } from "../src/backend-catalog.js";
import { spawnCheck } from "../src/spawn-check.js";
import { FakeKube } from "./fixtures/kube-fake.js";

const signal = () => AbortSignal.timeout(5000);
const blueprint: EnvironmentBlueprint = {
  base: "overlord-agent:test",
  initialize: [],
  setup: [],
  verify: [],
  timeoutMs: 1000,
  env: {},
  cache: false,
};
function setup() {
  const kube = new FakeKube();
  const backend = new KubernetesExecutionBackend("owner-a", {
    api: kube,
    serviceAccount: "agents",
  });
  return { kube, backend };
}

test("preflight with a complete Role reports the cluster permissions as ok", async () => {
  const { backend } = setup();
  const checks = await backend.preflight(signal());
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.id, "kubernetes-access");
  assert.equal(checks[0]!.status, "ok");
});

test("preflight with an incomplete Role lists every missing verb and does not throw", async () => {
  const { kube, backend } = setup();
  kube.denied.add("patch secrets");
  kube.denied.add("create pods/exec");
  const [check] = await backend.preflight(signal());
  assert.equal(check!.status, "problem");
  assert.match(check!.detail, /patch secrets/);
  assert.match(check!.detail, /create pods\/exec/);
  assert.doesNotMatch(check!.detail, /delete pods/);
  assert.ok(check!.fix);
});

test("environment dry-run: all three resources accepted gives ok", async () => {
  const { kube, backend } = setup();
  const [check] = await backend.preflightEnvironment(blueprint, signal());
  assert.equal(check!.id, "kubernetes-admission");
  assert.equal(check!.status, "ok");
  assert.deepEqual(kube.dryRuns.map((kind) => kind).sort(), [
    "PersistentVolumeClaim",
    "Pod",
    "Secret",
  ]);
  assert.equal(kube.pods.size, 0, "a dry-run never persists anything");
});

test("environment dry-run: a Pod rejected by admission is a problem with the reason", async () => {
  const { kube, backend } = setup();
  kube.rejectDryRun.set("Pod", {
    status: 403,
    message:
      'pods "x" is forbidden: violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false',
  });
  const [check] = await backend.preflightEnvironment(blueprint, signal());
  assert.equal(check!.status, "problem");
  assert.match(check!.detail, /violates PodSecurity "restricted:latest"/);
});

test("environment dry-run: a full quota is only a warning", async () => {
  const { kube, backend } = setup();
  kube.rejectDryRun.set("PersistentVolumeClaim", {
    status: 403,
    message:
      "persistentvolumeclaims is forbidden: exceeded quota: agents, requested: requests.storage=10Gi",
  });
  const [check] = await backend.preflightEnvironment(blueprint, signal());
  assert.equal(check!.status, "warning");
  assert.match(check!.detail, /exceeded quota/);
});

test("environment dry-run: a rejection beats a quota warning", async () => {
  const { kube, backend } = setup();
  kube.rejectDryRun.set("Secret", { status: 403, message: "exceeded quota: x" });
  kube.rejectDryRun.set("Pod", { status: 422, message: "Pod is invalid" });
  const checks = await backend.preflightEnvironment(blueprint, signal());
  assert.equal(checks[0]!.status, "problem");
});

test("the spawn check shows the dry-run verdict of the backend for the environment", async () => {
  const { kube, backend } = setup();
  kube.rejectDryRun.set("Pod", { status: 403, message: "violates PodSecurity restricted" });
  const catalog = new BackendCatalog([
    {
      key: "kubernetes",
      capabilities: {
        exec: true,
        blueprint: "required",
        persistentVolume: true,
        cancellation: true,
      },
      workspaceProvider: "kubernetes",
      preflightEnvironment: backend.preflightEnvironment.bind(backend),
    },
  ]);
  const result = await spawnCheck(
    {
      backends: catalog,
      environment: (id) => ({ id, backend: "kubernetes", blueprint, configuration: {} }),
      agents: () => [],
      execution: () => ({ allowedCredentials: [], allowedActions: [] }),
      runtimes: builtinRuntimes,
      loggedIn: async () => true,
      githubConfigured: () => true,
    },
    { environmentId: "env" },
    signal(),
  );
  const check = result.checks.find((entry) => entry.id === "kubernetes-admission");
  assert.equal(check?.status, "problem");
  assert.match(check!.detail, /PodSecurity/);
});

test("environment dry-run skips the PVC when the Role cannot create PVCs, without a false problem", async () => {
  const { kube, backend } = setup();
  kube.denied.add("create persistentvolumeclaims");
  const [check] = await backend.preflightEnvironment(blueprint, signal());
  assert.equal(check!.status, "ok");
  assert.deepEqual(kube.dryRuns.sort(), ["Pod", "Secret"]);
});
