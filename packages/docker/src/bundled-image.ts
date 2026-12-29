import type { EnvironmentBlueprint } from "@overlord/core/domain";

type Command = (
  args: string[],
  signal: AbortSignal,
  input?: string,
) => Promise<{ exitCode: number | null; output?: string }>;

/** Builds the bundled base image when the blueprint starts from it. */
export async function prepareBundledImage(
  blueprint: EnvironmentBlueprint,
  { tag, directory }: { tag: string; directory: string },
  command: Command,
) {
  if (blueprint.base !== tag) return;
  const present =
    (await command(["image", "inspect", tag], AbortSignal.timeout(15000))).exitCode === 0;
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
          tag,
          "-c",
          "command -v claude && command -v codex && test -x /usr/local/lib/gh/gh",
        ],
        AbortSignal.timeout(60000),
      )
    ).exitCode === 0;
  console.log(`Bundled base image ${tag}: present=${present} complete=${complete}`);
  if (complete) return;
  console.log("Preparing bundled base image", tag);
  const built = await command(["build", "-t", tag, directory], AbortSignal.timeout(1800000));
  if (built.exitCode !== 0)
    throw new Error(
      `Bundled base image build failed:\n${(built.output ?? "").trim().split("\n").slice(-15).join("\n")}`,
    );
}
