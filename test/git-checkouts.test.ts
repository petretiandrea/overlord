import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import type { RepositoryCheckout } from "@overlord/core/domain";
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
        /Branch base del checkout inesistente/,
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
      await assert.rejects(adapter.published("execution", checkout, signal), /autore e committer/);
      assert.equal(await git(checkout.repository, ["rev-parse", checkout.branch]), published);
      await git(folder, ["reset", "--hard", published]);
    }
    await git(checkout.repository, ["commit", "--allow-empty", "-m", "independent remote change"]);
    const remoteTip = await git(checkout.repository, ["rev-parse", "HEAD"]);
    await git(checkout.repository, ["update-ref", "refs/heads/" + checkout.branch, remoteTip]);
    await assert.rejects(adapter.published("execution", checkout, signal), /Branch non pubblicata/);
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
      run(command.executable, command.args, {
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
      await assert.rejects(
        adapter.checkout("exec", { ...checkout, repository }, signal),
        /non riuscito/,
      );
    await assert.rejects(
      adapter.checkout("exec", { ...checkout, directory: "../escape" }, signal),
      /non riuscito/,
    );
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(
      outside,
      join(root, "repos", checkout.directory.split("/")[1]),
      process.platform === "win32" ? "junction" : "dir",
    );
    await assert.rejects(adapter.checkout("exec", checkout, signal), /non riuscito/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
