import type { CommandOptions, CommandResult } from "./process.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Recipe } from "./types.js";

export interface RuntimeResource {
  provider: string;
  id: string;
}

export interface EnvironmentSession {
  resource: RuntimeResource;
  sandbox?: "read-only" | "container";
  cwd?: string;
  run(args: string[], options?: CommandOptions): Promise<CommandResult>;
  open?(args: string[], signal: AbortSignal): ChildProcessWithoutNullStreams;
  mcpServers?: { name: string; url: string; bearerTokenEnvVar: string; bearerToken?: string }[];
  close?(): void;
}

export interface ContainerCredentials {
  prepare(): Promise<{ source: string; target: string; env: string; skillsSource?: string }>;
}

export interface ExecutionEnvironment {
  inspect(workspace: string, signal?: AbortSignal): Promise<RuntimeResource | null>;
  start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
    taskId?: string,
    runId?: string,
  ): Promise<EnvironmentSession>;
  suspend?(workspace: string): Promise<void>;
  stop(workspace: string): Promise<void>;
  finishProjectRun?(workspace: string, runId: string): Promise<void>;
  hasRun?(workspace: string, runId: string): Promise<boolean>;
}

/** Session runtime options; repository presence does not change these capabilities. */
export interface BaseRuntimeOptions {
  fromByte?: number;
  env?: Record<string, string>;
  tools?: { envVar: string; token: string }[];
  workspaceWritable?: boolean;
  runId?: string;
}

export interface BaseWorkspaceRuntime {
  runReadOnly(
    workspace: string,
    output: string,
    agentHome: string,
    command: string[],
    input: string,
    onLine: (line: string, nextByte?: number) => void,
    options?: BaseRuntimeOptions,
  ): Promise<CommandResult>;
  recover?(): Promise<void>;
  finishRun?(runId: string, workspace?: string): Promise<void>;
  suspendIdle?(idleMs: number): Promise<string[]>;
  stop?(workspace: string): Promise<void>;
}

/** Shared runtime entry point for conversations and project runs. */
export class WorkspaceRuntimes implements ExecutionEnvironment, BaseWorkspaceRuntime {
  constructor(
    private readonly base: BaseWorkspaceRuntime,
    private readonly project: ExecutionEnvironment,
  ) {}

  runReadOnly(
    workspace: string,
    output: string,
    agentHome: string,
    command: string[],
    input: string,
    onLine: (line: string, nextByte?: number) => void,
    options?: BaseRuntimeOptions,
  ): Promise<CommandResult> {
    return this.base.runReadOnly(workspace, output, agentHome, command, input, onLine, options);
  }

  recover(): Promise<void> {
    return this.base.recover?.() ?? Promise.resolve();
  }

  finishRun(runId: string, workspace?: string): Promise<void> {
    return this.base.finishRun?.(runId, workspace) ?? Promise.resolve();
  }

  suspendIdle(idleMs: number): Promise<string[]> {
    return this.base.suspendIdle?.(idleMs) ?? Promise.resolve([]);
  }

  finishProjectRun(workspace: string, runId: string): Promise<void> {
    return this.project.finishProjectRun?.(workspace, runId) ?? Promise.resolve();
  }

  hasRun(workspace: string, runId: string): Promise<boolean> {
    return this.project.hasRun?.(workspace, runId) ?? Promise.resolve(false);
  }

  inspect(workspace: string, signal?: AbortSignal) {
    return this.project.inspect(workspace, signal);
  }

  start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
    taskId?: string,
    runId?: string,
  ) {
    return (async () => {
      await this.base.stop?.(workspace);
      return this.project.start(workspace, config, signal, onProgress, taskId, runId);
    })();
  }

  suspend(workspace: string) {
    return this.project.suspend?.(workspace) ?? this.project.stop(workspace);
  }

  stop(workspace: string) {
    return Promise.all([this.base.stop?.(workspace), this.project.stop(workspace)]).then(() => {});
  }
}
