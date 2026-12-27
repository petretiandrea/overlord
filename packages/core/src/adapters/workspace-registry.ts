import type { WorkspaceManager } from "../application/execution-ports.js";
import type { Work, WorkspaceDefinition } from "../domain/orchestration.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import { EnvironmentError } from "../domain/environment-policy.js";

export class WorkspaceRegistry implements WorkspaceManager {
  constructor(
    private readonly providers: ReadonlyMap<string, WorkspaceManager>,
    private readonly defaultProvider = "directory",
  ) {}
  private get(work: Work): WorkspaceManager {
    const provider = this.providers.get(work.route.workspace.provider ?? this.defaultProvider);
    if (!provider)
      throw new EnvironmentError("unsupported_capability", "Workspace provider not registered");
    return provider;
  }
  materialize(work: Work, definition: WorkspaceDefinition, signal: AbortSignal) {
    return this.get(work).materialize(work, definition, signal);
  }
  restore(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    return this.get(work).restore(work, workspace, signal);
  }
  sharesAcrossEnvironments(work: Work) {
    return this.get(work).sharesAcrossEnvironments?.(work) ?? false;
  }
  finalize(work: Work, signal: AbortSignal) {
    return this.get(work).finalize(work, signal);
  }
  archive(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    const provider = this.get(work);
    if (!provider.archive)
      throw new EnvironmentError("unsupported_capability", "Workspace provider cannot archive");
    return provider.archive(work, workspace, signal);
  }
  release(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    const provider = this.get(work);
    if (!provider.release)
      throw new EnvironmentError(
        "unsupported_capability",
        "Workspace provider cannot release storage",
      );
    return provider.release(work, workspace, signal);
  }
}
