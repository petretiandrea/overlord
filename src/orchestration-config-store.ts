import { open, readFile, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  EnvironmentError,
  type AgentDefinition,
  type IntakeRule,
  type Profile,
} from "@overlord/core/domain";
import {
  automationKeys,
  orchestrationConfigSchema,
  type OrchestrationSettings,
} from "./orchestration-config.js";

/** Settings without the automation keys, which are the only `execution` part editable live. */
const frozen = (settings: OrchestrationSettings) => ({
  ...settings,
  execution: Object.fromEntries(
    Object.entries(settings.execution).filter(
      ([key]) => !(automationKeys as readonly string[]).includes(key),
    ),
  ),
});

export interface ConfigurationStore {
  load(): Promise<OrchestrationSettings>;
  updateRouting?(
    change: (settings: OrchestrationSettings) => void,
    expectedRevision: number,
  ): Promise<OrchestrationSettings>;
}

/** Only definitions (workspaces, environments) may change without restarting runtime/security adapters. */
export class FileConfigurationStore implements ConfigurationStore {
  private current: OrchestrationSettings;
  /** Called after a change was saved, so running components can adopt the live-editable parts. */
  onChange?: (settings: OrchestrationSettings) => void;
  constructor(
    private readonly path: string,
    private readonly startup: OrchestrationSettings,
    private readonly agents?: () => AgentDefinition[],
    /** Profiles and Intake rules live in their own versioned store; every read sees their latest versions. */
    private readonly routes?: () => { profiles: Profile[]; intakeRules: IntakeRule[] },
  ) {
    this.current = this.withRoutes(startup);
  }
  private withRoutes(settings: OrchestrationSettings): OrchestrationSettings {
    return this.routes ? { ...settings, ...structuredClone(this.routes()) } : settings;
  }
  peek() {
    return structuredClone(this.current);
  }
  async load() {
    const raw = JSON.parse(await readFile(this.path, "utf8"));
    if (this.agents && raw.agents?.length)
      throw new EnvironmentError(
        "policy_denied",
        "Manage agents in Agents; shared configuration must not define a second agent catalog",
      );
    const current = orchestrationConfigSchema.parse(
      this.agents ? { ...raw, agents: this.agents() } : raw,
    );
    const globals = (settings: OrchestrationSettings) =>
      Object.fromEntries(
        Object.entries(frozen(settings)).filter(
          ([key]) =>
            ![
              "profiles",
              "intakeRules",
              "revision",
              "integrations",
              "workspaces",
              "environments",
            ].includes(key) && !(this.agents && key === "agents"),
        ),
      );
    if (!isDeepStrictEqual(globals(current), globals(this.startup)))
      throw new EnvironmentError(
        "conflict",
        "Restart required for definition, backend or security changes",
      );
    this.current = this.withRoutes(current);
    return this.current;
  }
  async updateRouting(change: (settings: OrchestrationSettings) => void, expectedRevision: number) {
    const lockPath = `${this.path}.lock`;
    const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST")
        throw new EnvironmentError(
          "conflict",
          "Configuration writer lock exists; retry or inspect abandoned lock",
        );
      throw error;
    });
    const temporary = `${this.path}.${randomUUID()}.next`;
    try {
      const current = await this.load();
      if (current.revision !== expectedRevision)
        throw new EnvironmentError(
          "conflict",
          "Configuration revision changed; reload before saving",
        );
      const updated = structuredClone(current);
      const { profiles, intakeRules } = current;
      change(updated);
      const security = (settings: OrchestrationSettings) =>
        Object.fromEntries(
          Object.entries(frozen(settings)).filter(
            ([key]) =>
              ![
                "revision",
                "profiles",
                "intakeRules",
                "integrations",
                "workspaces",
                "environments",
              ].includes(key),
          ),
        );
      if (!isDeepStrictEqual(security(updated), security(current)))
        throw new EnvironmentError(
          "policy_denied",
          "Routing changes cannot change agents, runtime registration or security permissions",
        );
      const next = orchestrationConfigSchema.parse({ ...updated, revision: current.revision + 1 });
      const file = await open(temporary, "wx", 0o600);
      try {
        // With a Profile store the file never holds Profiles or rules; without one (tests) it keeps them.
        const persisted = this.routes ? { ...next, profiles: [], intakeRules: [] } : next;
        await file.writeFile(
          `${JSON.stringify(this.agents ? { ...persisted, agents: [] } : persisted, null, 2)}\n`,
        );
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.path);
      this.current = this.routes ? { ...next, profiles, intakeRules } : next;
      this.onChange?.(this.current);
      return this.current;
    } finally {
      await lock.close();
      await unlink(temporary).catch(() => {});
      await unlink(lockPath);
    }
  }
}
