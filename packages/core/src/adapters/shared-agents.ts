import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { AgentStore } from "../agents.js";
import type { AgentInstructions } from "../application/scheduler.js";
import {
  EnvironmentError,
  ExecutionFailure,
  type AgentDefinition,
  type Work,
} from "../domain/index.js";

/** One identity catalog; immutable execution versions are snapshots, not another registry. */
export class SharedAgentCatalog implements AgentInstructions {
  private readonly db: Database.Database;
  /** Profiles that name an agent as coordinator or allowed agent; set once the Profile store exists. */
  profiles?: () => { coordinator: string; allowedAgents: readonly string[] }[];
  constructor(
    databasePath: string,
    private readonly store: AgentStore,
    private readonly configurationPath: string,
  ) {
    this.db = new Database(databasePath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shared_agent_versions (
        agent_id TEXT NOT NULL, version INTEGER NOT NULL, fingerprint TEXT NOT NULL,
        definition TEXT NOT NULL, instructions TEXT NOT NULL, PRIMARY KEY(agent_id,version)
      );
    `);
  }
  definitions(): AgentDefinition[] {
    return this.store.listAgents().map((agent) =>
      this.db
        .transaction(() => {
          const settings: Record<string, string> = {};
          if (agent.agentSelection?.model) settings.model = agent.agentSelection.model;
          if (agent.agentSelection?.effort) settings.effort = agent.agentSelection.effort;
          const content = {
            id: agent.id,
            name: agent.name,
            enabled: agent.enabled,
            runtime: agent.agentSelection?.provider ?? "codex",
            capabilities: ["terminal", "filesystem", "git"],
            settings,
            ...(agent.skills?.length && { skills: agent.skills }),
          };
          const fingerprint = createHash("sha256")
            .update(JSON.stringify({ ...content, instructions: agent.instructions }))
            .digest("hex");
          const previous = this.db
            .prepare(
              "SELECT version,fingerprint,definition FROM shared_agent_versions WHERE agent_id=? ORDER BY version DESC LIMIT 1",
            )
            .get(agent.id) as
            { version: number; fingerprint: string; definition: string } | undefined;
          if (previous?.fingerprint === fingerprint)
            return JSON.parse(previous.definition) as AgentDefinition;
          const version = (previous?.version ?? 0) + 1;
          const definition: AgentDefinition = {
            ...content,
            version,
            instructionsRef: this.reference(agent.id, version),
          };
          this.db
            .prepare("INSERT INTO shared_agent_versions VALUES (?,?,?,?,?)")
            .run(agent.id, version, fingerprint, JSON.stringify(definition), agent.instructions);
          return definition;
        })
        .immediate(),
    );
  }
  async load(work: Work, signal: AbortSignal) {
    signal.throwIfAborted();
    const definition = work.route.agent;
    const row = this.db
      .prepare(
        "SELECT definition,instructions FROM shared_agent_versions WHERE agent_id=? AND version=?",
      )
      .get(definition.id, definition.version) as
      { definition: string; instructions: string } | undefined;
    if (
      !row ||
      !isDeepStrictEqual(JSON.parse(row.definition), definition) ||
      definition.instructionsRef !== this.reference(definition.id, definition.version)
    )
      throw new ExecutionFailure(
        "policy_denied",
        "Pinned agent version unavailable or incompatible",
      );
    return row.instructions;
  }
  usage(id: string) {
    const profiles = (this.profiles?.() ?? []).filter(
      (profile) => profile.coordinator === id || profile.allowedAgents.includes(id),
    ).length;
    const hasWorks = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_works'")
      .get();
    const works = hasWorks
      ? (
          this.db
            .prepare(
              "SELECT count(*) AS count FROM orchestration_works WHERE json_extract(snapshot,'$.route.agent.id')=?",
            )
            .get(id) as { count: number }
        ).count
      : 0;
    return { profiles, works };
  }
  assertCanDelete(id: string) {
    if (existsSync(`${this.configurationPath}.lock`))
      throw new EnvironmentError(
        "conflict",
        "Agent configuration update in progress; retry deletion",
      );
    const usage = this.usage(id);
    if (usage.profiles || usage.works)
      throw new EnvironmentError(
        "conflict",
        "Agent used by Profiles or Works; disable it or remove it from unused Profiles first",
      );
  }
  close() {
    this.db.close();
  }
  private reference(id: string, version: number) {
    return `catalog:${encodeURIComponent(id)}:${version}`;
  }
}
