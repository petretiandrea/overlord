import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { Project, Task } from "./types.js";
import { resolveRecipe } from "./config.js";
import type { TaskRunner } from "./runner.js";
import { Store, type Run, type TaskEvent } from "./store.js";

function reportedPullRequest(summary: string): string | null {
  const urls = new Set(
    [...summary.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/g)].map(
      (match) => match[0],
    ),
  );
  if (urls.size > 1) throw new Error("Agent reported multiple pull request URLs");
  return urls.values().next().value ?? null;
}

export class Coordinator {
  private readonly projects: Map<string, Project>;
  private readonly controllers = new Map<string, AbortController>();
  private readonly active = new Set<Promise<void>>();
  private readonly events = new EventEmitter();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private stopping = false;
  private lastCleanup = 0;
  private lastReconcile = 0;
  private readonly stoppingRuntimes = new Set<string>();
  private readonly interrupted: Task[];
  private recovery: Promise<void> = Promise.resolve();
  private cleanupPromise: Promise<void> | null = null;

  constructor(
    projects: Project[],
    readonly store: Store,
    private readonly runner: TaskRunner,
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
        if (task.workspace) {
          try {
            await this.runner.stopWorkspace(task.workspace);
            const runtime = this.store.getRuntime(task.id);
            if (runtime) this.store.setRuntime(task.id, runtime.provider, "stopped");
          } catch (error) {
            const runtime = this.store.getRuntime(task.id);
            if (runtime)
              this.store.setRuntime(
                task.id,
                runtime.provider,
                "cleanup_failed",
                runtime.resourceId,
                error instanceof Error ? error.message : String(error),
              );
            console.error("interrupted container cleanup failed", task.id, error);
          }
        }
      }),
    ).then(async () => {
      await this.reconcileRuntimes(false, new Set(this.interrupted.map((task) => task.id)));
      this.lastReconcile = Date.now();
    });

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

    const task = this.store.createTask(
      projectId,
      prompt,
      sourceType,
      sourceId,
      idempotencyKey,
      this.projects.get(projectId)!.baseBranch,
    );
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
    const previous = this.store.getTask(taskId);
    this.store.cancelTask(taskId);
    const controller = this.controllers.get(taskId);
    controller?.abort();
    if (
      !controller &&
      previous &&
      !["completed", "failed", "cancelled"].includes(previous.status)
    ) {
      const stopping = this.stopCancelledRuntime(taskId);
      this.active.add(stopping);
      void stopping
        .catch((error) => console.error("cancelled runtime stop error", taskId, error))
        .finally(() => this.active.delete(stopping));
    }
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
      if (Date.now() - this.lastReconcile > 60_000) {
        this.lastReconcile = Date.now();
        await this.reconcileRuntimes(true);
      }
      if (Date.now() - this.lastCleanup > 60_000) {
        this.lastCleanup = Date.now();
        this.cleanupPromise = this.cleanup().finally(() => {
          this.cleanupPromise = null;
        });
        await this.cleanupPromise;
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
    const progress = (stage: string) => {
      if (stage === "environment.start")
        this.store.setRuntime(task.id, this.store.getRecipe(task.id)!.environment.type, "starting");
      const saved = this.store.addEvent(task.id, runId, "run.progress", stage);
      this.events.emit("event", saved);
    };

    try {
      progress("repository.prepare");
      const plannedWorkspace = this.store.getWorkspace(task.workspaceId)!;
      const startRef = plannedWorkspace.startRef ?? project.baseBranch;
      const workspace = await this.runner.prepare(
        plannedWorkspace.id,
        { ...project, baseBranch: startRef },
        AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]),
        plannedWorkspace.initialBranch,
        progress,
      );
      this.store.setWorkspace(task.id, workspace);
      progress("repository.ready");

      let recipe = this.store.getRecipe(task.id);
      let invalidRecipe: string | undefined;
      if (!recipe || recipe.environment.type === "devcontainer-default") {
        const firstRecipe = !recipe;
        const resolved = await resolveRecipe(workspace, project, { allowInvalid: true });
        invalidRecipe = resolved.invalidReason;
        if (!recipe) {
          recipe = resolved.recipe;
          this.store.setRecipe(task.id, recipe);
        }
        if (resolved.invalidReason || (resolved.usedDefault && firstRecipe)) {
          const warning = this.store.addEvent(
            task.id,
            runId,
            "run.warning",
            resolved.invalidReason
              ? `${project.recipePath} non valido: ${resolved.invalidReason}. Uso Dev Container predefinito per consentire correzione; pubblicazione richiede recipe valida.`
              : `${project.recipePath} assente nel repository. Uso Dev Container e Codex predefiniti; aggiungi recipe al repository per personalizzare ambiente e verifiche.`,
          );
          this.events.emit("event", warning);
        }
      }
      progress("recipe.ready");

      const startPrompt =
        run.prompt === task.prompt
          ? task.prompt
          : `Original task:\n${task.prompt}\n\nCurrent instruction:\n${run.prompt}`;
      const publishingInstruction = project.publishPullRequest
        ? `\n\nGitHub App credentials are available in this Dev Container for this repository. You own publication with git and gh. If task names a Linked PR, use that PR and its head branch (gh pr checkout); do not create another PR. Otherwise commit changes, push branch ${plannedWorkspace.initialBranch}, and create a draft PR. For PR title/body follow-ups, use gh pr edit. Never push ${startRef}. Use a concise title based on the issue. Verify the final PR with gh pr view and include its URL in your final response.`
        : "";
      const repairInstruction = invalidRecipe
        ? `\n\nRepair ${project.recipePath} before completing the task. Current error: ${invalidRecipe}\nOverlord recipe v1 format:\nversion: 1\nenvironment:\n  type: devcontainer\n  config: .devcontainer/devcontainer.json\nagent:\n  type: codex\n  executable: codex\nchecks: []\nlimits:\n  timeoutMinutes: 90\n  retainWorkspaceHours: 48\nUse a Dev Container config path that exists in this repository.`
        : "";
      const prompt =
        (task.threadId ? run.prompt : startPrompt) + repairInstruction + publishingInstruction;
      if (["failed", "cleanup_failed"].includes(this.store.getRuntime(task.id)?.status ?? "")) {
        await this.runner.stopWorkspace(workspace);
        this.store.setRuntime(task.id, recipe.environment.type, "stopped");
      }
      const result = await this.runner.execute(
        workspace,
        recipe,
        prompt,
        (event) => {
          if (
            event &&
            typeof event === "object" &&
            "type" in event &&
            event.type === "environment.warning" &&
            "message" in event &&
            typeof event.message === "string"
          ) {
            const saved = this.store.addEvent(task.id, runId, "run.warning", event.message);
            this.events.emit("event", saved);
            return;
          }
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
        progress,
        startPrompt + repairInstruction + publishingInstruction,
        (resource) => {
          this.store.setRuntime(task.id, resource.provider, "ready", resource.id);
          const saved = this.store.addEvent(task.id, runId, "runtime.ready", resource.id);
          this.events.emit("event", saved);
        },
      );

      if (result.threadId) this.store.setThreadId(task.id, result.threadId);
      const summary = result.summary || "Codex completed without summary";
      const checks = result.checks
        .map((check) => `${check.command}: ${check.exitCode === 0 ? "passed" : "failed"}`)
        .join("\n");

      if (controller.signal.aborted) throw new Error("Task cancelled");
      if (project.publishPullRequest) await resolveRecipe(workspace, project);
      const prUrl = project.publishPullRequest ? reportedPullRequest(summary) : null;
      if (project.publishPullRequest && !prUrl)
        throw new Error("Agent did not report a pull request URL for this task");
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
      const runtime = this.store.getRuntime(task.id);
      if (runtime?.status === "starting") {
        const message = error instanceof Error ? error.message : String(error);
        this.store.setRuntime(task.id, runtime.provider, "failed", null, message);
        const saved = this.store.addEvent(task.id, runId, "runtime.failed", message);
        this.events.emit("event", saved);
      }
      const cancelled =
        controller.signal.aborted || this.store.getTask(task.id)?.status === "cancelled";
      this.store.finishRun(
        runId,
        cancelled ? "cancelled" : "failed",
        null,
        error instanceof Error ? error.message : String(error),
      );
      if (cancelled) await this.stopCancelledRuntime(task.id);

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

  private async stopCancelledRuntime(taskId: string): Promise<void> {
    if (this.stoppingRuntimes.has(taskId)) return;
    const task = this.store.getTask(taskId);
    if (!task?.workspace || task.status !== "cancelled") return;
    const runtime = this.store.getRuntime(taskId);
    const provider = runtime?.provider ?? this.store.getRecipe(taskId)?.environment.type;
    this.stoppingRuntimes.add(taskId);
    try {
      if (provider)
        this.store.setRuntime(taskId, provider, "stop_requested", runtime?.resourceId ?? null);
      try {
        await this.runner.stopWorkspace(task.workspace);
        if (provider) {
          this.store.setRuntime(taskId, provider, "stopped");
          const saved = this.store.addEvent(taskId, null, "runtime.stopped", "Task cancelled");
          this.events.emit("event", saved);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (provider) {
          this.store.setRuntime(
            taskId,
            provider,
            "unverified",
            runtime?.resourceId ?? null,
            message,
          );
          const saved = this.store.addEvent(taskId, null, "runtime.stop_failed", message);
          this.events.emit("event", saved);
        }
        console.error("cancelled runtime stop failed", taskId, error);
      }
    } finally {
      this.stoppingRuntimes.delete(taskId);
    }
  }

  private async reconcileRuntimes(
    terminalOnly: boolean,
    skipped = new Set<string>(),
  ): Promise<void> {
    for (const { workspace, taskStatus, runtime } of this.store.runtimesToReconcile(terminalOnly)) {
      if (skipped.has(runtime.taskId)) continue;
      if (taskStatus === "cancelled") {
        await this.stopCancelledRuntime(runtime.taskId);
        continue;
      }
      if (runtime.status === "stopping" || runtime.status === "stop_requested") continue;
      try {
        const actual = await this.runner.inspectWorkspace(workspace, AbortSignal.timeout(10_000));
        if (this.store.getTask(runtime.taskId)?.status === "cancelled") continue;
        if (this.store.getRuntime(runtime.taskId)?.status !== runtime.status) continue;
        if (actual) {
          if (runtime.status !== "ready" || runtime.resourceId !== actual.id) {
            this.store.setRuntime(runtime.taskId, actual.provider, "ready", actual.id);
            const saved = this.store.addEvent(runtime.taskId, null, "runtime.ready", actual.id);
            this.events.emit("event", saved);
          }
        } else {
          this.store.setRuntime(runtime.taskId, runtime.provider, "stopped");
          const saved = this.store.addEvent(
            runtime.taskId,
            null,
            "runtime.stopped",
            "Runtime unavailable during reconciliation",
          );
          this.events.emit("event", saved);
        }
      } catch (error) {
        if (this.store.getTask(runtime.taskId)?.status === "cancelled") continue;
        if (this.store.getRuntime(runtime.taskId)?.status !== runtime.status) continue;
        const message = error instanceof Error ? error.message : String(error);
        this.store.setRuntime(
          runtime.taskId,
          runtime.provider,
          "unverified",
          runtime.resourceId,
          message,
        );
        const saved = this.store.addEvent(runtime.taskId, null, "runtime.unverified", message);
        this.events.emit("event", saved);
      }
    }
  }

  private async cleanup(): Promise<void> {
    for (const task of this.store.terminalTasksWithWorkspace()) {
      if (this.stoppingRuntimes.has(task.id)) continue;
      const recipe = this.store.getRecipe(task.id);
      const runtime = this.store.getRuntime(task.id);
      const workspace = this.store.getWorkspace(task.workspaceId);
      if (
        !recipe ||
        !workspace?.path ||
        (runtime?.status !== "stopping" &&
          runtime?.status !== "cleanup_failed" &&
          Date.now() - Date.parse(workspace.updatedAt) <
            recipe.limits.retainWorkspaceHours * 3_600_000)
      )
        continue;
      if (!this.store.claimWorkspaceCleanup(task, recipe.environment.type)) continue;
      try {
        const cleaning = this.store.addEvent(task.id, null, "workspace.cleaning", workspace.path);
        this.events.emit("event", cleaning);
        await this.runner.dispose(workspace.path);
        this.store.finishWorkspaceCleanup(task.id, workspace.path, recipe.environment.type);
        const saved = this.store.addEvent(task.id, null, "runtime.stopped", "");
        this.events.emit("event", saved);
        const archived = this.store.addEvent(task.id, null, "workspace.archived", "");
        this.events.emit("event", archived);
      } catch (error) {
        this.store.setRuntime(
          task.id,
          recipe.environment.type,
          "cleanup_failed",
          runtime?.resourceId ?? null,
          error instanceof Error ? error.message : String(error),
        );
        const saved = this.store.addEvent(
          task.id,
          null,
          "runtime.cleanup_failed",
          error instanceof Error ? error.message : String(error),
        );
        this.events.emit("event", saved);
        console.error("workspace cleanup failed", task.id, error);
      }
    }
  }
}
