import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { EnvironmentError } from "@overlord/core/domain";
import type { EnvironmentSpec } from "@overlord/core/application";
import {
  HttpKubeApi,
  KubeError,
  KubernetesExecutionBackend,
  KubernetesWorkspaces,
  buildPod,
  claimName,
} from "@overlord/kubernetes";
import type { Work, WorkspaceDefinition } from "@overlord/core/domain";
import { executionBackendContract, type BackendFixture } from "./fixtures/backend-contract.js";

/**
 * Contract suite of the Kubernetes backend on a real cluster (ADR 0013). Needs kind plus the
 * variables printed by test/kubernetes/prepare.sh; the CI job `kubernetes` provides both.
 */
const enabled = process.env.OVERLORD_K8S_TEST === "1";
const env = (name: string) => process.env[name] ?? "";
const namespace = env("OVERLORD_K8S_NAMESPACE");

const config = () => ({
  server: env("OVERLORD_K8S_SERVER"),
  token: env("OVERLORD_K8S_TOKEN"),
  ca: enabled ? readFileSync(env("OVERLORD_K8S_CA_FILE"), "utf8") : undefined,
  namespace,
});

/** Cluster-admin side of the fixture (the kind kubeconfig): the backend itself never uses it. */
function kubectl(args: string[], input?: string) {
  const result = spawnSync("kubectl", args, { input, encoding: "utf8" });
  assert.equal(result.status, 0, `kubectl ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** Prints what the cluster says about a failed test, since the bare error rarely does. */
function dumpClusterState(claim: string) {
  const run = (args: string[]) => {
    const r = spawnSync("kubectl", args, { encoding: "utf8" });
    console.error(`$ kubectl ${args.join(" ")}\n${r.stdout}${r.stderr}`);
  };
  run(["get", "pods,pvc", "-n", namespace, "-o", "wide"]);
  run(["describe", "pods", "-n", namespace]);
  run(["describe", "pvc", claim, "-n", namespace]);
  run(["get", "events", "-n", namespace, "--sort-by=.lastTimestamp"]);
  run(["get", "storageclass", "-o", "yaml"]);
}

async function fixture(
  workSecret?: ConstructorParameters<typeof KubernetesExecutionBackend>[1]["workSecret"],
  apiConfig = config(),
): Promise<BackendFixture & { claim: string }> {
  const claim = `pvc-${randomUUID().slice(0, 8)}`;
  kubectl(
    ["apply", "-n", namespace, "-f", "-"],
    JSON.stringify({
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: claim },
      spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "64Mi" } } },
    }),
  );
  return {
    claim,
    backend: new KubernetesExecutionBackend(owner, {
      api: new HttpKubeApi(apiConfig),
      serviceAccount: env("OVERLORD_K8S_SERVICE_ACCOUNT"),
      networkPolicies: true, // prepare.sh installs the chart policies
      workSecret,
      // The 2 CPU / 4Gi default would not let the suite's Pods fit a small kind node.
      defaults: { cpus: "250m", memory: "256Mi" },
    }),
    backendKey: "kubernetes",
    image: env("OVERLORD_K8S_IMAGE"),
    workspace: {
      id: "workspace",
      workId: "work-1",
      definitionId: "repo",
      location: claim,
      artifactRef: null,
    },
    dispose: async () => {
      kubectl(["delete", "pvc", claim, "-n", namespace, "--wait=false", "--ignore-not-found"]);
    },
  };
}
const owner = `test-${randomUUID()}`;

executionBackendContract("Kubernetes", () => fixture(), enabled);

const spec = (f: BackendFixture): EnvironmentSpec => ({
  instanceId: randomUUID(),
  definition: {
    id: "node",
    version: 1,
    backend: "kubernetes",
    capabilities: ["exec"],
    configuration: {},
    blueprint: {
      base: f.image!,
      initialize: [],
      setup: [],
      verify: [],
      timeoutMs: 1000,
      env: {},
      cache: false,
    },
  },
  scope: { kind: "work", key: "work-1", tenantId: "tenant" },
  fingerprint: "k8s-v1",
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
  workspace: f.workspace,
});
const signal = () => AbortSignal.timeout(120_000);

async function cleanup(f: BackendFixture) {
  for (const resource of await f.backend.listManaged(signal()))
    await f.backend.destroy(resource, signal());
  await f.dispose();
}

test(
  "Kubernetes: provision is idempotent, one Pod for one instanceId",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    try {
      const request = spec(f);
      const [a, b] = await Promise.all([
        f.backend.provision(request, signal()),
        f.backend.provision(request, signal()),
      ]);
      assert.equal(a.providerResourceId, b.providerResourceId);
      const pods = JSON.parse(kubectl(["get", "pods", "-n", namespace, "-o", "json"])).items;
      assert.equal(
        pods.filter(
          (pod: { metadata: { name: string } }) => pod.metadata.name === a.providerResourceId,
        ).length,
        1,
      );
    } finally {
      await cleanup(f);
    }
  },
);

test(
  "Kubernetes: Pod Security restricted refuses a non-conforming Pod",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    try {
      const request = spec(f);
      const instance = await f.backend.provision(request, signal());
      const pod = buildPod({
        owner,
        instance: { ...instance, id: randomUUID() },
        image: f.image!,
        serviceAccount: env("OVERLORD_K8S_SERVICE_ACCOUNT"),
        workspaceClaim: (f as { claim: string }).claim,
        env: {},
        cache: false,
        network: "isolated",
      });
      // privileged with allowPrivilegeEscalation=false is rejected by API validation (422) before Pod Security
      (pod.spec.containers[0].securityContext as Record<string, unknown>).allowPrivilegeEscalation =
        true;
      (pod.spec.containers[0].securityContext as Record<string, unknown>).privileged = true;
      await assert.rejects(
        new HttpKubeApi(config()).createPod(pod, signal()),
        (error) =>
          error instanceof KubeError && error.status === 403 && /PodSecurity/.test(error.message),
      );
    } finally {
      await cleanup(f);
    }
  },
);

// Cases below need a real cluster (ADR 0013): not run where kind is unavailable.
test(
  "Kubernetes: preflight with the chart Role is ok, with a reduced Role lists the missing verbs",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    try {
      const [complete] = await f.backend.preflight!(signal());
      assert.equal(complete!.status, "ok", complete!.detail);
      // A bare ServiceAccount has no Role at all: every verb must be reported missing.
      const bare = `bare-${randomUUID().slice(0, 8)}`;
      kubectl(["create", "serviceaccount", bare, "-n", namespace]);
      try {
        const token = kubectl(["create", "token", bare, "-n", namespace]).trim();
        const incomplete = new KubernetesExecutionBackend(owner, {
          api: new HttpKubeApi({ ...config(), token }),
          serviceAccount: env("OVERLORD_K8S_SERVICE_ACCOUNT"),
        });
        const [check] = await incomplete.preflight(signal());
        assert.equal(check!.status, "problem");
        assert.match(check!.detail, /create pods\/exec/);
        assert.match(check!.detail, /patch secrets/);
      } finally {
        kubectl(["delete", "serviceaccount", bare, "-n", namespace, "--ignore-not-found"]);
      }
    } finally {
      await cleanup(f);
    }
  },
);

test(
  "Kubernetes: dry-run of the environment is accepted and persists nothing",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    try {
      const [check] = await f.backend.preflightEnvironment!(
        spec(f).definition.blueprint!,
        signal(),
      );
      assert.equal(check!.status, "ok", check!.detail);
      const pods = JSON.parse(kubectl(["get", "pods", "-n", namespace, "-o", "json"])).items;
      assert.equal(
        pods.filter((pod: { metadata: { name: string } }) =>
          pod.metadata.name.startsWith("overlord-"),
        ).length,
        0,
      );
    } finally {
      await cleanup(f);
    }
  },
);

test(
  "Kubernetes: per-execution env is in no argv and in no /proc/*/cmdline",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    try {
      const instance = await f.backend.provision(spec(f), signal());
      const secret = `zz-${randomUUID()}`;
      // node reads every cmdline in the container; the script text itself never contains the secret.
      const script = `
      const fs = require("fs");
      const secret = process.env.OVERLORD_TEST_SECRET;
      let hits = 0;
      for (const pid of fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name)))
        try { if (fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").includes(secret)) hits++; } catch {}
      console.log("hits=" + hits, "env=" + (process.env.OVERLORD_TEST_SECRET === secret));
    `;
      // Poll /proc while the wrapper is alive too: sleep keeps the exec process around.
      const result = await f.backend.exec(
        instance,
        {
          executable: "sh",
          args: ["-c", `sleep 1 & node -e '${script.replaceAll("'", "")}'; wait`],
          cwd: "/workspace",
          environment: { OVERLORD_TEST_SECRET: secret },
        },
        signal(),
      );
      assert.equal(result.exitCode, 0, result.output);
      assert.match(result.output, /hits=0 env=true/);
    } finally {
      await cleanup(f);
    }
  },
);

