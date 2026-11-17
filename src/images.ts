import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Command = (args: string[], signal: AbortSignal) => Promise<{ exitCode: number | null }>;
interface EnvironmentLike {
  backend: string;
  configuration: Record<string, unknown>;
}

const images = [
  { tag: "overlord-default:codex-node24", directory: "default" },
  { tag: "overlord-default:browser-node24", directory: "browser" },
];

/** Builds the bundled execution images that configured docker environments reference. */
export async function prepareExecutionImages(
  environments: readonly EnvironmentLike[],
  command: Command,
) {
  const configured = (tag: string) =>
    environments.some((entry) => entry.backend === "docker" && entry.configuration.image === tag);
  for (const image of images) {
    // The browser image extends the default one, so configuring it also needs the base.
    const needed =
      configured(image.tag) || (image.directory === "default" && configured(images[1].tag));
    if (!needed) continue;
    if ((await command(["image", "inspect", image.tag], AbortSignal.timeout(15000))).exitCode === 0)
      continue;
    console.log("Preparing configured execution image", image.tag);
    const built = await command(
      [
        "build",
        "-t",
        image.tag,
        resolve(import.meta.dirname, "../packages/codex", image.directory),
      ],
      AbortSignal.timeout(1800000),
    );
    if (built.exitCode !== 0) throw new Error("Configured execution image build failed");
  }
}

interface BlueprintLike {
  base: string;
  initialize: readonly string[];
  maxAgeHours?: number;
}
type CommandWithOutput = (
  args: string[],
  signal: AbortSignal,
) => Promise<{ exitCode: number | null; output?: string }>;

/** Derived image: base toolchain, a shared cache directory, then the administrator's setup steps. */
export function blueprintDockerfile(blueprint: BlueprintLike): string {
  return [
    `FROM ${blueprint.base}`,
    "USER root",
    "RUN mkdir -p /cache && chmod 1777 /cache",
    ...blueprint.initialize.map((step) => `RUN ${JSON.stringify(["sh", "-c", step])}`),
    "",
  ].join("\n");
}

/** Content-addressed: a changed base or step yields a new tag, so stale images are never reused. */
export function blueprintTag(blueprint: BlueprintLike): string {
  const hash = createHash("sha256")
    .update(blueprintDockerfile(blueprint))
    .digest("hex")
    .slice(0, 12);
  return `overlord-blueprint:${hash}`;
}

/**
 * Builds the images for blueprints referenced by docker environments (missing, or older than
 * maxAgeHours so package versions do not rot). Returns blueprint name → image tag.
 */
export async function prepareBlueprintImages(
  blueprints: Readonly<Record<string, BlueprintLike>>,
  environments: readonly EnvironmentLike[],
  command: CommandWithOutput,
  now = Date.now(),
): Promise<Map<string, string>> {
  const images = new Map<string, string>();
  const used = new Set(
    environments
      .filter((entry) => entry.backend === "docker" && entry.configuration.blueprint)
      .map((entry) => String(entry.configuration.blueprint)),
  );
  for (const name of used) {
    const blueprint = blueprints[name];
    if (!blueprint) throw new Error(`Environment references unknown blueprint "${name}"`);
    const tag = blueprintTag(blueprint);
    const inspected = await command(
      ["image", "inspect", "--format", "{{.Created}}", tag],
      AbortSignal.timeout(15000),
    );
    const created = inspected.exitCode === 0 ? Date.parse((inspected.output ?? "").trim()) : NaN;
    const maxAge = (blueprint.maxAgeHours ?? 168) * 3_600_000;
    if (!Number.isFinite(created) || now - created > maxAge) {
      console.log("Building blueprint image", name, tag);
      const directory = await mkdtemp(join(tmpdir(), "overlord-blueprint-"));
      try {
        await writeFile(join(directory, "Dockerfile"), blueprintDockerfile(blueprint));
        const built = await command(
          ["build", ...(Number.isFinite(created) ? ["--pull"] : []), "-t", tag, directory],
          AbortSignal.timeout(3_600_000),
        );
        if (built.exitCode !== 0) throw new Error(`Blueprint "${name}" image build failed`);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    images.set(name, tag);
  }
  return images;
}
