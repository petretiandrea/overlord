import { lstat, realpath } from "node:fs/promises";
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

const projectRecordSchema = z.strictObject({
  id: nonEmpty.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "contains invalid characters"),
  repository: nonEmpty,
  baseBranch: nonEmpty,
  recipePath: relativePath,
  maxConcurrentRuns: positiveInteger,
});

export function parseProject(value: unknown): Project {
  if (value && typeof value === "object" && "publishPullRequest" in value) {
    const project = { ...value };
    delete project.publishPullRequest;
    return projectRecordSchema.parse(project);
  }
  return projectRecordSchema.parse(value);
}

function defaultRecipe(): Recipe {
  return {
    version: 1,
    environment: { type: "devcontainer-default", config: "default" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 90, retainWorkspaceHours: 48 },
  };
}

const recipeSchema = z.strictObject({
  version: z.literal(1),
  environment: z.strictObject({ type: nonEmpty, config: relativePath }),
  agent: z.strictObject({
    type: z.literal("codex"),
    executable: nonEmpty.default("codex"),
    model: nonEmpty.optional(),
    effort: nonEmpty.optional(),
  }),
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

export async function resolveRecipe(
  repoDir: string,
  project: Project,
  options: { allowInvalid?: boolean } = {},
): Promise<{ recipe: Recipe; usedDefault: boolean; invalidReason?: string }> {
  const recipePath = relativePath.parse(project.recipePath);
  try {
    await lstat(resolve(repoDir, recipePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { recipe: defaultRecipe(), usedDefault: true };
  }

  const recipeFile = await repositoryFile(repoDir, recipePath);
  let recipe: Recipe;
  try {
    recipe = await readYaml(recipeFile, recipeSchema);
  } catch (error) {
    if (
      !options.allowInvalid ||
      !(error instanceof Error) ||
      !/^Invalid (?:config|YAML) in /.test(error.message)
    )
      throw error;
    return {
      recipe: defaultRecipe(),
      usedDefault: true,
      invalidReason: error.message.replaceAll(recipeFile, recipePath),
    };
  }

  await repositoryFile(repoDir, recipe.environment.config);

  return { recipe, usedDefault: false };
}

export async function loadRecipe(repoDir: string, project: Project): Promise<Recipe> {
  return (await resolveRecipe(repoDir, project)).recipe;
}
