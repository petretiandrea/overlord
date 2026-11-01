import { readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep as pathSeparator,
} from "node:path";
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
import { validateDevContainerPolicy } from "./policy.js";

const githubTokenPath = "/tmp/overlord-github-token";
const githubAskpassPath = "/tmp/overlord-git-askpass";
const githubBinDir = "/tmp/overlord-bin";
const linearTokenEnv = "OVERLORD_LINEAR_TOOL_TOKEN";

export interface AgentToolLease {
  url: string;
  token: string;
  close(): void;
}

export interface AgentToolProvider {
  open(workspace: string, taskId?: string): Promise<AgentToolLease | undefined>;
}
const githubAskpass = `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' 'x-access-token' ;;
  *) cat ${githubTokenPath} ;;
esac
`;
const githubGh = `#!/bin/sh
set -e
export GH_TOKEN="$(cat ${githubTokenPath})"
IFS=:
for directory in $PATH; do
  if [ "$directory" != "${githubBinDir}" ] && [ -x "$directory/gh" ]; then
    exec "$directory/gh" "$@"
  fi
done
echo 'gh not found in Dev Container' >&2
exit 127
`;
function githubEnvironment(identity?: { name: string; email: string }): string {
  const email = identity?.email.match(
    /^(\d+)\+([A-Za-z0-9_.-]+\[bot\])@users\.noreply\.github\.com$/,
  );
  if (identity && (!email || email[2] !== identity.name))
    throw new Error("Invalid GitHub App bot identity");
  return `if [ -f ${githubTokenPath} ]; then
  unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN
  export PATH=${githubBinDir}:$PATH GIT_ASKPASS=${githubAskpassPath} GIT_TERMINAL_PROMPT=0
  export GIT_CONFIG_COUNT=3
  export GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_0=git@github.com:
  export GIT_CONFIG_KEY_1=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_1=ssh://git@github.com/
  export GIT_CONFIG_KEY_2=credential.helper GIT_CONFIG_VALUE_2=
  ${
    identity
      ? `export GIT_AUTHOR_NAME='${identity.name}' GIT_AUTHOR_EMAIL='${identity.email}'
  export GIT_COMMITTER_NAME='${identity.name}' GIT_COMMITTER_EMAIL='${identity.email}'`
      : ""
  }
fi`;
}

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

function devcontainerCommand(bin: string, args: string[]): [string, string[]] {
  return process.platform === "win32" && bin.endsWith(".js")
    ? [process.execPath, [bin, ...args]]
    : [bin, args];
}

export class DevContainerEnvironment implements ExecutionEnvironment {
  private readonly activeRefresh = new Map<string, () => void>();
  private agentTools?: AgentToolProvider;

  constructor(
    private readonly workRoot: string,
    private readonly credentials?: ContainerCredentials,
    private readonly repositoryCredentials?: RepositoryCredentials,
  ) {}

  setAgentTools(provider: AgentToolProvider): void {
    this.agentTools = provider;
  }

  async inspect(
    workspace: string,
    signal?: AbortSignal,
  ): Promise<{ provider: string; id: string } | null> {
    const containerId = await this.storedContainerId(workspace);
    if (!containerId) return null;
    const state = await this.containerState(containerId, this.taskId(workspace), signal);
    return state === "running" && (await this.remoteWorkspaceFolder(workspace))
      ? { provider: "devcontainer", id: containerId }
      : null;
  }

