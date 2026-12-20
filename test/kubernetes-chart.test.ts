import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";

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
    /resources: \["persistentvolumeclaims"\]\s+verbs: \["create", "get", "patch"\]/,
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