test(
  "Kubernetes: exec re-attaches after the API connection is cut, no duplicates",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    const proxy = await cuttingProxy(env("OVERLORD_K8S_SERVER"));
    try {
      const instance = await f.backend.provision(spec(f), signal());
      const viaProxy = new KubernetesExecutionBackend(owner, {
        api: new HttpKubeApi({ ...config(), server: proxy.url }),
        serviceAccount: env("OVERLORD_K8S_SERVICE_ACCOUNT"),
        retryDelayMs: 200,
        networkPolicies: true,
      });
      const lines: string[] = [];
      const running = viaProxy.exec(
        instance,
        {
          executable: "sh",
          args: ["-c", "for i in 1 2 3 4 5 6 7 8 9 10; do echo line$i; sleep 1; done; exit 5"],
          cwd: "/workspace",
          environment: {},
          onLine: (line) => lines.push(line),
        },
        signal(),
      );
      // Cut every connection a few times while the command is running.
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        proxy.cut();
      }
      const result = await running;
      const expected = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
      assert.equal(result.exitCode, 5);
      assert.deepEqual(result.output.trim().split("\n"), expected);
      assert.deepEqual(lines, expected);
      assert.ok(proxy.cuts() >= 1, "the proxy actually cut connections");
    } finally {
      await proxy.close();
      await cleanup(f);
    }
  },
);

