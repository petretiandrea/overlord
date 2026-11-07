import { mkdir, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentRunner } from "./agent.js";
import type { ExecutionEnvironment, RuntimeResource } from "./environment.js";
import { checked, run } from "./process.js";
import type { Project, Recipe, RunResult } from "./types.js";

export interface TaskRunner {
  prepare(
    workspaceId: string,
    project: Project,
    signal?: AbortSignal,
    branch?: string,
    onProgress?: (stage: string) => void,
  ): Promise<string>;
  inspectWorkspace(workspace: string, signal?: AbortSignal): Promise<RuntimeResource | null>;
  execute(
    workspace: string,
    recipe: Recipe,
    prompt: string,
    onEvent: (event: unknown, nextByte?: number) => void,
    signal: AbortSignal,
    threadId?: string,
    onProgress?: (stage: string) => void,
    startPrompt?: string,
    onRuntime?: (resource: RuntimeResource) => void,
    taskId?: string,
    runId?: string,
    fromByte?: number,
  ): Promise<RunResult>;
  suspendWorkspace?(workspace: string): Promise<void>;
  stopWorkspace(workspace: string): Promise<void>;
  dispose(workspace: string): Promise<void>;
  finishRun?(workspace: string, runId: string): Promise<void>;
  hasRun?(workspace: string, runId: string): Promise<boolean>;
}

export interface RepositoryCredentials {
  environment(repository: string): Promise<NodeJS.ProcessEnv | undefined>;
  lease(repository: string): Promise<{
    token: string;
    expiresAt: number;
    gitIdentity: { name: string; email: string };
  } | null>;
}

