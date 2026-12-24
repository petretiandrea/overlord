import Database from "better-sqlite3";
import {
  RegistryError,
  findAgents,
  resolveAgent,
  transitionState,
  validateEntity,
  type AgentQuery,
  type RegistryAgent,
  type RegistryEntity,
  type RegistryKind,
  type RegistrySkill,
  type RegistryState,
  type RegistryTool,
  type ResolvedAgent,
} from "../domain/registry.js";

/**
 * Durable agent registry (ADR 0019). Versions are immutable: a save always creates the next draft version, a
 * state change touches only the state. An agent can be activated only when its references resolve.
 */
export class SqliteRegistryRepository {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS registry_entities (
        kind TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL,
        record TEXT NOT NULL, PRIMARY KEY (kind, id, version)
      );
      CREATE TABLE IF NOT EXISTS registry_sources (
        source TEXT PRIMARY KEY, added_at TEXT NOT NULL
      );
    `);
  }

  /** Repositories the administrator saved to browse for skills ("owner/repo" or "owner/repo@ref"). */
  listSources(): string[] {
    return (
      this.db.prepare("SELECT source FROM registry_sources ORDER BY added_at, source").all() as {
        source: string;
      }[]
    ).map((row) => row.source);
  }

  addSource(source: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO registry_sources(source, added_at) VALUES (?, ?)")
      .run(source, new Date().toISOString());
  }

  removeSource(source: string): void {
    this.db.prepare("DELETE FROM registry_sources WHERE source = ?").run(source);
  }

  /** Validates the definition and stores it as the next draft version of its id. */
  create(input: unknown): RegistryEntity {
    const parsed = validateEntity(input);
    return this.db
      .transaction(() => {
        const row = this.db
          .prepare("SELECT MAX(version) AS v FROM registry_entities WHERE kind=? AND id=?")
          .get(parsed.kind, parsed.id) as { v: number | null };
        const entity: RegistryEntity = { ...parsed, version: (row.v ?? 0) + 1, state: "draft" };
        this.write(entity);
        return entity;
      })
      .immediate();
  }

  get<K extends RegistryKind>(kind: K, id: string, version?: number): Entity<K> | undefined {
    const row = (
      version === undefined
        ? this.db
            .prepare(
              "SELECT record FROM registry_entities WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1",
            )
            .get(kind, id)
        : this.db
            .prepare("SELECT record FROM registry_entities WHERE kind=? AND id=? AND version=?")
            .get(kind, id, version)
    ) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as Entity<K>) : undefined;
  }

  /** Every version of every entity of a kind, optionally one state only. */
  list<K extends RegistryKind>(kind: K, state?: RegistryState): Entity<K>[] {
    const rows = (
      state === undefined
        ? this.db
            .prepare("SELECT record FROM registry_entities WHERE kind=? ORDER BY id, version")
            .all(kind)
        : this.db
            .prepare(
              "SELECT record FROM registry_entities WHERE kind=? AND state=? ORDER BY id, version",
            )
            .all(kind, state)
    ) as { record: string }[];
    return rows.map((row) => JSON.parse(row.record) as Entity<K>);
  }

  /** draft → active → retired. Activating an agent needs every reference to resolve to a non-draft version. */
  setState(kind: RegistryKind, id: string, version: number, to: RegistryState): RegistryEntity {
    return this.db
      .transaction(() => {
        const entity = this.get(kind, id, version);
        if (!entity) throw new RegistryError("invalid", `Unknown ${kind} ${id} version ${version}`);
        const state = transitionState(entity.state, to);
        if (entity.kind === "agent" && to === "active") this.resolve(entity);
        const next = { ...entity, state } as RegistryEntity;
        this.write(next);
        return next;
      })
      .immediate();
  }

  find(query: AgentQuery): RegistryAgent[] {
    return findAgents(this.list("agent"), query);
  }

  /** Resolves an agent version (latest active when none is given) with its Skills and Tools. */
  resolveAgent(id: string, version?: number): ResolvedAgent {
    const agent =
      version === undefined
        ? findAgents(this.list("agent"), {}).find((candidate) => candidate.id === id)
        : this.get("agent", id, version);
    if (!agent) throw new RegistryError("unknown_reference", `Unknown agent ${id}`);
    return this.resolve(agent);
  }

  private resolve(agent: RegistryAgent): ResolvedAgent {
    return resolveAgent(agent, this.list("skill"), this.list("tool"));
  }

  private write(entity: RegistryEntity): void {
    this.db
      .prepare(
        `INSERT INTO registry_entities(kind,id,version,state,record) VALUES (?,?,?,?,?)
         ON CONFLICT(kind,id,version) DO UPDATE SET state=excluded.state, record=excluded.record`,
      )
      .run(entity.kind, entity.id, entity.version, entity.state, JSON.stringify(entity));
  }

  close(): void {
    this.db.close();
  }
}

type Entity<K extends RegistryKind> = K extends "agent"
  ? RegistryAgent
  : K extends "skill"
    ? RegistrySkill
    : RegistryTool;
