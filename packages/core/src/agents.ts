import Database from "better-sqlite3";
import { migrate } from "./adapters/sqlite-migrations.js";
import { EXECUTION_MIGRATIONS } from "./adapters/sqlite-schema.js";
import { randomUUID } from "node:crypto";
export interface AgentProfile {
  id: string;
  name: string;
  instructions: string;
  enabled: boolean;
  /** Registry skill ids this agent follows; the newest active version of each is used when a Task starts. */
  skills?: string[];
  agentSelection: { provider: "codex" | "claude"; model?: string; effort?: string } | null;
  createdAt: string;
  updatedAt: string;
}
/** Canonical agent catalog. No task, conversation, repository or migration schema. */
export class AgentStore {
  private readonly db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    migrate(this.db, EXECUTION_MIGRATIONS);
    if (!this.getAgent("default"))
      this.saveAgent({
        id: "default",
        name: "Agente generale",
        instructions: "",
        enabled: true,
        agentSelection: null,
      });
  }
  listAgents(): AgentProfile[] {
    return (
      this.db.prepare("SELECT record FROM agent_profiles ORDER BY id").all() as { record: string }[]
    ).map((row) => JSON.parse(row.record) as AgentProfile);
  }
  getAgent(id: string): AgentProfile | null {
    const row = this.db.prepare("SELECT record FROM agent_profiles WHERE id=?").get(id) as
      { record: string } | undefined;
    return row ? (JSON.parse(row.record) as AgentProfile) : null;
  }
  saveAgent(
    input: Omit<AgentProfile, "id" | "createdAt" | "updatedAt"> & { id?: string },
  ): AgentProfile {
    if (!input.name.trim() || input.name.length > 100 || input.instructions.length > 20000)
      throw new Error("Name is required (max 100) and instructions max 20000 characters");
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    const old = this.getAgent(id);
    const profile: AgentProfile = {
      ...input,
      id,
      name: input.name.trim(),
      enabled: id === "default" ? true : input.enabled,
      createdAt: old?.createdAt ?? now,
      updatedAt: now,
    };
    this.db
      .prepare(
        "INSERT INTO agent_profiles VALUES (?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record",
      )
      .run(id, JSON.stringify(profile));
    return profile;
  }
  deleteAgent(id: string) {
    if (id === "default") throw new Error("The default agent cannot be deleted");
    return this.db.prepare("DELETE FROM agent_profiles WHERE id=?").run(id).changes > 0;
  }
  close() {
    this.db.close();
  }
}
