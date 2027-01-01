import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { EnvironmentSpec } from "@overlord/core/application";
import type { EnvironmentInstance } from "@overlord/core/domain";
import { HttpKubeApi, KubernetesExecutionBackend } from "@overlord/kubernetes";

/**
 * Network isolation of agent Pods on a real cluster (ADR 0011). Needs the cluster prepared by
 * test/kubernetes/prepare.sh with `networkPolicy.enabled=true` and a CNI that enforces policies
 * (kindnet does from kind 0.20). The controller is a stand-in Pod in the release namespace.
 */
const enabled = process.env.OVERLORD_K8S_TEST === "1" && process.env.OVERLORD_K8S_NETWORK === "1";
const env = (name: string) => process.env[name] ?? "";
const namespace = env("OVERLORD_K8S_NAMESPACE");
const controllerNamespace = "default";
const executionPort = 8081;
const mainPort = 3000;

function kubectl(args: string[], input?: string) {
  const result = spawnSync("kubectl", args, { input, encoding: "utf8" });
  assert.equal(result.status, 0, `kubectl ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** Prints "open" or "closed" for a TCP connection attempt (3 s budget). */
const probeScript = (host: string, port: number) =>
  `const s=require("net").connect({host:${JSON.stringify(host)},port:${port}});` +
  `const t=setTimeout(()=>{console.log("closed");process.exit()},3000);` +
  `s.on("connect",()=>{console.log("open");process.exit()});` +
  `s.on("error",()=>{console.log("closed");process.exit()});`;

const listener = (port: number, ms: number) =>
  `require("net").createServer(c=>c.end()).listen(${port});setTimeout(()=>process.exit(),${ms});`;

let controllerIp = "";
let apiServiceIp = "";
const standIn = `controller-standin-${randomUUID().slice(0, 6)}`;

function startController() {
  kubectl(
    ["apply", "-n", controllerNamespace, "-f", "-"],
    JSON.stringify({
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: standIn, labels: { "app.kubernetes.io/instance": "overlord" } },
      spec: {
        containers: [
          {
            name: "c",
            image: env("OVERLORD_K8S_IMAGE"),
            command: [
              "node",
              "-e",
              `${listener(executionPort, 600_000)}${listener(mainPort, 600_000)}`,
            ],
          },
        ],
      },
    }),
  );
  kubectl([
    "wait",
    "--for=condition=Ready",
    `pod/${standIn}`,
    "-n",
    controllerNamespace,
    "--timeout=120s",
  ]);
  // Not hard-coded: the Service CIDR is the cluster's choice.
  apiServiceIp = kubectl([
    "get",
    "service",
    "kubernetes",
    "-n",
    "default",
    "-o",
    "jsonpath={.spec.clusterIP}",
  ]);
  controllerIp = kubectl([
    "get",
    "pod",
    standIn,
    "-n",
    controllerNamespace,
    "-o",
    "jsonpath={.status.podIP}",
  ]);
}

const signal = () => AbortSignal.timeout(120_000);

async function withAgent(
  network: "egress" | "isolated",
  body: (run: (script: string) => Promise<string>, instance: EnvironmentInstance) => Promise<void>,
) {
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
  const backend = new KubernetesExecutionBackend(`test-${randomUUID()}`, {
    api: new HttpKubeApi({
      server: env("OVERLORD_K8S_SERVER"),
      token: env("OVERLORD_K8S_TOKEN"),
      ca: readFileSync(env("OVERLORD_K8S_CA_FILE"), "utf8"),
      namespace,
    }),
    serviceAccount: env("OVERLORD_K8S_SERVICE_ACCOUNT"),
    networkPolicies: true,
    readyTimeoutMs: 90_000,
    // The 2 CPU / 4Gi default does not fit a kind node (Unschedulable: Insufficient cpu).
    defaults: { cpus: "250m", memory: "256Mi" },
  });
  const spec: EnvironmentSpec = {
    instanceId: randomUUID(),
    definition: {
      id: "net",
      version: 1,
      backend: "kubernetes",
      capabilities: ["exec"],
      configuration: {},
      network,
      blueprint: {
        base: env("OVERLORD_K8S_IMAGE"),
        initialize: [],
        setup: [],
        verify: [],
        timeoutMs: 1000,
        env: {},
        cache: false,
      },
    },
    scope: { kind: "work", key: "work-1", tenantId: "tenant" },
    fingerprint: "net-v1",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    workspace: {
      id: "workspace",
      workId: "work-1",
      definitionId: "repo",
      location: claim,
      artifactRef: null,
    },
  };
  try {
    const instance = await backend.provision(spec, signal());
    const run = async (script: string) =>
      (
        await backend.exec(
          instance,
          { executable: "node", args: ["-e", script], cwd: "/workspace", environment: {} },
          signal(),
        )
      ).output.trim();
    await body(run, instance);
  } finally {
    for (const resource of await backend.listManaged(signal()))
      await backend.destroy(resource, signal());
    kubectl(["delete", "pvc", claim, "-n", namespace, "--wait=false", "--ignore-not-found"]);
  }
}

const resolves = `require("dns").lookup("example.com",e=>console.log(e?"closed":"open"));`;

test("network: setup of the stand-in controller", { skip: !enabled }, () => startController());

test(
  "network egress: internet and execution port yes, cluster network no",
  { skip: !enabled },
  async () => {
    await withAgent("egress", async (run) => {
      assert.equal(await run(resolves), "open", "DNS");
      assert.equal(await run(probeScript("1.1.1.1", 443)), "open", "internet");
      assert.equal(await run(probeScript(controllerIp, executionPort)), "open", "execution port");
      assert.equal(await run(probeScript(controllerIp, mainPort)), "closed", "main port");
      assert.equal(await run(probeScript("169.254.169.254", 80)), "closed", "cloud metadata");
      assert.equal(await run(probeScript(apiServiceIp, 443)), "closed", "API server service");
    });
  },
);

test("network isolated: no DNS, no connection at all", { skip: !enabled }, async () => {
  await withAgent("isolated", async (run) => {
    assert.equal(await run(resolves), "closed", "DNS");
    assert.equal(await run(probeScript("1.1.1.1", 443)), "closed", "internet");
    assert.equal(await run(probeScript(controllerIp, executionPort)), "closed", "execution port");
  });
});

test("network: no Pod reaches an agent Pod", { skip: !enabled }, async () => {
  await withAgent("egress", async (run, instance) => {
    const agentIp = kubectl([
      "get",
      "pod",
      instance.providerResourceId,
      "-n",
      namespace,
      "-o",
      "jsonpath={.status.podIP}",
    ]);
    const listening = run(listener(9000, 15_000));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const reached = kubectl([
      "exec",
      standIn,
      "-n",
      controllerNamespace,
      "--",
      "node",
      "-e",
      probeScript(agentIp, 9000),
    ]);
    assert.equal(reached, "closed");
    await listening;
  });
});

test("network: teardown of the stand-in controller", { skip: !enabled }, () => {
  kubectl([
    "delete",
    "pod",
    standIn,
    "-n",
    controllerNamespace,
    "--wait=false",
    "--ignore-not-found",
  ]);
});
