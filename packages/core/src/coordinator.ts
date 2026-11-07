import { EventEmitter } from "node:events";
import { resolveAgentSelection } from "./model-selection.js";
import { agentAction } from "./agent-actions.js";
import { randomUUID } from "node:crypto";
import type { AgentSelection, Project, Task, WorkRequest } from "./types.js";
import { resolveRecipe } from "./config.js";
import type { TaskRunner } from "./runner.js";
import { Store, type Run, type TaskEvent } from "./store.js";
import { RunDetachedError } from "./process.js";

function reportedPullRequest(summary: string): string | null {
  const urls = new Set(
    [...summary.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/g)].map(
      (match) => match[0],
    ),
  );
  return urls.size === 1 ? (urls.values().next().value ?? null) : null;
}

export class Coordinator {
  private readonly attachmentOwner = randomUUID();
  private readonly attachmentLeaseMs = 15_000;
  private readonly projects: Map<string, Project>;
  private readonly controllers = new Map<string, AbortController>();
  private readonly turnStops = new Set<string>();
  private readonly active = new Set<Promise<void>>();
  private readonly events = new EventEmitter();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private stopping = false;
  private lastCleanup = 0;
  private lastReconcile = 0;
  private readonly stoppingRuntimes = new Set<string>();
  private readonly recovering: Run[];
  private recovery: Promise<void> = Promise.resolve();
  private cleanupPromise: Promise<void> | null = null;