test("Kubernetes: Work Secret reaches the command as environment", { skip: !enabled }, async () => {
  const f = await fixture(() => ({ WORK_TOKEN: "from-secret" }));
  try {
    const instance = await f.backend.provision(spec(f), signal());
    const result = await f.backend.exec(
      instance,
      {
        executable: "sh",
        args: ["-c", 'printf "%s" "$WORK_TOKEN"'],
        cwd: "/workspace",
        environment: {},
      },
      signal(),
    );
    assert.equal(result.output, "from-secret");
    await f.backend.destroy(instance, signal());
    assert.equal(
      JSON.parse(kubectl(["get", "secrets", "-n", namespace, "-o", "json"])).items.length,
      0,
    );
  } finally {
    await cleanup(f);
  }
});

test(
  "Kubernetes: the workspace PVC survives a new Pod, is writable by the non-root agent, archive keeps it",
  { skip: !enabled },
  async () => {
    const api = new HttpKubeApi(config());
    const definition = { id: "repo", provider: "kubernetes" } as WorkspaceDefinition;
    const work = {
      id: `work-${randomUUID()}`,
      route: { workspace: definition },
    } as unknown as Work;
    const workspaces = new KubernetesWorkspaces(api, owner, {
      size: "64Mi",
      accessMode: "ReadWriteOnce",
    });
    const backend = new KubernetesExecutionBackend(owner, {
      api,
      serviceAccount: env("OVERLORD_K8S_SERVICE_ACCOUNT"),
      fsGroup: 2000,
      networkPolicies: true,
      readyTimeoutMs: 60_000,
      // The 2 CPU / 4Gi default does not fit a kind node (Unschedulable: Insufficient cpu).
      defaults: { cpus: "250m", memory: "256Mi" },
    });
    const claim = claimName(work.id);
    try {
      const workspace = await workspaces.materialize(work, definition, signal());
      const base = spec({ image: env("OVERLORD_K8S_IMAGE"), workspace } as BackendFixture);
      const first = await backend.provision(base, signal());
      const written = await backend.exec(
        first,
        {
          executable: "sh",
          args: ["-c", "id -u && echo kept > /workspace/proof.txt"],
          cwd: "/workspace",
          environment: {},
        },
        signal(),
      );
      assert.equal(written.exitCode, 0, written.output);
      assert.notEqual(written.output.trim().split("\n")[0], "0");
      await backend.destroy(first, signal());
      const second = await backend.provision({ ...base, instanceId: randomUUID() }, signal());
      const read = await backend.exec(
        second,
        { executable: "cat", args: ["/workspace/proof.txt"], cwd: "/workspace", environment: {} },
        signal(),
      );
      assert.equal(read.output.trim(), "kept");
      await backend.destroy(second, signal());
      await workspaces.archive(work, workspace, signal());
      const pvc = JSON.parse(kubectl(["get", "pvc", claim, "-n", namespace, "-o", "json"]));
      assert.equal(pvc.metadata.labels["overlord.io/archived"], "true");
      assert.deepEqual(await backend.listManaged(signal()), []);
    } catch (error) {
      dumpClusterState(claim);
      throw error;
    } finally {
      kubectl(["delete", "pvc", claim, "-n", namespace, "--wait=false", "--ignore-not-found"]);
    }
  },
);

