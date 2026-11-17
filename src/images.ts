import { resolve } from "node:path";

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
