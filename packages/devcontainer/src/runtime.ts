import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checked,
  run,
  type ContainerCredentials,
  type EnvironmentSession,
  type ExecutionEnvironment,
  type Recipe,
  type RepositoryCredentials,
} from "@overlord/core";

const githubTokenPath = "/tmp/overlord-github-token";
const githubAskpassPath = "/tmp/overlord-git-askpass";
const githubAskpass = `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' 'x-access-token' ;;
  *) cat ${githubTokenPath} ;;
esac
`;
const githubEnvironment = `if [ -f ${githubTokenPath} ]; then
  export GH_TOKEN="$(cat ${githubTokenPath})" GIT_ASKPASS=${githubAskpassPath} GIT_TERMINAL_PROMPT=0
  export GIT_CONFIG_COUNT=3
  export GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_0=git@github.com:
  export GIT_CONFIG_KEY_1=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_1=ssh://git@github.com/
  export GIT_CONFIG_KEY_2=credential.helper GIT_CONFIG_VALUE_2=
  export GIT_AUTHOR_NAME='Overlord Agent' GIT_AUTHOR_EMAIL='overlord@users.noreply.github.com'
  export GIT_COMMITTER_NAME='Overlord Agent' GIT_COMMITTER_EMAIL='overlord@users.noreply.github.com'
fi`;

async function devcontainerBin(): Promise<string> {
  if (process.env.DEVCONTAINER_BIN) return process.env.DEVCONTAINER_BIN;
  const local = fileURLToPath(import.meta.resolve("@devcontainers/cli/devcontainer.js"));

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
    private readonly repositoryCredentials?: RepositoryCredentials,
  ) {}

  async start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
  ): Promise<EnvironmentSession> {
    if (config.type !== "devcontainer" && config.type !== "devcontainer-default")
      throw new Error(`Unsupported environment: ${config.type}`);

    const taskId = this.taskId(workspace);
    const isDefault = config.type === "devcontainer-default";
    const configPath = isDefault
      ? join(dirname(workspace), "devcontainer.json")
      : resolve(workspace, config.config);
    const bin = await devcontainerBin();
    onProgress?.("container.credentials");
    const credential = await this.credentials?.prepare();
    const credentialArgs = credential
      ? ["--remote-env", `${credential.env}=${credential.target}`]
      : [];
    let containerId = await this.storedContainerId(workspace);
    let startupWarning: string | undefined;

    if (containerId) {
      onProgress?.("container.resume");
      if ((await this.containerState(containerId, taskId)) !== "running")
        throw new Error("Existing Dev Container is unavailable; workspace cannot resume");
    } else {
      if (isDefault) await this.writeDefaultConfig(configPath);
      const configReal = await realpath(configPath);
      onProgress?.("container.config.ready");
      if (!isDefault) {
        const configRelative = relative(await realpath(workspace), configReal);
        if (
          configRelative === ".." ||
          configRelative.startsWith("../") ||
          configRelative.startsWith("..\\")
        ) {
          throw new Error("Dev Container config escapes workspace");
        }
      }

      onProgress?.("container.up");
      const orphan = (
        await checked("docker", ["ps", "-aq", "--filter", `label=overlord.task=${taskId}`], {
          signal,
        })
      ).output.trim();
      const upArgs = (path: string) => [
        "up",
        "--workspace-folder",
        workspace,
        "--config",
        path,
        "--id-label",
        `overlord.task=${taskId}`,
        ...(credential
          ? ["--mount", `type=bind,source=${credential.source},target=${credential.target}`]
          : []),
        ...credentialArgs,
      ];
      let started;
      try {
        if (orphan) throw new Error("Previous Dev Container setup left an untracked container");
        started = await checked(bin, upArgs(configPath), { signal });
      } catch (error) {
        if (isDefault || signal.aborted) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        const relevant = reason
          .split("\n")
          .filter((line) =>
            /postCreateCommand|No such file|failed with exit code|Command failed/.test(line),
          )
          .slice(-4)
          .join("\n");
        startupWarning = `Project Dev Container failed. Recovery container active. ${relevant || reason.slice(-800)}`;
        onProgress?.("container.fallback");
        const recoveryConfig = join(dirname(workspace), "devcontainer.json");
        await this.writeDefaultConfig(recoveryConfig);
        started = await checked(bin, [...upArgs(recoveryConfig), "--remove-existing-container"], {
          signal,
        });
      }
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

    onProgress?.("container.ready");

    const remoteFolder = (
      await readFile(join(dirname(workspace), "remote-workspace-folder"), "utf8")
    ).trim();
    if (!isAbsolute(remoteFolder)) throw new Error("Invalid remote workspace folder");

    let githubToken: string | undefined;
    if (this.repositoryCredentials) {
      const repository = (
        await checked("git", ["-C", workspace, "remote", "get-url", "origin"], { signal })
      ).output.trim();
      const auth = await this.repositoryCredentials.environment(repository);
      if (!auth?.GH_TOKEN) throw new Error("GitHub App installation token unavailable");
      githubToken = auth.GH_TOKEN;
      const user = (
        await checked(bin, ["exec", "--container-id", containerId, "id", "-u"], { signal })
      ).output.trim();
      if (!/^\d+$/.test(user)) throw new Error("Invalid Dev Container user ID");
      await checked(
        "docker",
        ["exec", "-i", "-u", user, containerId, "sh", "-c", `umask 077; cat > ${githubTokenPath}`],
        { signal, input: githubToken },
      );
      await checked(
        "docker",
        [
          "exec",
          "-i",
          "-u",
          user,
          containerId,
          "sh",
          "-c",
          `umask 077; cat > ${githubAskpassPath}; chmod 700 ${githubAskpassPath}`,
        ],
        { signal, input: githubAskpass },
      );
    }

    return {
      startupWarning,
      run: (args, options = {}) => {
        const redact = (value: string) =>
          githubToken ? value.replaceAll(githubToken, "[REDACTED]") : value;
        return run(
          bin,
          [
            "exec",
            "--container-id",
            containerId,
            ...credentialArgs,
            "sh",
            "-c",
            `cd "$1" || exit 1; shift; ${githubEnvironment}; exec "$@"`,
            "sh",
            remoteFolder,
            ...args,
          ],
          {
            signal: options.signal,
            onLine: options.onLine && ((line) => options.onLine?.(redact(line))),
            input: options.input,
          },
        ).then((result) => ({ ...result, output: redact(result.output) }));
      },
    };
  }

  private async writeDefaultConfig(path: string): Promise<void> {
    await writeFile(
      path,
      JSON.stringify({
        name: "Overlord recovery",
        image: "mcr.microsoft.com/devcontainers/universal:2",
        postCreateCommand: "sudo npm install -g @openai/codex",
      }),
      { mode: 0o600 },
    );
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
