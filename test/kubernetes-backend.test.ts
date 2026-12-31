import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  CapacityUnavailable,
  EnvironmentError,
  InvalidEnvironmentDefinition,
} from "@overlord/core/domain";
import type { EnvironmentSpec } from "@overlord/core/application";
import { KubernetesExecutionBackend, podName, streamScript } from "@overlord/kubernetes";
import { FakeKube } from "./fixtures/kube-fake.js";

function spec(overrides: Partial<EnvironmentSpec> = {}): EnvironmentSpec {
  return {
    instanceId: randomUUID(),
    definition: {
      id: "node",
      version: 1,
      backend: "kubernetes",
      capabilities: ["exec"],
      configuration: {},
      blueprint: {
        base: "overlord-agent:test",
        initialize: [],
        setup: [],
        verify: [],
        timeoutMs: 1000,
        env: {},
        cache: false,
      },
    },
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
    ...overrides,
  };
}

function setup(options: Partial<ConstructorParameters<typeof KubernetesExecutionBackend>[1]> = {}) {
  const kube = new FakeKube();
  const backend = new KubernetesExecutionBackend("owner-a", {
    api: kube,
    serviceAccount: "agents",
    pollMs: 1,
    readyTimeoutMs: 200,
    retryDelayMs: 1,
    networkPolicies: true,
    ...options,
  });
  return { kube, backend };
}
const signal = () => AbortSignal.timeout(5000);
const command = (args: string[] = ["-c", "x"], extra = {}) => ({
  executable: "sh",
  args,
  cwd: "/workspace",
  environment: {},
  ...extra,
});

test("provision creates one Pod, is idempotent and reports ready", async () => {
  const { kube, backend } = setup();
  const request = spec();
  const first = await backend.provision(request, signal());
  const second = await backend.provision(request, signal());
  assert.equal(kube.pods.size, 1);
  assert.equal(first.state, "ready");
  assert.equal(first.providerResourceId, podName("owner-a", request.instanceId));
  assert.equal(second.providerResourceId, first.providerResourceId);
  const pod = kube.pods.get(first.providerResourceId)!;
  assert.equal(pod.spec.containers[0].image, "overlord-agent:test");
  assert.deepEqual(pod.spec.volumes[0].persistentVolumeClaim, { claimName: "pvc-1" });
});

test("provision refuses an existing Pod with another fingerprint or owner", async () => {
  const { kube, backend } = setup();
  const request = spec();
  await backend.provision(request, signal());
  await assert.rejects(
    backend.provision({ ...request, fingerprint: "other" }, signal()),
    (error) => error instanceof EnvironmentError && error.code === "policy_denied",
  );
  const pod = kube.pods.get(podName("owner-a", request.instanceId))!;
  pod.metadata.annotations["overlord.io/owner"] = "someone-else";
  await assert.rejects(
    backend.provision(request, signal()),
    (error) => error instanceof EnvironmentError && error.code === "policy_denied",
  );
});

test("provision: admission rejection (Pod Security, quota) is policy_denied", async () => {
  const { kube, backend } = setup();
  kube.rejectPods = { status: 403, message: 'violates PodSecurity "restricted:latest"' };
  await assert.rejects(
    backend.provision(spec(), signal()),
    (error) => error instanceof EnvironmentError && error.code === "policy_denied",
  );
});

test("provision: image errors fail at once, Unschedulable waits then times out", async () => {
  const bad = setup();
  bad.kube.podStatus = {
    phase: "Pending",
    containerStatuses: [{ state: { waiting: { reason: "ErrImagePull", message: "not found" } } }],
  };
  const started = Date.now();
  await assert.rejects(
    bad.backend.provision(spec(), signal()),
    (error) => error instanceof EnvironmentError && /ErrImagePull/.test(error.message),
  );
  assert.ok(Date.now() - started < 150, "no waiting for the timeout");

  const pending = setup();
  pending.kube.podStatus = {
    phase: "Pending",
    conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }],
  };
  await assert.rejects(
    pending.backend.provision(spec(), signal()),
    (error) => error instanceof EnvironmentError && error.code === "infrastructure",
  );
});

