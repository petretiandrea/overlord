import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";
import { accessName, parseKubernetesConfig, requiredAccess } from "@overlord/kubernetes";
import { orchestrationConfigSchema } from "../src/config/orchestration-config.js";

const hasHelm = spawnSync("helm", ["version", "--short"]).status === 0;

function render(template: string, ...set: string[]) {
  const result = spawnSync(
    "helm",
    [
      "template",
      "overlord",
      "charts/overlord",
      "--kube-version",
      "1.31.0",
      "--namespace",
      "ctl",
      ...set.flatMap((value) => ["--set", value]),
      "--show-only",
      `templates/${template}`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("chart: agents namespace enforces Pod Security restricted", { skip: !hasHelm }, () => {
  const namespace = render("agents-namespace.yaml");
  assert.match(namespace, /name: overlord-agents/);
  assert.match(namespace, /pod-security\.kubernetes\.io\/enforce: restricted/);
  assert.ok(!/kind: Namespace/.test(render("agents-serviceaccount.yaml")));
});

test("chart: agent ServiceAccount has no token", { skip: !hasHelm }, () => {
  assert.match(render("agents-serviceaccount.yaml"), /automountServiceAccountToken: false/);
});

test("chart: the Role grants exactly what the backend uses", { skip: !hasHelm }, () => {
  const role = render("agents-role.yaml");
  assert.match(role, /resources: \["pods\/exec"\]\s+verbs: \["create", "get"\]/);
  assert.match(role, /resources: \["pods"\]\s+verbs: \["create", "get", "list", "delete"\]/);
  assert.match(
    role,
    /resources: \["secrets"\]\s+verbs: \["create", "get", "list", "patch", "delete"\]/,
  );
  // Workspaces live on PVCs the controller creates and labels, but never lists or deletes (ADR 0012).
  assert.match(
    role,
    /resources: \["persistentvolumeclaims"\]\s+verbs: \["create", "get", "patch", "delete"\]/,
  );
  assert.match(role, /resources: \["resourcequotas"\]\s+verbs: \["get", "list"\]/);
  assert.ok(!/"\*"/.test(role), "no wildcards");
});

test(
  "chart: the ResourceQuota is optional and caps requests, pods and storage",
  { skip: !hasHelm },
  () => {
    const off = spawnSync(
      "helm",
      ["template", "o", "charts/overlord", "--show-only", "templates/agents-resourcequota.yaml"],
      { encoding: "utf8" },
    );
    assert.notEqual(off.status, 0, "disabled by default: nothing to render");
    const quota = render(
      "agents-resourcequota.yaml",
      "agents.quota.enabled=true",
      "agents.quota.cpu=8",
    );
    assert.match(quota, /kind: ResourceQuota/);
    assert.match(quota, /requests\.cpu: "8"/);
    for (const key of ["requests.memory", "pods", "persistentvolumeclaims", "requests.storage"])
      assert.ok(quota.includes(key + ":"), key);
  },
);

test("chart: the RoleBinding targets the controller ServiceAccount", { skip: !hasHelm }, () => {
  const binding = render("agents-rolebinding.yaml", "controllerServiceAccount.name=runner");
  assert.match(binding, /name: runner\s+namespace: ctl/);
  assert.ok(!/name: agents-/.test(binding));
});

test("chart: an existing namespace is not created", { skip: !hasHelm }, () => {
  const result = spawnSync(
    "helm",
    [
      "template",
      "o",
      "charts/overlord",
      "--kube-version",
      "1.31.0",
      "--set",
      "agents.namespace.create=false",
      "--show-only",
      "templates/agents-namespace.yaml",
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0, "nothing to render");
});

function renderAll(...set: string[]) {
  const result = spawnSync(
    "helm",
    [
      "template",
      "overlord",
      "charts/overlord",
      "--kube-version",
      "1.31.0",
      "--namespace",
      "ctl",
      ...set.flatMap((value) => ["--set", value]),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

/** The NetworkPolicy documents of a rendering, keyed by metadata.name. */
function policies(...set: string[]) {
  const all = renderAll(...set)
    .split(/^---$/m)
    .filter((document) => /^kind: NetworkPolicy$/m.test(document));
  return Object.fromEntries(
    all.map((document) => [/^ {2}name: (\S+)$/m.exec(document)?.[1] ?? "", document]),
  );
}

test("chart: no NetworkPolicy by default (ADR 0011, punto 6)", { skip: !hasHelm }, () => {
  assert.deepEqual(Object.keys(policies()), []);
});

test(
  "chart: egress policy opens internet minus private ranges, DNS and the execution port",
  {
    skip: !hasHelm,
  },
  () => {
    const all = policies("networkPolicy.enabled=true", "executionPort=8081");
    const egress = all["overlord-agents-egress"];
    assert.ok(egress, Object.keys(all).join());
    assert.match(egress, /namespace: overlord-agents/);
    assert.match(egress, /overlord\.io\/network: egress/);
    assert.match(egress, /policyTypes:\s+- Egress/);
    // Public internet: both families, private and link-local ranges excepted (incl. 169.254.169.254).
    assert.match(
      egress,
      /cidr: 0\.0\.0\.0\/0\s+except:[\s\S]*- 10\.0\.0\.0\/8[\s\S]*- 169\.254\.0\.0\/16/,
    );
    assert.match(egress, /cidr: ::\/0\s+except:[\s\S]*- fc00::\/7[\s\S]*- fe80::\/10/);
    assert.ok(
      !/cidr: 0\.0\.0\.0\/0[^]*?- fc00::\/7[^]*?cidr: ::\/0/.test(egress),
      "no v6 in v4 block",
    );
    // DNS to the cluster resolver only.
    assert.match(egress, /kubernetes\.io\/metadata\.name: kube-system[\s\S]*k8s-app: kube-dns/);
    assert.match(egress, /port: 53\s+protocol: UDP/);
    assert.match(egress, /port: 53\s+protocol: TCP/);
    // Controller: only its execution port.
    assert.match(egress, /kubernetes\.io\/metadata\.name: ctl[\s\S]*port: 8081/);
    assert.ok(!/port: 3000/.test(egress), "never the controller's main port");
  },
);

test("chart: isolated policy has no egress rule at all", { skip: !hasHelm }, () => {
  const isolated = policies("networkPolicy.enabled=true")["overlord-agents-isolated"];
  assert.ok(isolated);
  assert.match(isolated, /overlord\.io\/network: isolated/);
  assert.match(isolated, /policyTypes:\s+- Egress/);
  assert.ok(!/^ {2}egress:/m.test(isolated), "deny-all: policyTypes without rules");
});

test("chart: ingress is denied on the whole agents namespace", { skip: !hasHelm }, () => {
  const deny = policies("networkPolicy.enabled=true")["overlord-agents-deny-ingress"];
  assert.ok(deny);
  assert.match(deny, /namespace: overlord-agents/);
  assert.match(deny, /podSelector: \{\}/);
  assert.match(deny, /policyTypes:\s+- Ingress/);
  assert.ok(!/^ {2}ingress:/m.test(deny));
});

test(
  "chart: the controller opens its execution port to the agents namespace only",
  {
    skip: !hasHelm,
  },
  () => {
    const controller = policies("networkPolicy.enabled=true", "executionPort=8081")[
      "overlord-controller"
    ];
    assert.ok(controller);
    assert.match(controller, /namespace: ctl/);
    assert.match(controller, /policyTypes:\s+- Ingress/);
    assert.match(
      controller,
      /namespaceSelector:\s+matchLabels:\s+kubernetes\.io\/metadata\.name: overlord-agents\s+ports:\s+- port: 8081/,
    );
    // The main port (UI, API, webhook) stays open to everyone: a rule with no `from`.
    assert.match(controller, /- ports:\s+- port: 3000\s+protocol: TCP/);
  },
);

test("chart: excludedCidrs, dns and extraEgress are configurable", { skip: !hasHelm }, () => {
  const egress = policies(
    "networkPolicy.enabled=true",
    "networkPolicy.excludedCidrs={10.0.0.0/8}",
    "networkPolicy.dns.namespace=dns-system",
    "networkPolicy.dns.podLabels.app=coredns",
    "networkPolicy.extraEgress[0].to[0].ipBlock.cidr=192.168.5.0/24",
  )["overlord-agents-egress"];
  assert.ok(!/172\.16\.0\.0\/12/.test(egress), "list replaced");
  assert.match(egress, /kubernetes\.io\/metadata\.name: dns-system[\s\S]*app: coredns/);
  assert.match(egress, /cidr: 192\.168\.5\.0\/24/);
});

// ---- Complete chart (ADR 0014): stakater/application wrapper plus our own templates ----

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function renderChart(...set: string[]): { docs: Doc[]; status: number | null; stderr: string } {
  const result = spawnSync(
    "helm",
    [
      "template",
      "overlord",
      "charts/overlord",
      "--kube-version",
      "1.31.0",
      "--namespace",
      "ctl",
      ...set.flatMap((value) => ["--set", value]),
    ],
    { encoding: "utf8" },
  );
  return {
    docs:
      result.status === 0
        ? parseAllDocuments(result.stdout).map((document) => document.toJS() as Doc)
        : [],
    status: result.status,
    stderr: result.stderr,
  };
}
function docs(...set: string[]): Doc[] {
  const result = renderChart(...set);
  assert.equal(result.status, 0, result.stderr);
  return result.docs.filter(Boolean);
}
const pick = (all: Doc[], kind: string, name?: string) =>
  all.find((doc) => doc.kind === kind && (name === undefined || doc.metadata.name === name));
const allOn = [
  "networkPolicy.enabled=true",
  "agents.quota.enabled=true",
  "cloudflared.enabled=true",
  "controller.ingress.enabled=true",
  "agents.imagePullSecrets[0]=regcred",
  "agents.workspace.storageClass=fast",
];

test("chart: the dependency is vendored and the chart requires Kubernetes 1.30", () => {
  const chart = readFileSync("charts/overlord/Chart.yaml", "utf8");
  assert.match(chart, /kubeVersion: ">=1\.30\.0-0"/);
  assert.match(chart, /alias: controller/);
  assert.match(chart, /alias: cloudflared[\s\S]*condition: cloudflared\.enabled/);
  assert.ok(existsSync("charts/overlord/Chart.lock"));
  assert.ok(
    readdirSync("charts/overlord/charts").some((file) => /^application-9\.3\.\d+\.tgz$/.test(file)),
  );
});

test(
  "chart: the controller Deployment is one Recreate replica with probes and time to drain",
  { skip: !hasHelm },
  () => {
    const deployment = pick(docs(), "Deployment", "overlord")!;
    const spec = deployment.spec;
    assert.equal(spec.replicas, 1);
    assert.equal(spec.strategy.type, "Recreate");
    assert.equal(spec.template.spec.terminationGracePeriodSeconds, 1920);
    const container = spec.template.spec.containers[0];
    assert.match(container.image, /^ghcr\.io\/petretiandrea\/overlord:\d+\.\d+\.\d+$/);
    // A stuck engine restarts the Pod (liveness) but leaves the console reachable (readiness).
    for (const probe of ["startupProbe", "livenessProbe"])
      assert.equal(container[probe].httpGet.path, "/health", probe);
    assert.equal(container.readinessProbe.httpGet.path, "/health/live");
    const startup = container.startupProbe;
    assert.ok(startup.failureThreshold * startup.periodSeconds >= 120, "2 minutes of margin");
    assert.equal(container.lifecycle, undefined, "SIGTERM drains: no preStop hook");
  },
);

test(
  "chart: monitoring is off by default and scrapes /metrics with a token",
  { skip: !hasHelm },
  () => {
    const off = spawnSync(
      "helm",
      ["template", "overlord", "charts/overlord", "--show-only", "templates/monitoring.yaml"],
      { encoding: "utf8" },
    );
    assert.notEqual(off.status, 0, "disabled by default: nothing to render");
    const documents = parseAllDocuments(
      render(
        "monitoring.yaml",
        "monitoring.serviceMonitor.enabled=true",
        "monitoring.prometheusRule.enabled=true",
      ),
    ).map((document) => document.toJS());
    const monitor = documents.find((document) => document.kind === "ServiceMonitor");
    const rules = documents.find((document) => document.kind === "PrometheusRule");
    assert.deepEqual(monitor.spec.endpoints[0].authorization.credentials, {
      name: "overlord-secrets",
      key: "OVERLORD_API_TOKEN",
    });
    assert.equal(monitor.spec.endpoints[0].path, "/metrics");
    const alerts = new Map<string, string>(
      rules.spec.groups[0].rules.map((rule: { alert: string; expr: string }) => [
        rule.alert,
        rule.expr,
      ]),
    );
    assert.equal(
      alerts.get("OverlordSchedulerStuck"),
      'overlord_scheduler_last_successful_tick_age_seconds{job="overlord",namespace="ctl"} > 60',
    );
  },
);

test("chart: controller and agent Pods fit Pod Security restricted", { skip: !hasHelm }, () => {
  const all = docs();
  const pod = pick(all, "Deployment", "overlord")!.spec.template.spec;
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
  const container = pod.containers[0].securityContext;
  assert.equal(container.allowPrivilegeEscalation, false);
  assert.deepEqual(container.capabilities.drop, ["ALL"]);
  assert.equal(container.runAsNonRoot, true);
  assert.ok(!("privileged" in container) && !("hostNetwork" in pod));
});

test(
  "chart: the controller NetworkPolicy selects the Pods the Deployment emits",
  { skip: !hasHelm },
  () => {
    const all = docs("networkPolicy.enabled=true");
    const selector = pick(all, "NetworkPolicy", "overlord-controller")!.spec.podSelector
      .matchLabels;
    const podLabels = pick(all, "Deployment", "overlord")!.spec.template.metadata.labels;
    for (const [key, value] of Object.entries(selector)) assert.equal(podLabels[key], value, key);
    const service = pick(all, "Service", "overlord")!.spec.selector;
    for (const [key, value] of Object.entries(service)) assert.equal(podLabels[key], value, key);
  },
);

test(
  "chart: one Service with the http and execution ports; Ingress off, http only",
  { skip: !hasHelm },
  () => {
    const off = docs();
    assert.equal(pick(off, "Ingress"), undefined);
    const ports = pick(off, "Service", "overlord")!.spec.ports;
    assert.deepEqual(
      ports.map((port: Doc) => [port.name, port.port]),
      [
        ["http", 3000],
        ["execution", 8081],
      ],
    );
    const ingress = pick(docs("controller.ingress.enabled=true"), "Ingress")!;
    const backends = ingress.spec.rules.flatMap((rule: Doc) =>
      rule.http.paths.map((path: Doc) => path.backend.service),
    );
    assert.ok(backends.length > 0);
    for (const backend of backends)
      assert.deepEqual(backend, { name: "overlord", port: { name: "http" } });
  },
);

test(
  "chart: the controller learns the execution endpoint from the release",
  { skip: !hasHelm },
  () => {
    const env = pick(docs(), "ConfigMap", "overlord-env")!.data;
    assert.equal(env.OVERLORD_EXECUTION_PORT, "8081");
    assert.equal(env.OVERLORD_EXECUTION_TOOLS_URL, "http://overlord.ctl.svc:8081");
    const custom = docs("executionPort=9090");
    assert.equal(
      pick(custom, "ConfigMap", "overlord-env")!.data.OVERLORD_EXECUTION_TOOLS_URL,
      "http://overlord.ctl.svc:9090",
    );
    assert.equal(pick(custom, "Service", "overlord")!.spec.ports[1].port, 9090);
    const sources = pick(custom, "Deployment", "overlord")!.spec.template.spec.containers[0]
      .envFrom;
    assert.deepEqual(
      sources.map((source: Doc) => source.configMapRef?.name ?? source.secretRef?.name),
      ["overlord-env", "overlord-secrets"],
    );
  },
);

test(
  "chart: the Pod is replaced on every revision, so it rereads its ConfigMaps",
  { skip: !hasHelm },
  () => {
    const env = pick(docs(), "Deployment", "overlord")!.spec.template.spec.containers[0].env;
    assert.ok(env.some((entry: Doc) => entry.name === "OVERLORD_RELEASE_REVISION"));
  },
);

test(
  "chart: kubernetes.json carries exactly the keys the controller parser accepts",
  { skip: !hasHelm },
  () => {
    const data = pick(docs(...allOn), "ConfigMap", "overlord-kubernetes")!.data["kubernetes.json"];
    const config = parseKubernetesConfig(JSON.parse(data));
    assert.equal(config.namespace, "overlord-agents");
    assert.equal(config.serviceAccount, "overlord-agents");
    assert.equal(config.pvc.storageClass, "fast");
    assert.equal(config.pvc.fsGroup, 1000);
    assert.equal(config.networkPolicy.enabled, true);
    assert.deepEqual(config.imagePullSecrets, ["regcred"]);
    assert.deepEqual(
      { ...config.resources },
      {
        cpus: "2",
        cpuLimit: undefined,
        memory: "4Gi",
        tmpSizeLimit: "1Gi",
        cacheSizeLimit: "4Gi",
        logMargin: "512Mi",
      },
    );
    assert.match(config.agentImage ?? "", /overlord-agent:/);
    // The parser rejects unknown keys, so equality of key sets proves nothing is dropped or invented.
    assert.deepEqual(Object.keys(JSON.parse(data)).sort(), [
      "agentImage",
      "imagePullSecrets",
      "namespace",
      "networkPolicy",
      "pvc",
      "readyTimeoutSeconds",
      "resources",
      "serviceAccount",
    ]);
    const mounts = pick(docs(), "Deployment", "overlord")!.spec.template.spec.containers[0]
      .volumeMounts;
    assert.ok(
      mounts.some(
        (mount: Doc) =>
          mount.mountPath === "/overlord/data/kubernetes.json" &&
          mount.subPath === "kubernetes.json",
      ),
    );
  },
);

test(
  "chart: the seed registers only the kubernetes backend and honours maxConcurrent",
  { skip: !hasHelm },
  () => {
    const seed = JSON.parse(
      pick(docs("maxConcurrent=5"), "ConfigMap", "overlord-seed")!.data["orchestration.json"],
    );
    const parsed = orchestrationConfigSchema.parse(seed);
    assert.equal(parsed.execution.maxConcurrent, 5);
    assert.deepEqual(
      [...new Set(parsed.environments.map((environment) => environment.backend))],
      ["kubernetes"],
    );
    assert.match(
      parsed.environments[0].blueprint!.base,
      /^ghcr\.io\/petretiandrea\/overlord-agent:\d+\.\d+\.\d+$/,
    );
    const merged = JSON.parse(
      pick(docs("orchestration.config.execution.runTimeoutMs=60000"), "ConfigMap", "overlord-seed")!
        .data["orchestration.json"],
    );
    assert.equal(merged.execution.runTimeoutMs, 60000);
    assert.equal(merged.execution.maxConcurrent, 2);
  },
);

test(
  "chart: the API token is generated and kept, unless an existing Secret is named",
  { skip: !hasHelm },
  () => {
    const secret = pick(docs(), "Secret", "overlord-secrets")!;
    assert.equal(secret.metadata.annotations["helm.sh/resource-policy"], "keep");
    assert.match(secret.stringData.OVERLORD_API_TOKEN, /^[A-Za-z0-9]{48}$/);
    const own = docs("secrets.existingSecret=mine", "global.secrets.existingSecret=mine");
    assert.equal(pick(own, "Secret"), undefined);
    const sources = pick(own, "Deployment", "overlord")!.spec.template.spec.containers[0].envFrom;
    assert.equal(sources[1].secretRef.name, "mine");
    const mismatch = renderChart("secrets.existingSecret=mine");
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /global\.secrets\.existingSecret/);
  },
);

test(
  "chart: the data volume is kept on uninstall, or an existing claim is used",
  { skip: !hasHelm },
  () => {
    const claim = pick(docs(), "PersistentVolumeClaim", "overlord-data")!;
    assert.equal(claim.metadata.annotations["helm.sh/resource-policy"], "keep");
    const existing = docs(
      "controller.persistence.existingClaim=mine",
      "controller.persistence.name=mine",
    );
    assert.equal(pick(existing, "PersistentVolumeClaim"), undefined);
    assert.equal(
      pick(existing, "Deployment", "overlord")!.spec.template.spec.volumes[0].persistentVolumeClaim
        .claimName,
      "mine",
    );
  },
);

test(
  "chart: no drain Job; the controller is told how long to drain on SIGTERM",
  { skip: !hasHelm },
  () => {
    assert.equal(pick(docs(), "Job"), undefined);
    const env = (...set: string[]) =>
      pick(docs(...set), "ConfigMap", "overlord-env")!.data.OVERLORD_SHUTDOWN_DRAIN_SECONDS;
    assert.equal(env(), "1800");
    assert.equal(
      env("upgrade.drainTimeout=1h30m", "controller.deployment.terminationGracePeriodSeconds=5460"),
      "5400",
    );
    const short = renderChart("upgrade.drainTimeout=1h30m");
    assert.notEqual(short.status, 0);
    assert.match(short.stderr, /terminationGracePeriodSeconds/);
  },
);

test(
  "chart: cloudflared is off by default and reads its token from a Secret",
  { skip: !hasHelm },
  () => {
    assert.equal(pick(docs(), "Deployment", "overlord-cloudflared"), undefined);
    const tunnel = pick(docs("cloudflared.enabled=true"), "Deployment", "overlord-cloudflared")!;
    const container = tunnel.spec.template.spec.containers[0];
    assert.match(container.image, /^cloudflare\/cloudflared:\d/);
    assert.deepEqual(container.env[0].valueFrom.secretKeyRef, {
      key: "token",
      name: "cloudflared-token",
    });
  },
);

test("chart: invalid values fail with a message", { skip: !hasHelm }, () => {
  for (const [value, message] of [
    ["orchestration.network=isolated", /networkPolicy\.enabled/],
    ["maxConcurrent=0", /maxConcurrent/],
    ["upgrade.drainTimeout=soon", /drainTimeout/],
  ] as const) {
    const result = renderChart(value);
    assert.notEqual(result.status, 0, value);
    assert.match(result.stderr, message);
  }
});

test("chart: everything on renders without error", { skip: !hasHelm }, () => {
  const kinds = new Set(docs(...allOn).map((doc) => doc.kind));
  for (const kind of ["Ingress", "ResourceQuota", "NetworkPolicy", "Secret", "Service"])
    assert.ok(kinds.has(kind), kind);
});

test(
  "chart: the Role equals the access the backend checks in its preflight",
  { skip: !hasHelm },
  () => {
    const role = pick(docs(), "Role", "overlord-agents-controller")!;
    const granted = new Set<string>(
      role.rules.flatMap((rule: { resources: string[]; verbs: string[] }) =>
        rule.resources.flatMap((resource) => rule.verbs.map((verb) => `${verb} ${resource}`)),
      ),
    );
    assert.deepEqual([...requiredAccess.map(accessName)].sort(), [...granted].sort());
  },
);

test(
  "chart: agents.resources.cpuLimit reaches kubernetes.json as a burst ceiling, and is absent by default",
  { skip: !hasHelm },
  () => {
    const read = (...set: string[]) =>
      parseKubernetesConfig(
        JSON.parse(pick(docs(...set), "ConfigMap", "overlord-kubernetes")!.data["kubernetes.json"]),
      ).resources;
    assert.equal(read().cpuLimit, undefined);
    const burst = read("agents.resources.cpus=500m", "agents.resources.cpuLimit=1");
    assert.equal(burst.cpus, "500m");
    assert.equal(burst.cpuLimit, "1");
  },
);

test("chart: there is never more than one controller (ADR 0029)", { skip: !hasHelm }, () => {
  const template = (value: string) =>
    spawnSync("helm", ["template", "o", "charts/overlord", "--set", value], { encoding: "utf8" });
  for (const [value, message] of [
    ["controller.deployment.replicas=2", /replicas must be 0 or 1/],
    ["controller.autoscaling.enabled=true", /autoscaling\.enabled must stay false/],
    ["controller.deployment.strategy.type=RollingUpdate", /strategy\.type must be Recreate/],
    ["controller.deployment.strategy=null", /strategy\.type must be Recreate/],
  ] as const) {
    const result = template(value);
    assert.notEqual(result.status, 0, value);
    assert.match(result.stderr, message, value);
  }
  // Stopping the controller (maintenance, restore) stays possible.
  const stopped = template("controller.deployment.replicas=0");
  assert.equal(stopped.status, 0, stopped.stderr);
});
