import { mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentRunner } from "./agent.js";
import type { ExecutionEnvironment, RuntimeResource } from "./environment.js";
import { checked } from "./process.js";
import type { Project, Recipe, RunResult } from "./types.js";

export interface TaskRunner {
  prepare(taskId: string, project: Project, signal?: AbortSignal): Promise<string>;
  inspectWorkspace(workspace: string, signal?: AbortSignal): Promise<RuntimeResource | null>;
  execute(
    workspace: string,
    recipe: Recipe,
    prompt: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    threadId?: string,
    onProgress?: (stage: string) => void,
    startPrompt?: string,
    onRuntime?: (resource: RuntimeResource) => void,
  ): Promise<RunResult>;
  stopWorkspace(workspace: string): Promise<void>;
  dispose(workspace: string): Promise<void>;
}

export interface RepositoryCredentials {
  environment(repository: string): Promise<NodeJS.ProcessEnv | undefined>;
  lease(repository: string): Promise<{ token: string; expiresAt: number }>;
}

export class WorkspaceRunner implements TaskRunner {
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

  async prepare(taskId: string, project: Project, signal?: AbortSignal): Promise<string> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(taskId)) throw new Error("Invalid task ID");
    signal?.throwIfAborted();

    const workspace = join(resolve(this.workRoot), taskId, "repo");
    const branch = `overlord/${taskId}`;

    try {
      await stat(join(workspace, ".git"));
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
    try {
      const authEnv = await this.repositoryCredentials?.environment(project.repository);
      await checked(
        "git",
        ["clone", "--branch", project.baseBranch, "--", project.repository, workspace],
        { signal, env: authEnv },
      );
      await checked("git", ["-C", workspace, "checkout", "-b", branch], { signal });
      signal?.throwIfAborted();
    } catch (error) {
      await rm(dirname(workspace), { recursive: true, force: true });
      throw error;
    }

    return workspace;
  }

  async execute(
    workspace: string,
    recipe: Recipe,
    prompt: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    threadId?: string,
    onProgress?: (stage: string) => void,
    startPrompt?: string,
    onRuntime?: (resource: RuntimeResource) => void,
  ): Promise<RunResult> {
    this.validateWorkspace(workspace);
    const timeout = AbortSignal.timeout(recipe.limits.timeoutMinutes * 60_000);
    const combined = AbortSignal.any([signal, timeout]);
    onProgress?.("environment.start");
    const session = await this.environment.start(
      workspace,
      recipe.environment,
      combined,
      onProgress,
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

  async dispose(workspace: string): Promise<void> {
    this.validateWorkspace(workspace);
    await this.environment.stop(workspace);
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
