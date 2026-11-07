import { readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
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
import { createHash } from "node:crypto";
import JSON5 from "json5";
import {
  checked,
  run,
  type ContainerCredentials,
  type EnvironmentSession,
  type ExecutionEnvironment,
  type Recipe,
  type RepositoryCredentials,
  type SessionCapabilityProvider,
} from "@overlord/core";
import { validateDevContainerPolicy } from "./policy.js";
import { DockerRunProtocol } from "./run-protocol.js";

const githubTokenPath = "/tmp/overlord-github-token";
const githubAskpassPath = "/tmp/overlord-git-askpass";
const githubBinDir = "/tmp/overlord-bin";
const githubBashEnvPath = "/tmp/overlord-github-bashenv";
type HookPhase = "started" | "completed" | "failed" | "uncertain";
export interface LifecycleHookEvent {
  hook: "setup" | "teardown";
  phase: HookPhase;
  durationMs?: number;
  exitCode?: number;
  error?: string;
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
  export BASH_ENV=${githubBashEnvPath}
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

export class DockerEnvironment implements ExecutionEnvironment {
  private readonly commandRuns = new DockerRunProtocol();

  async hasRun(workspace: string, runId: string): Promise<boolean> {
    const container = await this.storedContainerId(workspace);
    return container
      ? (await this.commandRuns.exists(container, runId)) ||
          (await this.commandRuns.exists(container, `${runId}-retry`))
      : false;
  }

  async finishProjectRun(workspace: string, runId: string): Promise<void> {
    const container = await this.storedContainerId(workspace);
    if (!container) return;
    await this.commandRuns.remove(container, runId);
    await this.commandRuns.remove(container, `${runId}-retry`);
  }
  private readonly activeRefresh = new Map<string, () => void>();
  private readonly stopping = new Map<string, Promise<void>>();
  private agentTools?: SessionCapabilityProvider;
  private lifecycleEvents?: (workspace: string, event: LifecycleHookEvent) => void;

  constructor(
    private readonly workRoot: string,
    private readonly credentials?: ContainerCredentials,
    private readonly repositoryCredentials?: RepositoryCredentials,
    private readonly teardownTimeoutMs = 30_000,
    private readonly defaultRuntime?: { image: string; dockerfile: string },
  ) {}

  setAgentTools(provider: SessionCapabilityProvider): void {
    this.agentTools = provider;
  }

  setLifecycleEvents(listener: (workspace: string, event: LifecycleHookEvent) => void): void {
    this.lifecycleEvents = listener;
  }

  private emitHook(workspace: string, event: LifecycleHookEvent): void {
    try {
      this.lifecycleEvents?.(workspace, event);
    } catch (error) {
      console.error("Workspace hook event persistence failed", error);
    }
  }

  private async writeHookState(workspace: string, state: string): Promise<void> {
    const path = join(dirname(workspace), "teardown-hook");
    const temporary = `${path}.${process.pid}.next`;
    await writeFile(temporary, state, { mode: 0o600 });
    try {
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async recoverInterruptedTeardowns(): Promise<void> {
    const entries = await readdir(this.workRoot, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      },
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(entry.name)) continue;
      const workspace = join(this.workRoot, entry.name, "repo");
      const hook = await readFile(join(this.workRoot, entry.name, "teardown-hook"), "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        },
      );
      if (hook && hook !== "installed") await this.stop(workspace);
    }
  }

  private async runSetupHook(
    workspace: string,
    containerId: string,
    args: string[],
    signal: AbortSignal,
    label: string,
  ): Promise<void> {
    const started = Date.now();
    this.emitHook(workspace, { hook: "setup", phase: "started" });
    try {
      const result = await run("docker", ["exec", "-i", containerId, "sh", ...args], { signal });
      if (result.exitCode !== 0) {
        this.emitHook(workspace, {
          hook: "setup",
          phase: "failed",
          durationMs: Date.now() - started,
          exitCode: result.exitCode,
          error: `${label} exited with code ${result.exitCode}`,
        });
        throw new Error(
          `Container ${label} failed: docker failed (${result.exitCode}): ${result.output.trim()}`,
        );
      }
      this.emitHook(workspace, {
        hook: "setup",
        phase: "completed",
        durationMs: Date.now() - started,
        exitCode: 0,
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith(`Container ${label} failed:`)) {
        this.emitHook(workspace, {
          hook: "setup",
          phase: "failed",
          durationMs: Date.now() - started,
          error: `${label} interrupted`,
        });
      }
      throw error;
    }
  }

  async inspect(
    workspace: string,
    signal?: AbortSignal,
  ): Promise<{ provider: string; id: string } | null> {
    const containerId = await this.storedContainerId(workspace);
    if (!containerId) return null;
    const state = await this.containerState(containerId, this.taskId(workspace), signal);
    return state === "running" && (await this.remoteWorkspaceFolder(workspace))
      ? { provider: "docker", id: containerId }
      : null;
  }

  async start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
    runTaskId?: string,
    runId?: string,
  ): Promise<EnvironmentSession> {
    if (
      config.type !== "docker" &&
      config.type !== "docker-default" &&
      config.type !== "devcontainer" &&
      config.type !== "devcontainer-default"
    )
      throw new Error(`Unsupported environment: ${config.type}`);

    this.activeRefresh.get(workspace)?.();
    const taskId = this.taskId(workspace);
    const isDefault = config.type === "docker-default" || config.type === "devcontainer-default";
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
    const credentialArgs = credential ? ["-e", `${credential.env}=${credential.target}`] : [];
    let containerId = await this.storedContainerId(workspace);

    if (containerId) {
      onProgress?.("container.resume");
      const state = await this.containerState(containerId, taskId, signal);
      const hookState = await readFile(join(dirname(workspace), "teardown-hook"), "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        },
      );
      if (
        state === "missing" ||
        !(await this.remoteWorkspaceFolder(workspace)) ||
        (hookState && hookState !== "installed")
      ) {
        await this.stop(workspace);
        containerId = undefined;
      } else if (state === "stopped") {
        await checked("docker", ["start", containerId], { signal });
      }
    }
    if (!containerId) {
      try {
        const spec = await this.containerSpec(workspace, config, isDefault);
        onProgress?.("container.config.ready");
        onProgress?.("container.up");
        const orphan = (
          await checked("docker", ["ps", "-aq", "--filter", `label=overlord.task=${taskId}`], {
            signal,
          })
        ).output.trim();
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
          if (spec.dockerfile) {
            await checked(
              "docker",
              ["build", "-t", spec.image, "-f", spec.dockerfile, spec.context!],
              { signal },
            );
          }
          started = await checked(
            "docker",
            [
              "run",
              "-d",
              ...(process.env.OVERLORD_AGENT_TOOL_IP
                ? [`--add-host=host.docker.internal:${process.env.OVERLORD_AGENT_TOOL_IP}`]
                : []),
              "--label",
              `overlord.task=${taskId}`,
              "--security-opt=no-new-privileges",
              "--pids-limit=512",
              "--memory=4g",
              "--mount",
              `type=bind,source=${workspace},target=/workspace`,
              ...(credential
                ? ["--mount", `type=bind,source=${credential.source},target=${credential.target}`]
                : []),
              ...(credential?.skillsSource
                ? [
                    "--mount",
                    `type=bind,source=${credential.skillsSource},target=/overlord/skills,readonly`,
                  ]
                : []),
              ...(gitCommonDir
                ? ["--mount", `type=bind,source=${gitCommonDir},target=${gitCommonDir}`]
                : []),
              ...(credential ? ["-e", `${credential.env}=${credential.target}`] : []),
              "--workdir",
              "/workspace",
              "--entrypoint",
              "sh",
              spec.image,
              "-c",
              "while true; do sleep 3600; done",
            ],
            { signal },
          );
        } finally {
          clearInterval(heartbeat);
        }
        containerId = started.output.trim();
        if (typeof containerId !== "string" || !/^[a-f0-9]{12,64}$/.test(containerId))
          throw new Error("Docker did not return container ID");
        if ((await this.containerState(containerId, taskId, signal)) !== "running")
          throw new Error("Docker container stopped during startup");

        await writeFile(join(dirname(workspace), "container-id"), containerId, { mode: 0o600 });
        await writeFile(join(dirname(workspace), "remote-workspace-folder"), "/workspace", {
          mode: 0o600,
        });
        if (spec.teardownScript) {
          await checked(
            "docker",
            ["exec", "-i", containerId, "sh", "-c", "umask 077; cat > /tmp/overlord-teardown.sh"],
            { signal, input: await readFile(spec.teardownScript, "utf8") },
          );
          await this.writeHookState(workspace, "installed");
        }
        if (spec.setupScript) {
          await checked(
            "docker",
            ["exec", "-i", containerId, "sh", "-c", "umask 077; cat > /tmp/overlord-setup.sh"],
            { signal, input: await readFile(spec.setupScript, "utf8") },
          );
          await this.runSetupHook(
            workspace,
            containerId,
            ["/tmp/overlord-setup.sh"],
            signal,
            "setupScript",
          );
        }
        for (const command of spec.setup) {
          await this.runSetupHook(workspace, containerId, ["-c", command], signal, "setup");
        }
      } catch (error) {
        await this.stop(workspace).catch((cleanupError) =>
          console.error("Docker startup cleanup failed", cleanupError),
        );
        throw error;
      }
    }

    onProgress?.("container.ready");

    const remoteFolder = await this.remoteWorkspaceFolder(workspace);
    if (!remoteFolder) throw new Error("Remote workspace folder missing after startup");

    if (credential?.skillsSource) {
      onProgress?.("container.skills");
      await checked(
        "docker",
        [
          "exec",
          "-i",
          ...credentialArgs,
          containerId,
          "sh",
          "-c",
          `source_dir="/overlord/skills"; target_dir="$HOME/.agents/skills";
           if [ -d "$source_dir" ]; then
             mkdir -p "$target_dir";
             for source in "$source_dir"/*; do
               [ -d "$source" ] || continue;
               target="$target_dir/\${source##*/}";
               if [ ! -e "$target" ] && [ ! -L "$target" ]; then ln -s "$source" "$target"; fi;
             done;
           fi`,
        ],
        { signal },
      );
    }

    const toolLease = await this.agentTools?.open({ workspace, taskId: runTaskId, runId });
    const toolArgs = toolLease ? ["-e", `${toolLease.bearerTokenEnvVar}=${toolLease.token}`] : [];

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
          await checked("docker", ["exec", containerId, "id", "-u"], { signal })
        ).output.trim();
        if (!/^\d+$/.test(user)) throw new Error("Invalid Docker container user ID");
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
            `umask 077; cat > ${githubBashEnvPath}; chmod 600 ${githubBashEnvPath}`,
          ],
          {
            signal,
            input: `${githubEnvironment(gitIdentity)}\nexport GH_TOKEN="$(cat ${githubTokenPath})"\n`,
          },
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
      resource: { provider: "docker", id: containerId },
      sandbox: "container",
      cwd: remoteFolder,
      ...(toolLease
        ? {
            mcpServers: [
              {
                name: toolLease.name,
                url: toolLease.url,
                bearerTokenEnvVar: toolLease.bearerTokenEnvVar,
                bearerToken: toolLease.token,
              },
            ],
          }
        : {}),
      close: () => {
        closeRefresh?.();
        toolLease?.close();
      },
      open: (args, openSignal) =>
        spawn(
          "docker",
          [
            "exec",
            "-i",
            ...credentialArgs,
            ...toolArgs,
            containerId,
            "sh",
            "-c",
            `cd "$1" || exit 1; shift; ${githubEnvironment(gitIdentity)}; exec "$@"`,
            "sh",
            remoteFolder,
            ...args,
          ],
          { stdio: ["pipe", "pipe", "pipe"], signal: openSignal },
        ),
      run: (args, options = {}) => {
        const redact = (value: string) => {
          for (const token of redactedTokens) value = value.replaceAll(token, "[REDACTED]");
          return value;
        };
        const shell = `cd "$1" || exit 1; shift; ${githubEnvironment(gitIdentity)}; exec "$@"`;
        const command = ["sh", "-c", shell, "sh", remoteFolder, ...args];
        return (async () => {
          const id = await this.commandRuns.start(
            containerId,
            remoteFolder,
            command,
            options.input,
            options.runId,
            [...credentialArgs, ...toolArgs],
          );
          try {
            const result = await this.commandRuns.attach(containerId, id, {
              signal: options.signal,
              fromByte: options.fromByte,
              onLine:
                options.onLine && ((line, nextByte) => options.onLine?.(redact(line), nextByte)),
            });
            return { exitCode: result.exitCode, output: redact(result.output) };
          } finally {
            if (!options.runId) await this.commandRuns.remove(containerId, id);
          }
        })();
      },
    };
  }

  private async containerSpec(
    workspace: string,
    config: Recipe["environment"],
    isDefault: boolean,
  ): Promise<{
    image: string;
    dockerfile?: string;
    context?: string;
    setup: string[];
    setupScript?: string;
    teardownScript?: string;
  }> {
    if (isDefault) {
      if (!this.defaultRuntime) throw new Error("Default project runtime not configured");
      const { dockerfile, image } = this.defaultRuntime;
      return {
        image,
        dockerfile,
        context: dirname(dockerfile),
        setup: [],
      };
    }
    const root = await realpath(workspace);
    const inside = async (path: string, allowRoot = false) => {
      const actual = await realpath(resolve(root, path));
      const part = relative(root, actual);
      if (
        (!part && !allowRoot) ||
        part === ".." ||
        part.startsWith(`..${pathSeparator}`) ||
        isAbsolute(part)
      )
        throw new Error("Docker configuration escapes workspace");
      return actual;
    };
    let image: string | undefined;
    let dockerfile: string | undefined;
    let context: string | undefined;
    let setup: string[] = [];
    let setupScript: string | undefined;
    let teardownScript: string | undefined;
    if (config.type === "docker") {
      image = config.image;
      if (config.dockerfile) {
        dockerfile = await inside(config.dockerfile);
        context = config.context ? await inside(config.context, true) : root;
      }
      setup = config.setup ?? [];
      if (config.setupScript) setupScript = await inside(config.setupScript);
      if (config.teardownScript) teardownScript = await inside(config.teardownScript);
    } else if (config.type === "devcontainer") {
      const path = await inside(config.config);
      await validateDevContainerPolicy(path);
      const legacy = JSON5.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      const build =
        legacy.build && typeof legacy.build === "object"
          ? (legacy.build as Record<string, unknown>)
          : null;
      if (typeof legacy.image === "string") image = legacy.image;
      if (build) {
        if (typeof build.dockerfile !== "string")
          throw new Error("Dev Container build.dockerfile required");
        const directory = dirname(path);
        const relativeContext = typeof build.context === "string" ? build.context : ".";
        context = await inside(relative(root, resolve(directory, relativeContext)), true);
        dockerfile = await inside(relative(root, resolve(context, build.dockerfile)));
      }
      if (typeof legacy.postCreateCommand === "string") setup = [legacy.postCreateCommand];
      else if (legacy.postCreateCommand !== undefined)
        throw new Error("Dev Container postCreateCommand must be a string");
    }
    if (config.type === "devcontainer" && !image && !dockerfile) {
      if (!this.defaultRuntime) throw new Error("Default project runtime not configured");
      dockerfile = this.defaultRuntime.dockerfile;
      context = dirname(dockerfile);
    }
    if (!image && !dockerfile) throw new Error("Docker environment requires image or Dockerfile");
    if (image && dockerfile)
      throw new Error("Docker environment cannot combine image and Dockerfile");
    return {
      image:
        image ?? `overlord-project:${createHash("sha256").update(root).digest("hex").slice(0, 20)}`,
      ...(dockerfile ? { dockerfile, context } : {}),
      setup,
      ...(setupScript ? { setupScript } : {}),
      ...(teardownScript ? { teardownScript } : {}),
    };
  }

  async stop(workspace: string): Promise<void> {
    const key = resolve(workspace);
    const existing = this.stopping.get(key);
    if (existing) return existing;
    const pending = this.stopOnce(key).finally(() => this.stopping.delete(key));
    this.stopping.set(key, pending);
    return pending;
  }

  private async stopOnce(workspace: string): Promise<void> {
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
    let teardownError: Error | undefined;
    const hook = await readFile(join(dirname(workspace), "teardown-hook"), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    if (hook === "running") {
      this.emitHook(workspace, {
        hook: "teardown",
        phase: "uncertain",
        error: "Interrupted during teardown; execution skipped",
      });
    } else if (hook === "installed" && containerId) {
      const started = Date.now();
      await this.writeHookState(workspace, "running");
      this.emitHook(workspace, { hook: "teardown", phase: "started" });
      try {
        const state = await this.containerState(containerId, taskId);
        if (state === "missing") throw new Error("Container missing");
        if (state === "stopped")
          await checked("docker", ["start", containerId], {
            signal: AbortSignal.timeout(this.teardownTimeoutMs),
          });
        const result = await run(
          "docker",
          ["exec", "-i", containerId, "sh", "/tmp/overlord-teardown.sh"],
          {
            signal: AbortSignal.timeout(this.teardownTimeoutMs),
          },
        );
        if (result.exitCode !== 0)
          throw new Error(`docker failed (${result.exitCode}): ${result.output.trim()}`);
        await this.writeHookState(workspace, "completed");
        this.emitHook(workspace, {
          hook: "teardown",
          phase: "completed",
          durationMs: Date.now() - started,
          exitCode: 0,
        });
      } catch (error) {
        const timeout =
          (error as Error).name === "TimeoutError" || (error as Error).name === "AbortError";
        const exitCode = /docker failed \((\d+)\)/.exec(String(error))?.[1];
        const reason = timeout
          ? `Timed out after ${this.teardownTimeoutMs} ms`
          : exitCode
            ? `Exited with code ${exitCode}`
            : "Execution failed";
        await this.writeHookState(workspace, "failed").catch((stateError) =>
          console.error("Teardown hook state persistence failed", stateError),
        );
        this.emitHook(workspace, {
          hook: "teardown",
          phase: "failed",
          durationMs: Date.now() - started,
          ...(exitCode ? { exitCode: Number(exitCode) } : {}),
          error: reason,
        });
        teardownError = new Error(`Container teardownScript failed: ${String(error)}`);
      }
    }
    for (const id of ids) {
      if ((await this.containerState(id, taskId)) !== "missing")
        await checked("docker", ["rm", "-f", id]);
    }
    await rm(join(dirname(workspace), "container-id"), { force: true });
    await rm(join(dirname(workspace), "remote-workspace-folder"), { force: true });
    await rm(join(dirname(workspace), "teardown-hook"), { force: true });
    if (teardownError) throw teardownError;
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
    return folder.startsWith("/") ? folder : null;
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