test("provision: Work Secret is created before the Pod, mounted, then owned by the Pod", async () => {
  const { kube, backend } = setup({ workSecret: () => ({ CLAUDE_TOKEN: "t0k3n" }) });
  const instance = await backend.provision(spec(), signal());
  assert.deepEqual(kube.calls.slice(0, 3), ["createSecret", "createPod", "patchSecret"]);
  const pod = kube.pods.get(instance.providerResourceId)!;
  const secret = [...kube.secrets.values()][0];
  assert.deepEqual(pod.spec.containers[0].envFrom, [{ secretRef: { name: secret.metadata.name } }]);
  assert.equal(
    secret.metadata.ownerReferences?.[0] &&
      (secret.metadata.ownerReferences[0] as { uid: string }).uid,
    pod.metadata.uid,
  );
  assert.equal(secret.stringData?.CLAUDE_TOKEN, "t0k3n");
  assert.ok(!JSON.stringify(pod).includes("t0k3n"), "no secret value in the Pod manifest");
});

test("provision: a rejected Pod removes the Secret it just created", async () => {
  const { kube, backend } = setup({ workSecret: () => ({ A: "1" }) });
  kube.rejectPods = { status: 403, message: "exceeded quota" };
  await assert.rejects(backend.provision(spec(), signal()));
  assert.equal(kube.secrets.size, 0);
});

test("inspect reports ready, terminating, unhealthy and terminated", async () => {
  const { kube, backend } = setup();
  const instance = await backend.provision(spec(), signal());
  assert.equal((await backend.inspect(instance, signal())).state, "ready");
  const pod = kube.pods.get(instance.providerResourceId)!;
  pod.status = { phase: "Failed" };
  assert.equal((await backend.inspect(instance, signal())).state, "unhealthy");
  pod.metadata.deletionTimestamp = "2026-01-01T00:00:00Z";
  assert.equal((await backend.inspect(instance, signal())).state, "terminating");
  kube.pods.clear();
  assert.equal((await backend.inspect(instance, signal())).state, "terminated");
});

test("destroy removes Pod and Secret and is idempotent", async () => {
  const { kube, backend } = setup({ workSecret: () => ({ A: "1" }) });
  const instance = await backend.provision(spec(), signal());
  await backend.destroy(instance, signal());
  await backend.destroy(instance, signal());
  assert.equal(kube.pods.size, 0);
  assert.equal(kube.secrets.size, 0);
});

test("listManaged lists this owner's Pods and sweeps only orphan Secrets", async () => {
  const { kube, backend } = setup({ workSecret: () => ({ A: "1" }), orphanGraceMs: 0 });
  const kept = await backend.provision(spec(), signal());
  const foreign = new KubernetesExecutionBackend("owner-b", {
    api: kube,
    serviceAccount: "agents",
    pollMs: 1,
    networkPolicies: true,
  });
  await foreign.provision(spec(), signal());
  kube.secrets.set("orphan", {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: "orphan",
      labels: {
        "overlord.io/owner": [...kube.pods.values()][0].metadata.labels["overlord.io/owner"],
      },
      creationTimestamp: "2020-01-01T00:00:00Z",
    },
    type: "Opaque",
    stringData: {},
  });
  const managed = await backend.listManaged(signal());
  assert.deepEqual(
    managed.map((instance) => instance.id),
    [kept.id],
  );
  assert.ok(!kube.secrets.has("orphan"), "orphan swept");
  assert.equal(kube.secrets.size, 1, "the owned Secret stays");
});

test("exec: env goes through stdin, never argv; output streams and exit code is returned", async () => {
  const { kube, backend } = setup();
  const instance = await backend.provision(spec(), signal());
  kube.next = { output: "line one\nline two\n", exitCode: 3 };
  const lines: string[] = [];
  const result = await backend.exec(
    instance,
    command(["-c", "run"], {
      environment: { OVERLORD_TOKEN: "tok-123" },
      input: "typed",
      onLine: (line: string) => lines.push(line),
    }),
    signal(),
  );
  assert.deepEqual(result, { exitCode: 3, output: "line one\nline two\n" });
  assert.deepEqual(lines, ["line one", "line two"]);
  assert.ok(!kube.argvLog.flat().join("\0").includes("tok-123"), "secret not in any argv");
  const [execution] = [...kube.executions.values()];
  assert.match(execution.stdin, /export OVERLORD_TOKEN='tok-123'/);
  assert.ok(execution.stdin.endsWith("\ntyped"));
  assert.deepEqual(execution.args.slice(3), ["sh", "-c", "run"]);
  assert.equal(execution.args[2], "/workspace");
});

test("exec: keys already in the Work Secret are not sent again", async () => {
  const { kube, backend } = setup({ workSecret: () => ({ STABLE: "s" }) });
  const instance = await backend.provision(spec(), signal());
  await backend.exec(
    instance,
    command(["x"], { environment: { STABLE: "s", PER_RUN: "p" } }),
    signal(),
  );
  const [execution] = [...kube.executions.values()];
  assert.ok(!execution.stdin.includes("STABLE"));
  assert.ok(execution.stdin.includes("PER_RUN"));
});

