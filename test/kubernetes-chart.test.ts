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
  assert.match(role, /resources: \["resourcequotas"\]\s+verbs: \["get", "list"\]/);
  assert.ok(!/persistentvolumeclaims|"\*"/.test(role), "no PVC access, no wildcards");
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
