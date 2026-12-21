import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import type { ExecutionConfig, RepositoryCheckout } from "@overlord/core/domain";
import { defaultExecutionConfig } from "@overlord/core/domain";
import { EnvironmentChecks } from "../src/checks.js";
import { WorkTools } from "../src/work-tools.js";
import { fixture } from "./fixtures/engine.js";

const checkout: RepositoryCheckout = {
  id: "c1",
  repository: "https://github.com/acme/backend.git",
  fullName: "acme/backend",
  ref: "main",
  directory: "repos/backend-c1",
  branch: "overlord/work-x-c1",
  status: "ready",
  initialHead: "a".repeat(40),
  publishedHead: "b".repeat(40),
};

/** The one place checks come from: the blueprint of the Work's environment. */
function withBlueprint(
  f: Awaited<ReturnType<typeof fixture>>,
  workId: string,
  commands: { setup?: string[]; verify?: string[] },
) {
  const work = f.repository.getWork(workId)!;
  work.route.environment = {
    ...work.route.environment,
    blueprint: {
      base: "node:22",
      initialize: [],
      setup: commands.setup ?? [],
      verify: commands.verify ?? [],
      timeoutMs: 5000,
      env: {},
      cache: false,
    },
  };
  f.repository.saveWorkState(work);
}

async function setup(overrides: Partial<ExecutionConfig> = {}) {
  const f = await fixture();
  const work = await f.service.create({
    prompt: "Verify",
    agentId: "developer",
    workspaceId: "empty",
    environmentId: "docker",
    idempotencyKey: "verify-1",
  });
  withBlueprint(f, work.id, { setup: ["npm ci"], verify: ["npm test", "npm run lint"] });
  await f.scheduler.tick();
  await f.scheduler.drain();
  const execution = f.repository.listExecutions(work.id).at(-1)!;
  const state = {
    head: "1".repeat(40),
    dirty: "",
    results: new Map<string, number>(),
    calls: [] as string[],
  };
  const resources = {
    workspace: () => ({ repositories: [checkout] }),
    execute: async (
      _work: string,
      _execution: string,
      command: { args: readonly string[]; cwd: string },
    ) => {
      const script = command.args[1];
      state.calls.push(script);
      if (script === "git rev-parse HEAD") return { exitCode: 0, output: state.head + "\n" };
      if (script === "git status --porcelain") return { exitCode: 0, output: state.dirty };
      if (script.startsWith("test -f "))
        return {
          exitCode: state.calls.filter((c) => c.startsWith("touch") || c.includes("touch")).length
            ? 0
            : 1,
          output: "",
        };
      return { exitCode: state.results.get(script) ?? 0, output: `ran ${script}` };
    },
  };
  const config: ExecutionConfig = {
    ...defaultExecutionConfig,
    requireVerification: true,
    ...overrides,
  };
  const checks = new EnvironmentChecks(
    f.repository,
    resources as unknown as EnvironmentService,
    () => config,
  );
  return { f, work, execution, state, checks };
}
const signal = () => AbortSignal.timeout(5000);

test("setup runs once per checkout and setup revision, and reports failures without throwing", async () => {
  const { f, execution, state, checks } = await setup();
  try {
    const first = await checks.setup(execution.id, checkout, signal());
    assert.equal(first.status, "done");
    assert.deepEqual(
      first.outcomes.map((o) => o.command),
      ["npm ci"],
    );
    const again = await checks.setup(execution.id, checkout, signal());
    assert.equal(again.status, "skipped");
    assert.equal(state.calls.filter((c) => c === "npm ci").length, 1);
    state.calls.length = 0;
    state.results.set("npm ci", 1);
    // Different setup commands → marker changes → runs again and fails visibly.
    withBlueprint(f, execution.workId, { setup: ["npm ci --prefer-offline"], verify: [] });
    const changed = new EnvironmentChecks(
      f.repository,
      {
        workspace: () => ({ repositories: [checkout] }),
        execute: async () => ({ exitCode: 1, output: "npm ERR!" }),
      } as unknown as EnvironmentService,
      () => defaultExecutionConfig,
    );
    const failed = await changed.setup(execution.id, checkout, signal());
    assert.equal(failed.status, "failed");
    assert.match(failed.outcomes[0].summary, /npm ERR/);
    // No setup configured → nothing happens.
    withBlueprint(f, execution.workId, { setup: [], verify: [] });
    assert.equal(
      (
        await new EnvironmentChecks(
          f.repository,
          {} as EnvironmentService,
          () => defaultExecutionConfig,
        ).setup(execution.id, checkout, signal())
      ).status,
      "skipped",
    );
  } finally {
    await f.close();
  }
});

