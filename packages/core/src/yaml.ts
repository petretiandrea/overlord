import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";

export async function readYaml<Schema extends z.ZodType>(
  path: string,
  schema: Schema,
): Promise<z.output<Schema>> {
  const text = await readFile(path, "utf8");
  let document: unknown;

  try {
    document = YAML.parse(text, { uniqueKeys: true });
  } catch (error) {
    throw new Error(
      `Invalid YAML in ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = schema.safeParse(document);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid config in ${path}: ${details}`);
  }

  return result.data;
}
