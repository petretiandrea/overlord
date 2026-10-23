import assert from "node:assert/strict";
import test from "node:test";
import type { Project } from "@overlord/core";
import { routeIssue, type LinearIssue } from "@overlord/linear";

const projects: Project[] = ["alpha", "beta"].map((id) => ({
  id,
  repository: `https://example.com/${id}.git`,
  baseBranch: "main",
  recipePath: "overlord.yaml",
  maxConcurrentRuns: 1,
  publishPullRequest: false,
}));
const issue: LinearIssue = {
  id: "issue-1",
  identifier: "ISS-1",
  title: "Fix",
  description: null,
  url: "https://example.com/issue",
  team: { id: "team-1" },
  project: { id: "linear-project" },
  labels: [],
};
const mappings = [
  { projectId: "alpha", linearProjectId: "linear-project" },
  { projectId: "beta", teamId: "team-1" },
];

test("Linear routing prioritizes tag, label, project, then team", () => {
  assert.equal(routeIssue(issue, "team-1", "linear-project", projects, mappings), "alpha");
  assert.equal(routeIssue(issue, "team-1", undefined, projects, mappings), "beta");
  assert.equal(
    routeIssue({ ...issue, labels: ["repo:beta"] }, "team-1", "linear-project", projects, mappings),
    "beta",
  );
  assert.equal(
    routeIssue(
      { ...issue, description: "[repo=beta]", labels: ["repo:alpha"] },
      "team-1",
      "linear-project",
      projects,
      mappings,
    ),
    "beta",
  );
});

test("unknown tag and conflicting labels require selection", () => {
  assert.equal(
    routeIssue(
      { ...issue, description: "[repo=missing]" },
      "team-1",
      "linear-project",
      projects,
      mappings,
    ),
    null,
  );
  assert.equal(
    routeIssue(
      { ...issue, labels: ["repo:alpha", "repo:beta"] },
      "team-1",
      "linear-project",
      projects,
      mappings,
    ),
    null,
  );
});

test("Linear Markdown escaped repo tag selects registered project", () => {
  assert.equal(
    routeIssue(
      { ...issue, description: "\\[repo=beta\\]" },
      "team-1",
      "linear-project",
      projects,
      mappings,
    ),
    "beta",
  );
});

test("repo field in issue resolves before Linear mappings", () => {
  const repositories = projects.map((project) => ({
    ...project,
    repository: `https://github.com/acme/${project.id}.git`,
  }));
  assert.equal(
    routeIssue(
      { ...issue, description: "Fix bug\n\nrepo: acme/beta" },
      "team-1",
      "linear-project",
      repositories,
      mappings,
    ),
    "beta",
  );
  assert.equal(
    routeIssue(
      { ...issue, description: "repo: unknown" },
      "team-1",
      "linear-project",
      repositories,
      mappings,
    ),
    null,
  );
});

test("single configured project routes without Linear metadata", () => {
  const withoutProject = { ...issue, project: null };
  assert.equal(routeIssue(withoutProject, "team-1", undefined, [projects[0]], []), "alpha");
  assert.equal(routeIssue(withoutProject, "team-1", undefined, projects, []), null);
  assert.equal(routeIssue(issue, "team-1", "unmapped-project", [projects[0]], []), null);
  assert.equal(routeIssue(issue, "team-1", undefined, [projects[0]], []), null);
  assert.equal(
    routeIssue(
      withoutProject,
      "team-1",
      undefined,
      [projects[0]],
      [{ projectId: "alpha", teamId: "other-team" }],
    ),
    null,
  );
});
