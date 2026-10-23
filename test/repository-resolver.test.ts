import assert from "node:assert/strict";
import test from "node:test";
import { RepositoryResolver, resolveRepositoryFromText, type Project } from "@overlord/core";

const projects: Project[] = ["outbox-go", "outbox-web"].map((id) => ({
  id,
  repository: `https://github.com/petretiandrea/${id}.git`,
  baseBranch: "main",
  recipePath: "overlord.yaml",
  maxConcurrentRuns: 1,
  publishPullRequest: false,
}));

test("repository hint resolves id, path, URL and a unique typo", () => {
  assert.equal(resolveRepositoryFromText("repo: outbox-go", projects), "outbox-go");
  assert.equal(resolveRepositoryFromText("repo: petretiandrea/outbox-go", projects), "outbox-go");
  assert.equal(
    resolveRepositoryFromText("repo: https://github.com/petretiandrea/outbox-go.git", projects),
    "outbox-go",
  );
  assert.equal(resolveRepositoryFromText("repo: outbox-gp", projects), "outbox-go");
  assert.equal(
    resolveRepositoryFromText("repo: petretiandrea/outbox-gp", [
      {
        id: "petretiandrea/outbox-go",
        repository: "https://github.com/petretiandrea/outbox-go.git",
      },
    ]),
    "petretiandrea/outbox-go",
  );
});

test("missing, unknown and ambiguous hints stay distinct", () => {
  assert.equal(resolveRepositoryFromText("Fix issue", projects), undefined);
  assert.equal(resolveRepositoryFromText("repo: missing", projects), null);
  assert.equal(resolveRepositoryFromText("repo: outbox", projects), null);
});

test("GitHub exact match beats registered fuzzy match and creates project", async () => {
  const registered = [projects[0]];
  const resolver = new RepositoryResolver(
    {
      listProjects: () => registered,
      registerProject: (project) => registered.push(project),
    },
    {
      async listRepositories() {
        return [
          {
            fullName: "acme/outbox-gp",
            cloneUrl: "https://github.com/acme/outbox-gp.git",
            defaultBranch: "develop",
          },
        ];
      },
    },
  );
  assert.equal(await resolver.resolve("repo: outbox-gp"), "acme-outbox-gp");
  assert.deepEqual(registered[1], {
    id: "acme-outbox-gp",
    repository: "https://github.com/acme/outbox-gp.git",
    baseBranch: "develop",
    recipePath: "overlord.yaml",
    maxConcurrentRuns: 1,
    publishPullRequest: true,
  });
  assert.equal(await resolver.resolve("No repository hint"), undefined);
});

test("ambiguous GitHub match does not register project", async () => {
  const registered: Project[] = [];
  const resolver = new RepositoryResolver(
    {
      listProjects: () => registered,
      registerProject: (project) => registered.push(project),
    },
    {
      async listRepositories() {
        return [
          {
            fullName: "acme/outbox-go",
            cloneUrl: "https://github.com/acme/outbox-go.git",
            defaultBranch: "main",
          },
          {
            fullName: "acme/outbox-web",
            cloneUrl: "https://github.com/acme/outbox-web.git",
            defaultBranch: "main",
          },
        ];
      },
    },
  );
  assert.equal(await resolver.resolve("repo: outbox"), null);
  assert.deepEqual(registered, []);
  assert.equal(await resolver.resolve("repo: acme/outbox-go"), "acme-outbox-go");
});