test("exec: a dropped stream is re-attached from the received offset, no duplicates", async () => {
  const { kube, backend } = setup();
  const instance = await backend.provision(spec(), signal());
  kube.next = { output: "0123456789abcdef\nsecond line\n", exitCode: 0 };
  kube.cuts = [5, 11];
  const lines: string[] = [];
  const result = await backend.exec(
    instance,
    command(["x"], { onLine: (line: string) => lines.push(line) }),
    signal(),
  );
  assert.equal(result.output, "0123456789abcdef\nsecond line\n");
  assert.deepEqual(lines, ["0123456789abcdef", "second line"]);
  assert.deepEqual(kube.streamOffsets, [0, 5, 16]);
});

test("exec: gives up with infrastructure when the stream never comes back", async () => {
  const { kube, backend } = setup({ maxReattach: 3 });
  const instance = await backend.provision(spec(), signal());
  kube.next = { output: "abcdef", exitCode: 0 };
  kube.cuts = [0, 0, 0, 0, 0, 0];
  await assert.rejects(
    backend.exec(instance, command(), signal()),
    (error) => error instanceof EnvironmentError && error.code === "infrastructure",
  );
});

test("exec: cancel kills the process group and keeps the Pod when the kill works", async () => {
  const { kube, backend } = setup();
  const instance = await backend.provision(spec(), signal());
  kube.next = { output: "started\n", hang: true };
  const controller = new AbortController();
  const running = backend.exec(
    instance,
    command(["x"], { onLine: () => controller.abort(new Error("stop")) }),
    controller.signal,
  );
  await assert.rejects(running, /stop/);
  assert.ok(kube.calls.includes("kill"));
  assert.equal(kube.pods.size, 1, "Pod survives");
});

test("exec: cancel destroys the Pod only when the kill fails", async () => {
  const { kube, backend } = setup();
  const instance = await backend.provision(spec(), signal());
  kube.next = { output: "started\n", hang: true };
  kube.killFails = true;
  const controller = new AbortController();
  const running = backend.exec(
    instance,
    command(["x"], { onLine: () => controller.abort(new Error("stop")) }),
    controller.signal,
  );
  await assert.rejects(running, /stop/);
  assert.equal(kube.pods.size, 0);
});

test("exec: validates cwd, executable and env names; not_found when the Pod is gone", async () => {
  const { kube, backend } = setup();
  const instance = await backend.provision(spec(), signal());
  const denied = (error: unknown) =>
    error instanceof EnvironmentError && error.code === "policy_denied";
  await assert.rejects(backend.exec(instance, command(["x"], { cwd: "/etc" }), signal()), denied);
  await assert.rejects(
    backend.exec(instance, command(["x"], { executable: "-rf" }), signal()),
    denied,
  );
  await assert.rejects(
    backend.exec(instance, command(["x"], { environment: { "a b": "1" } }), signal()),
    denied,
  );
  kube.pods.clear();
  await assert.rejects(
    backend.exec(instance, command(), signal()),
    (error) => error instanceof EnvironmentError && error.code === "not_found",
  );
});

test("capabilities, configurationKey and validateDefinition", () => {
  const { backend } = setup();
  assert.deepEqual(backend.capabilities(), {
    exec: true,
    blueprint: "required",
    persistentVolume: true,
    cancellation: true,
    concurrentExec: true,
    browser: true,
  });
  const definition = { ...spec().definition, network: "egress" as const };
  assert.deepEqual(backend.validateDefinition(definition), []);
  assert.ok(backend.validateDefinition({ ...definition, configuration: { nope: "x" } }).length > 0);
  assert.notEqual(
    backend.configurationKey(definition),
    backend.configurationKey({ ...definition, network: "isolated" }),
  );
});

test("provision gives the Pod the configured fsGroup for the workspace volume", async () => {
  const { kube, backend } = setup({ fsGroup: 2000 });
  const instance = await backend.provision(spec(), signal());
  assert.equal(kube.pods.get(instance.providerResourceId)!.spec.securityContext.fsGroup, 2000);
});

const scheduling = (message: string) => ({
  phase: "Pending",
  conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message }],
});
const rejects = (code: string, pattern: RegExp) => (error: unknown) =>
  error instanceof EnvironmentError && error.code === code && pattern.test(error.message);

