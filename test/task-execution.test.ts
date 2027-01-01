import { testGate } from "./fixtures/step-gate.js";
import { partial } from "./fixtures/partial.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { CheckoutOperations } from "@overlord/core/application";
import { resolveMode, validateProfile } from "@overlord/core/domain";
import type {
  Profile,
  ApprovalEvent,
  AutonomyMode,
  RepositoryCheckout,
  Requirement,
  Task,
  TaskPlan,
  Work,
} from "@overlord/core/domain";
import { createTaskExecution, liveProfilePolicies, taskKey } from "../src/work/task-execution.js";
import { requirementsRevision } from "@overlord/core/application";

const task = (id: string, extra: Partial<Task> = {}): Task =>
  ({
    id,
    workId: "w1",
    title: "Title " + id,
    status: "ready",
    dependsOn: [],
    notes: "",
    requirementIds: ["r1"],
    flags: [],
    ...extra,
  }) as Task;
const plan = { workId: "w1", revision: 1, tasks: [task("t1"), task("t2")] } as TaskPlan;
const work = { id: "w1" } as Work;
const checkout = {
  id: "1".repeat(16),
  repository: "https://github.com/acme/api.git",
  fullName: "acme/api",
  ref: "main",
  directory: "repos/api-1",
  branch: "overlord/work-abc-1",
  status: "ready",
} as RepositoryCheckout;

test("a Task key is 16 hex characters, stable per Task and different between Tasks", () => {
  assert.match(taskKey("t1"), /^[a-f0-9]{16}$/);
  assert.equal(taskKey("t1"), taskKey("t1"));
  assert.notEqual(taskKey("t1"), taskKey("t2"));
  assert.match(taskKey("../../evil\n"), /^[a-f0-9]{16}$/);
});