test(
  "Kubernetes: requests above the ResourceQuota are policy_denied, never retried",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    kubectl(
      ["apply", "-n", namespace, "-f", "-"],
      JSON.stringify({
        apiVersion: "v1",
        kind: "ResourceQuota",
        metadata: { name: "tiny" },
        spec: { hard: { "requests.cpu": "100m" } },
      }),
    );
    try {
      await assert.rejects(
        f.backend.provision(spec(f), signal()),
        (error) => error instanceof EnvironmentError && error.code === "policy_denied",
      );
    } finally {
      kubectl(["delete", "resourcequota", "tiny", "-n", namespace, "--ignore-not-found"]);
      await cleanup(f);
    }
  },
);

test(
  "Kubernetes: impossible resources time out as infrastructure with the scheduler message",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    const backend = new KubernetesExecutionBackend(owner, {
      api: new HttpKubeApi(config()),
      serviceAccount: env("OVERLORD_K8S_SERVICE_ACCOUNT"),
      readyTimeoutMs: 15_000,
      networkPolicies: true,
    });
    try {
      const request = spec(f);
      request.definition.blueprint!.cpus = "1000";
      await assert.rejects(
        backend.provision(request, signal()),
        (error) =>
          error instanceof EnvironmentError &&
          error.code === "infrastructure" &&
          /Unschedulable/.test(error.message) &&
          /Insufficient cpu/.test(error.message),
      );
    } finally {
      await cleanup(f);
    }
  },
);

test(
  "Kubernetes: an OOM-killed environment says to raise blueprint.memory",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    try {
      const request = spec(f);
      request.definition.blueprint!.memory = "64m";
      const instance = await f.backend.provision(request, signal());
      await assert.rejects(
        f.backend.exec(
          instance,
          {
            executable: "node",
            args: ["-e", "const a=[];for(;;)a.push(Buffer.alloc(1e7,1))"],
            cwd: "/workspace",
            environment: {},
          },
          signal(),
        ),
        (error) =>
          error instanceof EnvironmentError &&
          error.code === "infrastructure" &&
          /blueprint\.memory/.test(error.message),
      );
    } finally {
      await cleanup(f);
    }
  },
);

test("Kubernetes: the Role of the chart is all the backend has", { skip: !enabled }, async () => {
  const api = new HttpKubeApi({ ...config(), namespace: "default" });
  await assert.rejects(
    api.listPods("", signal()),
    (error) => error instanceof KubeError && error.status === 403,
  );
});

test(
  "Kubernetes: a tag that does not exist fails provision at once as infrastructure",
  { skip: !enabled },
  async () => {
    const f = await fixture();
    try {
      const request = spec(f);
      request.definition.blueprint!.base = "overlord-agent:no-such-tag-ever";
      const started = Date.now();
      await assert.rejects(
        f.backend.provision(request, signal()),
        (error) =>
          error instanceof EnvironmentError &&
          error.code === "infrastructure" &&
          /ErrImagePull|ImagePullBackOff|ErrImageNeverPull/.test(error.message),
      );
      assert.ok(Date.now() - started < 60_000, "no wait for the 5 minute ready timeout");
    } finally {
      await cleanup(f);
    }
  },
);

/** TCP proxy in front of the API server whose connections the test can cut at will. */
async function cuttingProxy(target: string) {
  const upstream = new URL(target);
  const open = new Set<Socket>();
  let cuts = 0;
  const server: Server = createServer((client) => {
    const remote = connect(Number(upstream.port), upstream.hostname);
    open.add(client);
    open.add(remote);
    client.pipe(remote);
    remote.pipe(client);
    for (const socket of [client, remote]) {
      socket.on("error", () => {});
      socket.on("close", () => {
        open.delete(client);
        open.delete(remote);
        client.destroy();
        remote.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `https://127.0.0.1:${port}`,
    cut() {
      cuts++;
      for (const socket of open) socket.destroy();
    },
    cuts: () => cuts,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of open) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