test("provision: requests above the namespace ResourceQuota never fit: policy_denied, no Pod", async () => {
  const { kube, backend } = setup();
  kube.quotas = [{ metadata: { name: "q" }, spec: { hard: { "requests.memory": "2Gi" } } }];
  const request = spec();
  request.definition.blueprint!.memory = "4g";
  await assert.rejects(backend.provision(request, signal()), rejects("policy_denied", /quota/i));
  assert.ok(!kube.calls.includes("createPod"));
  kube.quotas = [{ metadata: { name: "q" }, spec: { hard: { "requests.cpu": "1500m" } } }];
  request.definition.blueprint!.memory = "1g";
  request.definition.blueprint!.cpus = "2";
  await assert.rejects(backend.provision(request, signal()), rejects("policy_denied", /quota/i));
  kube.quotas = [{ metadata: { name: "q" }, spec: { hard: { "requests.cpu": "2", pods: "5" } } }];
  assert.equal((await backend.provision(request, signal())).state, "ready");
});

test("provision: a quota that is full right now is a retryable infrastructure error", async () => {
  const { kube, backend } = setup();
  kube.rejectPods = {
    status: 403,
    message:
      'pods "x" is forbidden: exceeded quota: q, requested: requests.cpu=2, used: 4, limited: 4',
  };
  await assert.rejects(
    backend.provision(spec(), signal()),
    (error) => error instanceof CapacityUnavailable && /exceeded quota/.test(error.message),
  );
});

test("provision: Unschedulable past the timeout carries the scheduler message", async () => {
  const { kube, backend } = setup({ readyTimeoutMs: 30 });
  kube.podStatus = scheduling("0/3 nodes are available: 3 Insufficient cpu.");
  await assert.rejects(
    backend.provision(spec(), signal()),
    rejects("infrastructure", /Insufficient cpu/),
  );
});

test("provision: a Pod killed by its deadline while Pending reports the expiry", async () => {
  const { kube, backend } = setup();
  kube.podStatus = { phase: "Failed", reason: "DeadlineExceeded" };
  await assert.rejects(backend.provision(spec(), signal()), rejects("infrastructure", /expired/i));
});

test("exec: OOMKilled is infrastructure and tells to raise blueprint.memory", async () => {
  const { kube, backend } = setup();
  const instance = await backend.provision(spec(), signal());
  kube.pods.get(instance.providerResourceId)!.status = {
    phase: "Failed",
    containerStatuses: [{ state: { terminated: { reason: "OOMKilled", exitCode: 137 } } }],
  };
  await assert.rejects(
    backend.exec(instance, command(), signal()),
    rejects("infrastructure", /blueprint\.memory/),
  );
});

test("exec: Evicted and DeadlineExceeded while streaming are classified", async () => {
  for (const [status, pattern] of [
    [
      { phase: "Failed", reason: "Evicted", message: "The node was low on resource: memory." },
      /Evicted.*low on resource/,
    ],
    [{ phase: "Failed", reason: "DeadlineExceeded" }, /expired/i],
  ] as const) {
    const { kube, backend } = setup();
    const instance = await backend.provision(spec(), signal());
    kube.next = { output: "partial" };
    const original = kube.exec.bind(kube);
    kube.exec = async (request) => {
      if (request.argv[2] === streamScript) {
        kube.pods.get(instance.providerResourceId)!.status = status;
        return { kind: "lost" };
      }
      return original(request);
    };
    await assert.rejects(
      backend.exec(instance, command(), signal()),
      rejects("infrastructure", pattern),
    );
  }
});

test("provision: defaults come from the configuration, the blueprint overrides them", async () => {
  const { kube, backend } = setup({ defaults: { cpus: "1", memory: "512m" } });
  const plain = await backend.provision(spec(), signal());
  const limits = (name: string) => kube.pods.get(name)!.spec.containers[0].resources.limits;
  assert.equal(limits(plain.providerResourceId).cpu, "1");
  assert.equal(limits(plain.providerResourceId).memory, "512Mi");
  const request = spec();
  request.definition.blueprint!.cpus = "3";
  const own = await backend.provision(request, signal());
  assert.equal(limits(own.providerResourceId).cpu, "3");
  assert.equal(limits(own.providerResourceId).memory, "512Mi");
});

test("provision: a Pod never outlives expiresAt, Pending time included", async () => {
  const { kube, backend } = setup();
  const request = spec({ expiresAt: new Date(Date.now() + 90_000).toISOString() });
  const instance = await backend.provision(request, signal());
  const deadline = kube.pods.get(instance.providerResourceId)!.spec.activeDeadlineSeconds;
  assert.ok(deadline >= 85 && deadline <= 90, `deadline ${deadline}`);
});

