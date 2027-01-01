import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";

import {
  orchestrationConfigSchema,
  sectionNames,
  settingsSections,
} from "../src/config/orchestration-config.js";
import {
  DatabaseConfigurationStore,
  editableSections,
} from "../src/config/orchestration-config-store.js";
import { config } from "./fixtures/orchestration.js";

const seed = () => orchestrationConfigSchema.parse(config());
const profile = {
  id: "team",
  version: 1,
  name: "Team",
  autonomy: {},
  allowedAgents: [],
  coordinator: "codex",
  defaultEnvironment: "local",
};
const rule = {
  id: "rule",
  version: 1,
  enabled: true,
  integrationId: "linear",
  match: {},
  priority: 0,
  profileId: "team",
};

test("every section declares a schema and whether it needs a restart", () => {
  const { version, revision, ...sections } = seed();
  assert.equal(version, 1);
  assert.equal(revision, 1);
  assert.deepEqual(Object.keys(sections).sort(), [...sectionNames].sort());
  assert.deepEqual(
    sectionNames.filter((name) => settingsSections[name].restart),
    ["backends"],
  );
  assert.deepEqual([...editableSections].sort(), [
    "backends",
    "dataRetention",
    "environmentManagement",
    "execution",
    "outboundIntegrations",
    "sshBackends",
    "workspaceRetention",
  ]);
});

test("Profiles and Intake rules are validated by their section's schema", () => {
  const parse = (value: unknown) => orchestrationConfigSchema.safeParse(value);
  assert.ok(parse({ ...config(), profiles: [profile], intakeRules: [rule] }).success);
  for (const [section, value] of [
    ["profiles", { ...profile, coordinator: "" }],
    ["profiles", { ...profile, autonomy: { merge: "auto" } }],
    ["intakeRules", { ...rule, priority: "high" }],
    ["intakeRules", { ...rule, unknown: true }],
  ] as const) {
    const result = parse({ ...config(), [section]: [value] });
    assert.equal(result.success, false, JSON.stringify(value));
    assert.equal(result.error?.issues[0].path[0], section);
  }
});

test("a Profile saved by an older release is read without the modes since refused", () => {
  const stored = {
    ...profile,
    repositories: { "acme/api": { autonomy: { plan: "approve", publish: "off" } } },
  };
  const store = onDatabase(":memory:", (db) =>
    DatabaseConfigurationStore.open(db, seed(), undefined, () => ({
      profiles: [stored as never],
      intakeRules: [],
    })),
  );
  assert.deepEqual(store.current().profiles[0].repositories?.["acme/api"].autonomy, {
    publish: "off",
  });
  assert.equal(stored.repositories["acme/api"].autonomy.plan, "approve", "the record is kept");
  store.close();
});

test("the settings handed out cannot be edited in place", async () => {
  const store = onDatabase(":memory:", (db) => DatabaseConfigurationStore.open(db, seed()));
  const loaded = await store.load();
  for (const settings of [loaded, store.current()]) {
    assert.throws(() => settings.environments.push(settings.environments[0]), TypeError);
    assert.throws(() => (settings.execution.maxConcurrent = 9), TypeError);
  }
  await store.updateSettings((draft) => {
    draft.backends.docker.enabled = !draft.backends.docker.enabled;
    draft.environments = draft.environments.filter((entry) => entry.backend !== "docker");
  }, 1);
  assert.equal(loaded.revision, 1, "a change replaces the object");
  assert.equal(store.current().revision, 2);
  assert.deepEqual(store.pendingRestart(), ["backends"]);
  store.close();
});