  async start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
    runTaskId?: string,
  ): Promise<EnvironmentSession> {
    if (config.type !== "devcontainer" && config.type !== "devcontainer-default")
      throw new Error(`Unsupported environment: ${config.type}`);

    this.activeRefresh.get(workspace)?.();
    const taskId = this.taskId(workspace);
    const isDefault = config.type === "devcontainer-default";
    const configPath = isDefault
      ? join(dirname(workspace), "devcontainer.json")
      : resolve(workspace, config.config);
    const bin = await devcontainerBin();
    const worktreeGit = join(workspace, ".git");
    let gitCommonDir: string | null = null;
    try {
      if ((await stat(worktreeGit)).isFile()) {
        gitCommonDir = (
          await checked("git", ["-C", workspace, "rev-parse", "--git-common-dir"], { signal })
        ).output.trim();
        gitCommonDir = resolve(workspace, gitCommonDir);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (gitCommonDir && process.platform === "win32")
      throw new Error(
        "Existing Windows Git worktree cannot mount Git metadata in a Linux Dev Container; preserve its checkout and create a new workspace",
      );
    if (gitCommonDir) {
      const cacheRoot = await realpath(join(this.workRoot, ".repositories"));
      const cachePath = relative(cacheRoot, await realpath(gitCommonDir));
      if (!cachePath || cachePath === ".." || cachePath.startsWith(`..${pathSeparator}`))
        throw new Error("Worktree Git directory escapes repository cache");
    }
    onProgress?.("container.credentials");
    const credential = await this.credentials?.prepare();
    const credentialArgs = credential
      ? ["--remote-env", `${credential.env}=${credential.target}`]
      : [];
    let containerId = await this.storedContainerId(workspace);

    if (containerId) {
      onProgress?.("container.resume");
      const state = await this.containerState(containerId, taskId, signal);
      if (state === "stopped") await checked("docker", ["start", containerId], { signal });
      if (state === "missing" || !(await this.remoteWorkspaceFolder(workspace))) {
        await this.stop(workspace);
        containerId = undefined;
      }
    }
    if (!containerId) {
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

      await validateDevContainerPolicy(configReal);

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
        ...(gitCommonDir
          ? ["--mount", `type=bind,source=${gitCommonDir},target=${gitCommonDir}`]
          : []),
        ...credentialArgs,
      ];
      if (orphan) await this.stop(workspace);
      const startedAt = Date.now();
      const heartbeat = setInterval(() => {
        try {
          onProgress?.(`container.provisioning:${Math.floor((Date.now() - startedAt) / 1000)}`);
        } catch (error) {
          console.error("Container provisioning progress failed", error);
        }
      }, 30_000);
      heartbeat.unref();
      let started: Awaited<ReturnType<typeof checked>>;
      try {
        started = await checked(...devcontainerCommand(bin, upArgs(configPath)), { signal });
      } finally {
        clearInterval(heartbeat);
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

    const remoteFolder = await this.remoteWorkspaceFolder(workspace);
    if (!remoteFolder) throw new Error("Remote workspace folder missing after startup");

    if (credential) {
      onProgress?.("container.skills");
      await checked(
        ...devcontainerCommand(bin, [
          "exec",
          "--container-id",
          containerId,
          ...credentialArgs,
          "sh",
          "-c",
          `source_dir="$CODEX_HOME/skills"; target_dir="$HOME/.agents/skills";
           if [ -d "$source_dir" ]; then
             mkdir -p "$target_dir";
             for source in "$source_dir"/*; do
               [ -d "$source" ] || continue;
               target="$target_dir/\${source##*/}";
               if [ ! -e "$target" ] && [ ! -L "$target" ]; then ln -s "$source" "$target"; fi;
             done;
           fi`,
        ]),
        { signal },
      );
    }

    const toolLease = await this.agentTools?.open(workspace, runTaskId);
    const toolArgs = toolLease ? ["--remote-env", `${linearTokenEnv}=${toolLease.token}`] : [];

    const redactedTokens = new Set<string>();
    let gitIdentity: { name: string; email: string } | undefined;
    let closeRefresh: (() => void) | undefined;
    if (this.repositoryCredentials) {
      const repository = (
        await checked("git", ["-C", workspace, "remote", "get-url", "origin"], { signal })
      ).output.trim();
      const lease = await this.repositoryCredentials.lease(repository);
      if (lease && (!lease.token || lease.expiresAt <= Date.now()))
        throw new Error("GitHub App installation token unavailable");
      if (lease) {
        gitIdentity = lease.gitIdentity;
        if (!gitIdentity) throw new Error("GitHub App bot identity unavailable");
        githubEnvironment(gitIdentity);
        const user = (
          await checked(
            ...devcontainerCommand(bin, ["exec", "--container-id", containerId, "id", "-u"]),
            { signal },
          )
        ).output.trim();
        if (!/^\d+$/.test(user)) throw new Error("Invalid Dev Container user ID");
        const writeToken = async (token: string) => {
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
              `umask 077; cat > ${githubTokenPath}.next && mv ${githubTokenPath}.next ${githubTokenPath}`,
            ],
            { input: token },
          );
          redactedTokens.add(token);
        };
        await writeToken(lease.token);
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
            `umask 077; mkdir -p ${githubBinDir}; cat > ${githubBinDir}/gh; chmod 700 ${githubBinDir}/gh`,
          ],
          { signal, input: githubGh },
        );

        let closed = false;
        let timer: NodeJS.Timeout | undefined;
        const schedule = (delay: number) => {
          if (closed || !Number.isFinite(delay)) return;
          timer = setTimeout(() => void refresh(), Math.max(1_000, delay));
          timer.unref();
        };
        const refresh = async () => {
          try {
            const next = await this.repositoryCredentials!.lease(repository);
            if (closed) return;
            if (!next?.token || next.expiresAt <= Date.now())
              throw new Error("GitHub App installation token expired");
            if (!redactedTokens.has(next.token)) await writeToken(next.token);
            schedule(next.expiresAt - Date.now() - 5 * 60_000);
          } catch (error) {
            if (closed) return;
            console.error("GitHub App token refresh failed", taskId, error);
            schedule(60_000);
          }
        };
        closeRefresh = () => {
          closed = true;
          if (timer) clearTimeout(timer);
          this.activeRefresh.delete(workspace);
        };
        this.activeRefresh.set(workspace, closeRefresh);
        schedule(lease.expiresAt - Date.now() - 5 * 60_000);
      }
    }

    return {
      resource: { provider: "devcontainer", id: containerId },
      sandbox: "container",
      cwd: remoteFolder,
      ...(toolLease
        ? {
            mcpServers: [
              {
                name: "overlord_linear",
                url: toolLease.url,
                bearerTokenEnvVar: linearTokenEnv,
                bearerToken: toolLease.token,
              },
            ],
          }
        : {}),
      close: () => {
        closeRefresh?.();
        toolLease?.close();
      },
      open: (args, _openSignal) =>
        spawn(
          ...devcontainerCommand(bin, [
            "exec",
            "--container-id",
            containerId,
            ...credentialArgs,
            ...toolArgs,
            "sh",
            "-c",
            `cd "$1" || exit 1; shift; ${githubEnvironment(gitIdentity)}; exec "$@"`,
            "sh",
            remoteFolder,
            ...args,
          ]),
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
      run: (args, options = {}) => {
        const redact = (value: string) => {
          for (const token of redactedTokens) value = value.replaceAll(token, "[REDACTED]");
          return value;
        };
        return run(
          ...devcontainerCommand(bin, [
            "exec",
            "--container-id",
            containerId,
            ...credentialArgs,
            ...toolArgs,
            "sh",
            "-c",
            `cd "$1" || exit 1; shift; ${githubEnvironment(gitIdentity)}; exec "$@"`,
            "sh",
            remoteFolder,
            ...args,
          ]),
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
      join(dirname(path), "Dockerfile"),
      await readFile(new URL("../default/Dockerfile", import.meta.url)),
      { mode: 0o600 },
    );
    await writeFile(
      path,
      JSON.stringify({
        name: "Overlord default",
        build: { dockerfile: "Dockerfile", context: "." },
      }),
      { mode: 0o600 },
    );
  }

  async stop(workspace: string): Promise<void> {
    this.activeRefresh.get(workspace)?.();
    const taskId = this.taskId(workspace);
    const containerId = await this.storedContainerId(workspace);
    const labeled = (
      await checked("docker", ["ps", "-aq", "--filter", `label=overlord.task=${taskId}`])
    ).output
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const ids = new Set([...(containerId ? [containerId] : []), ...labeled]);
    for (const id of ids) {
      if ((await this.containerState(id, taskId)) !== "missing")
        await checked("docker", ["rm", "-f", id]);
    }
    await rm(join(dirname(workspace), "container-id"), { force: true });
    await rm(join(dirname(workspace), "remote-workspace-folder"), { force: true });
  }

  async suspend(workspace: string): Promise<void> {
    this.activeRefresh.get(workspace)?.();
    const taskId = this.taskId(workspace);
    const containerId = await this.storedContainerId(workspace);
    if (containerId && (await this.containerState(containerId, taskId)) === "running")
      await checked("docker", ["stop", containerId]);
  }

  private async storedContainerId(workspace: string): Promise<string | undefined> {
    let containerId: string;

    try {
      containerId = (await readFile(join(dirname(workspace), "container-id"), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    return /^[a-f0-9]{12,64}$/.test(containerId) ? containerId : undefined;
  }

  private async remoteWorkspaceFolder(workspace: string): Promise<string | null> {
    let folder: string;
    try {
      folder = (await readFile(join(dirname(workspace), "remote-workspace-folder"), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return isAbsolute(folder) ? folder : null;
  }

  private async containerState(
    containerId: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<"running" | "stopped" | "missing"> {
    const result = await run(
      "docker",
      [
        "inspect",
        "--format",
        '{{index .Config.Labels "overlord.task"}}|{{.State.Running}}',
        containerId,
      ],
      { signal },
    );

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
