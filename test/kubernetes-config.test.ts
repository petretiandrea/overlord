import assert from "node:assert/strict";
import test from "node:test";
import { BackendCatalog } from "../src/backend-catalog.js";
import { createKubernetes, parseKubernetesConfig } from "@overlord/kubernetes";
import { FakeKube } from "./fixtures/kube-fake.js";

test("kubernetes.json: defaults fill what the file leaves out", () => {
  const config = parseKubernetesConfig({ namespace: "agents" });
  assert.equal(config.namespace, "agents");
  assert.equal(config.pvc.size, "10Gi");
  assert.equal(config.pvc.accessMode, "ReadWriteOnce");
  assert.equal(config.pvc.storageClass, undefined);
  assert.equal(config.serviceAccount, "overlord-agents");
  assert.equal(config.networkPolicy.enabled, false);
  assert.deepEqual(config.imagePullSecrets, []);
  assert.equal(config.readyTimeoutSeconds, 300);
});

test("kubernetes.json: every documented key is read", () => {
  const config = parseKubernetesConfig({
    namespace: "agents",
    serviceAccount: "sa",
    pvc: { storageClass: "fast", size: "50Gi", accessMode: "ReadWriteOncePod", fsGroup: 2000 },
    resources: { cpus: "4", memory: "8g" },
    readyTimeoutSeconds: 60,
    networkPolicy: { enabled: true },
    imagePullSecrets: ["regcred"],
  });
  assert.equal(config.pvc.storageClass, "fast");
  assert.equal(config.pvc.fsGroup, 2000);
  assert.deepEqual(config.resources, { cpus: "4", memory: "8g" });
  assert.equal(config.networkPolicy.enabled, true);
  assert.deepEqual(config.imagePullSecrets, ["regcred"]);
});

test("kubernetes.json: invalid files are refused, with a reason", () => {
  for (const bad of [
    {},
    { namespace: "Not_DNS" },
    { namespace: "agents", pvc: { size: "ten" } },
    { namespace: "agents", pvc: { accessMode: "ReadWriteMany" } },
    { namespace: "agents", typo: true },
    { namespace: "agents", readyTimeoutSeconds: 0 },
    "text",
  ])
    assert.throws(() => parseKubernetesConfig(bad), /kubernetes\.json/);
});

test("registration pairs the kubernetes backend with its PVC workspace provider", () => {
  const wiring = createKubernetes(parseKubernetesConfig({ namespace: "agents" }), {
    owner: "owner-a",
    api: new FakeKube(),
  });
  const catalog = new BackendCatalog();
  catalog.register({
    key: wiring.key,
    capabilities: wiring.backend.capabilities(),
    workspaceProvider: wiring.workspaceProvider,
  });
  assert.deepEqual(
    catalog.list().map((entry) => [entry.key, entry.workspaceProvider]),
    [["kubernetes", "kubernetes"]],
  );
  assert.ok(wiring.workspaces);
});
