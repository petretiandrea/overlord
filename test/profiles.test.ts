import assert from "node:assert/strict";
import test from "node:test";
import {
  ProfileError,
  agentAllowed,
  effectiveProfile,
  resolveIntake,
  snapshotProfile,
  validateProfile,
  type IntakeRule,
  type Profile,
  type TriggerEvent,
} from "@overlord/core/domain";

const profile = (overrides: Record<string, unknown> = {}): Profile =>
  validateProfile({
    id: "careful",
    name: "Careful",
    coordinator: "planner",
    defaultEnvironment: "docker",
    allowedAgents: ["developer", "reviewer"],
    autonomy: { plan: "approve", pr: "approve" },
    ...overrides,
  });

const event = (context: Record<string, string>): TriggerEvent =>
  ({ integrationId: "linear:main", context }) as unknown as TriggerEvent;
const rule = (overrides: Partial<IntakeRule>): IntakeRule => ({
  id: "r",
  version: 1,
  enabled: true,
  integrationId: "linear:main",
  match: {},
  priority: 0,
  profileId: "careful",
  ...overrides,
});

test("a valid Profile is normalised and defaults come from effectiveProfile", () => {
  const p = profile({ repositories: { "Acme/Backend": { autonomy: { pr: "auto" } } } });
  assert.deepEqual(Object.keys(p.repositories!), ["acme/backend"]);
  const base = effectiveProfile(p);
  assert.equal(base.maxParallelTasks, 2);
  assert.equal(base.maxFeedbackCorrections, 3);
  assert.equal(base.reminderAfterMs, 24 * 60 * 60 * 1000);
  assert.equal(base.autonomy.pr, "approve");
  const repo = effectiveProfile(p, "ACME/backend");
  assert.equal(repo.autonomy.pr, "auto");
  assert.equal(repo.autonomy.plan, "approve");
  assert.equal(effectiveProfile(p, "other/repo").autonomy.pr, "approve");
});

test("invalid Profiles are rejected", () => {
  assert.throws(() => validateProfile(null), ProfileError);
  assert.throws(() => profile({ id: "" }), /Invalid id/);
  assert.throws(() => profile({ coordinator: undefined }), /Invalid coordinator/);
  assert.throws(() => profile({ autonomy: { merge: "auto" } }), /merge cannot be auto/);
  assert.throws(() => profile({ maxParallelTasks: 0 }), /Invalid maxParallelTasks/);
  assert.throws(() => profile({ budget: { maxTokens: -1 } }), /Invalid budget/);
  assert.throws(() => profile({ budget: { dollars: 1 } }), /Invalid budget/);
  assert.throws(() => profile({ repositories: { "not a repo": {} } }), /Invalid repository/);
  assert.throws(() => profile({ allowedAgents: "all" }), /Invalid allowedAgents/);
});

test("the most specific rule wins, then priority; ties fail closed", () => {
  const profiles = [profile(), profile({ id: "bold", name: "Bold" })];
  const rules = [
    rule({ id: "any" }),
    rule({ id: "team", match: { team: "core" }, profileId: "bold" }),
    rule({ id: "project", match: { project: "p1" } }),
  ];
  const byProject = resolveIntake(event({ project: "p1", team: "core" }), rules, profiles);
  assert.equal(byProject.outcome === "routed" && byProject.rule.id, "project");
  const byTeam = resolveIntake(event({ team: "core" }), rules, profiles);
  assert.equal(byTeam.outcome === "routed" && byTeam.profile.id, "bold");
  const fallback = resolveIntake(event({ team: "other" }), rules, profiles);
  assert.equal(fallback.outcome === "routed" && fallback.rule.id, "any");
  const tie = resolveIntake(event({}), [rule({ id: "a" }), rule({ id: "b" })], profiles);
  assert.deepEqual(tie, {
    outcome: "unroutable",
    reason: "Ambiguous intake rules at equal specificity and priority",
  });
  const higher = resolveIntake(
    event({}),
    [rule({ id: "a" }), rule({ id: "b", priority: 5 })],
    profiles,
  );
  assert.equal(higher.outcome === "routed" && higher.rule.id, "b");
});

test("a rule that names only the provider matches every integration of it, and nothing that merely starts alike", () => {
  const profiles = [profile()];
  const routed = (integrationId: string) =>
    resolveIntake(event({}), [rule({ integrationId })], profiles).outcome;
  assert.equal(routed("linear"), "routed", "linear covers linear:main");
  assert.equal(routed("linear:main"), "routed");
  assert.equal(routed("linear:other"), "unroutable");
  assert.equal(routed("lin"), "unroutable");
  assert.equal(routed("linear:ma"), "unroutable");
});

test("disabled rules, other integrations, attributes and missing Profiles do not route", () => {
  const profiles = [profile()];
  assert.equal(
    resolveIntake(event({}), [rule({ enabled: false })], profiles).outcome,
    "unroutable",
  );
  assert.equal(
    resolveIntake(event({}), [rule({ integrationId: "github:x" })], profiles).outcome,
    "unroutable",
  );
  const attr = rule({ match: { attributes: { label: "ai" } } });
  assert.equal(resolveIntake(event({ label: "ai" }), [attr], profiles).outcome, "routed");
  assert.equal(resolveIntake(event({ label: "no" }), [attr], profiles).outcome, "unroutable");
  assert.deepEqual(resolveIntake(event({}), [rule({ profileId: "ghost" })], profiles), {
    outcome: "unroutable",
    reason: "Intake rule references a missing Profile",
  });
});

