import type {
  ConversationAgent,
  ConversationTurnRequest,
  ConversationTurnResult,
} from "./agent.js";
import type { RuntimeResource } from "./environment.js";
import type { TaskRunner } from "./runner.js";
import type { Project, Recipe, RunResult } from "./types.js";

interface OpenHandsProject {
  sourcePath: string;
  agentProfileId: string;
}

interface ConversationInfo {
  id: string;
  execution_status: string;
  workspace: { working_dir: string };
  runtime_info?: { runtime_status: string; runtime_error?: { message: string } | null };
}

interface EventPage {
  items: Record<string, unknown>[];
  next_page_id?: string;
}

/** OpenHands Agent Server 1.57.0 adapter. Server owns worktrees and containers. */
export class OpenHandsRunner implements TaskRunner, ConversationAgent {
  constructor(
    private readonly host: string,
    private readonly apiKey: string,
    private readonly projects: Record<string, OpenHandsProject>,
  ) {
    if (!/^https?:\/\//.test(host)) throw new Error("OpenHands URL must be HTTP(S)");
    if (!apiKey) throw new Error("OpenHands session API key required");
    for (const [projectId, config] of Object.entries(projects)) {
      if (
        !config ||
        typeof config.sourcePath !== "string" ||
        !config.sourcePath.startsWith("/") ||
        typeof config.agentProfileId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(config.agentProfileId)
      )
        throw new Error(`Invalid OpenHands configuration for project ${projectId}`);
    }
  }

  handles(projectId: string): boolean {
    return Object.hasOwn(this.projects, projectId);
  }

  isOpenHandsWorkspace(workspace: string): boolean {
    return workspace.startsWith("openhands:");
  }

  private id(workspace: string): string {
    if (!/^openhands:[0-9a-f-]{36}$/.test(workspace))
      throw new Error("Invalid OpenHands workspace");
    return workspace.slice("openhands:".length);
  }

  private async request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetch(new URL(path, this.host), {
      method,
      headers: {
        "X-Session-API-Key": this.apiKey,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    if (!response.ok) throw new Error(`OpenHands ${method} ${path}: HTTP ${response.status}`);
    if (response.status === 204) return undefined as T;
    const responseBody = await response.text();
    return (responseBody ? JSON.parse(responseBody) : undefined) as T;
  }

  private async rejectRecipe(path: string, recipePath: string): Promise<void> {
    const file = new URL("/api/files/download", this.host);
    file.searchParams.set("path", `${path.replace(/\/$/, "")}/${recipePath}`);
    const response = await fetch(file, { headers: { "X-Session-API-Key": this.apiKey } });
    if (response.status === 404) return;
    if (!response.ok) throw new Error(`OpenHands recipe probe: HTTP ${response.status}`);
    await response.body?.cancel();
    throw new Error(
      "OpenHands backend does not support project recipe; remove recipe or use main backend",
    );
  }

  async prepare(
    workspaceId: string,
    project: Project,
    signal?: AbortSignal,
    branch?: string,
  ): Promise<string> {
    if (branch && branch !== `overlord/${workspaceId}`)
      throw new Error("OpenHands backend requires default workspace branch");
    const config = this.projects[project.id];
    if (!config) throw new Error(`OpenHands project ${project.id} not configured`);
    if (!config.sourcePath.startsWith("/"))
      throw new Error("OpenHands sourcePath must be absolute server path");
    await this.rejectRecipe(config.sourcePath, project.recipePath);
    const path = `openhands:${workspaceId}`;
    const endpoint = `/api/conversations/${workspaceId}`;
    let info: ConversationInfo;
    try {
      info = await this.request<ConversationInfo>(endpoint, "GET", undefined, signal);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.endsWith("HTTP 404")) throw error;
      info = await this.request<ConversationInfo>(
        "/api/conversations",
        "POST",
        {
          conversation_id: workspaceId,
          agent_profile_id: config.agentProfileId,
          conversation_runtime: "docker",
          workspace: { working_dir: config.sourcePath },
          worktree: true,
          worktree_options: { base: "ref", ref: project.baseBranch, branch_prefix: "overlord/" },
        },
        signal,
      );
    }
    if (info.id !== workspaceId) throw new Error("OpenHands conversation ID mismatch");
    if (!info.workspace?.working_dir) throw new Error("OpenHands workspace missing");
    return path;
  }

  async prepareConversation(workspaceId: string, project: Project | null): Promise<string> {
    if (!project) throw new Error("OpenHands conversation requires registered project");
    return this.prepare(workspaceId, project);
  }

  async recipeForWorkspace(workspace: string, project: Project): Promise<Recipe> {
    const info = await this.request<ConversationInfo>(`/api/conversations/${this.id(workspace)}`);
    await this.rejectRecipe(info.workspace.working_dir, project.recipePath);
    return {
      version: 1,
      environment: { type: "docker-default" },
      agent: { type: "codex", executable: "codex" },
      checks: [],
      limits: { timeoutMinutes: 90, retainWorkspaceHours: 48 },
    };
  }

  async inspectWorkspace(workspace: string, signal?: AbortSignal): Promise<RuntimeResource | null> {
    try {
      const info = await this.request<ConversationInfo>(
        `/api/conversations/${this.id(workspace)}`,
        "GET",
        undefined,
        signal,
      );
      return info.runtime_info?.runtime_status === "missing"
        ? null
        : { provider: "openhands", id: info.id };
    } catch (error) {
      if (error instanceof Error && error.message.endsWith("HTTP 404")) return null;
      throw error;
    }
  }

  async runtimeStatus(workspace: string): Promise<{
    runtime_status: string;
    can_resume: boolean;
    runtime_error?: { code: string; message: string } | null;
  }> {
    return this.request(`/api/conversations/${this.id(workspace)}/runtime`);
  }

  async ensureRuntime(workspace: string): Promise<{
    runtime_status: string;
    can_resume: boolean;
    runtime_error?: { code: string; message: string } | null;
  }> {
    const current = await this.runtimeStatus(workspace);
    if (current.runtime_status === "available") return current;
    if (!current.can_resume && current.runtime_status !== "missing") return current;
    const reprovisioned = await this.request<typeof current>(
      `/api/conversations/${this.id(workspace)}/runtime/reprovision`,
      "POST",
      {},
    );
    return reprovisioned;
  }

  async execute(
    workspace: string,
    recipe: Recipe,
    prompt: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    threadId?: string,
    onProgress?: (stage: string) => void,
    _startPrompt?: string,
    onRuntime?: (resource: RuntimeResource) => void,
  ): Promise<RunResult> {
    if (recipe.environment.type !== "docker-default" || recipe.checks.length)
      throw new Error("OpenHands backend supports only default Docker recipe without checks");
    const combined = AbortSignal.any([
      signal,
      AbortSignal.timeout(recipe.limits.timeoutMinutes * 60_000),
    ]);
    const id = this.id(workspace);
    if (threadId && threadId !== id) throw new Error("OpenHands conversation mapping changed");
    onProgress?.("environment.start");
    let runtime = await this.runtimeStatus(workspace);
    if (runtime.runtime_status !== "available" && runtime.can_resume)
      runtime = await this.ensureRuntime(workspace);
    if (runtime.runtime_status !== "available")
      throw new Error(
        `OpenHands runtime unavailable: ${runtime.runtime_error?.message ?? runtime.runtime_status}`,
      );
    onRuntime?.({ provider: "openhands", id });
    onEvent({ type: "thread.started", thread_id: id });
    const abort = () => {
      void this.request(`/api/conversations/${id}/interrupt`, "POST", {}).catch(() => {});
    };
    combined.addEventListener("abort", abort, { once: true });
    if (combined.aborted) abort();
    try {
      const initial = await this.events(id);
      const seen = new Set(initial.map((event) => String(event.id)));
      await this.request(
        `/api/conversations/${id}/events`,
        "POST",
        {
          role: "user",
          content: [{ type: "text", text: prompt }],
          run: true,
        },
        combined,
      );
      onProgress?.("agent.start");
      let summary = "";
      while (true) {
        combined.throwIfAborted();
        for (const event of await this.events(id)) {
          const eventId = String(event.id);
          if (seen.has(eventId)) continue;
          seen.add(eventId);
          onEvent(this.syntheticEvent(event));
          if (event.kind === "MessageEvent" && event.source === "agent") {
            const message = event.llm_message;
            const content =
              message && typeof message === "object" && "content" in message
                ? message.content
                : undefined;
            if (Array.isArray(content))
              summary = content
                .map((part) =>
                  typeof part === "object" && part && "text" in part ? String(part.text) : "",
                )
                .join("\n");
          }
        }
        const state = await this.request<ConversationInfo>(`/api/conversations/${id}`);
        if (["idle", "finished"].includes(state.execution_status) && summary) break;
        if (
          ["error", "stuck", "paused", "waiting_for_confirmation"].includes(state.execution_status)
        )
          throw new Error(`OpenHands conversation ${state.execution_status}`);
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
      }
      return { summary, threadId: id, checks: [] };
    } finally {
      combined.removeEventListener("abort", abort);
    }
  }

  private async events(id: string): Promise<Record<string, unknown>[]> {
    const all: Record<string, unknown>[] = [];
    let pageId: string | undefined;
    do {
      const url = new URL(`/api/conversations/${id}/events/search`, this.host);
      url.searchParams.set("limit", "100");
      url.searchParams.set("sort_order", "TIMESTAMP");
      if (pageId) url.searchParams.set("page_id", pageId);
      const page = await this.request<EventPage>(url.pathname + url.search);
      all.push(...page.items);
      pageId = page.next_page_id;
    } while (pageId);
    return all;
  }

  private syntheticEvent(event: Record<string, unknown>): Record<string, unknown> {
    if (event.kind === "ActionEvent") return { type: "openhands.action", id: event.id };
    return { type: "openhands.event", kind: event.kind, id: event.id };
  }

  async runTurn(
    request: ConversationTurnRequest,
    onEvent: (event: unknown) => void = () => {},
  ): Promise<ConversationTurnResult> {
    if (!request.workspace) throw new Error("OpenHands workspace required");
    const conversationPrompt = `You are Overlord's conversational agent. Inspect repository when useful. Do not edit files, execute project code or tests, or publish changes. Reply in user's language as JSON with fields reply (string) and environmentRequest (null or {kind:"project-execution",title:string,description:string}). Request project execution only when needed.\n\nUser request:\n${request.prompt}`;
    const result = await this.execute(
      request.workspace,
      {
        version: 1,
        environment: { type: "docker-default" },
        agent: { type: "codex", executable: "codex" },
        checks: [],
        limits: { timeoutMinutes: 90, retainWorkspaceHours: 48 },
      },
      conversationPrompt,
      onEvent,
      new AbortController().signal,
      request.threadId,
    );
    let answer: { reply?: unknown; environmentRequest?: unknown };
    try {
      answer = JSON.parse(result.summary) as typeof answer;
    } catch {
      throw new Error("OpenHands conversation returned non-JSON reply");
    }
    if (typeof answer.reply !== "string" || !answer.reply.trim())
      throw new Error("OpenHands conversation returned no reply");
    const environmentRequest = answer.environmentRequest;
    if (environmentRequest !== null && environmentRequest !== undefined) {
      if (
        typeof environmentRequest !== "object" ||
        !environmentRequest ||
        !("kind" in environmentRequest) ||
        environmentRequest.kind !== "project-execution" ||
        !("title" in environmentRequest) ||
        typeof environmentRequest.title !== "string" ||
        !environmentRequest.title.trim() ||
        !("description" in environmentRequest) ||
        typeof environmentRequest.description !== "string" ||
        !environmentRequest.description.trim()
      )
        throw new Error("OpenHands conversation returned invalid environment request");
      return {
        reply: answer.reply.trim(),
        threadId: result.threadId,
        environmentRequest: {
          kind: "project-execution",
          title: environmentRequest.title,
          description: environmentRequest.description,
        },
      };
    }
    return { reply: answer.reply.trim(), threadId: result.threadId };
  }

  async stopWorkspace(workspace: string): Promise<void> {
    await this.request(`/api/conversations/${this.id(workspace)}/interrupt`, "POST", {});
  }

  async dispose(workspace: string): Promise<void> {
    await this.request(`/api/conversations/${this.id(workspace)}`, "DELETE");
  }
}

export class RoutedTaskRunner implements TaskRunner {
  constructor(
    private readonly main: TaskRunner,
    readonly openhands: OpenHandsRunner,
  ) {}
  private route(workspace: string): TaskRunner {
    return this.openhands.isOpenHandsWorkspace(workspace) ? this.openhands : this.main;
  }
  usesOpenHands(projectId: string): boolean {
    return this.openhands.handles(projectId);
  }
  prepare(
    id: string,
    project: Project,
    signal?: AbortSignal,
    branch?: string,
    onProgress?: (stage: string) => void,
  ) {
    return this.openhands.handles(project.id)
      ? this.openhands.prepare(id, project, signal, branch)
      : this.main.prepare(id, project, signal, branch, onProgress);
  }
  inspectWorkspace(workspace: string, signal?: AbortSignal) {
    return this.route(workspace).inspectWorkspace(workspace, signal);
  }
  execute(...args: Parameters<TaskRunner["execute"]>) {
    return this.route(args[0]).execute(...args);
  }
  stopWorkspace(workspace: string) {
    return this.route(workspace).stopWorkspace(workspace);
  }
  dispose(workspace: string) {
    return this.route(workspace).dispose(workspace);
  }
  suspendWorkspace(workspace: string) {
    return this.route(workspace).suspendWorkspace?.(workspace) ?? Promise.resolve();
  }
  prepareConversation(id: string, project: Project | null) {
    return project && this.openhands.handles(project.id)
      ? this.openhands.prepareConversation(id, project)
      : (
          this.main as TaskRunner & {
            prepareConversation(id: string, project: Project | null): Promise<string>;
          }
        ).prepareConversation(id, project);
  }
  recipeForWorkspace(workspace: string, project: Project) {
    return this.openhands.recipeForWorkspace(workspace, project);
  }
}
