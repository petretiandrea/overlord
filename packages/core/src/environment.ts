import type { CommandOptions, CommandResult } from "./process.js";
import type { Recipe } from "./types.js";

export interface EnvironmentSession {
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
  ): Promise<EnvironmentSession>;
  stop(workspace: string): Promise<void>;
}
