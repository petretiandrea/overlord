import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { WorkspaceManager } from "@overlord/core/application";
import {
  EnvironmentError,
  type Work,
  type WorkspaceDefinition,
  type WorkspaceInstance,
} from "@overlord/core/domain";
import { SshTransport } from "./transport.js";
import { remoteWorkspaceScript } from "./workspace-script.js";
export class SshWorkspaces implements WorkspaceManager {
  readonly root: string;
  constructor(
    private readonly transport: SshTransport,
    root: string,
    namespace: string,
  ) {
    if (
      !/^\/[A-Za-z0-9_./-]+$/.test(root) ||
      root === "/" ||
      posix.normalize(root) !== root ||
      !/^[a-zA-Z0-9-]{1,80}$/.test(namespace)
    )
      throw new EnvironmentError(
        "policy_denied",
        "Explicit canonical remote workspace root and namespace required",
      );
    this.root = posix.join(root, namespace);
  }
  materialize(work: Work, definition: WorkspaceDefinition, signal: AbortSignal, taskId?: string) {
    if (taskId)
      throw new EnvironmentError(
        "unsupported_capability",
        "Per-Task workspaces are not supported by this workspace provider",
      );
    return this.invoke<WorkspaceInstance>("materialize", work.id, signal, {
      definition,
      user: work.route.environment.configuration.user ?? "1000:1000",
    });
  }
  restore(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    return this.invoke<WorkspaceInstance>("restore", work.id, signal, {
      definition: work.route.workspace,
      workspace,
    });
  }
  archive(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    return this.invoke<WorkspaceInstance>("archive", work.id, signal, {
      definition: work.route.workspace,
      workspace,
    });
  }
  async finalize(work: Work, signal: AbortSignal) {
    await this.invoke("finalize", work.id, signal, { definition: work.route.workspace });
  }
  async mountPath(workspace: WorkspaceInstance, signal: AbortSignal) {
    return (
      await this.invoke<{ location: string }>("mount", workspace.workId, signal, { workspace })
    ).location;
  }
  private async invoke<T>(
    op: string,
    workId: string,
    signal: AbortSignal,
    fields: Record<string, unknown>,
  ): Promise<T> {
    const key = createHash("sha256").update(workId).digest("hex");
    const result = await this.transport.execute(
      ["node", "-e", remoteWorkspaceScript],
      signal,
      JSON.stringify({
        op,
        root: this.root,
        workId,
        key,
        worker: remoteWorkspaceScript,
        ...fields,
      }),
    );
    if (result.exitCode !== 0)
      throw new EnvironmentError(
        result.exitCode === 73 ? "conflict" : "infrastructure",
        result.exitCode === 73
          ? "Remote workspace operation already in progress"
          : "Remote workspace operation failed; verify Node, flock and ownership",
      );
    try {
      return JSON.parse(result.output.trim()) as T;
    } catch {
      throw new EnvironmentError("infrastructure", "Invalid remote workspace response");
    }
  }
}
