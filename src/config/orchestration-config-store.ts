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
  sectionNames,
  settingsSections,
  type OrchestrationSettings,
  type SectionName,
} from "./orchestration-config.js";

/** Sections the console may edit through `/settings` (the catalogs have their own pages). */
export type EditableSection = {
  [Name in SectionName]: (typeof settingsSections)[Name] extends { editedBy: "settings" }
    ? Name
    : never;
}[SectionName];
const sectionsEditedBy = (page: "settings" | "routing") =>
  sectionNames.filter((name) => {
    const section = settingsSections[name];
    return "editedBy" in section && section.editedBy === page;
  });
export const editableSections = sectionsEditedBy("settings") as EditableSection[];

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
  /** Workspace retention in force: read at each use. */
  retention?(): OrchestrationSettings["workspaceRetention"];
  updateRouting?(
    change: (settings: OrchestrationSettings) => void,
    expectedRevision: number,
  ): Promise<OrchestrationSettings>;
}

type ExecutionSettings = OrchestrationSettings["execution"];

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

type Routes = () => { profiles: Profile[]; intakeRules: IntakeRule[] };

/**
 * The controller's settings, kept in the database (ADR 0023). `orchestration.json` only seeds the first
 * start; afterwards the console owns the values and every change leaves a line in the audit log.
 */
export class DatabaseConfigurationStore implements ConfigurationStore {
  /** Frozen: a change replaces it, so whoever holds it can never alter what the others read. */
  private settings!: OrchestrationSettings;
  private readonly listeners: (() => void)[] = [];
  private readonly validators: ((
    next: OrchestrationSettings,
    current: OrchestrationSettings,
  ) => void)[] = [];
  private readonly started: OrchestrationSettings;

  private constructor(
    private readonly repository: Pick<
      SqliteSettingsRepository,
      "apply" | "audit" | "revision" | "sections"
    >,
    private readonly agents?: () => AgentDefinition[],
    /** Profiles and Intake rules live in their own versioned store; every read sees their latest versions. */
    private readonly routes?: Routes,
  ) {
    const settings = this.read();
    this.started = structuredClone(settings);
    this.adopt(settings);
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
  /**
   * The one place running components read the settings from: call it at each use, never keep the
   * result. A change replaces the object instead of editing it, so it is frozen.
   */
  current(): OrchestrationSettings {
    return this.settings;
  }
  execution(): ExecutionSettings {
    return this.settings.execution;
  }
  retention() {
    return this.settings.workspaceRetention;
  }
  /** Called before a change is saved: throwing refuses it, for what could not be applied. */
  onValidate(validator: (next: OrchestrationSettings, current: OrchestrationSettings) => void) {
    this.validators.push(validator);
  }
  /** Called after each saved change, for what has to be rebuilt rather than read at each use. */
  onSave(listener: () => void) {
    this.listeners.push(listener);
  }
  async load() {
    return this.adopt(this.read());
  }
  audit(limit?: number): SettingsAuditEntry[] {
    return this.repository.audit(limit);
  }

  /** What was saved but is not in use yet: the sections that declare they need a restart. */
  pendingRestart(): string[] {
    const now = this.read();
    return sectionNames.filter(
      (name) => settingsSections[name].restart && !isDeepStrictEqual(now[name], this.started[name]),
    );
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
    this.validators.forEach((validate) => validate(next, current));
    const before = DatabaseConfigurationStore.persistedOf(current, !!this.agents, !!this.routes);
    const after = DatabaseConfigurationStore.persistedOf(next, !!this.agents, !!this.routes);
    const changes = Object.fromEntries(
      Object.entries(after).filter(
        ([section, value]) => !isDeepStrictEqual(before[section], value),
      ),
    );
    this.repository.apply(changes, { expectedRevision });
    const saved = this.adopt(this.read());
    this.listeners.forEach((listener) => listener());
    return saved;
  }

  private adopt(settings: OrchestrationSettings) {
    // A copy, because the schema may hand out the same default object to several parses.
    this.settings = deepFreeze(structuredClone(settings));
    return this.settings;
  }

  /** What a routing change must leave as it was. */
  private securityView(settings: Record<string, unknown>) {
    const routed = new Set<string>(["revision", ...sectionsEditedBy("routing")]);
    return Object.fromEntries(Object.entries(settings).filter(([key]) => !routed.has(key)));
  }

  private read(): OrchestrationSettings {
    const sections = this.repository.sections();
    return orchestrationConfigSchema.parse({
      version: 1,
      ...sections,
      revision: this.repository.revision() || 1,
      agents: this.agents ? this.agents() : (sections.agents ?? []),
      ...this.routes?.(),
    });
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