test("allowed agents: the coordinator, listed ids and listed roles", () => {
  const p = profile({ allowedAgents: ["developer", "role:review"] });
  assert.equal(agentAllowed(p, "planner"), true);
  assert.equal(agentAllowed(p, "developer"), true);
  assert.equal(agentAllowed(p, "stranger"), false);
  assert.equal(agentAllowed(p, "stranger", "role:review"), true);
});

const definitions = {
  agents: [
    { id: "planner", version: 1, runtime: "codex", instructionsRef: "x", capabilities: [] },
    {
      id: "off",
      version: 1,
      runtime: "codex",
      instructionsRef: "x",
      capabilities: [],
      enabled: false,
    },
  ],
  workspaces: [{ id: "ws", version: 1, isolation: "per_work" as const }],
  environments: [
    { id: "docker", version: 1, backend: "docker", capabilities: [], configuration: {} },
  ],
};

test("a Profile resolves to a route with default policies, its runtime overrides and the rule recorded", () => {
  const p = profile({
    runtime: { environmentLifecycle: { mode: "per_execution" }, postExecution: { comment: true } },
  });
  const decision = snapshotProfile(p, definitions, "why", rule({ repositoryHints: ["a/b"] }));
  assert.equal(decision.outcome, "routed");
  if (decision.outcome !== "routed") return;
  assert.equal(decision.route.profileId, "careful");
  assert.equal(decision.route.ruleId, "r");
  assert.equal(decision.route.agent.id, "planner");
  assert.equal(decision.route.environment.id, "docker");
  assert.equal(decision.route.workspace.id, "ws");
  assert.equal(decision.route.policies.environmentLifecycle.mode, "per_execution");
  assert.equal(decision.route.policies.environmentLifecycle.idleTimeoutMs, 30 * 60_000);
  assert.equal(decision.route.policies.postExecution?.comment, true);
  assert.deepEqual(decision.route.repositoryHints, ["a/b"]);
});

test("an integration that answers in place makes the Work comment back, unless the runtime says otherwise", () => {
  const policy = (answerInPlace: boolean | undefined, runtime?: object) => {
    const decision = snapshotProfile(
      profile(runtime ? { runtime } : {}),
      definitions,
      "why",
      undefined,
      answerInPlace,
    );
    assert.equal(decision.outcome, "routed");
    return decision.outcome === "routed" ? decision.route.policies.postExecution : undefined;
  };
  assert.deepEqual(policy(true), { comment: true });
  assert.equal(policy(undefined), undefined);
  assert.equal(policy(false), undefined);
  assert.deepEqual(policy(true, { postExecution: { comment: false } }), { comment: false });
});

test("a manual start resolves a Profile without a rule; missing or disabled definitions are unroutable", () => {
  const manual = snapshotProfile(profile(), definitions, "manual");
  assert.equal(manual.outcome === "routed" && manual.route.ruleId, undefined);
  assert.equal(
    snapshotProfile(profile({ coordinator: "gone" }), definitions, "x").outcome,
    "unroutable",
  );
  const disabled = snapshotProfile(profile({ coordinator: "off" }), definitions, "x");
  assert.equal(disabled.outcome === "unroutable" && disabled.reason, "Agent disabled");
  assert.equal(
    snapshotProfile(profile(), { ...definitions, workspaces: [] }, "x").outcome,
    "unroutable",
  );
});

test("a Profile runtime must be an object", () => {
  assert.throws(() => profile({ runtime: "x" }), ProfileError);
});

test("a Profile may require verification before a pull request, as a boolean only", () => {
  const base = {
    id: "p",
    name: "P",
    coordinator: "planner",
    defaultEnvironment: "docker",
    allowedAgents: [],
  };
  assert.equal(validateProfile({ ...base, requireVerification: true }).requireVerification, true);
  assert.equal(effectiveProfile(validateProfile(base)).requireVerification, false);
  assert.throws(
    () => validateProfile({ ...base, requireVerification: "yes" }),
    /Invalid requireVerification/,
  );
});

test("a Profile lists who may approve from a chat, as trimmed unique ids", () => {
  const base = {
    id: "p",
    name: "P",
    coordinator: "planner",
    defaultEnvironment: "docker",
    allowedAgents: [],
  };
  assert.deepEqual(validateProfile({ ...base, approvers: [" ana ", "ana", "bob"] }).approvers, [
    "ana",
    "bob",
  ]);
  assert.deepEqual(effectiveProfile(validateProfile(base)).approvers, []);
  assert.throws(() => validateProfile({ ...base, approvers: [""] }), /Invalid approvers/);
  assert.throws(() => validateProfile({ ...base, approvers: "ana" }), /Invalid approvers/);
  assert.throws(
    () => validateProfile({ ...base, approvers: Array.from({ length: 21 }, (_, i) => "u" + i) }),
    /Invalid approvers/,
  );
});
