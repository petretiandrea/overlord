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
