import { lstat, realpath, stat } from "node:fs/promises";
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
    environment: { type: "docker-default" },
    agent: { type: "codex", executable: "codex" },
    checks: [],
    limits: { timeoutMinutes: 90, retainWorkspaceHours: 48 },
  };
}

const recipeCommon = {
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
};
const acpAgentSchema = z.strictObject({
  type: z.literal("acp"),
  command: nonEmpty,
  args: z.array(nonEmpty).default([]),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/)
    .optional(),
  model: nonEmpty.optional(),
  effort: nonEmpty.optional(),
  effortOption: nonEmpty.optional(),
  authMethod: nonEmpty.optional(),
  permissions: z.enum(["deny", "allow-once"]).optional(),
});
const recipeSchema = z.discriminatedUnion("version", [
  z.strictObject({
    version: z.literal(1),
    environment: z.strictObject({
      type: z.enum(["devcontainer", "devcontainer-default"]),
      config: relativePath,
    }),
    ...recipeCommon,
  }),
  z.strictObject({
    version: z.literal(2),
    environment: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("devcontainer"), config: relativePath }),
      z
        .strictObject({
          type: z.literal("docker"),
          image: nonEmpty.optional(),
          dockerfile: relativePath.optional(),
          context: z.union([z.literal("."), relativePath]).optional(),
          setup: z.array(nonEmpty).optional(),
          setupScript: relativePath.optional(),
          teardownScript: relativePath.optional(),
        })
        .refine(
          (value) => Boolean(value.image) !== Boolean(value.dockerfile),
          "choose image or dockerfile",
        ),
      z.strictObject({ type: z.literal("host-readonly") }),
    ]),
    ...recipeCommon,
    agent: z.discriminatedUnion("type", [recipeCommon.agent, acpAgentSchema]),
  }),
]);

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

  if (recipe.environment.type === "host-readonly") {
    if (recipe.agent.type !== "codex" || recipe.agent.executable !== "codex")
      throw new Error("Host read-only recipe requires standard Codex CLI");
    if (recipe.checks.length) throw new Error("Host read-only recipe cannot run project checks");
  }
  if (recipe.environment.type === "devcontainer")
    await repositoryFile(repoDir, recipe.environment.config);
  if (recipe.environment.type === "docker" && recipe.environment.dockerfile) {
    await repositoryFile(repoDir, recipe.environment.dockerfile);
    if (recipe.environment.context && recipe.environment.context !== ".")
      await repositoryFile(repoDir, recipe.environment.context);
  }
  if (recipe.environment.type === "docker") {
    for (const script of [recipe.environment.setupScript, recipe.environment.teardownScript]) {
      if (!script) continue;
      const file = await repositoryFile(repoDir, script);
      if (!(await stat(file)).isFile()) throw new Error(`${script} must be a file`);
    }
  }

  return { recipe, usedDefault: false };
}

export async function loadRecipe(repoDir: string, project: Project): Promise<Recipe> {
  return (await resolveRecipe(repoDir, project)).recipe;
}