test("the Task prompt carries the request, the linked requirements and the worktrees, without rules", () => {
  const execution = createTaskExecution({
    plans: {} as never,
    requirements: () => [
      partial<Requirement>({ id: "r1", status: "open", text: "Login redirects to Google" }),
    ],
    workspace: () => null,
    checkouts: {} as CheckoutOperations,
    gate: testGate({
      autonomy: () => ({ plan: "auto" }),
      approvals: {
        find: (_workId, step) =>
          step === "plan"
            ? {
                type: "approval.granted",
                workId: "w1",
                step: "plan",
                actor: "owner",
                note: "keep the old login too",
                at: "2026-12-23T10:00:00.000Z",
              }
            : undefined,
        record: (event) => ({ event, recorded: true }),
        list: () => [],
      },
    }),
  });
  const prompt = execution.context(
    work,
    plan.tasks[0],
    plan,
    [{ fullName: "acme/api", directory: "tasks/k/api-1" }],
    "INPUT 1\nAdd Google login",
  );
  assert.match(prompt, /^## Your task: Title t1/);
  assert.match(prompt, /## The request\n[^]*INPUT 1\nAdd Google login/);
  assert.match(prompt, /note when approving the plan\nkeep the old login too/);
  assert.match(prompt, /- r1 \[open\] Login redirects to Google/);
  assert.match(prompt, /- acme\/api: tasks\/k\/api-1/);
});

test("prepare and integrate run git with the Task key inside the given execution", async () => {
  const calls: string[] = [];
  const checkouts = {
    async worktree(executionId: string, _entry: RepositoryCheckout, key: string) {
      calls.push(`worktree|${executionId}|${key}`);
      return { directory: "tasks/" + key + "/api-1", branch: "b", base: "x" };
    },
    async integrate(executionId: string, _entry: RepositoryCheckout, key: string) {
      calls.push(`integrate|${executionId}|${key}`);
      return { status: "merged" as const, head: "h" };
    },
  } as unknown as CheckoutOperations;
  const execution = createTaskExecution({
    plans: {} as never,
    requirements: () => [],
    workspace: () => ({ repositories: [checkout] }) as never,
    checkouts,
    gate: testGate({ autonomy: () => ({ plan: "auto" }) }),
  });
  const signal = AbortSignal.timeout(1000);
  const trees = await execution.prepare!(work, plan.tasks[0], "exec-9", signal);
  assert.deepEqual(trees, [{ fullName: "acme/api", directory: `tasks/${taskKey("t1")}/api-1` }]);
  assert.deepEqual(await execution.integrate!(work, plan.tasks[0], "exec-9", signal), {
    outcome: "merged",
  });
  assert.deepEqual(calls, [
    `worktree|exec-9|${taskKey("t1")}`,
    `integrate|exec-9|${taskKey("t1")}`,
  ]);
});

test("a plan that needs approval starts only with a grant for its current revision", () => {
  const decisions = new Map<number, ApprovalEvent>();
  let mode: AutonomyMode = "approve";
  const execution = createTaskExecution({
    plans: {} as never,
    requirements: () => [],
    workspace: () => null,
    checkouts: {} as CheckoutOperations,
    gate: testGate({
      autonomy: () => ({ plan: mode }),
      approvals: {
        find: (_workId, _step, _target, revision) => decisions.get(revision!),
        record: (event) => ({ event, recorded: true }),
        list: () => [],
      },
    }),
  });
  const event = (type: ApprovalEvent["type"]): ApprovalEvent => ({
    type,
    workId: "w1",
    step: "plan",
    actor: "owner",
    at: "2026-12-23T10:00:00.000Z",
  });
  const revision = (n: number) => ({ ...plan, revision: n }) as TaskPlan;
  assert.equal(execution.mayStart!(work, revision(1)), false, "silence is not consent");
  decisions.set(1, event("approval.granted"));
  assert.equal(execution.mayStart!(work, revision(1)), true);
  assert.equal(execution.mayStart!(work, revision(2)), false, "an edited plan asks again");
  decisions.set(2, event("approval.rejected"));
  assert.equal(execution.mayStart!(work, revision(2)), false, "a rejection never starts");
  mode = "auto";
  assert.equal(execution.mayStart!(work, revision(3)), true, "auto needs no decision");
  mode = "off";
  assert.equal(execution.mayStart!(work, revision(1)), false, "an off step does not run Tasks");
});

test("a Work reads the autonomy and parallelism of its Profile's latest version", () => {
  const profiles = new Map<string, Profile>();
  const store = { getProfile: (id: string) => profiles.get(id) };
  const mine = { route: { profileId: "careful" } } as unknown as Work;
  assert.equal(
    liveProfilePolicies(store, mine),
    undefined,
    "a Profile that is not stored has no policies",
  );
  const careful = (patch: Record<string, unknown>) =>
    validateProfile({
      id: "careful",
      name: "Careful",
      coordinator: "planner",
      defaultEnvironment: "docker",
      allowedAgents: [],
      ...patch,
    });
  profiles.set(
    "careful",
    careful({ autonomy: { plan: "approve" }, maxParallelTasks: 3, budget: { maxCostUsd: 5 } }),
  );
  const before = liveProfilePolicies(store, mine)!;
  assert.equal(resolveMode("plan", before.autonomy), "approve");
  assert.equal(before.maxParallelTasks, 3);
  assert.deepEqual(before.budget, { maxCostUsd: 5 });
  profiles.set("careful", careful({ autonomy: { plan: "auto" } }));
  const after = liveProfilePolicies(store, mine)!;
  assert.equal(
    resolveMode("plan", after.autonomy),
    "auto",
    "a new version applies to a running Work",
  );
  assert.equal(after.maxParallelTasks, 2, "the Profile default applies when it sets none");
  assert.equal(after.budget, undefined, "a new version drops the budget it no longer sets");
});

test("requirements that need approval hold the plan until the owner approves exactly that set", () => {
  const reqs = [{ id: "r1", text: "Login redirects to Google" }] as Requirement[];
  const decisions = new Map<number, ApprovalEvent>();
  let mode: AutonomyMode = "approve";
  let list = reqs;
  const execution = createTaskExecution({
    plans: {} as never,
    requirements: () => list,
    workspace: () => null,
    checkouts: {} as CheckoutOperations,
    gate: testGate({
      requirements: () => list,
      autonomy: () => ({ plan: "auto", requirements: mode }),
      approvals: {
        find: (_workId, step, _target, revision) =>
          step === "requirements" ? decisions.get(revision!) : undefined,
        record: (event) => ({ event, recorded: true }),
        list: () => [],
      },
    }),
  });
  const decision = (type: ApprovalEvent["type"]): ApprovalEvent => ({
    type,
    workId: "w1",
    step: "requirements",
    actor: "owner",
    at: "2026-12-23T10:00:00.000Z",
  });
  assert.equal(execution.mayStart!(work, plan), false, "silence is not consent");
  decisions.set(requirementsRevision(reqs), decision("approval.granted"));
  assert.equal(execution.mayStart!(work, plan), true);
  list = [{ id: "r1", text: "Login redirects to Google, then back" }] as Requirement[];
  assert.equal(execution.mayStart!(work, plan), false, "a reworded requirement asks again");
  decisions.set(requirementsRevision(list), decision("approval.rejected"));
  assert.equal(execution.mayStart!(work, plan), false, "a rejection never starts");
  mode = "auto";
  assert.equal(execution.mayStart!(work, plan), true);
  mode = "off";
  assert.equal(execution.mayStart!(work, plan), true, "a skipped step gates nothing");
  mode = "approve";
  list = [];
  assert.equal(execution.mayStart!(work, plan), true, "no requirements, nothing to approve");
});

test("marking a requirement done does not ask for approval again", () => {
  const open = [{ id: "r1", text: "A", status: "open" }] as Requirement[];
  const done = [{ id: "r1", text: "A", status: "done" }] as Requirement[];
  assert.equal(requirementsRevision(open), requirementsRevision(done));
  assert.notEqual(
    requirementsRevision(open),
    requirementsRevision([...open, ...open.map((r) => ({ ...r, id: "r2" }))]),
  );
});
