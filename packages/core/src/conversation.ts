import type { ConversationAgent, ConversationPlatform } from "./agent.js";
import type { Store } from "./store.js";
import type { Project } from "./types.js";
import { agentAction } from "./agent-actions.js";

export interface ConversationWorkspaceProvider {
  usesOpenHands?(projectId: string): boolean;
  prepareConversation(workspaceId: string, project: Project | null): Promise<string>;
  dispose(workspace: string): Promise<void>;
}

export class ConversationCoordinator implements ConversationPlatform {
  private readonly sessionTails = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly agent: ConversationAgent,
    private readonly workspaces?: ConversationWorkspaceProvider,
  ) {}

  async cleanupExpired(retainHours = 48): Promise<void> {
    if (!this.workspaces) return;
    for (const workspace of this.store.expiredConversationWorkspaces(retainHours)) {
      if (!this.store.claimConversationCleanup(workspace)) continue;
      try {
        if (workspace.path) await this.workspaces.dispose(workspace.path);
        this.store.finishConversationCleanup(workspace.id);
      } catch (error) {
        this.store.releaseConversationCleanup(workspace);
        console.error("Conversation workspace cleanup failed", workspace.id, error);
      }
    }
  }

  async runTurn(
    sessionKey: string,
    request: Parameters<ConversationPlatform["runTurn"]>[1],
    turnKey?: string,
  ): ReturnType<ConversationPlatform["runTurn"]> {
    const previous = this.sessionTails.get(sessionKey) ?? Promise.resolve();
    const turn = previous.then(async () => {
      const cached = turnKey ? this.store.getConversationTurn(sessionKey, turnKey) : null;
      if (cached) return cached;
      let workspace: string | undefined;
      if (this.workspaces) {
        const project = request.projectId
          ? this.store.listProjects().find((entry) => entry.id === request.projectId)
          : request.repository
            ? this.store.listProjects().find((entry) => entry.repository === request.repository)
            : undefined;
        if (request.repository && !project)
          throw new Error("Conversation repository is not registered");
        const record = this.store.ensureConversationWorkspace(
          sessionKey,
          project?.id ?? null,
          project?.baseBranch ?? null,
        );
        if (
          record.path &&
          "usesOpenHands" in this.workspaces &&
          typeof this.workspaces.usesOpenHands === "function" &&
          this.workspaces.usesOpenHands(project?.id ?? "") !== record.path.startsWith("openhands:")
        )
          throw new Error("Conversation backend cannot change while workspace is retained");
        workspace = await this.workspaces.prepareConversation(record.id, project ?? null);
        this.store.setConversationWorkspacePath(sessionKey, workspace);
      }
      const provider = workspace?.startsWith("openhands:") ? "openhands" : "codex";
      if (workspace) this.store.claimConversationSession(sessionKey, provider);
      try {
        if (workspace) this.store.setConversationRuntime(sessionKey, "starting", null, provider);
        const threadId = this.store.getConversationThread(sessionKey);
        let result;
        try {
          result = await this.agent.runTurn(
            {
              ...request,
              ...(workspace ? { workspace } : {}),
              ...(threadId ? { threadId } : {}),
            },
            (event) => {
              const action = agentAction(event);
              if (action && workspace)
                this.store.addWorkspaceEvent(
                  this.store.getConversationWorkspace(sessionKey)!.id,
                  "agent.action",
                  JSON.stringify(action),
                );
            },
          );
        } catch (error) {
          if (workspace)
            this.store.setConversationRuntime(
              sessionKey,
              "failed",
              error instanceof Error ? error.message : String(error),
              provider,
            );
          throw error;
        }
        if (workspace)
          this.store.setConversationRuntime(
            sessionKey,
            provider === "openhands" ? "ready" : "stopped",
            null,
            provider,
          );
        if (turnKey) this.store.saveConversationTurn(sessionKey, turnKey, result, provider);
        else if (result.threadId)
          this.store.saveConversationThread(sessionKey, result.threadId, provider);
        return result;
      } finally {
        if (workspace) this.store.releaseConversationSession(sessionKey);
      }
    });
    const tail = turn.then(
      () => {},
      () => {},
    );
    this.sessionTails.set(sessionKey, tail);
    try {
      return await turn;
    } finally {
      if (this.sessionTails.get(sessionKey) === tail) this.sessionTails.delete(sessionKey);
    }
  }
}
