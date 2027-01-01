import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { WorkspaceRegistry } from "@overlord/core/adapters/workspace-registry";
import { FakeWorkspaces } from "./fixtures/environments.js";
import type { RepositoryCheckout, Work, WorkspaceInstance } from "@overlord/core/domain";
import type { WorkspaceManager } from "@overlord/core/application";
import { checked, run } from "@overlord/core";
import { IngestEvent } from "@overlord/core/application";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

const identity = {
  name: "overlord-test[bot]",
  email: "12345+overlord-test[bot]@users.noreply.github.com",
};

test("multiple checkouts preserve files; only GitHub App author AND committer can be pushed", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-checkouts-"));
  const signal = AbortSignal.timeout(60000);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
  const git = async (cwd: string, args: string[], overrides = {}) =>
    (
      await checked("git", ["-C", cwd, ...args], { signal, env: { ...env, ...overrides } })
    ).output.trim();
  try {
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
    const checkouts: RepositoryCheckout[] = [];
    for (const [index, name] of ["backend", "frontend"].entries()) {
      const source = join(root, name);
      await mkdir(source);
      await git(source, ["init", "-b", "main"]);
      await writeFile(join(source, "README.md"), "upstream\n");
      await git(source, ["add", "."]);
      // Existing upstream history need not belong to App.
      await git(source, ["commit", "-m", "upstream"], {
        GIT_AUTHOR_NAME: "Maintainer",
        GIT_COMMITTER_NAME: "Maintainer",
      });
      const id = String(index + 1).repeat(16);
      const checkout: RepositoryCheckout = {
        id,
        repository: source,
        fullName: "test/" + name,
        ref: "main",
        directory: "repos/" + name + "-" + id,
        branch: "overlord/work-abc-" + id,
        status: "preparing",
      };
      await assert.rejects(
        adapter.checkout("execution", { ...checkout, ref: "feature/not-created-yet" }, signal),
        /Checkout base branch does not exist/,
      );
      const prepared = await adapter.checkout("execution", checkout, signal);
      Object.assign(checkout, prepared, { status: "ready" });
      checkouts.push(checkout);
      const folder = join(workspace.location, checkout.directory);
      await writeFile(join(folder, "change.txt"), "change\n");
      await adapter.checkout("execution", checkout, signal);
      assert.equal(await readFile(join(folder, "change.txt"), "utf8"), "change\n");
      await git(folder, ["add", "."]);
      await git(folder, ["commit", "-m", "change"]);
      assert.equal(
        await git(folder, ["log", "-1", "--format=%an|%ae|%cn|%ce"]),
        [identity.name, identity.email, identity.name, identity.email].join("|"),
      );
      await git(folder, ["push", "origin", "HEAD:refs/heads/" + checkout.branch]);
      const published = await adapter.published("execution", checkout, signal);
      assert.equal(await git(source, ["rev-parse", checkout.branch]), published.head);
    }
    const checkout = checkouts[0],
      folder = join(workspace.location, checkout.directory);
    await writeFile(join(checkout.repository, "upstream-later.txt"), "later upstream\n");
    await git(checkout.repository, ["add", "."]);
    await git(checkout.repository, ["commit", "-m", "later human upstream"], {
      GIT_AUTHOR_NAME: "Maintainer",
      GIT_COMMITTER_NAME: "Maintainer",
    });
    await git(folder, ["fetch", "origin", "main"]);
    await git(folder, ["merge", "--no-edit", "FETCH_HEAD"]);
    await git(folder, ["push", "origin", "HEAD:refs/heads/" + checkout.branch]);
    const merged = await adapter.published("execution", checkout, signal);
    assert.equal(await git(checkout.repository, ["rev-parse", checkout.branch]), merged.head);
    const published = await git(folder, ["rev-parse", "HEAD"]);
    for (const overrides of [
      { GIT_AUTHOR_NAME: "Human" },
      { GIT_AUTHOR_EMAIL: "human@example.com" },
      { GIT_COMMITTER_NAME: "Human" },
      { GIT_COMMITTER_EMAIL: "human@example.com" },
    ]) {
      await git(folder, ["commit", "--allow-empty", "-m", "wrong identity"], overrides);
      await assert.rejects(
        adapter.published("execution", checkout, signal),
        /author and committer/,
      );
      assert.equal(await git(checkout.repository, ["rev-parse", checkout.branch]), published);
      await git(folder, ["reset", "--hard", published]);
    }
    await git(checkout.repository, ["commit", "--allow-empty", "-m", "independent remote change"]);
    const remoteTip = await git(checkout.repository, ["rev-parse", "HEAD"]);
    await git(checkout.repository, ["update-ref", "refs/heads/" + checkout.branch, remoteTip]);
    await assert.rejects(adapter.published("execution", checkout, signal), /Branch not published/);
    assert.equal(await git(checkout.repository, ["rev-parse", checkout.branch]), remoteTip);
    await writeFile(join(folder, "dirty.txt"), "preserve\n");
    const attached = { ...workspace, repositories: checkouts };
    const archived = await manager.archive(work, attached, signal);
    const restored = await manager.restore(work, archived, signal);
    assert.deepEqual(restored.repositories, checkouts);
    assert.equal(await readFile(join(folder, "dirty.txt"), "utf8"), "preserve\n");
    assert.equal(
      await git(join(workspace.location, checkouts[1].directory), ["branch", "--show-current"]),
      checkouts[1].branch,
    );
    const other = { ...structuredClone(work), id: "another-work" };
    assert.notEqual(
      (await manager.materialize(other, other.route.workspace, signal)).location,
      workspace.location,
    );
    await assert.rejects(manager.restore(other, restored, signal), /ownership\/location/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkout requires App identity and rejects unsafe repository/path without network", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-checkout-validation-"));
  const checkout: RepositoryCheckout = {
    id: "a".repeat(16),
    repository: "https://github.com/test/repo.git",
    fullName: "test/repo",
    ref: "main",
    directory: "repos/repo-" + "a".repeat(16),
    branch: "overlord/work-abc-" + "a".repeat(16),
    status: "preparing",
  };
  const signal = AbortSignal.timeout(10000);
  const missing = new GitCheckouts(
    async () => {
      throw Error("must not execute");
    },
    async () => null,
  );
  await assert.rejects(missing.checkout("exec", checkout, signal), /identity unavailable/);
  const adapter = new GitCheckouts(
    async (_id, command) =>
      run(command.executable, [...command.args], {
        signal,
        input: JSON.stringify({ ...JSON.parse(command.input!), root }),
      }),
    async () => ({ token: "fake", gitIdentity: identity }),
  );
  try {
    for (const repository of [
      "https://user:secret@github.com/test/repo.git",
      "file:///tmp/repo",
      "ext::danger",
    ])
      await assert.rejects(adapter.checkout("exec", { ...checkout, repository }, signal), /failed/);
    await assert.rejects(
      adapter.checkout("exec", { ...checkout, directory: "../escape" }, signal),
      /failed/,
    );
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(
      outside,
      join(root, "repos", checkout.directory.split("/")[1]),
      process.platform === "win32" ? "junction" : "dir",
    );
    await assert.rejects(adapter.checkout("exec", checkout, signal), /failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Task worktrees share the Work checkout; integration merges, reports conflicts and aborts", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-task-worktrees-"));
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
  try {
    const location = join(root, "workspace");
    await mkdir(location);
    const adapter = new GitCheckouts(
      async (_id, command, operationSignal) => {
        const payload = JSON.parse(command.input!);
        payload.root = location;
        return run(command.executable, [...command.args], {
          input: JSON.stringify(payload),
          signal: operationSignal,
        });
      },
      async () => ({ token: "", gitIdentity: identity }),
      true,
    );
    const source = join(root, "source");
    await mkdir(source);
    await git(source, ["init", "-b", "main"]);
    await writeFile(join(source, "shared.txt"), "base\n");
    await git(source, ["add", "."]);
    await git(source, ["commit", "-m", "upstream"]);
    const id = "1".repeat(16);
    const checkout: RepositoryCheckout = {
      id,
      repository: source,
      fullName: "test/source",
      ref: "main",
      directory: "repos/source-" + id,
      branch: "overlord/work-abc-" + id,
      status: "preparing",
    };
    Object.assign(checkout, await adapter.checkout("execution", checkout, signal), {
      status: "ready",
    });
    const main = join(location, checkout.directory);
    const keys = ["a", "b", "c"].map((letter) => letter.repeat(16));
    const trees: string[] = [];
    for (const key of keys) {
      const made = await adapter.worktree("execution", checkout, key, signal);
      assert.equal(made.branch, "overlord/task-abc-" + id + "-" + key);
      assert.equal(made.directory, "tasks/" + key + "/source-" + id);
      assert.deepEqual(await adapter.worktree("execution", checkout, key, signal), made);
      trees.push(join(location, made.directory));
    }
    assert.equal(
      await git(trees[0], ["branch", "--show-current"]),
      "overlord/task-abc-" + id + "-" + keys[0],
    );
    await writeFile(join(trees[0], "a.txt"), "task a\n");
    await writeFile(join(trees[1], "b.txt"), "task b\n");
    await writeFile(join(trees[2], "shared.txt"), "task c\n");
    for (const tree of trees) {
      await git(tree, ["add", "."]);
      await git(tree, ["commit", "-m", "task work"]);
    }
    const first = await adapter.integrate("execution", checkout, keys[0], signal);
    assert.equal(first.status, "merged");
    assert.deepEqual((first as { files?: string[] }).files, ["a.txt"]);
    assert.equal((await readFile(join(main, "a.txt"), "utf8")).replace(/\r\n/g, "\n"), "task a\n");
    const second = await adapter.integrate("execution", checkout, keys[1], signal);
    assert.equal(second.status, "merged");
    assert.equal(await git(main, ["rev-parse", "HEAD"]), (second as { head: string }).head);
    assert.deepEqual(await adapter.integrate("execution", checkout, keys[0], signal), {
      status: "merged",
      head: (second as { head: string }).head,
    });
    await assert.rejects(() =>
      git(main, [
        "rev-parse",
        "--verify",
        "refs/heads/" + "overlord/task-abc-" + id + "-" + keys[0],
      ]),
    );
    // A change to the same file as an already-integrated Task conflicts and leaves the Work branch untouched.
    await git(main, ["checkout", "-q", "--detach"]);
    await git(main, ["checkout", "-q", checkout.branch]);
    await writeFile(join(main, "shared.txt"), "work edit\n");
    await git(main, ["commit", "-am", "work edit"]);
    const before = await git(main, ["rev-parse", "HEAD"]);
    const conflict = await adapter.integrate("execution", checkout, keys[2], signal);
    assert.deepEqual(conflict, { status: "conflict", paths: ["shared.txt"] });
    assert.equal(await git(main, ["rev-parse", "HEAD"]), before);
    assert.equal(await git(main, ["status", "--porcelain"]), "");
    // Uncommitted work in a Task worktree is reported, not merged.
    await writeFile(join(trees[2], "dirty.txt"), "x\n");
    const dirty = await adapter.integrate("execution", checkout, keys[2], signal);
    assert.equal(dirty.status, "conflict");
    // A fresh start saves the commits and uncommitted files, then cuts the worktree from the Work branch again.
    const task = "overlord/task-abc-" + id + "-" + keys[2];
    const again = await adapter.worktree("execution", checkout, keys[2], signal, true);
    assert.equal(again.previousBranch, task + "-attempt-1");
    assert.equal(await git(trees[2], ["rev-parse", "HEAD"]), before);
    assert.equal(await git(trees[2], ["status", "--porcelain"]), "");
    assert.equal(await git(main, ["show", task + "-attempt-1:shared.txt"]), "task c");
    assert.equal(await git(main, ["show", task + "-attempt-1:dirty.txt"]), "x");
    // Nothing new to save: no second branch, and the earlier one is still reported.
    assert.deepEqual(await adapter.worktree("execution", checkout, keys[2], signal, true), again);
    await writeFile(join(trees[2], "shared.txt"), "work edit\ntask c\n");
    await git(trees[2], ["commit", "-am", "task c again"]);
    assert.equal(
      (await adapter.integrate("execution", checkout, keys[2], signal)).status,
      "merged",
    );
    await assert.rejects(adapter.worktree("execution", checkout, "../escape", signal), /failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a directory workspace and the registry that holds it share the workspace across environments", () => {
  const directory = new DirectoryWorkspaces("unused-root", "unused-archive");
  const work = { route: { workspace: { provider: "directory" } } } as unknown as Work;
  assert.equal(directory.sharesAcrossEnvironments(), true);
  assert.equal(
    new WorkspaceRegistry(new Map([["directory", directory]])).sharesAcrossEnvironments(work),
    true,
  );
  // A provider that does not declare the capability does not share.
  const silent = new FakeWorkspaces();
  silent.sharesAcrossEnvironments = undefined as never;
  assert.equal(
    new WorkspaceRegistry(new Map([["directory", silent]])).sharesAcrossEnvironments(work),
    false,
  );
});

test("the registry hands a release to the Work's provider, and refuses when it has none", async () => {
  const released: string[] = [];
  const work = { id: "w1", route: { workspace: { provider: "kube" } } } as unknown as Work;
  const instance = {} as WorkspaceInstance;
  const capable = {
    release: async (target: Work) => void released.push(target.id),
  } as unknown as WorkspaceManager;
  await new WorkspaceRegistry(new Map([["kube", capable]])).release(
    work,
    instance,
    AbortSignal.timeout(1000),
  );
  assert.deepEqual(released, ["w1"]);
  assert.throws(
    () =>
      new WorkspaceRegistry(new Map([["kube", {} as WorkspaceManager]])).release(
        work,
        instance,
        AbortSignal.timeout(1000),
      ),
    { code: "unsupported_capability" },
  );
});
