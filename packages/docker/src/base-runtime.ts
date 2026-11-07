import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { appendFile, mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { DockerRunProtocol } from "./run-protocol.js";
import {
  checked,
  run,
  type BaseRuntimeOptions,
  type BaseWorkspaceRuntime,
  type CommandResult,
  type RepositoryCredentials,
} from "@overlord/core";

/** Isolated base runtime; agent package supplies image, command, and environment. */
export class DockerBaseRuntime implements BaseWorkspaceRuntime {
  private imageReady?: Promise<void>;
  private readonly commandRuns = new DockerRunProtocol();
  private readonly idle = new Map<
    string,
    { active: number; lastUsed: number; stopping?: Promise<void> }
  >();

  constructor(
    private readonly dataDir: string,
    private readonly config: { image: string; buildContext?: string },
    private readonly repositoryCredentials?: RepositoryCredentials,
  ) {}

  private async githubAuth(workspace: string, output: string): Promise<string[]> {
    if (!this.repositoryCredentials) return [];
    let identity: { name: string; email: string } | undefined;
    const authDirectory = resolve(output, "github-auth");
    const containerAuthDirectory = `/output/${basename(output)}/github-auth`;
    const bin = resolve(authDirectory, "bin");
    await mkdir(bin, { recursive: true, mode: 0o700 });
    await writeFile(resolve(authDirectory, "map"), "", { mode: 0o600 });
    const register = async (path: string, expected?: string) => {
      const gitDirectory = await stat(resolve(path, ".git")).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (!gitDirectory) return;
      const remote = await run("git", ["-C", path, "remote", "get-url", "origin"]);
      if (remote.exitCode !== 0) return;
      const url = remote.output.trim();
      const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\.git$/i.exec(url);
      if (!match || (expected && match[1].toLowerCase() !== expected.toLowerCase())) return;
      const lease = await this.repositoryCredentials!.lease(url);
      if (!lease || lease.expiresAt <= Date.now()) return;
      const email = lease.gitIdentity?.email.match(
        /^(\d+)\+([A-Za-z0-9_.-]+\[bot\])@users\.noreply\.github\.com$/,
      );
      if (!email || email[2] !== lease.gitIdentity.name)
        throw new Error("Invalid GitHub App bot identity");
      if (
        identity &&
        (identity.name !== lease.gitIdentity.name || identity.email !== lease.gitIdentity.email)
      )
        throw new Error("GitHub App bot identity changed across workspace repositories");
      identity = lease.gitIdentity;
      const repository = match[1].toLowerCase();
      const file = `token-${createHash("sha256").update(repository).digest("hex")}`;
      await writeFile(resolve(authDirectory, file), lease.token, { mode: 0o600 });
      await appendFile(resolve(authDirectory, "map"), `${repository} ${file}\n`);
    };
    await register(workspace);
    const root = resolve(workspace, "repositories");
    const owners = await readdir(root, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    for (const owner of owners.filter(
      (entry) => entry.isDirectory() && /^[\w.-]+$/.test(entry.name),
    )) {
      for (const name of await readdir(resolve(root, owner.name), { withFileTypes: true })) {
        if (!name.isDirectory() || !/^[\w.-]+$/.test(name.name)) continue;
        const repository = `${owner.name}/${name.name}`;
        const path = resolve(root, owner.name, name.name);
        if ((await realpath(path)) !== path) continue;
        await register(path, repository);
      }
    }
    const helper = `#!/bin/sh
set -eu
if [ "\${1:-}" = credential ]; then
  protocol= host= path=
  while IFS='=' read -r key value; do
    case "$key" in protocol) protocol=$value ;; host) host=$value ;; path) path=$value ;; esac
  done
  [ "$protocol" = https ] && [ "$host" = github.com ] || exit 0
  repository=$(printf '%s' "$path" | tr '[:upper:]' '[:lower:]')
else
  remote=$(git remote get-url origin 2>/dev/null || true)
  case "$remote" in
    https://github.com/*) repository=\${remote#https://github.com/} ;;
    git@github.com:*) repository=\${remote#git@github.com:} ;;
    *) echo 'GitHub App repository unavailable' >&2; exit 1 ;;
  esac
  repository=$(printf '%s' "$repository" | tr '[:upper:]' '[:lower:]')
fi
repository=\${repository%.git}
token=
while read -r name file; do
  if [ "$name" = "$repository" ]; then token=${containerAuthDirectory}/$file; break; fi
done < ${containerAuthDirectory}/map
[ -n "$token" ] || exit 0
if [ "\${1:-}" = credential ]; then
  printf 'username=x-access-token\\npassword=%s\\n' "$(cat "$token")"
else
  shift
  export GH_TOKEN="$(cat "$token")"
  exec /usr/bin/gh "$@"
fi
`;
    await writeFile(resolve(authDirectory, "helper.sh"), helper, { mode: 0o700 });
    await writeFile(
      resolve(bin, "gh"),
      `#!/bin/sh\nexec ${containerAuthDirectory}/helper.sh gh "$@"\n`,
      {
        mode: 0o700,
      },
    );
    return [
      `--env=PATH=${containerAuthDirectory}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      "--env=GIT_CONFIG_COUNT=6",
      "--env=GIT_CONFIG_KEY_1=credential.helper",
      `--env=GIT_CONFIG_VALUE_1=!${containerAuthDirectory}/helper.sh credential`,
      "--env=GIT_CONFIG_KEY_2=credential.useHttpPath",
      "--env=GIT_CONFIG_VALUE_2=true",
      "--env=GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf",
      "--env=GIT_CONFIG_VALUE_3=git@github.com:",
      "--env=GIT_CONFIG_KEY_4=url.https://github.com/.insteadOf",
      "--env=GIT_CONFIG_VALUE_4=ssh://git@github.com/",
      "--env=GIT_CONFIG_KEY_5=credential.interactive",
      "--env=GIT_CONFIG_VALUE_5=false",
      ...(identity
        ? [
            `--env=GIT_AUTHOR_NAME=${identity.name}`,
            `--env=GIT_AUTHOR_EMAIL=${identity.email}`,
            `--env=GIT_COMMITTER_NAME=${identity.name}`,
            `--env=GIT_COMMITTER_EMAIL=${identity.email}`,
          ]
        : []),
    ];
  }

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
    await checked("docker", ["info", "--format", "{{.ServerVersion}}"]);
    const containers = await checked("docker", [
      "ps",
      "-aq",
      "--filter",
      "label=overlord.profile=base",
      "--filter",
      `label=overlord.owner=${this.owner}`,
    ]);
    for (const id of containers.output.trim().split(/\s+/).filter(Boolean)) {
      const found = await run("docker", [
        "inspect",
        "--format",
        '{{index .Config.Labels "overlord.workspace"}}',
        id,
      ]);
      const workspaceId = found.output.trim();
      if (found.exitCode !== 0 || !/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId)) continue;
      const workspace = resolve(this.dataDir, "workspaces", workspaceId, "repo");
      const name = this.containerName(workspace);
      const named = await run("docker", ["inspect", "--format", "{{.Id}}", name]);
      if (named.exitCode === 0 && named.output.trim() === id)
        this.idle.set(workspaceId, { active: 0, lastUsed: Date.now() });
    }
  }

  async suspendIdle(idleMs: number): Promise<string[]> {
    if (!Number.isSafeInteger(idleMs) || idleMs < 0)
      throw new Error("Invalid base runtime idle limit");
    const stopped: string[] = [];
    for (const [workspaceId, activity] of this.idle) {
      if (activity.active || activity.stopping || Date.now() - activity.lastUsed < idleMs) continue;
      const workspace = resolve(this.dataDir, "workspaces", workspaceId, "repo");
      const name = this.containerName(workspace);
      activity.stopping = (async () => {
        const live = await run("docker", [
          "exec",
          name,
          "sh",
          "-c",
          'for pid in /tmp/overlord-runs/*/pid; do [ -f "$pid" ] || continue; [ -f "${pid%/pid}/exit" ] && continue; kill -0 "$(cat "$pid")" 2>/dev/null && exit 0; done; exit 1',
        ]);
        if (live.exitCode === 0 || activity.active) return;
        await checked("docker", ["stop", name]);
        this.idle.delete(workspaceId);
        stopped.push(workspaceId);
      })();
      try {
        await activity.stopping;
      } finally {
        activity.stopping = undefined;
      }
    }
    return stopped;
  }

  private containerName(workspace: string): string {
    const id = basename(dirname(workspace));
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid workspace ID");
    return `overlord-base-${this.owner}-${id}`;
  }

  async finishRun(runId: string, workspace?: string): Promise<void> {
    if (!workspace) return;
    await this.commandRuns.remove(this.containerName(workspace), runId);
  }

  async stop(workspace: string): Promise<void> {
    const id = basename(dirname(workspace));
    const result = await checked("docker", [
      "ps",
      "-aq",
      "--filter",
      "label=overlord.profile=base",
      "--filter",
      `label=overlord.owner=${this.owner}`,
      "--filter",
      `label=overlord.workspace=${id}`,
    ]);
    for (const container of result.output.trim().split(/\s+/).filter(Boolean))
      await checked("docker", ["rm", "-f", container]);
    this.idle.delete(id);
  }

  private async prepare(): Promise<void> {
    this.imageReady ??= (async () => {
      const found = await run("docker", ["image", "inspect", this.config.image]);
      if (found.exitCode === 0) return;
      if (!this.config.buildContext)
        throw new Error(`Base runtime image unavailable: ${this.config.image}`);
      await checked("docker", ["build", "-t", this.config.image, this.config.buildContext], {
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
    agentHome: string,
    command: string[],
    input: string,
    onLine: (line: string, nextByte?: number) => void,
    options?: BaseRuntimeOptions,
  ): Promise<CommandResult> {
    if (!command.length) throw new Error("Base runtime command required");
    workspace = await this.inside(workspace, resolve(this.dataDir, "workspaces"));
    output = await this.inside(output, this.dataDir);
    agentHome = await this.inside(agentHome, this.dataDir);
    const outputRoot = resolve(dirname(workspace), ".conversation-output");
    if ((await realpath(dirname(output))) !== (await realpath(outputRoot)))
      throw new Error("Base runtime output must be a direct child of conversation output root");
    const workspaceId = basename(dirname(workspace));
    const activity = this.idle.get(workspaceId) ?? { active: 0, lastUsed: Date.now() };
    const pendingStop = activity.stopping;
    // A new run waits for an in-flight stop before claiming the container.
    // Otherwise docker stop can race with docker exec after the idle check.
    await pendingStop;
    activity.active++;
    const runId = options?.runId ?? randomUUID();
    const name = this.containerName(workspace);
    let completed = false;
    try {
      activity.lastUsed = Date.now();
      this.idle.set(workspaceId, activity);
      await this.prepare();
      const githubArgs = options?.workspaceWritable ? await this.githubAuth(workspace, output) : [];
      const existing = await run("docker", [
        "inspect",
        "--format",
        '{{.State.Running}}|{{index .Config.Labels "overlord.owner"}}|{{index .Config.Labels "overlord.workspace"}}|{{index .Config.Labels "overlord.writable"}}',
        name,
      ]);
      if (existing.exitCode === 0) {
        const [running, owner, id, writable] = existing.output.trim().split("|");
        if (
          owner !== this.owner ||
          id !== workspaceId ||
          writable !== String(Boolean(options?.workspaceWritable))
        )
          throw new Error("Docker base run container does not match workspace");
        if (running === "false") await checked("docker", ["start", name]);
        else if (running !== "true") throw new Error("Docker base container state unavailable");
      } else {
        await checked("docker", [
          "run",
          "-d",
          `--name=${name}`,
          ...(process.env.OVERLORD_AGENT_TOOL_IP
            ? [`--add-host=host.docker.internal:${process.env.OVERLORD_AGENT_TOOL_IP}`]
            : []),
          "--label=overlord.profile=base",
          `--label=overlord.owner=${this.owner}`,
          `--label=overlord.workspace=${workspaceId}`,
          `--label=overlord.writable=${Boolean(options?.workspaceWritable)}`,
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
          `type=bind,source=${workspace},target=/workspace${options?.workspaceWritable ? "" : ",readonly"}`,
          "--mount",
          `type=bind,source=${outputRoot},target=/output`,
          "--mount",
          `type=bind,source=${agentHome},target=/agent-home`,
          "--env=HOME=/tmp",
          "--env=GIT_TERMINAL_PROMPT=0",
          "--env=GIT_CONFIG_COUNT=1",
          "--env=GIT_CONFIG_KEY_0=safe.directory",
          "--env=GIT_CONFIG_VALUE_0=*",
          "--workdir=/workspace",
          "--entrypoint=sh",
          this.config.image,
          "-c",
          "while true; do sleep 3600; done",
        ]);
      }
      const execArgs = [
        ...Object.entries(options?.env ?? {}).map(([key, value]) => `--env=${key}=${value}`),
        ...(options?.tools ?? []).map((tool) => `--env=${tool.envVar}=${tool.token}`),
        ...githubArgs,
      ];
      const id = await this.commandRuns.start(name, "/workspace", command, input, runId, execArgs);
      const result = await this.commandRuns.attach(name, id, {
        onLine,
        fromByte: options?.fromByte,
        signal: AbortSignal.timeout(15 * 60_000),
      });
      completed = true;
      return { exitCode: result.exitCode, output: result.output };
    } finally {
      try {
        if (!options?.runId) await this.finishRun(runId, workspace);
        if (completed) await rm(resolve(output, "github-auth"), { recursive: true, force: true });
      } finally {
        activity.active--;
        activity.lastUsed = Date.now();
      }
    }
  }
}
