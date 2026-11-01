import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { checked, run, type BaseWorkspaceRuntime, type CommandResult } from "@overlord/core";

const image = "overlord-conversation:codex-0.164.0";

/** Docker owns isolation; Codex receives no Docker socket or host environment. */
export class DockerConversationComputer implements BaseWorkspaceRuntime {
  private imageReady?: Promise<void>;

  constructor(private readonly dataDir: string) {}

  private get owner(): string {
    return createHash("sha256").update(this.dataDir).digest("hex").slice(0, 20);
  }

  private async inside(path: string, directory: string): Promise<string> {
    const root = await realpath(directory);
    const target = await realpath(path);
    const part = relative(root, target);
    if (!part || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
      throw new Error("Conversation mount escapes Overlord data directory");
    return target;
  }

  async recover(): Promise<void> {
    const result = await checked("docker", [
      "ps",
      "-aq",
      "--filter",
      "label=overlord.profile=base",
      "--filter",
      `label=overlord.owner=${this.owner}`,
    ]);
    for (const id of result.output.trim().split(/\s+/).filter(Boolean))
      await checked("docker", ["rm", "-f", id]);
  }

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

  async runReadOnly(
    workspace: string,
    output: string,
    codexHome: string,
    args: string[],
    prompt: string,
    onLine: (line: string) => void,
  ): Promise<CommandResult> {
    workspace = await this.inside(workspace, resolve(this.dataDir, "workspaces"));
    output = await this.inside(output, this.dataDir);
    codexHome = await this.inside(codexHome, this.dataDir);
    await this.prepare();
    const name = `overlord-conversation-${randomUUID()}`;
    try {
      return await run(
        "docker",
        [
          "run",
          `--name=${name}`,
          "--label=overlord.profile=base",
          `--label=overlord.owner=${this.owner}`,
          `--label=overlord.workspace=${basename(dirname(workspace))}`,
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
