import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { WorkspaceRegistry } from "@overlord/core/adapters/workspace-registry";
import { EnvironmentService } from "@overlord/core/application";
import { EnvironmentError } from "@overlord/core/domain";
import type { BackendCatalog } from "../backend-catalog.js";
import { builtinBackends } from "../backend-plugins.js";
import { composeBackends } from "../compose-backends.js";
import { SshBackends } from "../ssh-backends.js";
import type { Settings } from "./settings.js";
import type { Storage } from "./storage.js";

/** The execution backends and the environment service that allocates on them. */
export async function wireCompute(dataDir: string, storage: Storage, settings: Settings) {
  const { startup, allowNetworkEgress } = settings;
  const owner = createHash("sha256").update(dataDir).digest("hex");
  const env = (name: string) => process.env[name];
  const { backends, workspaces, catalog } = await composeBackends(
    builtinBackends,
    {
      owner,
      dataDir,
      workspaceRoot: join(dataDir, "v2-workspaces"),
      bundledImage: {
        tag: "overlord-default:codex-node24",
        directory: resolve(import.meta.dirname, "../../packages/codex/default"),
      },
      allowNetworkEgress,
      env,
    },
    (id) => startup.backends[id]?.enabled !== false,
  );
  const ssh = new SshBackends({
    dataDir,
    owner,
    allowNetworkEgress,
    env,
    backends,
    workspaces,
    catalog,
    stores: storage.stores,
  });
  ssh.apply(startup.sshBackends);
  // Problems found at startup are logged and shown in "Environment check"; they never stop the controller.
  const preflight = (keys?: readonly string[]) =>
    void catalog
      .runPreflights(AbortSignal.timeout(300_000), (line) => console.warn(line), keys)
      .catch((error) => console.error("Backend preflight failed:", error));
  preflight();
  const resources = new EnvironmentService({
    stores: storage.stores,
    backends,
    workspaces: new WorkspaceRegistry(workspaces),
    newId: randomUUID,
    hash: (value) => createHash("sha256").update(value).digest("hex"),
    retention: settings.retention,
  });
  return { backends, catalog, ssh, preflight, resources };
}
export type Compute = Awaited<ReturnType<typeof wireCompute>>;

/**
 * What saved settings must satisfy because of the compute they drive, and what a save changes on it. An allocation
 * made by hand, while execution was off, holds compute the scheduler knows nothing about.
 */
export function guardComputeSettings(storage: Storage, settings: Settings, compute: Compute) {
  const { stores } = storage;
  const { configuration, execution } = settings;
  const manualAllocations = () =>
    stores.environments
      .listEnvironments()
      .some((record) =>
        stores.environments
          .allocationsForEnvironment(record.instance.id)
          .some(
            (allocation) =>
              ["active", "allocating"].includes(allocation.status) &&
              !stores.executions.getExecution(allocation.executionId),
          ),
      );
  const releaseFirst = "Release manual environment allocations before enabling execution";
  if (execution().enabled && manualAllocations()) throw new Error(releaseFirst);
  configuration.onValidate((next, current) => {
    if (next.execution.enabled && !current.execution.enabled && manualAllocations())
      throw new EnvironmentError("conflict", releaseFirst);
    compute.ssh.check(next.sshBackends);
  });
  configuration.onSave(() => {
    const added = compute.ssh.apply(configuration.current().sshBackends);
    if (added.length) compute.preflight(added);
  });
}

/** Prebuilds (and refreshes stale) environment images so the first Work does not wait for a build. */
export async function prebuildImages(settings: Settings, catalog: BackendCatalog) {
  if (!settings.execution().enabled) return;
  for (const environment of settings.configuration.current().environments) {
    const images = catalog.imagesOf(environment.backend);
    if (images && environment.blueprint)
      // A failed prebuild must not keep the controller down: the first Work retries the build and
      // "Environment check" reports the missing image.
      await images
        .prepare(environment.blueprint, AbortSignal.timeout(3_600_000), { refresh: true })
        .catch((error) => console.error(`Image prebuild failed for ${environment.id}:`, error));
  }
}
