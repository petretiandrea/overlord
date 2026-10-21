import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { Project, Task } from "./types.js";
import { loadRecipe } from "./config.js";
import type { TaskRunner } from "./runner.js";
import { Store, type Run, type TaskEvent } from "./store.js";

export type PublishChanges = (
  workspace: string,
  project: Project,
  taskId: string,
  prompt: string,
  summary: string,
  signal: AbortSignal,
) => Promise<string | null>;

export class Coordinator {
  private readonly projects: Map<string, Project>;
  private readonly controllers = new Map<string, AbortController>();
  private readonly active = new Set<Promise<void>>();
  private readonly events = new EventEmitter();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private stopping = false;
  private lastCleanup = 0;
  private readonly interrupted: Task[];
  private recovery: Promise<void> = Promise.resolve();
  private cleanupPromise: Promise<void> | null = null;

  constructor(
    projects: Project[],
    readonly store: Store,
    private readonly runner: TaskRunner,
    private readonly publishChanges: PublishChanges,
  ) {
    this.projects = new Map(projects.map((project) => [project.id, project]));
    this.interrupted = this.store.failInterruptedRuns();
  }

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => void this.tick(), 1000);

    this.recovery = Promise.all(
      this.interrupted.map(async (task) => {
        if (task.workspace) await this.runner.stopWorkspace(task.workspace);
      }),
    )
      .then(() => undefined)
      .catch((error) => console.error("interrupted container cleanup failed", error));

    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;

    for (const controller of this.controllers.values()) controller.abort();
    await this.recovery;
    await Promise.allSettled([...this.active]);
    if (this.cleanupPromise) await this.cleanupPromise;
  }

  onEvent(listener: (event: TaskEvent) => void): () => void {
    this.events.on("event", listener);
    return () => this.events.off("event", listener);
  }

  submitTask(
    projectId: string,
    prompt: string,
    sourceType = "api",
    sourceId: string | null = null,
    idempotencyKey: string = randomUUID(),
  ): Task {
    if (!this.projects.has(projectId)) throw new Error(`Unknown project: ${projectId}`);
    if (!prompt.trim()) throw new Error("Prompt required");

    const task = this.store.createTask(projectId, prompt, sourceType, sourceId, idempotencyKey);
    void this.tick();

    return task;
  }

  addInstruction(taskId: string, prompt: string, idempotencyKey: string = randomUUID()): Run {
    if (!prompt.trim()) throw new Error("Prompt required");
    const task = this.store.getTask(taskId);
    if (task && !task.workspace && ["completed", "failed"].includes(task.status))
      throw new Error("Workspace expired; create a new task");

    const run = this.store.addInstruction(taskId, prompt, idempotencyKey);
    void this.tick();

    return run;
  }

  cancelTask(taskId: string): void {
    this.store.cancelTask(taskId);
    this.controllers.get(taskId)?.abort();
  }

  listProjects(): Project[] {
    return [...this.projects.values()];
  }

  upsertProject(project: Project): void {
    this.projects.set(project.id, project);
    void this.tick();
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    this.ticking = true;

    try {
      await this.recovery;
      if (Date.now() - this.lastCleanup > 60_000) {
        this.lastCleanup = Date.now();
        this.cleanupPromise = this.cleanup().finally(() => {
          this.cleanupPromise = null;
        });
      }

      const limits = new Map(
        [...this.projects.values()].map((project) => [project.id, project.maxConcurrentRuns]),
      );
      let run;
      while ((run = this.store.claimRun(limits))) {
        const started = this.store.getEvents(run.taskId).at(-1);
        if (started) this.events.emit("event", started);
        const active = this.execute(run.id);
        this.active.add(active);
        void active
          .catch((error) => console.error("run error", error))
          .finally(() => this.active.delete(active));
      }
    } finally {
      this.ticking = false;
    }
  }

  private async execute(runId: string): Promise<void> {
    const run = this.store.getRun(runId)!;
    const task = this.store.getTask(run.taskId)!;
    const project = this.projects.get(task.projectId)!;
    const controller = new AbortController();
    this.controllers.set(task.id, controller);

    try {
      const workspace = await this.runner.prepare(
        task.id,
        project,
        AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]),
      );
      this.store.setWorkspace(task.id, workspace);

      let recipe = this.store.getRecipe(task.id);
      if (!recipe) {
        recipe = await loadRecipe(workspace, project);
        this.store.setRecipe(task.id, recipe);
      }

      const result = await this.runner.execute(
        workspace,
        recipe,
        run.prompt,
        (event) => {
          if (
            event &&
            typeof event === "object" &&
            "type" in event &&
            event.type === "thread.started" &&
            "thread_id" in event &&
            typeof event.thread_id === "string"
          ) {
            this.store.setThreadId(task.id, event.thread_id);
          }
          const saved = this.store.addEvent(task.id, runId, "agent.event", JSON.stringify(event));
          this.events.emit("event", saved);
        },
        controller.signal,
        task.threadId ?? undefined,
      );

      if (result.threadId) this.store.setThreadId(task.id, result.threadId);
      const summary = result.summary || "Codex completed without summary";
      const checks = result.checks
        .map((check) => `${check.command}: ${check.exitCode === 0 ? "passed" : "failed"}`)
        .join("\n");

      if (controller.signal.aborted) throw new Error("Task cancelled");
      const prUrl = project.publishPullRequest
        ? await this.publishChanges(
            workspace,
            project,
            task.id,
            task.prompt,
            summary,
            controller.signal,
          )
        : null;
      if (prUrl) {
        const saved = this.store.addEvent(task.id, runId, "artifact.pr", prUrl);
        this.events.emit("event", saved);
      }

      const message = [summary, checks && `Checks:\n${checks}`, prUrl && `PR: ${prUrl}`]
        .filter(Boolean)
        .join("\n\n");

      this.store.finishRun(runId, "completed", message, null);
      this.emitLatest(task.id);
    } catch (error) {
      const cancelled =
        controller.signal.aborted || this.store.getTask(task.id)?.status === "cancelled";
      this.store.finishRun(
        runId,
        cancelled ? "cancelled" : "failed",
        null,
        error instanceof Error ? error.message : String(error),
      );

      this.emitLatest(task.id);
    } finally {
      this.controllers.delete(task.id);
      void this.tick();
    }
  }

  private emitLatest(taskId: string): void {
    const latest = this.store.getEvents(taskId).at(-1);
    if (latest) this.events.emit("event", latest);
  }

  private async cleanup(): Promise<void> {
    for (const task of this.store.terminalTasksWithWorkspace()) {
      const recipe = this.store.getRecipe(task.id);
      if (
        !recipe ||
        !task.workspace ||
        Date.now() - Date.parse(task.updatedAt) < recipe.limits.retainWorkspaceHours * 3_600_000
      )
        continue;
      if (!this.store.claimWorkspaceCleanup(task)) continue;
      try {
        await this.runner.dispose(task.workspace);
      } catch (error) {
        this.store.setWorkspace(task.id, task.workspace);
        console.error("workspace cleanup failed", task.id, error);
      }
    }
  }
}
