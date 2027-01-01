import { testGate } from "./fixtures/step-gate.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checked, run } from "@overlord/core";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import type { EnvironmentService } from "@overlord/core/application";
import {
  applyPlanOperations,
  transitionTask,
  type RepositoryCheckout,
  type ScheduledExecution,
  type TaskPlan,
} from "@overlord/core/domain";
import { EnvironmentChecks } from "../src/checks.js";
import { createTaskExecution, taskKey, worktreeKeyOf } from "../src/work/task-execution.js";
import { fixture } from "./fixtures/engine.js";

const identity = {
  name: "overlord-test[bot]",
  email: "12345+overlord-test[bot]@users.noreply.github.com",
};
const NOW = "2026-12-30T10:00:00.000Z";

/** A Work with a two-Task plan on a real repository, its git and checks run by the shell on this machine. */
async function setup(options: { maxCorrections?: number } = {}) {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), "overlord-task-verification-"));
  const signal = AbortSignal.timeout(60000);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
  const git = async (cwd: string, args: string[]) =>
    (await checked("git", ["-C", cwd, ...args], { signal, env })).output.trim();

  const work = await f.service.create({
    prompt: "Verify",
    agentId: "developer",
    workspaceId: "empty",
    environmentId: "docker",
    idempotencyKey: "task-verification",
  });
  work.route.environment = {
    ...work.route.environment,
    blueprint: {
      base: "node:22",
      initialize: [],
      setup: [],
      // Passes while the two files agree.
      verify: ["cmp left right"],
      timeoutMs: 30000,
      env: {},
      cache: false,
    },
  };
  f.repository.works.saveWorkState(work);

  const location = join(root, "workspace");
  const source = join(root, "source");
  await mkdir(location);
  await mkdir(source);
  await git(source, ["init", "-b", "main"]);
  await writeFile(join(source, "left"), "1\n");
  await writeFile(join(source, "right"), "1\n");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "upstream"]);
  const git_ = new GitCheckouts(
    async (_id, command, operationSignal) => {
      const payload = { ...JSON.parse(command.input!), root: location };
      return run(command.executable, [...command.args], {
        input: JSON.stringify(payload),
        signal: operationSignal,
      });
    },
    async () => ({ token: "", gitIdentity: identity }),
    true,
  );
  const id = "1".repeat(16);
  const checkout: RepositoryCheckout = {
    id,
    repository: source,
    fullName: "Test/Source",
    ref: "main",
    directory: "repos/source-" + id,
    branch: "overlord/work-abc-" + id,
    status: "preparing",
  };
  Object.assign(checkout, await git_.checkout("execution", checkout, signal), { status: "ready" });

  let plan: TaskPlan = applyPlanOperations(
    { workId: work.id, revision: 0, tasks: [] },
    0,
    [
      { op: "add_task", id: "a", title: "Task a" },
      { op: "add_task", id: "b", title: "Task b" },
    ],
    NOW,
  );
  const plans = {
    getPlan: () => structuredClone(plan),
    worksWithRunningTasks: () => [],
    moveTask: (_workId: string, taskId: string, to: Parameters<typeof transitionTask>[2]) =>
      (plan = transitionTask(plan, taskId, to, NOW)),
  };
  const executions = new Map<string, ScheduledExecution>();
  const execution = (taskId?: string) => {
    const entry = { id: "exec-" + (taskId ?? "work"), workId: work.id, taskId };
    executions.set(entry.id, entry as ScheduledExecution);
    return entry.id;
  };
  const resources = {
    workspace: () => ({ repositories: [checkout] }),
    execute: async (
      _workId: string,
      _executionId: string,
      command: { args: readonly string[]; cwd: string },
      operationSignal: AbortSignal,
    ) => {
      const local = (value: string) => value.replaceAll("/workspace", location);
      return run("sh", ["-c", local(command.args[1])], {
        cwd: local(command.cwd),
        signal: operationSignal,
      });
    },
  };
  const checks = new EnvironmentChecks(
    {
      uow: f.repository.uow,
      works: f.repository.works,
      executions: { getExecution: (entry: string) => executions.get(entry) },
    } as never,
    resources as unknown as EnvironmentService,
    () => true,
    (entry) => worktreeKeyOf(plans, entry),
  );
  const tasks = createTaskExecution({
    plans,
    requirements: () => [],
    workspace: () => resources.workspace() as never,
    checkouts: git_,
    gate: testGate({ autonomy: () => ({ plan: "auto" }) }),
    verification: {
      checks,
      savePlan: (next) => (plan = next),
      maxCorrections: () => options.maxCorrections,
    },
  });

  /** Runs one Task as the scheduler does: worktree, a commit, merge, check of the merged HEAD. */
  const runTask = async (taskId: string, files: Record<string, string>) => {
    const executionId = execution(taskId);
    const task = () => plan.tasks.find((entry) => entry.id === taskId)!;
    plans.moveTask(work.id, taskId, "running");
    const [tree] = await tasks.prepare!(work, task(), executionId, signal);
    const directory = join(location, tree.directory);
    for (const [name, content] of Object.entries(files))
      await writeFile(join(directory, name), content);
    if (Object.keys(files).length) {
      await git(directory, ["add", "."]);
      await git(directory, ["commit", "-m", taskId]);
    }
    const inTask = await checks.verify(executionId, id, signal);
    const head = await git(directory, ["rev-parse", "HEAD"]);
    const integrated = await tasks.integrate!(work, task(), executionId, signal);
    assert.equal(integrated.outcome, "merged");
    const changed = integrated.outcome === "merged" ? (integrated.files ?? []) : [];
    const checkedHead = await tasks.verify!(work, task(), executionId, changed, signal);
    plans.moveTask(work.id, taskId, checkedHead.status === "ok" ? "done" : "failed");
    return { inTask, head, merged: checkedHead };
  };
  const main = join(location, checkout.directory);
  return {
    f,
    work,
    checkout,
    checks,
    execution,
    runTask,
    signal,
    main,
    location,
    git,
    plan: () => plan,
    recorded: () => f.repository.works.getWork(work.id)!.verifications ?? [],
    async close() {
      await f.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a Task verifies its own worktree, and the merged HEAD is checked after each merge", async () => {
  const s = await setup();
  try {
    // Each Task changes one side: each branch fails on its own file, and both together agree.
    const a = await s.runTask("a", { left: "2\n" });
    assert.equal(a.inTask.head, a.head, "the worktree's commit, not the Work checkout's");
    assert.equal(a.inTask.passed, false);
    assert.equal(a.merged.status, "ok");
    const correction = s.plan().tasks.at(-1)!;
    assert.equal(correction.kind, "correction");
    assert.equal(correction.status, "ready");
    assert.equal(s.plan().revision, 1, "an approved plan stays approved");
    assert.match(correction.notes, /Test\/Source[^]*\$ cmp left right/);
    const mergedHead = await s.git(s.main, ["rev-parse", "HEAD"]);
    assert.notEqual(mergedHead, a.head);
    assert.equal(s.recorded().at(-1)!.head, mergedHead);
    assert.equal(s.recorded().at(-1)!.status, "failed");

    await s.runTask("b", { right: "2\n" });
    assert.equal(s.recorded().at(-1)!.status, "passed");
    assert.equal(s.plan().tasks.length, 3, "a passing merge adds nothing");

    // The gate judges the Work's HEAD, whatever a Task recorded after it on its own branch.
    const latest = s.recorded().at(-1)!;
    const work = s.f.repository.works.getWork(s.work.id)!;
    work.verifications!.push({ ...latest, id: "later", status: "failed", head: "f".repeat(40) });
    s.f.repository.works.saveWorkState(work);
    await s.checks.assertVerified(s.execution(), s.checkout, s.signal);
  } finally {
    await s.close();
  }
});

test("a correction that repairs nothing is checked again, up to the cap", async () => {
  const s = await setup({ maxCorrections: 2 });
  try {
    await s.runTask("a", { left: "2\n" });
    await s.runTask("b", { extra: "x\n" });
    assert.equal(s.plan().tasks.length, 3, "a correction not yet finished takes the next failure");
    const first = s.plan().tasks[2];

    // It commits nothing, so nothing is listed as changed: it is still checked, and replaced.
    const attempt = await s.runTask(first.id, {});
    assert.equal(attempt.merged.status, "ok");
    const second = s.plan().tasks[3];
    assert.equal(second.kind, "correction");

    const last = await s.runTask(second.id, {});
    assert.equal(last.merged.status, "failed");
    assert.match((last.merged as { message: string }).message, /limit reached \(2 of 2\)/);
    assert.equal(s.plan().tasks.length, 4);
    assert.equal(existsSync(join(s.location, "tasks", taskKey(second.id), s.checkout.id)), false);
  } finally {
    await s.close();
  }
});
