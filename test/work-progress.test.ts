import assert from "node:assert/strict";
import test from "node:test";
import { workProgress } from "../ui/src/pages/WorkProgress.js";
import type { WorkDetail } from "../ui/src/pages/WorkDetail.js";

const detail = (
  work: Record<string, unknown>,
  executions: Record<string, unknown>[] = [],
  outbox: Record<string, unknown>[] = [],
) =>
  ({
    work: { status: "in_progress", ...work },
    executions,
    outbox,
    inputs: [],
  }) as unknown as WorkDetail;
const state = (d: WorkDetail, id: string) => workProgress(d).steps.find((s) => s.id === id)?.state;

test("progress follows the Work from environment to delivery", () => {
  const provisioning = detail({}, [{ status: "provisioning" }]);
  assert.equal(state(provisioning, "environment"), "current");
  assert.equal(workProgress(provisioning).next.who, "nobody");
  assert.match(workProgress(provisioning).next.text, /first time/);

  const running = detail({}, [{ status: "running" }]);
  assert.equal(state(running, "environment"), "done");
  assert.equal(state(running, "agent"), "current");

  const delivering = detail({}, [{ status: "succeeded" }], [{ status: "sending" }]);
  assert.equal(state(delivering, "agent"), "done");
  assert.equal(state(delivering, "delivery"), "current");

  const done = detail(
    { status: "completed" },
    [{ status: "succeeded" }],
    [{ status: "succeeded" }],
  );
  assert.equal(state(done, "delivery"), "done");
  assert.equal(workProgress(done).next.who, "you");
});

test("what the person must do is spelled out", () => {
  const failed = detail({ status: "failed" }, [{ status: "failed", error: "Connection reset" }]);
  assert.match(workProgress(failed).next.text, /Connection reset/);
  assert.match(workProgress(failed).next.title, /retry/i);

  const legacy = detail({ status: "failed" }, [
    {
      status: "failed",
      error: "Docker environments are defined by their blueprint; configuration accepts only user",
    },
  ]);
  assert.match(workProgress(legacy).next.title, /Fix the environment/);
  assert.match(workProgress(legacy).next.text, /Retry request/);
  assert.equal(
    state(legacy, "environment"),
    "done",
    "the failure happened after provisioning started",
  );

  const lost = detail({ status: "failed" }, [{ status: "failed", error: "x" }]);
  assert.ok(["done", "failed"].includes(state(lost, "environment") ?? ""));

  const checks = detail({ verifications: [{ status: "passed" }, { status: "failed" }] }, [
    { status: "running" },
  ]);
  assert.equal(state(checks, "verify"), "failed");

  const deliveryFailed = detail({}, [{ status: "succeeded" }], [{ status: "failed" }]);
  assert.equal(state(deliveryFailed, "delivery"), "failed");
  assert.match(workProgress(deliveryFailed).next.title, /delivery/i);
});

test("every guided-setup toolchain produces a blueprint the configuration accepts", async () => {
  const { toolchains, roles } = await import("../ui/src/pages/Setup.js");
  const { orchestrationConfigSchema } = await import("../src/orchestration-config.js");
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
  const { timingSummary, workState } = await import("../ui/src/pages/WorkDetail.js");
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
  const asked = workState({
    work: { status: "waiting", question: { text: "Which database?" } },
    inputs: [],
    executions: [{ id: "e", status: "succeeded", inputWatermark: 0 }],
    outbox: [],
  } as never);
  assert.equal(asked.label, "Waiting for your reply");
  assert.equal(asked.description, "Which database?");
});
