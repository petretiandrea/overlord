import { isDeepStrictEqual } from "node:util";
import type { SqliteDatabase } from "@overlord/core/adapters/sqlite-database";
import {
  EnvironmentError,
  type AgentDefinition,
  type IntakeRule,
  type Profile,
} from "@overlord/core/domain";
import {
  SqliteSettingsRepository,
  type SettingsAuditEntry,
} from "@overlord/core/adapters/sqlite-settings";
import {
  automationKeys,
  orchestrationConfigSchema,
  type OrchestrationSettings,
} from "./orchestration-config.js";

/**
 * Keys of `execution` that are read each time they are used, so a change applies at once to the next
 * execution (ADR 0023). The others are read once when the controller starts and apply after a restart.
 */
export const liveExecutionKeys = [
  "allowedActions",
  "allowedCredentials",
  "github",
  "maxFollowUps",
  "feedbackOwners",
  "budget",
  ...automationKeys,
] as const;

/** Sections the console may edit through `/settings` (the catalogs have their own pages). */
export const editableSections = [
  "execution",
  "environmentManagement",
  "workspaceRetention",
  "backends",
  "sshBackends",
  "outboundIntegrations",
] as const;
export type EditableSection = (typeof editableSections)[number];

/** Sections that are built once at start: a change is saved at once and applied after a restart. */
const startupSections = [
  "environmentManagement",
  "workspaceRetention",
  "backends",
  "sshBackends",
  "outboundIntegrations",
] as const;

/** Settings without the live `execution` keys: what a routing change may never touch. */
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

type Routes = () => { profiles: Profile[]; intakeRules: IntakeRule[] };

/**
 * The controller's settings, kept in the database (ADR 0023). `orchestration.json` only seeds the first
 * start; afterwards the console owns the values and every change leaves a line in the audit log.
 */
export class DatabaseConfigurationStore implements ConfigurationStore {
  private current!: OrchestrationSettings;
  private readonly started: OrchestrationSettings;
  /** Called after a change was saved, so running components can adopt the live-editable parts. */
  onChange?: (settings: OrchestrationSettings) => void;

  private constructor(
    private readonly repository: Pick<
      SqliteSettingsRepository,
      "apply" | "audit" | "revision" | "sections"
    >,
    private readonly agents?: () => AgentDefinition[],
    /** Profiles and Intake rules live in their own versioned store; every read sees their latest versions. */
    private readonly routes?: Routes,
  ) {
    this.current = this.read();
    this.started = structuredClone(this.current);
  }

  /**
   * Opens the settings in `database`. On the first start `seed` (the content of
   * `orchestration.json`) is imported once; later starts ignore it and read what the console saved.
   */
  static open(
    database: SqliteDatabase,
    seed: OrchestrationSettings | undefined,
    agents?: () => AgentDefinition[],
    routes?: Routes,
  ) {
    const repository = new SqliteSettingsRepository(database);
    if (repository.isEmpty()) {
      if (!seed) {
        throw new Error(
          "No settings saved yet and no orchestration.json to start from; provide the seed file",
        );
      }
      repository.seed(
        DatabaseConfigurationStore.persistedOf(seed, !!agents, !!routes),
        seed.revision,
      );
    }
    return new DatabaseConfigurationStore(repository, agents, routes);
  }

  /** The settings the running controller was built from; what is pending a restart is compared to this. */
  startup() {
    return structuredClone(this.started);
  }
  peek() {
    return structuredClone(this.current);
  }
  async load() {
    this.current = this.read();
    return this.current;
  }
  audit(limit?: number): SettingsAuditEntry[] {
    return this.repository.audit(limit);
  }

  /** What was saved but is not in use yet: sections and `execution` keys read only at start. */
  pendingRestart(): string[] {
    const now = this.read();
    const pending: string[] = startupSections.filter(
      (section) => !isDeepStrictEqual(now[section], this.started[section]),
    );
    for (const key of Object.keys(now.execution) as (keyof typeof now.execution)[])
      if (
        !(liveExecutionKeys as readonly string[]).includes(key) &&
        !isDeepStrictEqual(now.execution[key], this.started.execution[key])
      )
        pending.push(`execution.${key}`);
    return pending;
  }

  /** Catalog and automation changes: the console pages that must never alter the security perimeter. */
  async updateRouting(change: (settings: OrchestrationSettings) => void, expectedRevision: number) {
    return this.save(change, expectedRevision, true);
  }

  /** Any editable section; the agents, Profiles and Intake rules have their own stores. */
  async updateSettings(
    change: (settings: OrchestrationSettings) => void,
    expectedRevision: number,
  ) {
    return this.save(change, expectedRevision, false);
  }

  private async save(
    change: (settings: OrchestrationSettings) => void,
    expectedRevision: number,
    routingOnly: boolean,
  ) {
    const current = this.read();
    const updated = structuredClone(current);
    change(updated);
    if (!isDeepStrictEqual(updated.agents, current.agents) && this.agents)
      throw new EnvironmentError("policy_denied", "Manage agents in Agents");
    if (
      routingOnly &&
      !isDeepStrictEqual(this.securityView(frozen(updated)), this.securityView(frozen(current)))
    )
      throw new EnvironmentError(
        "policy_denied",
        "Routing changes cannot change agents, runtime registration or security permissions",
      );
    const next = orchestrationConfigSchema.parse({
      ...updated,
      revision: current.revision + 1,
    });
    const before = DatabaseConfigurationStore.persistedOf(current, !!this.agents, !!this.routes);
    const after = DatabaseConfigurationStore.persistedOf(next, !!this.agents, !!this.routes);
    const changes = Object.fromEntries(
      Object.entries(after).filter(
        ([section, value]) => !isDeepStrictEqual(before[section], value),
      ),
    );
    this.repository.apply(changes, { expectedRevision });
    this.current = this.read();
    this.onChange?.(this.current);
    return this.current;
  }

  private securityView(settings: Record<string, unknown>) {
    return Object.fromEntries(
      Object.entries(settings).filter(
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
  }

  private read(): OrchestrationSettings {
    const sections = this.repository.sections();
    const parsed = orchestrationConfigSchema.parse({
      version: 1,
      ...sections,
      revision: this.repository.revision() || 1,
      agents: this.agents ? this.agents() : (sections.agents ?? []),
    });
    return this.routes ? { ...parsed, ...structuredClone(this.routes()) } : parsed;
  }

  /** What goes to the database: without the agents and Profiles that other stores own. */
  private static persistedOf(
    settings: OrchestrationSettings,
    sharedAgents: boolean,
    sharedRoutes: boolean,
  ): Record<string, unknown> {
    const sections: Record<string, unknown> = { ...settings };
    delete sections.version;
    delete sections.revision;
    if (sharedAgents) delete sections.agents;
    if (sharedRoutes) {
      delete sections.profiles;
      delete sections.intakeRules;
    }
    return sections;
  }
}
