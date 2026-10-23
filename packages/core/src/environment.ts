import type { CommandOptions, CommandResult } from "./process.js";
import type { Recipe } from "./types.js";

export interface EnvironmentSession {
  startupWarning?: string;
  run(args: string[], options?: CommandOptions): Promise<CommandResult>;
}

export interface ContainerCredentials {
  prepare(): Promise<{ source: string; target: string; env: string }>;
}

export interface ExecutionEnvironment {
  start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
  ): Promise<EnvironmentSession>;
  stop(workspace: string): Promise<void>;
}
