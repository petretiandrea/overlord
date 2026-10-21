import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadProjects, loadRecipe } from "../src/config.js";
import { loadLinearMappings } from "../src/integrations/linear/config.js";
import type { Project } from "../src/types.js";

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
    publishPullRequest: true,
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

test("loads core projects without integration fields", async () => {
  const path = join(root, "projects.yaml");
  await writeFile(
    path,
    `projects:
  - id: backend
    git:
      repository: owner/repo
      baseBranch: main
    recipePath: overlord.yaml
    maxConcurrentRuns: 2
`,
  );
  assert.deepEqual(await loadProjects(path), [project]);
  await writeFile(
    path,
    `projects:
  - id: backend
    git: { repository: owner/repo, baseBranch: main }
    recipePath: overlord.yaml
    maxConcurrentRuns: 2
    linear: { teamId: team-1 }
`,
  );
  await assert.rejects(loadProjects(path), /linear/);
});

test("loads Linear mappings from integration config", async () => {
  const path = join(root, "linear.yaml");
  await writeFile(path, "projects:\n  - projectId: backend\n    teamId: team-1\n");
  assert.deepEqual(await loadLinearMappings(path, [project]), [
    { projectId: "backend", teamId: "team-1" },
  ]);
  await writeFile(path, "projects:\n  - projectId: missing\n    teamId: team-1\n");
  await assert.rejects(loadLinearMappings(path, [project]), /Unknown project/);
});

test("rejects invalid Linear mapping shape and duplicate YAML keys", async () => {
  const path = join(root, "linear-invalid.yaml");

  await writeFile(path, "projects:\n  - projectId: backend\n");
  await assert.rejects(loadLinearMappings(path, [project]), /teamId or linearProjectId required/);

  await writeFile(
    path,
    "projects:\n  - projectId: backend\n    teamId: team-1\n    token: secret\n",
  );
  await assert.rejects(loadLinearMappings(path, [project]), /token/);

  await writeFile(path, "projects: []\nprojects: []\n");
  await assert.rejects(loadLinearMappings(path, [project]), /Invalid YAML/);
});

test("accepts disabled PR publishing and rejects nonboolean policy", async () => {
  const path = join(root, "projects.yaml");
  const yaml = `projects:
  - id: backend
    git: { repository: owner/repo, baseBranch: main }
    recipePath: overlord.yaml
    maxConcurrentRuns: 1
    publishPullRequest: false
`;
  await writeFile(path, yaml);
  assert.equal((await loadProjects(path))[0].publishPullRequest, false);
  await writeFile(path, yaml.replace("publishPullRequest: false", "publishPullRequest: no"));
  await assert.rejects(loadProjects(path), /publishPullRequest: Invalid input: expected boolean/);
});

test("rejects unknown admin keys and unsafe project IDs", async () => {
  const path = join(root, "projects.yaml");
  await writeFile(
    path,
    `projects:
  - id: ../escape
    git: { repository: owner/repo, baseBranch: main }
    recipePath: overlord.yaml
    maxConcurrentRuns: 1
`,
  );
  await assert.rejects(loadProjects(path), /invalid characters/);
  await writeFile(
    path,
    `projects:
  - id: backend
    git: { repository: owner/repo, baseBranch: main }
    recipePath: overlord.yaml
    maxConcurrentRuns: 0
    token: secret
`,
  );
  await assert.rejects(loadProjects(path), /token/);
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