export class WorkspaceRunner implements TaskRunner {
  private readonly repositoryLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly workRoot: string,
    private readonly environment: ExecutionEnvironment,
    private readonly agent: AgentRunner,
    private readonly repositoryCredentials?: RepositoryCredentials,
  ) {}

  async inspectWorkspace(workspace: string, signal?: AbortSignal): Promise<RuntimeResource | null> {
    this.validateWorkspace(workspace);
    return this.environment.inspect(workspace, signal);
  }

  async prepareConversation(
    workspaceId: string,
    project: Project | null,
    branch?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (project) return this.prepare(workspaceId, project, signal, branch);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(workspaceId))
      throw new Error("Invalid workspace ID");
    const workspace = join(resolve(this.workRoot), workspaceId, "repo");
    await mkdir(workspace, { recursive: true });
    return workspace;
  }

  async prepare(
    workspaceId: string,
    project: Project,
    signal?: AbortSignal,
    branch = `overlord/${workspaceId}`,
    onProgress?: (stage: string) => void,
  ): Promise<string> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(workspaceId))
      throw new Error("Invalid workspace ID");
    signal?.throwIfAborted();

    const workspace = join(resolve(this.workRoot), workspaceId, "repo");

    try {
      await stat(join(workspace, ".git"));
      onProgress?.("workspace.reuse");
      const remote = (
        await checked("git", ["-C", workspace, "remote", "get-url", "origin"], { signal })
      ).output.trim();
      if (remote !== project.repository)
        throw new Error("Existing workspace belongs to another repository");

      const current = (
        await checked("git", ["-C", workspace, "branch", "--show-current"], { signal })
      ).output.trim();
      if (current === project.baseBranch)
        await checked("git", ["-C", workspace, "checkout", "-b", branch], { signal });
      else if (!current) throw new Error("Existing workspace is detached from a branch");

      signal?.throwIfAborted();
      return workspace;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    await mkdir(dirname(workspace), { recursive: true });
    if (process.platform === "win32") {
      const authEnv = await this.repositoryCredentials?.environment(project.repository);
      try {
        onProgress?.("repository.clone");
        await checked(
          "git",
          ["clone", "--branch", project.baseBranch, "--", project.repository, workspace],
          { signal, env: authEnv },
        );
        onProgress?.("workspace.create");
        await checked("git", ["-C", workspace, "checkout", "-b", branch], { signal });
        return workspace;
      } catch (error) {
        await rm(dirname(workspace), {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
        throw error;
      }
    }
    const repository = join(
      resolve(this.workRoot),
      ".repositories",
      `${createHash("sha256").update(project.repository).digest("hex")}.git`,
    );
    try {
      await this.withRepositoryLock(repository, async () => {
        signal?.throwIfAborted();
        const authEnv = await this.repositoryCredentials?.environment(project.repository);
        try {
          await stat(repository);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          await mkdir(dirname(repository), { recursive: true });
          onProgress?.("repository.clone");
          try {
            await checked("git", ["clone", "--bare", "--", project.repository, repository], {
              signal,
              env: authEnv,
            });
          } catch (cloneError) {
            await rm(repository, { recursive: true, force: true });
            throw cloneError;
          }
        }
        onProgress?.("repository.fetch");
        await checked(
          "git",
          [
            "--git-dir",
            repository,
            "fetch",
            "origin",
            `+refs/heads/${project.baseBranch}:refs/remotes/origin/${project.baseBranch}`,
          ],
          { signal, env: authEnv },
        );
        const existing = await run(
          "git",
          ["--git-dir", repository, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
          { signal },
        );
        if (existing.exitCode !== 0 && existing.exitCode !== 1)
          throw new Error(`Cannot inspect branch ${branch}: ${existing.output.trim()}`);
        onProgress?.("workspace.create");
        await checked(
          "git",
          existing.exitCode === 0
            ? ["--git-dir", repository, "worktree", "add", workspace, branch]
            : [
                "--git-dir",
                repository,
                "worktree",
                "add",
                "-b",
                branch,
                workspace,
                `refs/remotes/origin/${project.baseBranch}`,
              ],
          { signal },
        );
      });
      signal?.throwIfAborted();
    } catch (error) {
      await run("git", ["--git-dir", repository, "worktree", "remove", "--force", workspace]).catch(
        () => {},
      );
      await rm(dirname(workspace), { recursive: true, force: true });
      throw error;
    }

    return workspace;
  }

  private async withRepositoryLock<T>(repository: string, action: () => Promise<T>): Promise<T> {
    const previous = this.repositoryLocks.get(repository) ?? Promise.resolve();
    let release!: () => void;
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = previous.then(() => lock);
    this.repositoryLocks.set(repository, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.repositoryLocks.get(repository) === current) this.repositoryLocks.delete(repository);
    }
  }

  async execute(
    workspace: string,
    recipe: Recipe,
    prompt: string,
    onEvent: (event: unknown, nextByte?: number) => void,
    signal: AbortSignal,
    threadId?: string,
    onProgress?: (stage: string) => void,
    startPrompt?: string,
    onRuntime?: (resource: RuntimeResource) => void,
    taskId?: string,
    runId?: string,
    fromByte?: number,
  ): Promise<RunResult> {
    this.validateWorkspace(workspace);
    if (recipe.environment.type === "host-readonly" && recipe.checks.length)
      throw new Error("Host read-only runtime cannot execute project checks");
    const timeout = AbortSignal.timeout(recipe.limits.timeoutMinutes * 60_000);
    const combined = AbortSignal.any([signal, timeout]);
    onProgress?.("environment.start");
    const session = await this.environment.start(
      workspace,
      recipe.environment,
      combined,
      onProgress,
      taskId,
      runId,
    );
    try {
      onProgress?.("environment.ready");
      onRuntime?.(session.resource);
      onProgress?.("agent.start");
      const agent = await this.agent.run(
        session,
        recipe.agent,
        prompt,
        onEvent,
        combined,
        threadId,
        startPrompt,
        runId,
        fromByte,
      );
      onProgress?.("agent.ready");

      const checks: RunResult["checks"] = [];
      if (recipe.checks.length) onProgress?.("checks.start");
      for (const command of recipe.checks) {
        const check = await session.run(["sh", "-lc", command], { signal: combined });
        checks.push({ command, exitCode: check.exitCode, output: check.output });
        if (check.exitCode !== 0)
          throw new Error(`Check failed (${check.exitCode}): ${command}\n${check.output.trim()}`);
      }
      if (recipe.checks.length) onProgress?.("checks.ready");

      return { ...agent, checks };
    } finally {
      session.close?.();
    }
  }

  async stopWorkspace(workspace: string): Promise<void> {
    this.validateWorkspace(workspace);
    await this.environment.stop(workspace);
  }

  async finishRun(workspace: string, runId: string): Promise<void> {
    this.validateWorkspace(workspace);
    await this.environment.finishProjectRun?.(workspace, runId);
  }

  async hasRun(workspace: string, runId: string): Promise<boolean> {
    this.validateWorkspace(workspace);
    return this.environment.hasRun?.(workspace, runId) ?? false;
  }

  async suspendWorkspace(workspace: string): Promise<void> {
    this.validateWorkspace(workspace);
    if (this.environment.suspend) await this.environment.suspend(workspace);
    else await this.environment.stop(workspace);
  }

  async dispose(workspace: string): Promise<void> {
    this.validateWorkspace(workspace);
    await this.environment.stop(workspace);
    const gitFile = join(workspace, ".git");
    try {
      if ((await stat(gitFile)).isFile()) {
        await checked("git", ["-C", workspace, "worktree", "remove", "--force", workspace]);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rm(dirname(workspace), { recursive: true, force: true });
  }

  private validateWorkspace(workspace: string): void {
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
  }
}
