import { z } from "zod";
import type { Project } from "../../types.js";
import { readYaml } from "../../yaml.js";

const nonEmpty = z.string().min(1);

const mappingSchema = z
  .strictObject({
    projectId: nonEmpty,
    teamId: nonEmpty.optional(),
    linearProjectId: nonEmpty.optional(),
  })
  .refine((mapping) => Boolean(mapping.teamId) !== Boolean(mapping.linearProjectId), {
    message: "teamId or linearProjectId required",
  });

export type LinearProjectMapping = z.output<typeof mappingSchema>;

export function parseLinearMapping(value: unknown): LinearProjectMapping {
  return mappingSchema.parse(value);
}

export async function loadLinearMappings(
  path: string,
  projects: Project[],
): Promise<LinearProjectMapping[]> {
  const knownProjects = new Set(projects.map((project) => project.id));
  const schema = z.strictObject({
    projects: z.array(mappingSchema).superRefine((mappings, context) => {
      const ids = new Set<string>();

      mappings.forEach((mapping, index) => {
        if (!knownProjects.has(mapping.projectId)) {
          context.addIssue({
            code: "custom",
            path: [index, "projectId"],
            message: `Unknown project: ${mapping.projectId}`,
          });
        }
        if (ids.has(mapping.projectId)) {
          context.addIssue({
            code: "custom",
            path: [index, "projectId"],
            message: `Duplicate Linear mapping for ${mapping.projectId}`,
          });
        }
        ids.add(mapping.projectId);
      });
    }),
  });

  return (await readYaml(path, schema)).projects;
}
