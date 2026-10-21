import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { Project, Recipe } from "./types.js";
import { readYaml } from "./yaml.js";

const nonEmpty = z
  .string()
  .refine((value) => value.trim().length > 0, "must be a non-empty string");
const positiveInteger = z.number().int().positive();
const relativePath = nonEmpty.refine(
  (path) => !isAbsolute(path) && !path.split(/[\\/]/).some((part) => part === ".." || part === ""),
  "must stay inside repository",
);

const projectSchema = z.strictObject({
  id: nonEmpty.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "contains invalid characters"),
  git: z.strictObject({ repository: nonEmpty, baseBranch: nonEmpty }),
  recipePath: relativePath,
  maxConcurrentRuns: positiveInteger,
  publishPullRequest: z.boolean().default(true),
});

const projectRecordSchema = z.strictObject({
  id: projectSchema.shape.id,
  repository: nonEmpty,
  baseBranch: nonEmpty,
  recipePath: relativePath,
  maxConcurrentRuns: positiveInteger,
  publishPullRequest: z.boolean(),
});

export function parseProject(value: unknown): Project {
  return projectRecordSchema.parse(value);
}

const projectsSchema = z.strictObject({
  projects: z.array(projectSchema).superRefine((projects, context) => {
    const ids = new Set<string>();

    projects.forEach((project, index) => {
      if (ids.has(project.id)) {
        context.addIssue({
          code: "custom",
          path: [index, "id"],
          message: `Duplicate project id: ${project.id}`,
        });
      }
      ids.add(project.id);
    });
  }),
});

const recipeSchema = z.strictObject({
  version: z.literal(1),
  environment: z.strictObject({ type: nonEmpty, config: relativePath }),
  agent: z.strictObject({ type: z.literal("codex"), executable: nonEmpty.default("codex") }),
  checks: z.array(nonEmpty),
  limits: z.strictObject({
    timeoutMinutes: positiveInteger,
    retainWorkspaceHours: positiveInteger,
  }),
});

async function repositoryFile(repoDir: string, path: string): Promise<string> {
  const root = await realpath(repoDir);
  const file = await realpath(resolve(root, path));
  const inside = relative(root, file);

  if (
    inside === "" ||
    inside === ".." ||
    inside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(inside)
  ) {
    throw new Error(`${path} escapes repository`);
  }

  return file;
}

export async function loadProjects(path: string): Promise<Project[]> {
  const { projects } = await readYaml(path, projectsSchema);

  return projects.map((project) =>
    parseProject({
      id: project.id,
      repository: project.git.repository,
      baseBranch: project.git.baseBranch,
      recipePath: project.recipePath,
      maxConcurrentRuns: project.maxConcurrentRuns,
      publishPullRequest: project.publishPullRequest,
    }),
  );
}

export async function loadRecipe(repoDir: string, project: Project): Promise<Recipe> {
  const recipePath = relativePath.parse(project.recipePath);
  const recipeFile = await repositoryFile(repoDir, recipePath);
  const recipe: Recipe = await readYaml(recipeFile, recipeSchema);

  await repositoryFile(repoDir, recipe.environment.config);

  return recipe;
}
