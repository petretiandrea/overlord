import type { ConversationAgent, ConversationPlatform } from "./agent.js";
import type { RunAttachment, Store } from "./store.js";
import type { Project } from "./types.js";
import { agentAction } from "./agent-actions.js";
import { createHash, randomUUID } from "node:crypto";

export interface ConversationWorkspaceProvider {
  prepareConversation(
    workspaceId: string,
    project: Project | null,
    branch?: string,
  ): Promise<string>;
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
    onEvent?: (event: unknown) => void,
  ): ReturnType<ConversationPlatform["runTurn"]> {
    const previous = this.sessionTails.get(sessionKey) ?? Promise.resolve();
    const turn = previous.then(async () => {
      const runId = turnKey
        ? createHash("sha256").update(`${sessionKey}\0${turnKey}`).digest("hex")
        : undefined;
      const cached = turnKey ? this.store.getConversationTurn(sessionKey, turnKey) : null;
      if (cached) {
        if (runId)
          await this.agent.finishRun?.(
            runId,
            this.store.getConversationWorkspace(sessionKey)?.path ?? undefined,
          );
        return cached;
      }
      const owner = randomUUID();
      let attachment: RunAttachment | null = null;
      if (turnKey) {
        while (
          !(attachment = this.store.claimConversationRunAttachment(
            sessionKey,
            turnKey,
            owner,
            15_000,
          ))
        ) {
          const completed = this.store.getConversationTurn(sessionKey, turnKey);
          if (completed) return completed;
          await new Promise<void>((resolve) => setTimeout(resolve, 250));
        }
      }
      const renewal = turnKey
        ? setInterval(
            () => this.store.renewConversationRunAttachment(sessionKey, turnKey, owner, 15_000),
            5_000,
          )
        : null;
      renewal?.unref();
      try {
        const completed = turnKey ? this.store.getConversationTurn(sessionKey, turnKey) : null;
        if (completed) {
          if (runId)
            await this.agent.finishRun?.(
              runId,
              this.store.getConversationWorkspace(sessionKey)?.path ?? undefined,
            );
          return completed;
        }
        const replay = turnKey ? this.store.getConversationRunEvents(sessionKey, turnKey) : [];
        let eventIndex = attachment?.consumedBytes ? replay.length : 0;
        let workspace: string | undefined;
        if (this.workspaces) {
          const project = request.projectId
            ? this.store.listProjects().find((entry) => entry.id === request.projectId)
            : request.repository
              ? this.store.listProjects().find((entry) => entry.repository === request.repository)
              : undefined;
          const record = this.store.ensureConversationWorkspace(
            sessionKey,
            project?.id ?? null,
            project?.baseBranch ?? null,
            request.branchName,
          );
          workspace = await this.workspaces.prepareConversation(
            record.id,
            project ?? null,
            record.initialBranch,
          );
          this.store.setConversationWorkspacePath(sessionKey, workspace);
          if (project)
            this.store.attachWorkspaceRepository(
              record.id,
              project.repository,
              "/workspace",
              record.initialBranch,
              "primary",
            );
        }
        if (workspace) this.store.claimConversationSession(sessionKey);
        try {
          if (workspace) this.store.setConversationRuntime(sessionKey, "starting");
          const threadId = this.store.getConversationThread(sessionKey);
          let result;
          try {
            result = await this.agent.runTurn(
              {
                ...request,
                ...(workspace ? { workspace } : {}),
                ...(threadId ? { threadId } : {}),
                ...(runId ? { runId } : {}),
                ...(attachment?.consumedBytes ? { fromByte: attachment.consumedBytes } : {}),
              },
              (event, nextByte) => {
                const save = () => {
                  if (
                    event &&
                    typeof event === "object" &&
                    "type" in event &&
                    event.type === "run.attempt.restarted" &&
                    turnKey
                  )
                    this.store.resetConversationRunCheckpoint(sessionKey, turnKey, owner);
                  if (turnKey) {
                    const body = JSON.stringify(event);
                    if (eventIndex < replay.length && replay[eventIndex] === body) {
                      eventIndex++;
                      return;
                    }
                    this.store.replaceConversationRunEventsFrom(
                      sessionKey,
                      turnKey,
                      eventIndex,
                      body,
                    );
                    replay.length = 0;
                    eventIndex++;
                  }
                  onEvent?.(event);
                  const action = agentAction(event);
                  if (action && workspace)
                    this.store.addWorkspaceEvent(
                      this.store.getConversationWorkspace(sessionKey)!.id,
                      "agent.action",
                      JSON.stringify(action),
                    );
                };
                if (turnKey && nextByte !== undefined)
                  this.store.commitConversationRunLine(sessionKey, turnKey, owner, nextByte, save);
                else save();
              },
            );
          } catch (error) {
            if (runId) await this.agent.finishRun?.(runId, workspace);
            if (workspace)
              this.store.setConversationRuntime(
                sessionKey,
                "failed",
                error instanceof Error ? error.message : String(error),
              );
            throw error;
          }
          if (workspace) this.store.setConversationRuntime(sessionKey, "ready");
          if (turnKey) this.store.saveConversationTurn(sessionKey, turnKey, result);
          else if (result.threadId) this.store.saveConversationThread(sessionKey, result.threadId);
          if (runId) await this.agent.finishRun?.(runId, workspace);
          return result;
        } finally {
          if (workspace) this.store.releaseConversationSession(sessionKey);
        }
      } finally {
        if (renewal) clearInterval(renewal);
        if (turnKey) this.store.releaseConversationRunAttachment(sessionKey, turnKey, owner);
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
