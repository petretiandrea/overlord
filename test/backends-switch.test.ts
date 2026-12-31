import assert from "node:assert/strict";
import test from "node:test";

import { orchestrationConfigSchema } from "../src/config/orchestration-config.js";
import { config } from "./fixtures/orchestration.js";

const withBackends = (backends: unknown, backend = "docker") => {
  const base = config();
  return orchestrationConfigSchema.safeParse({
    ...base,
    backends,
    environments: base.environments.map((environment) => ({ ...environment, backend })),
  });
};

test("both local backends are on by default, so Compose keeps working", () => {
  const parsed = orchestrationConfigSchema.parse(config());
  assert.deepEqual(parsed.backends, { docker: { enabled: true }, kubernetes: { enabled: true } });
});

test("an environment cannot sit on a backend that is switched off", () => {
  assert.equal(withBackends({ docker: { enabled: true } }).success, true);
  const refused = withBackends({ docker: { enabled: false } });
  assert.equal(refused.success, false);
  assert.match(JSON.stringify(refused.error?.issues), /switched off/);
  assert.equal(withBackends({ kubernetes: { enabled: false } }, "kubernetes").success, false);
});

test("a backend that is switched off with no environment on it is fine", () => {
  const base = config();
  const parsed = orchestrationConfigSchema.safeParse({
    ...base,
    backends: { docker: { enabled: false } },
    environments: base.environments.map((environment) => ({ ...environment, backend: "other" })),
  });
  assert.equal(parsed.success, true);
});
