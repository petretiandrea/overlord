/** What a backend package registers: the schema of its configuration and the adapters built from it. */
import type { EnvironmentImages, ExecutionBackend, WorkspaceManager } from "./execution-ports.js";

/** What the controller gives every backend it builds. */
export interface BackendContext {
  /** Identifies this controller on whatever the backend shares with others. */
  owner: string;
  dataDir: string;
  /** Folder of the controller's `directory` workspaces. */
  workspaceRoot: string;
  /** Base image shipped with the controller, which a blueprint may start from. */
  bundledImage: { tag: string; directory: string };
  /** Asked at each use, so a change of policy applies to the next allocation. */
  allowNetworkEgress(): boolean;
  env(name: string): string | undefined;
}

export interface BackendInstance {
  backend: ExecutionBackend;
  /** Key of the workspace provider the backend works with (ADR 0007, point 4). */
  workspaceProvider: string;
  /** The backend's own provider, registered under that key; absent = one the controller already has. */
  workspaces?: WorkspaceManager;
  images?: EnvironmentImages;
  /** The backend cannot install toolchains: detection swaps this agent image for its variant. */
  toolchainVariants?: { agentImage: string };
}

/** A backend the installation has at most once, under the plugin's id. */
export interface BackendPlugin<Config = unknown> {
  id: string;
  /** How the console asks the owner to switch it on. */
  label: string;
  /** Validates what was read and applies the defaults; throws on a wrong configuration. */
  configSchema: { parse(raw: unknown): Config };
  /** File of the data folder holding the configuration; without the file there is no backend. */
  configFile?: string;
  /** Without `configFile`, the configuration comes from the controller's environment. */
  configFromEnv?(env: BackendContext["env"]): unknown;
  create(config: Config, context: BackendContext): BackendInstance;
}

export type RemoteBackendContext = Pick<BackendContext, "owner" | "env" | "allowNetworkEgress">;

/** A kind of backend the owner adds any number of, one per machine, while the controller runs. */
export interface RemoteBackendPlugin<Config extends { id: string }> {
  configSchema: { parse(raw: unknown): Config };
  /** Throws when this controller cannot reach the machine; asked before anything changes. */
  check(config: Config, context: RemoteBackendContext): void;
  /** What the key must keep pointing to, or durable Work would move to another machine. */
  endpoint(config: Config): string;
  create(
    config: Config,
    context: RemoteBackendContext,
  ): BackendInstance & { workspaces: WorkspaceManager };
}