test("run_verification records authoritative results and gates PRs on the current commit", async () => {
  const { f, work, execution, state, checks } = await setup();
  try {
    // Nothing verified yet → denied.
    await assert.rejects(checks.assertVerified(execution.id, checkout, signal()), /non eseguita/);
    // Dirty tree is denied even if verification ran.
    const passed = await checks.verify(execution.id, "c1", signal());
    assert.equal(passed.passed, true);
    assert.equal(passed.head, state.head);
    state.dirty = " M file.ts\n";
    await assert.rejects(checks.assertVerified(execution.id, checkout, signal()), /non committate/);
    state.dirty = "";
    await checks.assertVerified(execution.id, checkout, signal());
    const stored = f.repository.getWork(work.id)!.verifications!;
    assert.deepEqual(
      stored.map((v) => [v.source, v.command, v.status, v.head === state.head]),
      [
        ["overlord", "npm test", "passed", true],
        ["overlord", "npm run lint", "passed", true],
      ],
    );
    // New commit invalidates earlier results.
    state.head = "2".repeat(40);
    await assert.rejects(checks.assertVerified(execution.id, checkout, signal()), /ultimo commit/);
    // A failing check blocks, even if everything else passed.
    state.results.set("npm run lint", 1);
    const failed = await checks.verify(execution.id, "c1", signal());
    assert.equal(failed.passed, false);
    await assert.rejects(checks.assertVerified(execution.id, checkout, signal()), /fallita/);
    // Agent-reported verification can never satisfy the gate.
    state.results.clear();
    const fresh = f.repository.getWork(work.id)!;
    fresh.verifications = [
      ...fresh.verifications!.filter((v) => v.head !== state.head),
      {
        id: "x",
        executionId: execution.id,
        recordedAt: "",
        command: "npm test",
        status: "passed",
        summary: "trust me",
        head: state.head,
        checkoutId: "c1",
      },
    ];
    f.repository.saveWorkState(fresh);
    await assert.rejects(checks.assertVerified(execution.id, checkout, signal()), /non eseguita/);
  } finally {
    await f.close();
  }
});

test("verification gate is off without requireVerification or checks; tool is exposed only when configured", async () => {
  const { f, work, execution, checks } = await setup({ requireVerification: false });
  try {
    await checks.assertVerified(execution.id, checkout, signal());
    assert.equal(checks.requiresVerification(checkout), false);
    const tools = (r?: EnvironmentChecks) =>
      new WorkTools(
        f.repository,
        {} as EnvironmentService,
        () => f.scheduler,
        async () => {
          throw Error("x");
        },
        r,
      )
        .list(f.repository.getWork(work.id)!)
        .map((t) => t.name);
    assert.ok(tools(checks).includes("run_verification"));
    assert.ok(!tools().includes("run_verification"));
    // An environment whose blueprint has no verify commands exposes no tool.
    withBlueprint(f, work.id, { setup: [], verify: [] });
    assert.ok(!tools(checks).includes("run_verification"));
    await assert.rejects(
      checks.verify(execution.id, "missing", signal()),
      /Checkout (non pronto|not ready)/,
    );
  } finally {
    await f.close();
  }
});
