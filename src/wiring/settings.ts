import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ArchiveClosedWorkspaces, type WorkspaceRetentionPolicy } from "@overlord/core/domain";
import { ensureGeneralTeam } from "../default-team.js";
import { DatabaseConfigurationStore } from "../config/orchestration-config-store.js";
import { orchestrationConfigSchema } from "../config/orchestration-config.js";
import { registryAgentDefinitions } from "../registry-agents.js";
import type { Storage } from "./storage.js";

/** The saved configuration, and the views of it that are read again at each use. */
export async function openSettings(dataDir: string, storage: Storage) {
  const agents = () => registryAgentDefinitions(storage.registry);
  // The file only seeds the first start (ADR 0023): afterwards the saved settings are the truth.
  const seedFile = await readFile(join(dataDir, "orchestration.json"), "utf8").then(
    (text) => text,
    () => undefined,
  );
  const configuration = DatabaseConfigurationStore.open(
    storage.database,
    seedFile === undefined
      ? undefined
      : orchestrationConfigSchema.parse({
          ...JSON.parse(seedFile),
          agents: agents(),
        }),
    agents,
    () => ({
      profiles: storage.profiles.listProfiles(),
      intakeRules: storage.profiles.listRules(),
    }),
  );
  const startup = configuration.startup();
  ensureGeneralTeam(storage.profiles, startup.environments);
  /** `execution` as in force now; `startup` is what the controller started from. */
  const execution = () => configuration.execution();
  /** Retention times as saved now, so a change applies to the next pass. */
  const retentionNow = () => {
    const { archiveAfterMs, releaseAfterMs } = configuration.retention();
    return new ArchiveClosedWorkspaces(archiveAfterMs, releaseAfterMs);
  };
  const retention: WorkspaceRetentionPolicy = {
    decide: (...args) => retentionNow().decide(...args),
    release: (...args) => retentionNow().release(...args),
  };
  return {
    configuration,
    startup,
    agents,
    execution,
    allowNetworkEgress: () => execution().enabled && execution().allowNetworkEgress,
    retention,
  };
}
export type Settings = Awaited<ReturnType<typeof openSettings>>;
