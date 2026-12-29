import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  BackendContext,
  BackendPlugin,
  ExecutionBackend,
  WorkspaceManager,
} from "@overlord/core/application";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { backendEntry, BackendCatalog } from "./backend-catalog.js";

async function rawConfig(plugin: BackendPlugin, context: BackendContext): Promise<unknown> {
  if (!plugin.configFile) return plugin.configFromEnv?.(context.env) ?? {};
  return readFile(join(context.dataDir, plugin.configFile), "utf8").then(
    (text) => JSON.parse(text) as unknown,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
}

/**
 * Builds the registries from the plugins. A configuration is validated even when its backend is switched
 * off; a backend switched off is not registered at all, so it is never asked for anything.
 */
export async function composeBackends(
  plugins: readonly BackendPlugin[],
  context: BackendContext,
  enabled: (id: string) => boolean,
) {
  const backends = new Map<string, ExecutionBackend>();
  const catalog = new BackendCatalog();
  // Always there, whatever is switched on: retention still has to reach the folders of closed Works.
  const workspaces = new Map<string, WorkspaceManager>([
    [
      "directory",
      new DirectoryWorkspaces(context.workspaceRoot, join(context.dataDir, "v2-archives")),
    ],
  ]);
  for (const plugin of plugins) {
    const raw = await rawConfig(plugin, context);
    if (raw === undefined) continue;
    const config = plugin.configSchema.parse(raw);
    if (!enabled(plugin.id)) continue;
    const instance = plugin.create(config, context);
    backends.set(plugin.id, instance.backend);
    if (instance.workspaces) workspaces.set(instance.workspaceProvider, instance.workspaces);
    catalog.register(backendEntry(plugin.id, instance.backend, instance));
  }
  return { backends, workspaces, catalog };
}
