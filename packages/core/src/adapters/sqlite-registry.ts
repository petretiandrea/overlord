import type { SqliteDatabase } from "./sqlite-database.js";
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
import type { RuntimeCatalog } from "../domain/runtimes.js";
import { isDeepStrictEqual } from "node:util";

/** The agent every installation has: it can be edited, never disabled or deleted. */
export const DEFAULT_AGENT_ID = "default";

/** What a definition says, without its place in the version history. */
function contentOf(entity: RegistryEntity) {
  return { ...entity, version: 0, state: "draft" };
}

/**
 * Durable agent registry (ADR 0019). Versions are immutable: a save always creates the next draft version, a
 * state change touches only the state. An agent can be activated only when its references resolve.
 */
export class SqliteRegistryRepository {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly runtimes: RuntimeCatalog,
  ) {}

  /** Repositories the administrator saved to browse for skills ("owner/repo" or "owner/repo@ref"). */
  listSources(): string[] {
    return (
      this.database.connection
        .prepare("SELECT source FROM registry_sources ORDER BY added_at, source")
        .all() as {
        source: string;
      }[]
    ).map((row) => row.source);
  }

  addSource(source: string): void {
    this.database.connection
      .prepare("INSERT OR IGNORE INTO registry_sources(source, added_at) VALUES (?, ?)")
      .run(source, new Date().toISOString());
  }

  removeSource(source: string): void {
    this.database.connection.prepare("DELETE FROM registry_sources WHERE source = ?").run(source);
  }

  /** Validates the definition and stores it as the next draft version of its id. */
  create(input: unknown): RegistryEntity {
    const parsed = validateEntity(input, this.runtimes);
    return this.database.connection
      .transaction(() => {
        const row = this.database.connection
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
        ? this.database.connection
            .prepare(
              "SELECT record FROM registry_entities WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1",
            )
            .get(kind, id)
        : this.database.connection
            .prepare("SELECT record FROM registry_entities WHERE kind=? AND id=? AND version=?")
            .get(kind, id, version)
    ) as { record: string } | undefined;
    return row ? this.read<K>(row.record) : undefined;
  }

  /** Every version of every entity of a kind, optionally one state only. */
  list<K extends RegistryKind>(kind: K, state?: RegistryState): Entity<K>[] {
    const rows = (
      state === undefined
        ? this.database.connection
            .prepare("SELECT record FROM registry_entities WHERE kind=? ORDER BY id, version")
            .all(kind)
        : this.database.connection
            .prepare(
              "SELECT record FROM registry_entities WHERE kind=? AND state=? ORDER BY id, version",
            )
            .all(kind, state)
    ) as { record: string }[];
    return rows.map((row) => this.read<K>(row.record));
  }

  /** draft → active → retired. Activating an agent needs every reference to resolve to a non-draft version. */
  setState(kind: RegistryKind, id: string, version: number, to: RegistryState): RegistryEntity {
    return this.database.connection
      .transaction(() => {
        const entity = this.get(kind, id, version);
        if (!entity) throw new RegistryError("invalid", `Unknown ${kind} ${id} version ${version}`);
        const state = transitionState(entity.state, to);
        if (
          kind === "agent" &&
          id === DEFAULT_AGENT_ID &&
          entity.state === "active" &&
          to === "retired" &&
          !this.list("agent", "active").some((a) => a.id === id && a.version !== version)
        )
          throw new RegistryError("in_use", "The default agent cannot be disabled");
        if (entity.kind === "agent" && to === "active") this.resolve(entity);
        const next = { ...entity, state } as RegistryEntity;
        this.write(next);
        return next;
      })
      .immediate();
  }

  /**
   * Saves a definition as the version to use from now on: the next version, already active. Saving what is
   * already the newest active version changes nothing. All or nothing: an unresolved reference stores no draft.
   */
  publish(input: unknown): RegistryEntity {
    const parsed = validateEntity(input, this.runtimes);
    return this.database.connection
      .transaction(() => {
        const current = this.list(parsed.kind, "active")
          .filter((entity) => entity.id === parsed.id)
          .at(-1);
        if (current && isDeepStrictEqual(contentOf(current), contentOf(parsed))) return current;
        const draft = this.create(input);
        return this.setState(draft.kind, draft.id, draft.version, "active");
      })
      .immediate();
  }

  /** Disables an entity: every version of it that is not retired yet becomes retired. */
  retire(kind: RegistryKind, id: string): void {
    this.database.connection
      .transaction(() => {
        for (const entity of this.list(kind))
          if (entity.id === id && entity.state !== "retired")
            this.setState(kind, id, entity.version, "retired");
      })
      .immediate();
  }

  /** What names an agent: Profiles are given by their store, Works and Tasks are read here. */
  agentUsage(
    id: string,
    profiles: readonly { coordinator: string; allowedAgents: readonly string[] }[],
  ): { profiles: number; works: number } {
    const works = this.database.connection
      .prepare(
        `SELECT count(*) FROM (
           SELECT id FROM orchestration_works WHERE json_extract(snapshot,'$.route.agent.id')=?
           UNION SELECT work_id FROM orchestration_tasks WHERE json_extract(record,'$.agentRef.id')=?)`,
      )
      .pluck()
      .get(id, id) as number;
    return {
      profiles: profiles.filter(
        (profile) => profile.coordinator === id || profile.allowedAgents.includes(id),
      ).length,
      works,
    };
  }

  /** Removes an agent nothing names: one that is in use can only be disabled. */
  deleteAgent(
    id: string,
    profiles: Parameters<SqliteRegistryRepository["agentUsage"]>[1],
  ): boolean {
    return this.database.connection
      .transaction(() => {
        if (id === DEFAULT_AGENT_ID)
          throw new RegistryError("in_use", "The default agent cannot be deleted");
        const usage = this.agentUsage(id, profiles);
        if (usage.profiles || usage.works)
          throw new RegistryError(
            "in_use",
            "Agent used by Profiles or Works; disable it or remove it from unused Profiles first",
          );
        return (
          this.database.connection
            .prepare("DELETE FROM registry_entities WHERE kind='agent' AND id=?")
            .run(id).changes > 0
        );
      })
      .immediate();
  }

  /** A new installation starts with one general agent. */
  ensureDefaultAgent(): void {
    this.database.connection
      .transaction(() => {
        if (this.get("agent", DEFAULT_AGENT_ID)) return;
        this.publish({
          kind: "agent",
          id: DEFAULT_AGENT_ID,
          name: "Agente generale",
          role: "general",
          runtime: this.runtimes.defaultId,
          instructions: "",
          capabilities: ["terminal", "filesystem", "git"],
        });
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

  private read<K extends RegistryKind>(record: string): Entity<K> {
    const entity = JSON.parse(record) as RegistryEntity;
    // Agents carried over from before the registry may have selected no engine: they keep the default one.
    if (entity.kind === "agent") entity.runtime ||= this.runtimes.defaultId;
    return entity as Entity<K>;
  }

  private write(entity: RegistryEntity): void {
    this.database.connection
      .prepare(
        `INSERT INTO registry_entities(kind,id,version,state,record) VALUES (?,?,?,?,?)
         ON CONFLICT(kind,id,version) DO UPDATE SET state=excluded.state, record=excluded.record`,
      )
      .run(entity.kind, entity.id, entity.version, entity.state, JSON.stringify(entity));
  }
}

type Entity<K extends RegistryKind> = K extends "agent"
  ? RegistryAgent
  : K extends "skill"
    ? RegistrySkill
    : RegistryTool;
