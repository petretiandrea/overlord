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
  prepare(): Promise<{ source: string; target: string; env: string }>;
}

export interface ExecutionEnvironment {
  inspect(workspace: string, signal?: AbortSignal): Promise<RuntimeResource | null>;
  start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
    taskId?: string,
  ): Promise<EnvironmentSession>;
  suspend?(workspace: string): Promise<void>;
  stop(workspace: string): Promise<void>;
}

/** One workspace can use a read-only base runtime before its project recipe. */
export interface BaseWorkspaceRuntime {
  runReadOnly(
    workspace: string,
    output: string,
    agentHome: string,
    args: string[],
    input: string,
    onLine: (line: string) => void,
  ): Promise<CommandResult>;
  recover?(): Promise<void>;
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
    args: string[],
    input: string,
    onLine: (line: string) => void,
  ): Promise<CommandResult> {
    return this.base.runReadOnly(workspace, output, agentHome, args, input, onLine);
  }

  recover(): Promise<void> {
    return this.base.recover?.() ?? Promise.resolve();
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
  ) {
    return this.project.start(workspace, config, signal, onProgress, taskId);
  }

  suspend(workspace: string) {
    return this.project.suspend?.(workspace) ?? this.project.stop(workspace);
  }

  stop(workspace: string) {
    return this.project.stop(workspace);
  }
}
