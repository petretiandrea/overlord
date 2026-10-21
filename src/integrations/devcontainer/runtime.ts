import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EnvironmentSession, ExecutionEnvironment } from "../../environment.js";
import { checked, run } from "../../process.js";
import type { Recipe } from "../../types.js";
import type { ContainerCredentials } from "../codex/auth.js";

async function devcontainerBin(): Promise<string> {
  if (process.env.DEVCONTAINER_BIN) return process.env.DEVCONTAINER_BIN;
  const local = fileURLToPath(new URL("../../../node_modules/.bin/devcontainer", import.meta.url));

  try {
    await stat(local);
    return local;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  return "devcontainer";
}

export class DevContainerEnvironment implements ExecutionEnvironment {
  constructor(
    private readonly workRoot: string,
    private readonly credentials?: ContainerCredentials,
  ) {}

  async start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
  ): Promise<EnvironmentSession> {
    if (config.type !== "devcontainer") throw new Error(`Unsupported environment: ${config.type}`);

    const taskId = this.taskId(workspace);
    const configPath = resolve(workspace, config.config);
    const bin = await devcontainerBin();
    const credential = await this.credentials?.prepare();
    const credentialArgs = credential
      ? ["--remote-env", `${credential.env}=${credential.target}`]
      : [];
    let containerId = await this.storedContainerId(workspace);

    if (containerId) {
      if ((await this.containerState(containerId, taskId)) !== "running")
        throw new Error("Existing Dev Container is unavailable; workspace cannot resume");
    } else {
      const configReal = await realpath(configPath);
      const configRelative = relative(await realpath(workspace), configReal);
      if (
        configRelative === ".." ||
        configRelative.startsWith("../") ||
        configRelative.startsWith("..\\")
      ) {
        throw new Error("Dev Container config escapes workspace");
      }

      const started = await checked(
        bin,
        [
          "up",
          "--workspace-folder",
          workspace,
          "--config",
          configPath,
          "--id-label",
          `overlord.task=${taskId}`,
          ...(credential
            ? ["--mount", `type=bind,source=${credential.source},target=${credential.target}`]
            : []),
          ...credentialArgs,
        ],
        { signal },
      );
      const startedInfo = JSON.parse(started.output.trim().split("\n").at(-1) ?? "{}") as {
        containerId?: string;
        remoteWorkspaceFolder?: string;
      };
      containerId = startedInfo.containerId;
      if (typeof containerId !== "string" || !/^[a-f0-9]{12,64}$/.test(containerId))
        throw new Error("Dev Container CLI did not return containerId");
      if (!startedInfo.remoteWorkspaceFolder || !isAbsolute(startedInfo.remoteWorkspaceFolder))
        throw new Error("Dev Container CLI did not return remoteWorkspaceFolder");

      await writeFile(join(dirname(workspace), "container-id"), containerId, { mode: 0o600 });
      await writeFile(
        join(dirname(workspace), "remote-workspace-folder"),
        startedInfo.remoteWorkspaceFolder,
        { mode: 0o600 },
      );
    }

    const remoteFolder = (
      await readFile(join(dirname(workspace), "remote-workspace-folder"), "utf8")
    ).trim();
    if (!isAbsolute(remoteFolder)) throw new Error("Invalid remote workspace folder");

    return {
      run: (args, options = {}) => {
        return run(
          bin,
          [
            "exec",
            "--container-id",
            containerId,
            ...credentialArgs,
            "sh",
            "-c",
            'cd "$1" || exit 1; shift; exec "$@"',
            "sh",
            remoteFolder,
            ...args,
          ],
          {
            signal: options.signal,
            onLine: options.onLine,
            input: options.input,
          },
        );
      },
    };
  }

  async stop(workspace: string): Promise<void> {
    const taskId = this.taskId(workspace);
    const containerId = await this.storedContainerId(workspace);
    if (!containerId) return;
    if ((await this.containerState(containerId, taskId)) === "missing") return;

    await checked("docker", ["rm", "-f", containerId]);
  }

  private async storedContainerId(workspace: string): Promise<string | undefined> {
    let containerId: string;

    try {
      containerId = (await readFile(join(dirname(workspace), "container-id"), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    if (!/^[a-f0-9]{12,64}$/.test(containerId)) throw new Error("Invalid stored container ID");
    return containerId;
  }

  private async containerState(
    containerId: string,
    taskId: string,
  ): Promise<"running" | "stopped" | "missing"> {
    const result = await run("docker", [
      "inspect",
      "--format",
      '{{index .Config.Labels "overlord.task"}}|{{.State.Running}}',
      containerId,
    ]);

    if (result.exitCode !== 0) {
      if (/No such (object|container)/i.test(result.output)) return "missing";
      throw new Error(`docker inspect failed (${result.exitCode}): ${result.output.trim()}`);
    }

    const [label, running] = result.output.trim().split("|");
    if (label !== taskId) throw new Error("Container label does not match workspace");
    return running === "true" ? "running" : "stopped";
  }

  private taskId(workspace: string): string {
    const root = resolve(this.workRoot);
    const path = resolve(workspace);
    const id = basename(dirname(path));

    if (
      basename(path) !== "repo" ||
      dirname(dirname(path)) !== root ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)
    ) {
      throw new Error("Workspace is outside work root");
    }

    return id;
  }
}
