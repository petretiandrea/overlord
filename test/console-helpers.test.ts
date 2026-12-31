import assert from "node:assert/strict";
import test from "node:test";
test("every guided-setup toolchain produces a blueprint the configuration accepts", async () => {
  const { toolchains, roles } = await import("../ui/src/pages/Setup.js");
  const { orchestrationConfigSchema } = await import("../src/config/orchestration-config.js");
  for (const [id, toolchain] of Object.entries(toolchains)) {
    const parsed = orchestrationConfigSchema.safeParse({
      version: 1,
      integrations: [],
      agents: [],
      workspaces: [],
      profiles: [],
      intakeRules: [],
      environments: [
        {
          id: "e",
          version: 1,
          backend: "docker",
          capabilities: ["exec"],
          configuration: { user: "1000:1000" },
          blueprint: {
            base: "overlord-default:codex-node24",
            initialize: toolchain.initialize.length
              ? toolchain.initialize
              : id === "custom"
                ? ["true"]
                : [],
            setup: [],
            verify: ["npm test"],
            timeoutMs: 600000,
            env: {},
            cache: true,
          },
          network: "egress",
        },
      ],
    });
    assert.ok(parsed.success, id);
  }
  assert.ok(
    roles.developer.instructions.length > 20 &&
      roles.reviewer.instructions.includes("Do not modify"),
  );
});

test("a turn shows where its time went, for the phases it reached", async () => {
  const { timingSummary } = await import("../ui/src/pages/WorkDetail.js");
  assert.equal(
    timingSummary({
      queuedMs: 0,
      environmentMs: 42_000,
      prepareMs: 3_000,
      agentMs: 250_000,
      finishMs: 2_400,
    }),
    "Queue 0s · Environment 42s · Preparation 3s · Agent 4m 10s · Finish 2s",
  );
  assert.equal(timingSummary({ environmentMs: 61_000 }), "Environment 1m 1s");
  assert.equal(timingSummary(undefined), "");
});
