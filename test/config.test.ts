import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadRecipe, parseProject, type Project } from "@overlord/core";
import { parseLinearMapping } from "@overlord/linear";

let root: string;
let repo: string;
let project: Project;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "overlord-config-"));
  repo = join(root, "repo");
  await mkdir(join(repo, ".devcontainer"), { recursive: true });
  await writeFile(join(repo, ".devcontainer", "devcontainer.json"), "{}");
  project = {
    id: "backend",
    repository: "owner/repo",
    baseBranch: "main",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 2,
  };
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

const validRecipe = `version: 1
environment:
  type: devcontainer
  config: .devcontainer/devcontainer.json
agent:
  type: codex
checks:
  - npm test
limits:
  timeoutMinutes: 90
  retainWorkspaceHours: 48
`;

test("validates projects and Linear mappings from setup", () => {
  assert.deepEqual(parseProject(project), project);
  assert.deepEqual(parseProject({ ...project, publishPullRequest: false }), project);
  assert.throws(() => parseProject({ ...project, id: "../escape" }), /invalid characters/);
  assert.throws(() => parseProject({ ...project, token: "secret" }), /token/);
  assert.deepEqual(parseLinearMapping({ projectId: "backend", teamId: "team-1" }), {
    projectId: "backend",
    teamId: "team-1",
  });
  assert.throws(() => parseLinearMapping({ projectId: "backend" }), /teamId or linearProjectId/);
});

test("loads recipe with default Codex executable", async () => {
  await writeFile(join(repo, "overlord.yaml"), validRecipe);
  assert.deepEqual(await loadRecipe(repo, project), {
    version: 1,
    environment: { type: "devcontainer", config: ".devcontainer/devcontainer.json" },
    agent: { type: "codex", executable: "codex" },
    checks: ["npm test"],
    limits: { timeoutMinutes: 90, retainWorkspaceHours: 48 },
  });
});

test("loads explicit read-only host recipe without Dev Container config", async () => {
  await writeFile(
    join(repo, "overlord.yaml"),
    validRecipe
      .replace("version: 1", "version: 2")
      .replace(
        "type: devcontainer\n  config: .devcontainer/devcontainer.json",
        "type: host-readonly",
      )
      .replace("checks:\n  - npm test", "checks: []"),
  );
  const recipe = await loadRecipe(repo, project);
  assert.deepEqual(recipe.environment, { type: "host-readonly" });
  assert.deepEqual(recipe.checks, []);
});

test("loads ACP recipe in Dev Container and rejects ACP on host", async () => {
  const path = join(repo, "overlord.yaml");
  const acp = validRecipe
    .replace("version: 1", "version: 2")
    .replace(
      "  type: codex",
      "  type: acp\n  command: opencode\n  args: [acp]\n  version: 1.19.5\n  model: gpt-6.1-sol",
    );
  await writeFile(path, acp);
  const recipe = await loadRecipe(repo, project);
  assert.deepEqual(recipe.agent, {
    type: "acp",
    command: "opencode",
    args: ["acp"],
    version: "1.19.5",
    model: "gpt-6.1-sol",
  });
  await writeFile(
    path,
    acp.replace(
      "type: devcontainer\n  config: .devcontainer/devcontainer.json",
      "type: host-readonly",
    ),
  );
  await assert.rejects(loadRecipe(repo, project), /Host read-only recipe requires standard Codex/);
});

test("rejects recipe secrets, invalid limits, and path traversal", async () => {
  const path = join(repo, "overlord.yaml");
  await writeFile(path, `${validRecipe}token: secret\n`);
  await assert.rejects(loadRecipe(repo, project), /token/);
  await writeFile(path, validRecipe.replace("timeoutMinutes: 90", "timeoutMinutes: 0"));
  await assert.rejects(loadRecipe(repo, project), /timeoutMinutes: Too small/);
  await writeFile(path, validRecipe.replace(".devcontainer/devcontainer.json", "../other.json"));
  await assert.rejects(loadRecipe(repo, project), /stay inside repository/);
});

test("rejects symlink escape for recipe and Dev Container config", async () => {
  await writeFile(join(root, "outside.yaml"), validRecipe);
  await symlink(join(root, "outside.yaml"), join(repo, "linked.yaml"));
  await assert.rejects(
    loadRecipe(repo, { ...project, recipePath: "linked.yaml" }),
    /escapes repository/,
  );
  await symlink(join(root, "outside.yaml"), join(repo, ".devcontainer", "linked.json"));
  await writeFile(
    join(repo, "overlord.yaml"),
    validRecipe.replace(".devcontainer/devcontainer.json", ".devcontainer/linked.json"),
  );
  await assert.rejects(loadRecipe(repo, project), /escapes repository/);
});
