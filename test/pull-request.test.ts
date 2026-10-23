import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findPullRequest } from "@overlord/github";
import type { Project } from "@overlord/core";

test("PR lookup uses App token and never edits PR", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-pr-lookup-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
test "$GH_TOKEN" = installation-token || exit 2
test "$1 $2 $3 $4" = 'pr list --head overlord/task-1' || exit 3
echo 'https://github.com/acme/repo/pull/1'
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  const project: Project = {
    id: "sample",
    repository: "https://github.com/acme/repo.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: true,
  };
  try {
    const url = await findPullRequest(root, project, "task-1", "", new AbortController().signal, {
      async environment() {
        return { ...process.env, GH_TOKEN: "installation-token" };
      },
    });
    assert.equal(url, "https://github.com/acme/repo/pull/1");
  } finally {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("linked issue PR wins over task branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-linked-pr-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
test "$GH_TOKEN" = installation-token || exit 2
test "$1 $2 $3 $4" = 'pr view 1012 --repo' || exit 3
echo 'https://github.com/acme/repo/pull/1012'
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    const project: Project = {
      id: "sample",
      repository: "https://github.com/acme/repo.git",
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };
    const url = await findPullRequest(
      root,
      project,
      "task-1",
      "Issue task\nLinked PR: https://github.com/acme/repo/pull/1012",
      new AbortController().signal,
      { environment: async () => ({ ...process.env, GH_TOKEN: "installation-token" }) },
    );
    assert.equal(url, "https://github.com/acme/repo/pull/1012");
  } finally {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("linked PR from another repository is rejected before lookup", async () => {
  const project: Project = {
    id: "sample",
    repository: "https://github.com/acme/repo.git",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
  };
  await assert.rejects(
    () =>
      findPullRequest(
        ".",
        project,
        "task-1",
        "Linked PR: https://github.com/another/repo/pull/1012",
        new AbortController().signal,
        { environment: async () => assert.fail("Unexpected GitHub lookup") },
      ),
    /another repository/,
  );
});
