import { z } from "zod";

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
