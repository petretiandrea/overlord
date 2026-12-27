import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPod,
  podName,
  podState,
  type PodManifest,
  type PodSpecInput,
} from "@overlord/kubernetes";

const instance = {
  id: "11111111-2222-3333-4444-555555555555",
  backend: "kubernetes",
  providerResourceId: "",
  definitionId: "node",
  definitionVersion: 1,
  fingerprint: "spec-v1",
  scope: { kind: "work" as const, key: "work-1", tenantId: "tenant" },
  state: "ready" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T01:00:00.000Z",
};

const input: PodSpecInput = {
  owner: "installation-a",
  instance,
  image: "overlord-agent:test",
  serviceAccount: "overlord-agents",
  workspaceClaim: "work-1-workspace",
  env: { FOO: "bar" },
  cache: false,
  network: "egress",
  now: Date.parse("2026-01-01T00:00:00.000Z"),
};

test("podName is deterministic, DNS-safe and depends on owner and instance", () => {
  const name = podName("installation-a", instance.id);
  assert.equal(name, podName("installation-a", instance.id));
  assert.match(name, /^overlord-[0-9a-f]{10}-[0-9a-f]{20}$/);
  assert.notEqual(name, podName("installation-b", instance.id));
  assert.notEqual(name, podName("installation-a", "other"));
});

test("buildPod: bare Pod, never restarted, labelled, deadline from expiresAt", () => {
  const pod = buildPod(input);
  assert.equal(pod.metadata.name, podName("installation-a", instance.id));
  assert.equal(pod.spec.restartPolicy, "Never");
  assert.equal(pod.spec.activeDeadlineSeconds, 3600);
  assert.equal(pod.metadata.ownerReferences, undefined);
  assert.match(pod.metadata.labels["overlord.io/owner"], /^[0-9a-f]{16}$/);
  assert.match(pod.metadata.labels["overlord.io/instance"], /^[0-9a-f]{20}$/);
  assert.deepEqual(JSON.parse(pod.metadata.annotations["overlord.io/instance"]), instance);
  assert.equal(pod.metadata.annotations["overlord.io/owner"], "installation-a");
});

