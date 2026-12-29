import assert from "node:assert/strict";
import test from "node:test";
import { BackendCatalog, backendEntry } from "../src/backend-catalog.js";
import { createKubernetes, kubernetesBackend, parseKubernetesConfig } from "@overlord/kubernetes";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeBackends } from "../src/compose-backends.js";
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
  assert.equal(config.resources.cpus, "4");
  assert.equal(config.resources.memory, "8g");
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

test("kubernetes.json: ephemeral storage sizes reach the Pod of an environment", async () => {
  const config = parseKubernetesConfig({
    namespace: "agents",
    resources: { tmpSizeLimit: "2Gi", cacheSizeLimit: "3Gi", logMargin: "256Mi" },
    networkPolicy: { enabled: true },
  });
  assert.equal(config.resources.tmpSizeLimit, "2Gi");
  const kube = new FakeKube();
  const wiring = createKubernetes(config, { owner: "owner-a", api: kube });
  const definition = {
    id: "node",
    version: 1,
    backend: "kubernetes",
    capabilities: ["exec"],
    configuration: {},
    blueprint: {
      base: "agent:1",
      initialize: [],
      setup: [],
      verify: [],
      timeoutMs: 1000,
      env: {},
      cache: true,
    },
  };
  await wiring.backend.provision(
    {
      instanceId: "00000000-0000-4000-8000-000000000001",
      definition,
      scope: { kind: "work", key: "work-1", tenantId: "tenant" },
      fingerprint: "v1",
      expiresAt: new Date(Date.now() + 120000).toISOString(),
      workspace: {
        id: "w",
        workId: "work-1",
        definitionId: "repo",
        location: "pvc-1",
        artifactRef: null,
      },
    } as never,
    AbortSignal.timeout(5000),
  );
  const pod = [...kube.pods.values()][0];
  const sizes = Object.fromEntries(pod.spec.volumes.map((v) => [v.name, v.emptyDir?.sizeLimit]));
  assert.equal(sizes.tmp, "2048Mi");
  assert.equal(sizes.cache, "3072Mi");
  assert.equal(
    pod.spec.containers[0].resources.limits["ephemeral-storage"],
    `${2048 + 3072 + 256}Mi`,
  );
});

test("kubernetes.json: invalid storage sizes are refused", () => {
  assert.throws(
    () => parseKubernetesConfig({ namespace: "agents", resources: { tmpSizeLimit: "big" } }),
    /tmpSizeLimit/,
  );
});

test("registration brings the image port and the toolchain variants of the agent image", () => {
  const wiring = createKubernetes(
    parseKubernetesConfig({ namespace: "agents", agentImage: "ghcr.io/acme/agent:1.0.0" }),
    { owner: "owner-a", api: new FakeKube() },
  );
  assert.ok(wiring.images, "image port");
  assert.deepEqual(wiring.toolchainVariants, { agentImage: "ghcr.io/acme/agent:1.0.0" });
  const without = createKubernetes(parseKubernetesConfig({ namespace: "agents" }), {
    owner: "owner-a",
    api: new FakeKube(),
  });
  assert.ok(without.images);
  assert.equal(without.toolchainVariants, undefined);
});

test("the catalog entry of the kubernetes backend carries the image port and the variants", () => {
  const wiring = createKubernetes(
    parseKubernetesConfig({ namespace: "agents", agentImage: "ghcr.io/acme/agent:1.0.0" }),
    { owner: "owner-a", api: new FakeKube() },
  );
  const entry = backendEntry(wiring.key, wiring.backend, {
    workspaceProvider: wiring.workspaceProvider,
    images: wiring.images,
    toolchainVariants: wiring.toolchainVariants,
  });
  assert.equal(entry.images, wiring.images);
  assert.deepEqual(entry.toolchainVariants, { agentImage: "ghcr.io/acme/agent:1.0.0" });
  assert.equal(entry.workspaceProvider, "kubernetes");
});

test("composing from kubernetes.json registers the image port and the variants", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "overlord-kube-compose-"));
  try {
    const tokenFile = join(dataDir, "token");
    await writeFile(tokenFile, "token");
    await writeFile(
      join(dataDir, "kubernetes.json"),
      JSON.stringify({
        namespace: "agents",
        agentImage: "ghcr.io/acme/agent:1.0.0",
        apiServer: { url: "http://127.0.0.1:1", tokenFile },
      }),
    );
    const { backends, workspaces, catalog } = await composeBackends(
      [kubernetesBackend],
      {
        owner: "owner-a",
        dataDir,
        workspaceRoot: join(dataDir, "v2-workspaces"),
        bundledImage: { tag: "base:test", directory: dataDir },
        allowNetworkEgress: () => false,
        env: () => undefined,
      },
      () => true,
    );
    const entry = catalog.get("kubernetes")!;
    assert.ok(backends.has("kubernetes") && workspaces.has("kubernetes"));
    assert.ok(entry.images);
    assert.deepEqual(entry.toolchainVariants, { agentImage: "ghcr.io/acme/agent:1.0.0" });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("kubernetes.json: a fraction of a CPU is accepted, as 0.5 or 500m", () => {
  for (const cpus of ["0.5", "0.25", "500m", "1.5"]) {
    const config = parseKubernetesConfig({
      namespace: "agents",
      serviceAccount: "sa",
      resources: { cpus, memory: "4g" },
    });
    assert.equal(config.resources.cpus, cpus);
  }
  for (const cpus of ["0", "0m", "half", "1Gi"]) {
    assert.throws(
      () =>
        parseKubernetesConfig({
          namespace: "agents",
          serviceAccount: "sa",
          resources: { cpus, memory: "4g" },
        }),
      /resources.cpus/,
    );
  }
});
