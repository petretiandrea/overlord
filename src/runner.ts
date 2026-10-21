import { mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ExecutionEnvironment } from "./environment.js";
import { checked } from "./process.js";
import type { Project, Recipe, RunResult } from "./types.js";

export interface TaskRunner {
  prepare(taskId: string, project: Project, signal?: AbortSignal): Promise<string>;
  execute(
    workspace: string,
    recipe: Recipe,
    prompt: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    threadId?: string,
  ): Promise<RunResult>;
  stopWorkspace(workspace: string): Promise<void>;
  dispose(workspace: string): Promise<void>;
}

export class WorkspaceRunner implements TaskRunner {
  constructor(
    private readonly workRoot: string,
    private readonly environment: ExecutionEnvironment,
  ) {}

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
      else if (current !== branch) throw new Error("Existing workspace is on another branch");

      signal?.throwIfAborted();
      return workspace;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    await mkdir(dirname(workspace), { recursive: true });
    try {
      await checked(
        "git",
        ["clone", "--branch", project.baseBranch, "--", project.repository, workspace],
        { signal },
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
  ): Promise<RunResult> {
    this.validateWorkspace(workspace);
    const timeout = AbortSignal.timeout(recipe.limits.timeoutMinutes * 60_000);
    const combined = AbortSignal.any([signal, timeout]);
    const session = await this.environment.start(workspace, recipe.environment, combined);

    const preflight = await session.run([recipe.agent.executable, "--version"], {
      signal: combined,
    });
    if (preflight.exitCode !== 0)
      throw new Error(`Codex preflight failed (${preflight.exitCode}): ${preflight.output.trim()}`);

    const login = await session.run([recipe.agent.executable, "login", "status"], {
      signal: combined,
    });
    if (login.exitCode !== 0 || !/Logged in using ChatGPT/i.test(login.output)) {
      throw new Error(
        "Codex ChatGPT login unavailable in Dev Container. Run `npm run auth -- setup`.",
      );
    }

    // Docker is the sandbox; nested Codex bubblewrap needs unavailable user namespaces.
    const codex = [recipe.agent.executable, "exec", "--json", "--sandbox", "danger-full-access"];
    if (threadId) codex.push("resume", threadId);
    codex.push(prompt);

    let summary = "";
    let resumedThread = threadId;
    const agent = await session.run(codex, {
      signal: combined,
      onLine: (line) => {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        onEvent(event);
        if (event.type === "thread.started" && typeof event.thread_id === "string")
          resumedThread = event.thread_id;
        if (event.type === "turn.completed" && typeof event.summary === "string")
          summary = event.summary;
        if (
          event.type === "item.completed" &&
          typeof event.item === "object" &&
          event.item !== null
        ) {
          const item = event.item as Record<string, unknown>;
          if (item.type === "agent_message" && typeof item.text === "string") summary = item.text;
        }
      },
    });
    if (agent.exitCode !== 0)
      throw new Error(`Codex failed (${agent.exitCode}): ${agent.output.trim()}`);

    const checks: RunResult["checks"] = [];
    for (const command of recipe.checks) {
      const check = await session.run(["sh", "-lc", command], { signal: combined });
      checks.push({ command, exitCode: check.exitCode, output: check.output });
      if (check.exitCode !== 0)
        throw new Error(`Check failed (${check.exitCode}): ${command}\n${check.output.trim()}`);
    }

    return { summary, threadId: resumedThread, checks };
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