  constructor(
    projects: Project[],
    readonly store: Store,
    private readonly runner: TaskRunner,
  ) {
    this.projects = new Map(projects.map((project) => [project.id, project]));
    this.recovering = this.store.runningRuns();
  }

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => void this.tick(), 1000);

    this.recovery = Promise.all(
      this.recovering.map(async (run) => {
        const held = this.store.getRunAttachment(run.id);
        if (held?.owner && held.leaseUntil > Date.now()) return;
        const task = this.store.getTask(run.taskId);
        const runtime = task && this.store.getRuntime(task.id);
        if (task?.workspace && runtime?.resourceId && this.projects.has(task.projectId)) {
          try {
            const resource = await this.runner.inspectWorkspace(task.workspace);
            if (
              resource?.id === runtime.resourceId &&
              (await this.runner.hasRun?.(task.workspace, run.id))
            ) {
              const active = this.execute(run.id);
              this.active.add(active);
              void active
                .catch((error) => console.error("recovered run failed", run.id, error))
                .finally(() => this.active.delete(active));
              return;
            }
          } catch (error) {
            console.error("run recovery inspection failed", run.id, error);
            return;
          }
        }
        this.store.finishRun(
          run.id,
          "failed",
          null,
          "Execution environment lost after restart; outcome uncertain",
        );
        this.store.setAgentSessionStatus(run.taskId, "interrupted");
      }),
    ).then(async () => {
      await this.reconcileRuntimes(false, new Set(this.recovering.map((run) => run.taskId)));
      this.lastReconcile = Date.now();
    });

    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;

    for (const controller of this.controllers.values()) controller.abort(new RunDetachedError());
    await this.recovery;
    await Promise.allSettled([...this.active]);
    if (this.cleanupPromise) await this.cleanupPromise;
  }

  stopTurn(taskId: string): void {
    const controller = this.controllers.get(taskId);
    if (!controller) throw new Error("No active agent turn");
    this.turnStops.add(taskId);
    controller.abort();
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
    agentSelection: AgentSelection | null = null,
    workspaceKey: string | null = null,
    branchName: string | null = null,
    requiredEnvironment: "project-execution" | null = null,
  ): Task {
    return this.submitWork({
      projectId,
      prompt,
      source: { type: sourceType, id: sourceId, deliveryId: idempotencyKey },
      agentSelection,
      workspace: {
        ...(workspaceKey ? { affinityKey: workspaceKey } : {}),
        ...(branchName ? { branchName } : {}),
      },
      ...(requiredEnvironment ? { requiredEnvironment } : {}),
    });
  }

  submitWork(request: WorkRequest): Task {
    const { projectId, prompt } = request;
    if (!this.projects.has(projectId)) throw new Error(`Unknown project: ${projectId}`);
    if (!prompt.trim()) throw new Error("Prompt required");

    const task = this.store.createTask(
      projectId,
      prompt,
      request.source.type,
      request.source.id,
      request.source.deliveryId ?? randomUUID(),
      this.projects.get(projectId)!.baseBranch,
      request.agentSelection ?? null,
      request.workspace?.affinityKey ?? null,
      request.workspace?.branchName ?? null,
      request.requiredEnvironment ?? null,
    );
    void this.tick();

    return task;
  }

  addInstruction(
    taskId: string,
    prompt: string,
    idempotencyKey: string = randomUUID(),
    resumeCancelled = false,
  ): Run {
    if (!prompt.trim()) throw new Error("Prompt required");
    const task = this.store.getTask(taskId);
    if (
      task &&
      !task.workspace &&
      this.store.getWorkspace(task.workspaceId)?.status !== "planned" &&
      ["completed", "failed"].includes(task.status)
    )
      throw new Error("Workspace expired; create a new task");

    const run = this.store.addInstruction(taskId, prompt, idempotencyKey, resumeCancelled);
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
      for (const run of this.store.runningRuns()) {
        if (this.controllers.has(run.taskId)) continue;
        const attachment = this.store.getRunAttachment(run.id);
        if (attachment?.owner && attachment.leaseUntil > Date.now()) continue;
        if (this.recovering.some((entry) => entry.id === run.id)) {
          const task = this.store.getTask(run.taskId);
          const runtime = task && this.store.getRuntime(task.id);
          try {
            const resource = task?.workspace
              ? await this.runner.inspectWorkspace(task.workspace)
              : null;
            if (
              !task?.workspace ||
              !runtime?.resourceId ||
              resource?.id !== runtime.resourceId ||
              !(await this.runner.hasRun?.(task.workspace, run.id))
            ) {
              this.store.finishRun(
                run.id,
                "failed",
                null,
                "Execution environment lost after restart; outcome uncertain",
              );
              this.store.setAgentSessionStatus(run.taskId, "interrupted");
              continue;
            }
          } catch (error) {
            console.error("run reattachment inspection failed", run.id, error);
            continue;
          }
        }
        const active = this.execute(run.id);
        this.active.add(active);
        void active
          .catch((error) => console.error("run reattachment failed", run.id, error))
          .finally(() => this.active.delete(active));
      }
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
    const attachment = this.store.claimRunAttachment(
      runId,
      this.attachmentOwner,
      this.attachmentLeaseMs,
    );
    if (!attachment) return;
    const task = this.store.getTask(run.taskId)!;
    const project = this.projects.get(task.projectId)!;
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    const renewal = setInterval(() => {
      if (!this.store.renewRunAttachment(runId, this.attachmentOwner, this.attachmentLeaseMs))
        controller.abort(new Error("Run attachment lease lost"));
    }, 5_000);
    renewal.unref();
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
      this.store.attachWorkspaceRepository(
        task.workspaceId,
        project.repository,
        "/workspace",
        plannedWorkspace.initialBranch,
        "primary",
      );
      progress("repository.ready");

      let recipe = this.store.getRecipe(task.id);
      if (
        !recipe ||
        recipe.environment.type === "devcontainer-default" ||
        recipe.environment.type === "docker-default"
      ) {
        const firstRecipe = !recipe;
        const resolved = await resolveRecipe(workspace, project, { allowInvalid: true });
        if (!recipe) {
          recipe = resolved.recipe;
          this.store.setRecipe(task.id, recipe);
        } else if (!resolved.usedDefault) {
          await this.runner.stopWorkspace(workspace);
          this.store.setRuntime(task.id, recipe.environment.type, "stopped");
          recipe = resolved.recipe;
          this.store.replaceDefaultRecipe(task.id, recipe);
        }
        if (resolved.invalidReason || (resolved.usedDefault && firstRecipe)) {
          const warning = this.store.addEvent(
            task.id,
            runId,
            "run.warning",
            resolved.invalidReason
              ? `${project.recipePath} non valido: ${resolved.invalidReason}. Uso Docker predefinito; correggi la recipe per usare l'ambiente richiesto.`
              : `${project.recipePath} assente nel repository. Uso configurazione predefinita; aggiungi recipe al repository per personalizzare agente, ambiente e verifiche.`,
          );
          this.events.emit("event", warning);
        }
      }
      progress("recipe.ready");
      if (
        task.requiredEnvironment === "project-execution" &&
        recipe.environment.type === "host-readonly"
      )
        throw new Error("Project execution request requires a container runtime");
      if (
        recipe.environment.type === "host-readonly" &&
        !process.env.OVERLORD_HOST_READONLY_PROJECTS?.split(",")
          .map((id) => id.trim())
          .includes(project.id)
      )
        throw new Error(
          `Host read-only disabled for project ${project.id}; add it to OVERLORD_HOST_READONLY_PROJECTS`,
        );
      if (
        recipe.agent.type === "acp" &&
        !process.env.OVERLORD_ACP_PROJECTS?.split(",")
          .map((id) => id.trim())
          .includes(project.id)
      )
        throw new Error(`ACP disabled for project ${project.id}; add it to OVERLORD_ACP_PROJECTS`);
      if (recipe.agent.type === "acp" && (!recipe.agent.version || !recipe.agent.model))
        throw new Error("ACP rollout requires agent.version and agent.model pins");
      this.store.setAgentSessionProvider(task.id, recipe.agent.type);
      this.store.setAgentSessionStatus(task.id, "running");
      const placement = this.store.addEvent(
        task.id,
        run.id,
        "runtime.placement",
        JSON.stringify({
          provider: recipe.environment.type,
          reason: recipe.version === 2 ? "recipe" : "legacy-or-default-recipe",
        }),
      );
      this.events.emit("event", placement);

      const startPrompt =
        run.prompt === task.prompt
          ? task.prompt
          : `Original task:\n${task.prompt}\n\nCurrent instruction:\n${run.prompt}`;
      const nativeSessionId = this.store.getAgentSessionForTask(task.id)?.nativeId ?? task.threadId;
      const prompt = nativeSessionId ? run.prompt : startPrompt;
      if (["failed", "cleanup_failed"].includes(this.store.getRuntime(task.id)?.status ?? "")) {
        await this.runner.stopWorkspace(workspace);
        this.store.setRuntime(task.id, recipe.environment.type, "stopped");
      }
      const selectedRecipe: typeof recipe = {
        ...recipe,
        agent: resolveAgentSelection(recipe.agent, task.agentSelection),
      };
      const replay =
        attachment.consumedBytes === 0 && this.recovering.some((entry) => entry.id === runId)
          ? this.store
              .getEvents(task.id)
              .filter(
                (event) =>
                  event.runId === runId &&
                  ["agent.event", "agent.selection", "run.warning"].includes(event.type),
              )
          : [];
      let replayIndex = 0;
      const result = await this.runner.execute(
        workspace,
        selectedRecipe,
        prompt,
        (event, nextByte) => {
          const save = () => {
            if (
              event &&
              typeof event === "object" &&
              "type" in event &&
              event.type === "run.attempt.restarted"
            )
              this.store.resetRunCheckpoint(runId, this.attachmentOwner);
            const eventType =
              event && typeof event === "object" && "type" in event
                ? event.type === "agent.selection"
                  ? "agent.selection"
                  : event.type === "environment.warning"
                    ? "run.warning"
                    : "agent.event"
                : "agent.event";
            const eventBody =
              eventType === "run.warning" &&
              event &&
              typeof event === "object" &&
              "message" in event &&
              typeof event.message === "string"
                ? event.message
                : JSON.stringify(event);
            if (replayIndex < replay.length) {
              const previous = replay[replayIndex];
              if (previous.type === eventType && previous.body === eventBody) {
                replayIndex++;
                return;
              }
              replayIndex = replay.length;
            }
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
              event.type === "agent.selection"
            ) {
              const saved = this.store.addEvent(
                task.id,
                runId,
                "agent.selection",
                JSON.stringify(event),
              );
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
            const action = agentAction(event);
            if (action) {
              const recorded = this.store.addEvent(
                task.id,
                runId,
                "agent.action",
                JSON.stringify(action),
              );
              this.events.emit("event", recorded);
            }
          };
          if (nextByte !== undefined)
            this.store.commitRunLine(runId, this.attachmentOwner, nextByte, save);
          else save();
        },
        controller.signal,
        nativeSessionId ?? undefined,
        progress,
        startPrompt,
        (resource) => {
          this.store.setRuntime(task.id, resource.provider, "ready", resource.id);
          const saved = this.store.addEvent(task.id, runId, "runtime.ready", resource.id);
          this.events.emit("event", saved);
        },
        task.id,
        run.id,
        attachment.consumedBytes,
      );

      if (result.threadId) this.store.setThreadId(task.id, result.threadId);
      const priorMessage = attachment.consumedBytes
        ? this.store
            .getEvents(task.id)
            .filter((event) => event.runId === runId && event.type === "agent.event")
            .reverse()
            .map((event) => {
              try {
                const value = JSON.parse(event.body) as {
                  type?: string;
                  item?: { type?: string; text?: string };
                };
                return value.type === "item.completed" && value.item?.type === "agent_message"
                  ? value.item.text
                  : undefined;
              } catch {
                return undefined;
              }
            })
            .find(Boolean)
        : undefined;
      const summary = result.summary || priorMessage || "Agent completed without summary";
      const checks = result.checks
        .map((check) => `${check.command}: ${check.exitCode === 0 ? "passed" : "failed"}`)
        .join("\n");

      if (controller.signal.aborted) throw new Error("Task cancelled");
      const prUrl = reportedPullRequest(summary);
      if (prUrl) {
        const saved = this.store.addEvent(task.id, runId, "artifact.pr", prUrl);
        this.events.emit("event", saved);
      }

      const message = [summary, checks && `Checks:\n${checks}`, prUrl && `PR: ${prUrl}`]
        .filter(Boolean)
        .join("\n\n");

      this.store.finishRun(runId, "completed", message, null);
      this.store.setAgentSessionStatus(task.id, "idle");
      this.emitLatest(task.id);
    } catch (error) {
      if (controller.signal.reason instanceof RunDetachedError) return;
      const runtime = this.store.getRuntime(task.id);
      if (runtime?.status === "starting") {
        const message = error instanceof Error ? error.message : String(error);
        this.store.setRuntime(task.id, runtime.provider, "failed", null, message);
        const saved = this.store.addEvent(task.id, runId, "runtime.failed", message);
        this.events.emit("event", saved);
        const failedWorkspace = this.store.getTask(task.id)?.workspace;
        if (failedWorkspace) {
          try {
            await this.runner.stopWorkspace(failedWorkspace);
            this.store.setRuntime(task.id, runtime.provider, "stopped");
          } catch (cleanupError) {
            this.store.setRuntime(
              task.id,
              runtime.provider,
              "cleanup_failed",
              null,
              cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            );
          }
        }
      }
      const turnStopped = this.turnStops.delete(task.id);
      const cancelled =
        !turnStopped &&
        (controller.signal.aborted || this.store.getTask(task.id)?.status === "cancelled");
      this.store.finishRun(
        runId,
        cancelled ? "cancelled" : "failed",
        null,
        turnStopped ? "Agent turn stopped" : error instanceof Error ? error.message : String(error),
      );
      this.store.setAgentSessionStatus(task.id, cancelled ? "closed" : "interrupted");
      if (cancelled) await this.stopCancelledRuntime(task.id);

      this.emitLatest(task.id);
    } finally {
      clearInterval(renewal);
      this.store.releaseRunAttachment(runId, this.attachmentOwner);
      const finishedWorkspace = this.store.getTask(task.id)?.workspace;
      if (finishedWorkspace && this.store.getRun(runId)?.status !== "running")
        await this.runner
          .finishRun?.(finishedWorkspace, runId)
          .catch((error: unknown) => console.error("run artifact cleanup failed", runId, error));
      this.turnStops.delete(task.id);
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
    if (
      this.store
        .getTasksForWorkspace(task.workspaceId)
        .some((other) => other.id !== taskId && other.status !== "cancelled")
    )
      return;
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
    const idleMs = 15 * 60_000;
    for (const task of this.store.terminalTasksWithWorkspace()) {
      if (this.stoppingRuntimes.has(task.id)) continue;
      const recipe = this.store.getRecipe(task.id);
      const runtime = this.store.getRuntime(task.id);
      const workspace = this.store.getWorkspace(task.workspaceId);
      const idleAgeMs = workspace ? Date.now() - Date.parse(workspace.updatedAt) : 0;
      // Cleanup claims update workspace timestamps; task activity is the stable
      // retention anchor across failed cleanup retries.
      const retentionAgeMs = Date.now() - Date.parse(task.updatedAt);
      const retainMs = (recipe?.limits.retainWorkspaceHours ?? 48) * 3_600_000;
      const provider = runtime?.provider ?? recipe?.environment.type ?? "docker";
      if (
        workspace?.path &&
        workspace.status === "cleaning" &&
        runtime?.status === "cleanup_failed" &&
        retentionAgeMs < retainMs
      ) {
        this.store.releaseWorkspaceCleanup(task.id, workspace.path);
        continue;
      }
      if (
        workspace?.path &&
        runtime &&
        idleAgeMs >= idleMs &&
        retentionAgeMs < retainMs &&
        ["ready", "failed", "unverified"].includes(runtime.status)
      ) {
        try {
          if (runtime.status === "ready" && this.runner.suspendWorkspace) {
            await this.runner.suspendWorkspace(workspace.path);
            this.store.setRuntime(task.id, runtime.provider, "suspended", runtime.resourceId);
            const saved = this.store.addEvent(task.id, null, "runtime.suspended", "Idle workspace");
            this.events.emit("event", saved);
          } else {
            await this.runner.stopWorkspace(workspace.path);
            this.store.setRuntime(task.id, runtime.provider, "stopped");
            const saved = this.store.addEvent(task.id, null, "runtime.stopped", "Idle workspace");
            this.events.emit("event", saved);
          }
        } catch (error) {
          this.store.setRuntime(
            task.id,
            runtime.provider,
            "unverified",
            runtime.resourceId,
            error instanceof Error ? error.message : String(error),
          );
          console.error("idle runtime stop failed", task.id, error);
        }
      }
      if (
        !workspace?.path ||
        (retentionAgeMs < retainMs &&
          !(workspace.status === "cleaning" && runtime?.status === "stopping"))
      )
        continue;
      if (!this.store.claimWorkspaceCleanup(task, provider)) continue;
      try {
        const cleaning = this.store.addEvent(task.id, null, "workspace.cleaning", workspace.path);
        this.events.emit("event", cleaning);
        await this.runner.dispose(workspace.path);
        this.store.finishWorkspaceCleanup(task.id, workspace.path, provider);
        const saved = this.store.addEvent(task.id, null, "runtime.stopped", "");
        this.events.emit("event", saved);
        const archived = this.store.addEvent(task.id, null, "workspace.archived", "");
        this.events.emit("event", archived);
      } catch (error) {
        this.store.setRuntime(
          task.id,
          provider,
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
