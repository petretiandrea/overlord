import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import type { RepositoryCheckout, Work } from "@overlord/core/domain";
import { EnvironmentChecks, type CheckStores } from "../src/checks.js";

/** Real shell and git, with `/workspace` mapped to a temporary directory. */
function setup(recipe: { setup: string[]; verify: string[] }) {
  const root = mkdtempSync(path.join(tmpdir(), "verify-"));
  const repo = path.join(root, "repos/app");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo]);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  const commit = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files))
      writeFileSync(path.join(repo, name), content);
    git("add", "-A");
    git("commit", "--quiet", "-m", "change");
  };
  commit({ ".gitignore": "local\n", "app.txt": "broken\n" });
  git("remote", "add", "origin", "https://github.com/acme/app.git");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const work = {
    id: "w",
    route: { environment: { blueprint: { ...recipe, timeoutMs: 20000 } } },
  } as unknown as Work;
  const stores = {
    uow: { transaction: <T>(run: () => T) => run() },
    works: { getWork: () => work, saveWorkState: () => {} },
    executions: { getExecution: () => ({ workId: "w" }) },
  } as unknown as CheckStores;
  const checkout = { id: "c1", directory: "repos/app", status: "ready" } as RepositoryCheckout;
  const local = (value: string) => value.replaceAll("/workspace", root);
  const resources = {
    workspace: () => ({ repositories: [checkout] }),
    execute: async (
      _work: string,
      _execution: string,
      command: { args: readonly string[]; cwd: string },
    ) => {
      const result = spawnSync("sh", ["-c", local(command.args[1])], {
        cwd: local(command.cwd),
        encoding: "utf8",
      });
      return { exitCode: result.status ?? 1, output: result.stdout + result.stderr };
    },
  } as unknown as EnvironmentService;
  const checks = new EnvironmentChecks(stores, resources, () => true);
  const leftovers = () =>
    readdirSync(root, { recursive: true }).filter((f) => String(f).includes("verify-"));
  return {
    checks,
    checkout,
    repo,
    git,
    commit,
    leftovers,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
const signal = () => AbortSignal.timeout(60000);

test("a fix that is not committed cannot make the commit pass", async () => {
  const f = setup({ setup: [], verify: ["grep -q fixed app.txt || test -f local"] });
  try {
    // Uncommitted edit, ignored file, and an edit hidden from `git status`.
    const tricks = [
      () => writeFileSync(path.join(f.repo, "app.txt"), "fixed\n"),
      () => writeFileSync(path.join(f.repo, "local"), ""),
      () => {
        f.git("update-index", "--assume-unchanged", "app.txt");
        writeFileSync(path.join(f.repo, "app.txt"), "fixed\n");
      },
    ];
    for (const trick of tricks) {
      trick();
      const result = await f.checks.verify("e", "c1", signal());
      assert.equal(result.passed, false);
      f.git("update-index", "--no-assume-unchanged", "app.txt");
      f.git("checkout", "--", ".");
      rmSync(path.join(f.repo, "local"), { force: true });
      await assert.rejects(f.checks.assertVerified("e", f.checkout, signal()), /failed/);
    }
    f.commit({ "app.txt": "fixed\n" });
    assert.equal((await f.checks.verify("e", "c1", signal())).passed, true);
    await f.checks.assertVerified("e", f.checkout, signal());
    assert.deepEqual(f.leftovers(), []);
  } finally {
    f.close();
  }
});

test("the copy is set up first and keeps the origin URL and remote-tracking refs", async () => {
  const f = setup({
    setup: ["touch prepared"],
    verify: [
      "test -f prepared",
      "git diff --quiet origin/main HEAD",
      'test "$(git remote get-url origin)" = https://github.com/acme/app.git',
    ],
  });
  try {
    const result = await f.checks.verify("e", "c1", signal());
    assert.equal(result.passed, true, JSON.stringify(result.outcomes));
    assert.equal(result.uncommittedChanges, false);
  } finally {
    f.close();
  }
});

test("a copy that cannot be set up fails every check and is removed", async () => {
  const f = setup({ setup: ["echo no network; exit 1"], verify: ["true"] });
  try {
    const result = await f.checks.verify("e", "c1", signal());
    assert.equal(result.passed, false);
    assert.match(result.outcomes[0].summary, /fresh copy of HEAD failed:\nno network/);
    assert.deepEqual(f.leftovers(), []);
  } finally {
    f.close();
  }
});