test("buildPod: restricted-compatible security context without a fixed UID", () => {
  const pod = buildPod(input);
  const container = pod.spec.containers[0];
  assert.equal(pod.spec.securityContext?.runAsNonRoot, true);
  assert.deepEqual(pod.spec.securityContext?.seccompProfile, { type: "RuntimeDefault" });
  assert.equal(container.securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(container.securityContext.capabilities, { drop: ["ALL"] });
  assert.equal(pod.spec.automountServiceAccountToken, false);
  const text = JSON.stringify(pod);
  assert.ok(!/runAsUser|runAsGroup|fsGroup/.test(text), "no fixed UID/GID");
});

test("buildPod: workspace PVC at /workspace, emptyDir for /tmp and home", () => {
  const pod = buildPod(input);
  const mounts = Object.fromEntries(
    pod.spec.containers[0].volumeMounts.map((mount) => [mount.mountPath, mount.name]),
  );
  assert.deepEqual(Object.keys(mounts).sort(), ["/home/overlord", "/tmp", "/workspace"]);
  const volume = (name: string) => pod.spec.volumes.find((candidate) => candidate.name === name)!;
  assert.deepEqual(volume(mounts["/workspace"]).persistentVolumeClaim, {
    claimName: "work-1-workspace",
  });
  assert.ok(volume(mounts["/tmp"]).emptyDir);
  assert.ok(volume(mounts["/home/overlord"]).emptyDir);
  assert.equal(pod.spec.containers[0].workingDir, "/workspace");
});

test("buildPod: blueprint cache becomes a per-environment emptyDir with cache variables", () => {
  const pod = buildPod({ ...input, cache: true });
  const container = pod.spec.containers[0];
  assert.ok(container.volumeMounts.some((mount) => mount.mountPath === "/cache"));
  assert.ok(container.env.some((entry) => entry.name === "NPM_CONFIG_CACHE"));
  assert.ok(!buildPod(input).spec.containers[0].env.some((e) => e.name === "NPM_CONFIG_CACHE"));
  assert.ok(container.env.some((entry) => entry.name === "FOO" && entry.value === "bar"));
});

test("buildPod: Work Secret mounted with envFrom only when present", () => {
  assert.equal(buildPod(input).spec.containers[0].envFrom, undefined);
  const pod = buildPod({ ...input, secretName: "overlord-s" });
  assert.deepEqual(pod.spec.containers[0].envFrom, [{ secretRef: { name: "overlord-s" } }]);
});

test("buildPod: Guaranteed QoS, requests equal limits for cpu, memory and ephemeral storage", () => {
  const pod = buildPod({ ...input, cpus: "3", memory: "6g" });
  const { requests, limits } = pod.spec.containers[0].resources;
  assert.deepEqual(requests, limits);
  assert.equal(limits.cpu, "3");
  assert.equal(limits.memory, "6Gi");
  assert.ok(limits["ephemeral-storage"]);
});

test("buildPod: without a blueprint value the default is 2 CPU / 4Gi like Docker", () => {
  const { limits } = buildPod(input).spec.containers[0].resources;
  assert.equal(limits.cpu, "2");
  assert.equal(limits.memory, "4Gi");
});

test("buildPod: ephemeral storage is the sum of the /tmp and /cache sizeLimits plus the margin", () => {
  const storage = { tmpMi: 100, cacheMi: 200, marginMi: 50 };
  const withCache = buildPod({ ...input, cache: true, storage });
  const volume = (name: string) => withCache.spec.volumes.find((v) => v.name === name)!;
  assert.deepEqual(volume("tmp").emptyDir, { sizeLimit: "100Mi" });
  assert.deepEqual(volume("cache").emptyDir, { sizeLimit: "200Mi" });
  assert.equal(withCache.spec.containers[0].resources.limits["ephemeral-storage"], "350Mi");
  const without = buildPod({ ...input, storage });
  assert.equal(without.spec.containers[0].resources.limits["ephemeral-storage"], "150Mi");
});

test("buildPod: the container sleeps until expiry like the Docker backend", () => {
  const command = buildPod(input).spec.containers[0].command;
  assert.deepEqual(command.slice(0, 2), ["/bin/sh", "-c"]);
  assert.match(command[2], /sleep/);
  assert.equal(command[4], String(Date.parse(instance.expiresAt) / 1000));
});

function pod(status: PodManifest["status"], extra: Partial<PodManifest["metadata"]> = {}) {
  return { ...buildPod(input), metadata: { ...buildPod(input).metadata, ...extra }, status };
}

test("podState maps Pod status to environment states", () => {
  const ready = [{ type: "Ready", status: "True" }];
  assert.equal(podState(undefined), "terminated");
  assert.equal(podState(pod({ phase: "Running", conditions: ready })), "ready");
  assert.equal(podState(pod({ phase: "Running", conditions: [] })), "unhealthy");
  assert.equal(podState(pod({ phase: "Pending" })), "unhealthy");
  assert.equal(podState(pod({ phase: "Failed" })), "unhealthy");
  assert.equal(podState(pod({ phase: "Succeeded" })), "unhealthy");
  assert.equal(
    podState(pod({ phase: "Running", conditions: ready }, { deletionTimestamp: "2026-01-01" })),
    "terminating",
  );
});

test("buildPod: fsGroup makes the PVC writable without a fixed UID", () => {
  const pod = buildPod({ ...input, fsGroup: 2000 });
  assert.equal(pod.spec.securityContext.fsGroup, 2000);
  assert.equal(pod.spec.securityContext.fsGroupChangePolicy, "OnRootMismatch");
  assert.equal(pod.spec.securityContext.runAsNonRoot, true);
  assert.equal("runAsUser" in pod.spec.securityContext, false);
  // Left out, the platform decides (OpenShift assigns a group from the namespace range).
  assert.equal("fsGroup" in buildPod(input).spec.securityContext, false);
});

test("buildPod: marks the Pod with its network mode for the chart's NetworkPolicies", () => {
  assert.equal(
    buildPod({ ...input, network: "egress" }).metadata.labels["overlord.io/network"],
    "egress",
  );
  assert.equal(
    buildPod({ ...input, network: "isolated" }).metadata.labels["overlord.io/network"],
    "isolated",
  );
});

test("buildPod: a CPU burst ceiling raises only the CPU limit, never the request", () => {
  const { requests, limits } = buildPod({ ...input, cpus: "500m", cpuLimit: "1" }).spec
    .containers[0].resources;
  assert.equal(requests.cpu, "500m");
  assert.equal(limits.cpu, "1");
  assert.equal(limits.memory, requests.memory);
  assert.equal(limits["ephemeral-storage"], requests["ephemeral-storage"]);
});

test("buildPod: a ceiling that is not above the request is ignored", () => {
  for (const cpuLimit of ["500m", "0.25", "250m"]) {
    const { requests, limits } = buildPod({ ...input, cpus: "500m", cpuLimit }).spec.containers[0]
      .resources;
    assert.deepEqual(requests, limits);
  }
});
