import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checked, run } from "@overlord/core";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { IngestEvent } from "@overlord/core/application";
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
  new IngestEvent(repository, settings, () => "work").execute(event());
  const work = repository.works[0];
  const manager = new DirectoryWorkspaces(join(root, "workspaces"), join(root, "archives"));
  const workspace = await manager.materialize(work, work.route.workspace, signal);
  const adapter = new GitCheckouts(
    async (_id, command, operationSignal) => {
      const payload = JSON.parse(command.input!);
      payload.root = workspace.location;
      return run(command.executable, command.args, {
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
      /Branch base del checkout inesistente/,
    );
    const prepared = await f.adapter.checkout("e", f.checkout, f.signal);
    assert.match(prepared.initialHead, /^[a-f0-9]{40,64}$/);
    await writeFile(join(f.folder, "work.txt"), "in progress\n");
    // Local base moved (e.g. manual clone/edits): re-preparing must refuse and keep files.
    await f.git(f.folder, ["commit", "--allow-empty", "-m", "local drift"]);
    await f.git(f.folder, ["update-ref", "refs/heads/main", "HEAD"]);
    await assert.rejects(
      f.adapter.checkout("e", f.checkout, f.signal),
      /base diversa: file conservati/,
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
    await assert.rejects(
      f.adapter.push("e", ready, f.signal),
      /branch remota divergente \(non-fast-forward\)/,
    );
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
    const stored = f.repository.getWork(work.id)!;
    const base = { work: stored, executions: [], outbox: [], workspace: null };
    assert.deepEqual(diagnoseRecovery(base), []);
    stored.status = "needs_attention";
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
      ["retry_work", "retry_action", "checkout_incomplete"],
    );
    assert.equal(items.find((item) => item.kind === "retry_action")?.detail, "boom");
    // Never offer recovery while an execution is active.
    const running = [{ status: "running" }] as never[];
    assert.deepEqual(diagnoseRecovery({ ...base, outbox, workspace, executions: running }), []);
  } finally {
    await f.close();
  }
});
