import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { checked, run, type CommandResult } from "@overlord/core";

const image = "overlord-conversation:codex-0.164.0";

/** Docker owns isolation; Codex receives no Docker socket or host environment. */
export class DockerConversationComputer {
  private imageReady?: Promise<void>;

  private async prepare(): Promise<void> {
    this.imageReady ??= (async () => {
      const found = await run("docker", ["image", "inspect", image]);
      if (found.exitCode === 0) return;
      const context = dirname(fileURLToPath(new URL("../computer/Dockerfile", import.meta.url)));
      await checked("docker", ["build", "-t", image, context], {
        signal: AbortSignal.timeout(10 * 60_000),
      });
    })().catch((error: unknown) => {
      this.imageReady = undefined;
      throw error;
    });
    await this.imageReady;
  }

  async run(
    workspace: string,
    output: string,
    codexHome: string,
    args: string[],
    prompt: string,
    onLine: (line: string) => void,
  ): Promise<CommandResult> {
    await this.prepare();
    const name = `overlord-conversation-${randomUUID()}`;
    try {
      return await run(
        "docker",
        [
          "run",
          `--name=${name}`,
          "--rm",
          "-i",
          "--read-only",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--pids-limit=256",
          "--memory=2g",
          ...(process.getuid && process.getgid
            ? [`--user=${process.getuid()}:${process.getgid()}`]
            : []),
          "--tmpfs=/tmp:rw,nosuid,nodev,size=256m",
          "--mount",
          `type=bind,source=${workspace},target=/workspace,readonly`,
          "--mount",
          `type=bind,source=${output},target=/output`,
          "--mount",
          `type=bind,source=${codexHome},target=/codex-home`,
          "--env=CODEX_HOME=/codex-home",
          "--env=HOME=/tmp",
          "--env=GIT_TERMINAL_PROMPT=0",
          "--env=GIT_CONFIG_COUNT=1",
          "--env=GIT_CONFIG_KEY_0=safe.directory",
          "--env=GIT_CONFIG_VALUE_0=/workspace",
          "--workdir=/workspace",
          image,
          "codex",
          ...args,
        ],
        { input: prompt, onLine, signal: AbortSignal.timeout(15 * 60_000) },
      );
    } finally {
      await run("docker", ["rm", "-f", name]);
    }
  }
}
