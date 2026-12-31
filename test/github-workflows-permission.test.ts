import assert from "node:assert/strict";
import test from "node:test";

import { orchestrationConfigSchema } from "../src/config/orchestration-config.js";
import { config } from "./fixtures/orchestration.js";

const withGithub = (github: unknown) =>
  orchestrationConfigSchema.parse({
    ...config(),
    execution: { ...config().execution, github },
  });

test("a repository can be granted the workflows permission, and the default stays without it", () => {
  const granted = withGithub({
    permissions: { contents: "write", pull_requests: "write" },
    repositories: { "acme/api": { contents: "write", workflows: "write" } },
  });
  assert.equal(granted.execution.github?.repositories?.["acme/api"]?.workflows, "write");
  assert.equal(granted.execution.github?.permissions.workflows, undefined);
  assert.equal(withGithub(undefined).execution.github?.permissions.workflows, undefined);
});

test("an unknown GitHub permission is still refused", () => {
  assert.throws(() => withGithub({ permissions: { contents: "write", admin: "write" } }));
});