test("validateDefinition rejects initialize and maxAgeHours, pointing at an image of their own in base", () => {
  const { backend } = setup({ networkPolicies: true });
  const definition = spec().definition;
  const blueprint = definition.blueprint!;
  const withSteps = backend.validateDefinition({
    ...definition,
    blueprint: { ...blueprint, initialize: ["apt-get install go"] },
  });
  assert.equal(withSteps.length, 1);
  assert.match(withSteps[0], /initialize/);
  assert.match(withSteps[0], /base/);
  const withAge = backend.validateDefinition({
    ...definition,
    blueprint: { ...blueprint, maxAgeHours: 24 },
  });
  assert.equal(withAge.length, 1);
  assert.match(withAge[0], /maxAgeHours/);
  assert.match(withAge[0], /base/);
});

test("provision: imagePullSecrets from the configuration land on the Pod", async () => {
  const { kube, backend } = setup({ imagePullSecrets: ["registry-a", "registry-b"] });
  const request = spec();
  const instance = await backend.provision(request, signal());
  assert.deepEqual(kube.pods.get(instance.providerResourceId)!.spec.imagePullSecrets, [
    { name: "registry-a" },
    { name: "registry-b" },
  ]);
  const plain = setup();
  const other = await plain.backend.provision(spec(), signal());
  assert.equal(plain.kube.pods.get(other.providerResourceId)!.spec.imagePullSecrets, undefined);
});

test("isolated is refused without NetworkPolicies and accepted with them (ADR 0011)", () => {
  const definition = spec().definition; // no network declared means isolated
  const refused = setup({ networkPolicies: false }).backend.validateDefinition(definition);
  assert.equal(refused.length, 1);
  assert.match(refused[0], /isolated/);
  assert.match(refused[0], /networkPolicy\.enabled/);
  assert.ok(
    setup({ networkPolicies: false }).backend.validateDefinition({
      ...definition,
      network: "isolated",
    }).length > 0,
  );
  const enabled = setup({ networkPolicies: true }).backend;
  assert.deepEqual(enabled.validateDefinition(definition), []);
  assert.deepEqual(enabled.validateDefinition({ ...definition, network: "egress" }), []);
});

test("provision marks the Pod with the network mode and creates no NetworkPolicy", async () => {
  const { kube, backend } = setup({ networkPolicies: true });
  const request = spec();
  await backend.provision(
    { ...request, definition: { ...request.definition, network: "egress" } },
    signal(),
  );
  assert.equal([...kube.pods.values()][0].metadata.labels["overlord.io/network"], "egress");
  const other = setup({ networkPolicies: true });
  await other.backend.provision(spec(), signal());
  assert.equal([...other.kube.pods.values()][0].metadata.labels["overlord.io/network"], "isolated");
});

test("provision refuses an isolated environment when NetworkPolicies are off", async () => {
  const { kube, backend } = setup({ networkPolicies: false }); // spec() declares no network: isolated
  await assert.rejects(
    backend.provision(spec(), signal()),
    (error: unknown) =>
      error instanceof EnvironmentError &&
      error.code === "policy_denied" &&
      /networkPolicy\.enabled/.test(error.message),
  );
  assert.equal(kube.pods.size, 0, "no Pod without the policy that isolates it");
});

test("an environment without a blueprint is reported as an invalid definition", () => {
  const { backend } = setup();
  assert.throws(
    () =>
      backend.configurationKey({
        id: "e",
        version: 1,
        backend: "kubernetes",
        capabilities: ["exec"],
        configuration: {},
      }),
    InvalidEnvironmentDefinition,
  );
});

test("provision: an environment on another tag of the agent image runs this release's", async () => {
  const agentImage = "ghcr.io/acme/overlord-agent:1.61.0";
  const { kube, backend } = setup({ agentImage });
  const on = (base: string) => {
    const request = spec();
    request.definition.blueprint = { ...request.definition.blueprint!, base };
    return request;
  };
  const image = async (base: string) => {
    const instance = await backend.provision(on(base), signal());
    return kube.pods.get(instance.providerResourceId)!.spec.containers[0].image;
  };
  assert.equal(await image("ghcr.io/acme/overlord-agent:1.30.1"), agentImage);
  assert.equal(await image("ghcr.io/acme/overlord-agent:1.30.1-go"), `${agentImage}-go`);
  assert.equal(await image("ghcr.io/acme/team-image:2"), "ghcr.io/acme/team-image:2");
});
