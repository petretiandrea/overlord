import type { ExecutionEnvironment } from "./environment.js";
import type { Recipe } from "./types.js";

/** Routes starts by recipe; lifecycle actions remain safe after process restart. */
export class ExecutionEnvironments implements ExecutionEnvironment {
  private readonly owners = new Map<string, string>();

  constructor(
    private readonly container: ExecutionEnvironment,
    private readonly host: ExecutionEnvironment,
    private readonly persistedProvider: (workspace: string) => string | null = () => null,
  ) {}

  private owner(workspace: string): ExecutionEnvironment {
    return (this.owners.get(workspace) ?? this.persistedProvider(workspace)) === "host-readonly"
      ? this.host
      : this.container;
  }

  inspect(workspace: string, signal?: AbortSignal) {
    return this.owner(workspace).inspect(workspace, signal);
  }

  start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
    taskId?: string,
    runId?: string,
  ) {
    this.owners.set(workspace, config.type);
    return (config.type === "host-readonly" ? this.host : this.container).start(
      workspace,
      config,
      signal,
      onProgress,
      taskId,
      runId,
    );
  }

  suspend(workspace: string) {
    const owner = this.owner(workspace);
    return owner.suspend?.(workspace) ?? owner.stop(workspace);
  }

  stop(workspace: string) {
    return this.owner(workspace).stop(workspace);
  }

  finishProjectRun(workspace: string, runId: string): Promise<void> {
    return this.owner(workspace).finishProjectRun?.(workspace, runId) ?? Promise.resolve();
  }

  hasRun(workspace: string, runId: string): Promise<boolean> {
    return this.owner(workspace).hasRun?.(workspace, runId) ?? Promise.resolve(false);
  }
}
