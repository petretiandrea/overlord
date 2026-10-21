import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publishChanges } from "../src/publish.js";
import type { Project } from "../src/types.js";

test("publishes changed branch and returns PR URL", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-publish-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const work = join(root, "work");
  const bin = join(root, "bin");
  mkdirSync(bin);
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", "-b", "main", seed]);
  writeFileSync(join(seed, "README.md"), "hello\n");
  execFileSync("git", ["-C", seed, "add", "-A"]);
  execFileSync("git", [
    "-C",
    seed,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "initial",
  ]);
  execFileSync("git", ["-C", seed, "remote", "add", "origin", remote]);
  execFileSync("git", ["-C", seed, "push", "-u", "origin", "main"]);
  execFileSync("git", ["clone", "--branch", "main", remote, work]);
  execFileSync("git", ["-C", work, "checkout", "-b", "overlord/task-1"]);
  writeFileSync(join(work, "change.txt"), "done\n");
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
if [ "$2" = list ]; then exit 0; fi
echo "$*" > '${join(root, "gh-args")}'
while [ "$#" -gt 0 ]; do
  if [ "$1" = --body-file ]; then shift; cat "$1" > '${join(root, "gh-body")}'; fi
  shift
done
echo https://github.com/example/repo/pull/1
`,
    { mode: 0o755 },
  );
  const previous = {
    path: process.env.PATH,
    name: process.env.GIT_AUTHOR_NAME,
    email: process.env.GIT_AUTHOR_EMAIL,
    committerName: process.env.GIT_COMMITTER_NAME,
    committerEmail: process.env.GIT_COMMITTER_EMAIL,
  };
  process.env.PATH = `${bin}:${previous.path}`;
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Test";
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "test@example.com";
  const project: Project = {
    id: "sample",
    repository: remote,
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: true,
  };
  try {
    assert.equal(
      await publishChanges(
        work,
        project,
        "task-1",
        "Document Overlord workflow",
        "[README.md](/workspaces/repo/README.md:330) updated",
        new AbortController().signal,
      ),
      "https://github.com/example/repo/pull/1",
    );
    assert.match(readFileSync(join(root, "gh-args"), "utf8"), /--draft/);
    assert.match(readFileSync(join(root, "gh-args"), "utf8"), /--title Document Overlord workflow/);
    assert.equal(readFileSync(join(root, "gh-body"), "utf8"), "README.md updated");
    assert.match(
      execFileSync("git", ["--git-dir", remote, "branch", "--list", "overlord/task-1"], {
        encoding: "utf8",
      }),
      /overlord\/task-1/,
    );
    assert.equal(
      await publishChanges(
        work,
        project,
        "task-1",
        "Document Overlord workflow",
        "done",
        new AbortController().signal,
      ),
      null,
    );
    writeFileSync(join(work, "next.txt"), "another change\n");
    writeFileSync(
      join(bin, "gh"),
      '#!/bin/sh\nif [ "$2" = list ]; then echo auth-failed >&2; exit 1; fi\necho should-not-create >> gh-created\n',
      { mode: 0o755 },
    );
    await assert.rejects(
      () =>
        publishChanges(
          work,
          project,
          "task-1",
          "Document Overlord workflow",
          "done",
          new AbortController().signal,
        ),
      /auth-failed/,
    );
  } finally {
    const restore = (key: string, value: string | undefined) =>
      value === undefined ? delete process.env[key] : (process.env[key] = value);
    restore("PATH", previous.path);
    restore("GIT_AUTHOR_NAME", previous.name);
    restore("GIT_AUTHOR_EMAIL", previous.email);
    restore("GIT_COMMITTER_NAME", previous.committerName);
    restore("GIT_COMMITTER_EMAIL", previous.committerEmail);
    rmSync(root, { recursive: true, force: true });
  }
});
