import { memoryStores } from "./fixtures/memory.js";
import { forceStatus } from "./fixtures/work-status.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checked, run } from "@overlord/core";
import { GitHubPullRequestPublisher } from "@overlord/github";
import { LinearCommentPublisher } from "@overlord/linear";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { IngestEvent, WorkReconciler } from "@overlord/core/application";
import { diagnoseRecovery, type RepositoryCheckout } from "@overlord/core/domain";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";
import { fixture } from "./fixtures/engine.js";

const identity = {
  name: "overlord-test[bot]",
  email: "12345+overlord-test[bot]@users.noreply.github.com",
};

async function checkoutFixture() {
  const root = await mkdtemp(join(tmpdir(), "overlord-recovery-"));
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
  const settings = config();
  settings.workspaces[0].provider = "directory";
  const repository = new MemoryIngestionRepository();
  new IngestEvent(memoryStores(repository), settings, () => "work").execute(event());
  const work = repository.works[0];
  const manager = new DirectoryWorkspaces(join(root, "workspaces"), join(root, "archives"));
  const workspace = await manager.materialize(work, work.route.workspace, signal);
  const adapter = new GitCheckouts(
    async (_id, command, operationSignal) => {
      const payload = JSON.parse(command.input!);
      payload.root = workspace.location;
      return run(command.executable, [...command.args], {
        input: JSON.stringify(payload),
        signal: operationSignal,
      });
    },
    async () => ({ token: "", gitIdentity: identity }),
    true,
  );
  const source = join(root, "upstream");
  await mkdir(source);
  await git(source, ["init", "-b", "main"]);
  await writeFile(join(source, "README.md"), "upstream\n");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "upstream"]);
  const id = "1".repeat(16);
  const checkout: RepositoryCheckout = {
    id,
    repository: source,
    fullName: "test/upstream",
    ref: "main",
    directory: "repos/upstream-" + id,
    branch: "overlord/work-abc-" + id,
    status: "preparing",
  };
  return {
    root,
    signal,
    git,
    adapter,
    source,
    checkout,
    folder: join(workspace.location, checkout.directory),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

// BEAES-16: managed checkout failed (wrong base) and files already existed.
test("recovery: failed checkout is retryable with the correct base and keeps existing files", async () => {
  const f = await checkoutFixture();
  try {
    await assert.rejects(
      f.adapter.checkout("e", { ...f.checkout, ref: "no-such-branch" }, f.signal),
      /Checkout base branch does not exist/,
    );
    const prepared = await f.adapter.checkout("e", f.checkout, f.signal);
    assert.match(prepared.initialHead, /^[a-f0-9]{40,64}$/);
    await writeFile(join(f.folder, "work.txt"), "in progress\n");
    // Local base moved (e.g. manual clone/edits): re-preparing must refuse and keep files.
    await f.git(f.folder, ["commit", "--allow-empty", "-m", "local drift"]);
    await f.git(f.folder, ["update-ref", "refs/heads/main", "HEAD"]);
    await assert.rejects(
      f.adapter.checkout("e", f.checkout, f.signal),
      /different base: files preserved/,
    );
    assert.equal(await readFile(join(f.folder, "work.txt"), "utf8"), "in progress\n");
    // Re-running checkout on a ready checkout is idempotent.
    const again = await f.adapter.checkout(
      "e",
      { ...f.checkout, initialHead: prepared.initialHead, status: "ready" },
      f.signal,
    );
    assert.equal(again.initialHead, prepared.initialHead);
  } finally {
    await f.cleanup();
  }
});

// BEAES-6: remote branch diverged; commits must survive and be publishable on a new branch.
test("recovery: diverged push is rejected without losing commits, which publish on a new branch", async () => {
  const f = await checkoutFixture();
  try {
    const prepared = await f.adapter.checkout("e", f.checkout, f.signal);
    const ready: RepositoryCheckout = {
      ...f.checkout,
      initialHead: prepared.initialHead,
      status: "ready",
    };
    await writeFile(join(f.folder, "fix.txt"), "fix\n");
    await f.git(f.folder, ["add", "."]);
    await f.git(f.folder, ["commit", "-m", "fix"]);
    const local = await f.git(f.folder, ["rev-parse", "HEAD"]);
    // Someone else moved the target branch to an unrelated commit.
    await f.git(f.source, ["commit", "--allow-empty", "-m", "independent"]);
    const remoteTip = await f.git(f.source, ["rev-parse", "HEAD"]);
    await f.git(f.source, ["update-ref", "refs/heads/" + ready.branch, remoteTip]);
    // The agent's native push is rejected by the remote (non-fast-forward)...
    await assert.rejects(f.git(f.folder, ["push", "origin", "HEAD:refs/heads/" + ready.branch]));
    // ...and Overlord refuses to treat the diverged branch as published.
    await assert.rejects(f.adapter.published("e", ready, f.signal), /Branch not published/);
    // Nothing lost locally, nothing forced remotely.
    assert.equal(await f.git(f.folder, ["rev-parse", "HEAD"]), local);
    assert.equal(await f.git(f.source, ["rev-parse", ready.branch]), remoteTip);
    // Recovery: publish the same commit on a new branch (native Git, no force).
    const recovery = ready.branch + "-recovery";
    await f.git(f.folder, ["push", "origin", local + ":refs/heads/" + recovery]);
    assert.equal(await f.git(f.source, ["rev-parse", recovery]), local);
  } finally {
    await f.cleanup();
  }
});

test("diagnoseRecovery reports only safe, existing recovery actions", async () => {
  const f = await fixture();
  try {
    const work = await f.service.create({
      prompt: "Recover me",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "recover-1",
    });
    const stored = f.repository.works.getWork(work.id)!;
    const base = { work: stored, executions: [], outbox: [], workspace: null };
    assert.deepEqual(diagnoseRecovery(base), []);
    forceStatus(stored, "needs_attention");
    const outbox = [
      {
        action: { id: "a1", kind: "pull_request.ensure" },
        status: "failed",
        error: "boom",
      },
      { action: { id: "a2", kind: "resource.comment" }, status: "succeeded", error: null },
    ] as never[];
    const workspace = {
      repositories: [
        { id: "r1", fullName: "acme/backend", ref: "main", status: "preparing" },
        { id: "r2", fullName: "acme/web", ref: "main", status: "ready" },
      ],
    } as never;
    const items = diagnoseRecovery({ ...base, outbox, workspace });
    assert.deepEqual(
      items.map((item) => item.kind),
      ["retry_work", "reconcile", "retry_action", "checkout_incomplete"],
    );
    assert.equal(items.find((item) => item.kind === "retry_action")?.detail, "boom");
    // Never offer recovery while an execution is active.
    const running = [{ status: "running" }] as never[];
    assert.deepEqual(diagnoseRecovery({ ...base, outbox, workspace, executions: running }), []);
  } finally {
    await f.close();
  }
});

test("reconciler settles uncertain deliveries from real provider state and never guesses", async () => {
  const f = await fixture();
  try {
    const created = await f.service.create({
      prompt: "Reconcile",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "reconcile-1",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    const work = f.repository.works.getWork(created.id)!;
    const execution = f.repository.executions.listExecutions(work.id).at(-1)!;
    assert.equal(execution.status, "succeeded");
    const record = (id: string, status: "needs_attention" | "failed") => ({
      action: {
        id,
        integrationId: "github",
        workId: work.id,
        executionId: execution.id,
        kind: "pull_request.ensure",
        target: { provider: "github", type: "repository", id },
        idempotencyKey: id,
        attributes: {},
      },
      status,
      attempt: 1,
      availableAt: 0,
      lease: null,
      error: "Delivery outcome uncertain; automatic resend denied",
    });
    for (const [id, status] of [
      ["delivered", "needs_attention"],
      ["absent", "needs_attention"],
      ["unknown", "failed"],
      ["throws", "needs_attention"],
    ] as const)
      f.repository.outbox.saveOutbox(record(id, status));
    forceStatus(work, "needs_attention");
    f.repository.works.saveWorkState(work);
    const verdicts: Record<string, () => Promise<never> | object> = {
      delivered: () => ({
        state: "delivered",
        receipt: { externalId: "7", url: "https://github.com/a/b/pull/7" },
      }),
      absent: () => ({ state: "absent" }),
      unknown: () => ({ state: "unknown" }),
      throws: () => Promise.reject(new Error("provider down")),
    };
    const reconciler = new WorkReconciler(
      f.repository,
      new Map([
        [
          "github",
          {
            deliveryGuarantee: "guarded" as const,
            supports: () => true,
            publish: async () => {
              throw Error("reconcile must never write");
            },
            verify: async (action: { id: string }) => verdicts[action.id]() as never,
          },
        ],
      ]),
    );
    const report = await reconciler.reconcile(work.id, AbortSignal.timeout(5000));
    const outcome = Object.fromEntries(report.items.map((i) => [i.actionId, i.outcome]));
    assert.deepEqual(outcome, {
      delivered: "delivered",
      absent: "requeued",
      unknown: "unknown",
      throws: "unknown",
    });
    const stored = Object.fromEntries(
      f.repository.outbox.listOutbox(work.id).map((r) => [r.action.id, r]),
    );
    assert.equal(stored.delivered.status, "succeeded");
    assert.equal(stored.delivered.receipt?.url, "https://github.com/a/b/pull/7");
    assert.equal(stored.delivered.error, null);
    assert.equal(stored.absent.status, "pending");
    assert.equal(stored.unknown.status, "failed");
    assert.equal(stored.throws.status, "needs_attention");
    // Unverified records remain, so the Work stays parked for a human.
    assert.equal(report.workReopened, false);
    assert.equal(f.repository.works.getWork(work.id)!.status, "needs_attention");

    // Once every record is settled, the Work returns to waiting.
    for (const id of ["unknown", "throws"]) verdicts[id] = () => ({ state: "delivered" });
    const second = await reconciler.reconcile(work.id, AbortSignal.timeout(5000));
    assert.equal(second.items.length, 2);
    // `absent` is pending (queued for resend), not unsettled: nothing blocks the reopen.
    assert.equal(second.workReopened, true);
    assert.equal(f.repository.works.getWork(work.id)!.status, "waiting");
  } finally {
    await f.close();
  }
});

test("GitHub and Linear publishers verify delivery read-only", async () => {
  const intent = {
    id: "00000000-0000-4000-8000-000000000001",
    integrationId: "github",
    workId: "work-1",
    executionId: "exec-1",
    kind: "pull_request.ensure",
    target: { provider: "repository", type: "repository", id: "https://github.com/o/r.git" },
    idempotencyKey: "exec-1:pr",
    attributes: {
      repository: "https://github.com/o/r.git",
      head: "overlord/work",
      base: "main",
      title: "T",
      body: "B",
    },
  };
  const methods: string[] = [];
  const pull = (body: string | null, state = "open") => ({
    number: 9,
    html_url: "https://github.com/o/r/pull/9",
    body,
    state,
    head: { ref: "overlord/work" },
    base: { ref: "main" },
  });
  const serve = (entries: unknown[], status = 200) =>
    new GitHubPullRequestPublisher(async () => "token", (async (
      _url: unknown,
      init?: { method?: string },
    ) => {
      methods.push(init?.method ?? "GET");
      return new Response(JSON.stringify(entries), { status });
    }) as typeof fetch);
  const signal = AbortSignal.timeout(5000);
  assert.deepEqual(await serve([]).verify(intent, signal), { state: "absent" });
  assert.deepEqual(await serve([pull("x\n<!-- overlord-work:work-1 -->")]).verify(intent, signal), {
    state: "delivered",
    receipt: { externalId: "9", url: "https://github.com/o/r/pull/9" },
  });
  // Someone else's PR on the same branch, closed unmanaged PR, API errors: never claim delivery.
  assert.deepEqual(await serve([pull("human PR")]).verify(intent, signal), { state: "unknown" });
  assert.deepEqual(
    await serve([pull("<!-- overlord-work:work-1 -->", "closed")]).verify(intent, signal),
    { state: "unknown" },
  );
  assert.deepEqual(await serve([], 500).verify(intent, signal), { state: "unknown" });
  assert.deepEqual(
    methods.filter((m) => m !== "GET"),
    [],
  );

  const comment = {
    ...intent,
    kind: "resource.comment",
    target: { provider: "linear", type: "issue", id: "issue-1" },
    attributes: { body: "hello" },
  };
  const linear = (found: { issueId: string; body: string } | null) =>
    new LinearCommentPublisher({
      async findIssueComment() {
        return found;
      },
      async createIssueCommentWithId() {
        throw Error("verify must not write");
      },
    });
  assert.deepEqual(await linear(null).verify(comment), { state: "absent" });
  assert.deepEqual(await linear({ issueId: "issue-1", body: "hello" }).verify(comment), {
    state: "delivered",
    receipt: { externalId: comment.id },
  });
  assert.deepEqual(await linear({ issueId: "issue-1", body: "other" }).verify(comment), {
    state: "unknown",
  });
});
