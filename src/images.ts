import { resolve } from "node:path";
import type { EnvironmentBlueprint } from "@overlord/core/domain";

type Command = (
  args: string[],
  signal: AbortSignal,
  input?: string,
) => Promise<{ exitCode: number | null; output?: string }>;
interface EnvironmentLike {
  backend: string;
  blueprint?: EnvironmentBlueprint;
}

/** Bundled base image (Node, git, gh, agent CLIs) that blueprints may start from. */
export const defaultBaseImage = "overlord-default:codex-node24";

/** Builds the bundled base image when a docker environment's blueprint starts from it. */
export async function prepareExecutionImages(
  environments: readonly EnvironmentLike[],
  command: Command,
) {
  if (!environments.some((entry) => entry.blueprint?.base === defaultBaseImage)) return;
  const present =
    (await command(["image", "inspect", defaultBaseImage], AbortSignal.timeout(15000))).exitCode ===
    0;
  // An image built before an agent CLI was added to the Dockerfile would fail every Work later.
  const complete =
    present &&
    (
      await command(
        [
          "run",
          "--rm",
          "--entrypoint",
          "sh",
          defaultBaseImage,
          "-c",
          "command -v claude && command -v codex && test -x /usr/local/lib/gh/gh",
        ],
        AbortSignal.timeout(60000),
      )
    ).exitCode === 0;
  console.log(`Bundled base image ${defaultBaseImage}: present=${present} complete=${complete}`);
  if (complete) return;
  console.log("Preparing bundled base image", defaultBaseImage);
  const built = await command(
    ["build", "-t", defaultBaseImage, resolve(import.meta.dirname, "../packages/codex/default")],
    AbortSignal.timeout(1800000),
  );
  if (built.exitCode !== 0)
    throw new Error(
      `Bundled base image build failed:\n${(built.output ?? "").trim().split("\n").slice(-15).join("\n")}`,
    );
}
