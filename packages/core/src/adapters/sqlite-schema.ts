import { isDeepStrictEqual } from "node:util";
import type { Migration } from "./sqlite-migrations.js";

/**
 * Version 1: the tables of 1.43, when the database had no version yet. `IF NOT EXISTS` lets it adopt such a
 * database as it is. Released steps never change: a new column or table is a new step in the list below.
 */
const baseline: Migration = (db) => {
  db.exec(`
      CREATE TABLE IF NOT EXISTS agent_profiles (id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS orchestration_payloads (
        reference TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_works (
        id TEXT PRIMARY KEY,
        integration_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        UNIQUE(integration_id, provider, resource_type, resource_id)
      );
      CREATE TABLE IF NOT EXISTS orchestration_inbox (
        id TEXT PRIMARY KEY,
        integration_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_event_id TEXT NOT NULL,
        work_id TEXT REFERENCES orchestration_works(id),
        record TEXT NOT NULL,
        UNIQUE(integration_id, provider, provider_event_id)
      );
      CREATE TABLE IF NOT EXISTS orchestration_sessions (
        id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL UNIQUE REFERENCES orchestration_works(id),
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_inputs (
        id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES orchestration_works(id),
        event_id TEXT NOT NULL UNIQUE REFERENCES orchestration_inbox(id),
        sequence INTEGER NOT NULL,
        record TEXT NOT NULL,
        UNIQUE(work_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS orchestration_environment_leases (
        work_id TEXT NOT NULL, task_id TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (work_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS orchestration_workspace_instances (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL UNIQUE REFERENCES orchestration_works(id), record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_environments (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id), record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_allocations (
        execution_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id),
        environment_id TEXT NOT NULL REFERENCES orchestration_environments(id), status TEXT NOT NULL,
        task_id TEXT NOT NULL DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS orchestration_one_active_allocation_per_task
        ON orchestration_allocations(work_id, task_id) WHERE status IN ('allocating','active');
      CREATE TABLE IF NOT EXISTS orchestration_environment_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL, instance_id TEXT,
        action TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_persistent_scopes (
        tenant_id TEXT NOT NULL, principal_id TEXT NOT NULL, scope_key TEXT NOT NULL,
        work_id TEXT NOT NULL REFERENCES orchestration_works(id), record TEXT NOT NULL,
        PRIMARY KEY(tenant_id,principal_id,scope_key)
      );
      CREATE TABLE IF NOT EXISTS orchestration_executions (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id),
        status TEXT NOT NULL, available_at INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER,
        record TEXT NOT NULL, task_id TEXT NOT NULL DEFAULT ''
      );
      -- One pending execution per Work and Task; executions without a Task share the empty Task, so they stay serial.
      CREATE UNIQUE INDEX IF NOT EXISTS orchestration_one_pending_per_task
        ON orchestration_executions(work_id, task_id) WHERE status IN ('queued','provisioning','running');
      CREATE INDEX IF NOT EXISTS orchestration_execution_queue ON orchestration_executions(status,available_at);
      -- Sessions of explicit Tasks; the Work's own session (orchestration_sessions) serves the implicit Task.
      CREATE TABLE IF NOT EXISTS orchestration_task_sessions (
        work_id TEXT NOT NULL REFERENCES orchestration_works(id), task_id TEXT NOT NULL,
        id TEXT NOT NULL UNIQUE, record TEXT NOT NULL, PRIMARY KEY (work_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS orchestration_outbox (
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES orchestration_works(id),
        idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, available_at INTEGER NOT NULL,
        lease_owner TEXT, lease_until INTEGER, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS orchestration_outbox_queue ON orchestration_outbox(status,available_at);
      CREATE TABLE IF NOT EXISTS orchestration_work_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL REFERENCES orchestration_works(id), record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_plans (
        work_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_tasks (
        work_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, status TEXT NOT NULL,
        record TEXT NOT NULL, PRIMARY KEY (work_id, id)
      );
      CREATE INDEX IF NOT EXISTS orchestration_tasks_status ON orchestration_tasks(work_id, status);
      CREATE TABLE IF NOT EXISTS orchestration_approvals (
        key TEXT PRIMARY KEY, work_id TEXT NOT NULL, step TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS orchestration_approvals_work ON orchestration_approvals(work_id, step, at);
      CREATE TABLE IF NOT EXISTS orchestration_approval_reminders (
        work_id TEXT NOT NULL, step TEXT NOT NULL, revision INTEGER NOT NULL,
        waiting_since INTEGER NOT NULL, last_reminder_at INTEGER,
        PRIMARY KEY (work_id, step, revision)
      );
      CREATE TABLE IF NOT EXISTS registry_entities (
        kind TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL,
        record TEXT NOT NULL, PRIMARY KEY (kind, id, version)
      );
      CREATE TABLE IF NOT EXISTS registry_sources (
        source TEXT PRIMARY KEY, added_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_requirements (
        work_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY (work_id, id)
      );
      CREATE TABLE IF NOT EXISTS orchestration_profiles (
        id TEXT NOT NULL, version INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (id, version)
      );
      CREATE TABLE IF NOT EXISTS orchestration_intake_rules (
        id TEXT NOT NULL, version INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (id, version)
      );
      CREATE TABLE IF NOT EXISTS settings_sections (
        section TEXT PRIMARY KEY, version INTEGER NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, section TEXT NOT NULL, version INTEGER NOT NULL,
        revision INTEGER NOT NULL, before TEXT, after TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shared_agent_versions (
        agent_id TEXT NOT NULL, version INTEGER NOT NULL, fingerprint TEXT NOT NULL,
        definition TEXT NOT NULL, instructions TEXT NOT NULL, PRIMARY KEY(agent_id,version)
      );
  `);
};

/**
 * Version 2: reading what is live no longer depends on how much history there is. The states a query filters on
 * become indexed columns read from the JSON records, rows of one Work are found by index, and execution output,
 * the bulk of an execution, moves out of its record.
 */
const liveQueries: Migration = (db) => {
  db.exec(`
      ALTER TABLE orchestration_works ADD COLUMN status TEXT
        GENERATED ALWAYS AS (json_extract(snapshot, '$.status')) VIRTUAL;
      CREATE INDEX orchestration_works_status ON orchestration_works(status);
      ALTER TABLE orchestration_sessions ADD COLUMN status TEXT
        GENERATED ALWAYS AS (json_extract(record, '$.status')) VIRTUAL;
      CREATE INDEX orchestration_sessions_unclosed ON orchestration_sessions(work_id) WHERE status <> 'closed';
      ALTER TABLE orchestration_inbox ADD COLUMN status TEXT
        GENERATED ALWAYS AS (json_extract(record, '$.status')) VIRTUAL;
      CREATE INDEX orchestration_inbox_status ON orchestration_inbox(status);
      ALTER TABLE orchestration_environments ADD COLUMN state TEXT
        GENERATED ALWAYS AS (json_extract(record, '$.instance.state')) VIRTUAL;
      CREATE INDEX orchestration_environments_live ON orchestration_environments(id) WHERE state <> 'terminated';
      CREATE INDEX orchestration_environments_work ON orchestration_environments(work_id);
      CREATE INDEX orchestration_allocations_live ON orchestration_allocations(environment_id)
        WHERE status IN ('allocating','active');
      CREATE INDEX orchestration_allocations_environment ON orchestration_allocations(environment_id);
      CREATE INDEX orchestration_executions_work ON orchestration_executions(work_id);
      CREATE INDEX orchestration_outbox_work ON orchestration_outbox(work_id);
      CREATE INDEX orchestration_work_migrations_work ON orchestration_work_migrations(work_id);
      CREATE INDEX orchestration_tasks_by_status ON orchestration_tasks(status, work_id);
      CREATE TABLE orchestration_execution_outputs (
        execution_id TEXT PRIMARY KEY REFERENCES orchestration_executions(id), output TEXT NOT NULL
      );
  `);
  const ids = db.prepare("SELECT id FROM orchestration_executions").pluck().all() as string[];
  const read = db.prepare("SELECT record FROM orchestration_executions WHERE id=?").pluck();
  const write = db.prepare("UPDATE orchestration_executions SET record=? WHERE id=?");
  const keep = db.prepare("INSERT INTO orchestration_execution_outputs VALUES (?,?)");
  // One record at a time: a large history does not have to fit in memory.
  for (const id of ids) {
    const { output, ...record } = JSON.parse(read.get(id) as string) as { output?: string | null };
    if (typeof output === "string") keep.run(id, output);
    write.run(JSON.stringify(record), id);
  }
};

/**
 * Version 3: channels, webhooks and schedules stop naming an agent and environment, and are routed by Intake
 * rules. What each saved source named becomes a Team and a rule, so it keeps running the same way.
 */
const channelRouting: Migration = (db) => {
  const stored = db
    .prepare("SELECT value FROM settings_sections WHERE section='execution'")
    .pluck()
    .get() as string | undefined;
  if (!stored) return;
  type Source = Record<string, unknown> & { id?: string };
  const execution = JSON.parse(stored) as {
    maxFollowUps?: number;
    channels?: { github?: Source; slack?: Source };
    webhooks?: Source[];
    schedules?: Source[];
  };
  const latest = (table: string, id: string) => {
    const record = db
      .prepare(`SELECT record FROM ${table} WHERE id=? ORDER BY version DESC LIMIT 1`)
      .pluck()
      .get(id) as string | undefined;
    return record ? (JSON.parse(record) as Record<string, unknown>) : undefined;
  };
  const insert = (table: string, record: { id: string; version: number }) =>
    db
      .prepare(`INSERT INTO ${table}(id,version,record) VALUES (?,?,?)`)
      .run(record.id, record.version, JSON.stringify(record));
  const freeId = (table: string, base: string) => {
    let id = base;
    for (let n = 2; latest(table, id); n++) id = `${base}-${n}`;
    return id;
  };
  const teams = new Map<string, string>();
  const adopt = (source: Source, name: string, integrationId: string) => {
    const { agentId, environmentId, profileId } = source;
    delete source.agentId;
    delete source.environmentId;
    delete source.workspaceId;
    delete source.profileId;
    if (typeof agentId !== "string" || typeof environmentId !== "string") return;
    const preset =
      typeof profileId === "string" ? latest("orchestration_profiles", profileId) : undefined;
    const key = JSON.stringify([preset?.id, agentId, environmentId]);
    let team = teams.get(key);
    if (!team) {
      if (preset?.coordinator === agentId && preset.defaultEnvironment === environmentId)
        team = preset.id as string;
      else {
        team = freeId("orchestration_profiles", `intake-${name}`);
        insert("orchestration_profiles", {
          autonomy: {},
          allowedAgents: [],
          ...(execution.maxFollowUps !== undefined && {
            maxFeedbackCorrections: execution.maxFollowUps,
          }),
          ...preset,
          id: team,
          version: 1,
          name: `Intake: ${name}`,
          coordinator: agentId,
          defaultEnvironment: environmentId,
        } as { id: string; version: number });
      }
      teams.set(key, team);
    }
    insert("orchestration_intake_rules", {
      id: freeId("orchestration_intake_rules", name),
      version: 1,
      enabled: true,
      integrationId,
      match: {},
      priority: 0,
      profileId: team,
    } as { id: string; version: number });
  };
  if (execution.channels?.github) adopt(execution.channels.github, "github", "github");
  if (execution.channels?.slack) adopt(execution.channels.slack, "slack", "slack");
  for (const source of execution.webhooks ?? [])
    adopt(source, `webhook-${source.id}`, `webhook:${source.id}`);
  for (const source of execution.schedules ?? [])
    adopt(source, `schedule-${source.id}`, `schedule:${source.id}`);
  db.prepare("UPDATE settings_sections SET value=? WHERE section='execution'").run(
    JSON.stringify(execution),
  );
};

/**
 * Version 4: the registry becomes the only agent catalog (ADR 0030). Every console agent and each version a Work
 * pinned becomes a registry version, and those Works are pointed at it. Version numbers are kept, unless the
 * registry already has the id: then they follow its versions. An agent that selected no engine stores none.
 * The old tables are left as they are and no longer read.
 */
const agentRegistry: Migration = (db) => {
  type Definition = {
    name?: string;
    runtime: string;
    capabilities: string[];
    settings?: Record<string, string>;
    skills?: string[];
  };
  type Profile = {
    id: string;
    name: string;
    instructions?: string;
    enabled?: boolean;
    skills?: string[];
    agentSelection?: Record<string, string> | null;
  };
  const profiles = new Map(
    (db.prepare("SELECT record FROM agent_profiles").pluck().all() as string[])
      .map((record) => JSON.parse(record) as Profile)
      .map((profile) => [profile.id, profile]),
  );
  const ids = new Set([
    ...profiles.keys(),
    ...(db
      .prepare("SELECT DISTINCT agent_id FROM shared_agent_versions")
      .pluck()
      .all() as string[]),
  ]);
  const insert = db.prepare(
    "INSERT INTO registry_entities(kind,id,version,state,record) VALUES ('agent',?,?,?,?)",
  );
  const offsets = new Map<string, number>();
  for (const id of ids) {
    const offset = db
      .prepare("SELECT COALESCE(MAX(version),0) FROM registry_entities WHERE kind='agent' AND id=?")
      .pluck()
      .get(id) as number;
    offsets.set(id, offset);
    const released = db
      .prepare(
        "SELECT version,definition,instructions FROM shared_agent_versions WHERE agent_id=? ORDER BY version",
      )
      .all(id) as { version: number; definition: string; instructions: string }[];
    /** Model and effort are fields of a registry agent; any other declared setting stays a setting. */
    const fields = ({ model, effort, ...others }: Record<string, string>) => {
      const set = Object.fromEntries(Object.entries(others).filter(([, value]) => value));
      return {
        ...(model && { model }),
        ...(effort && { effort }),
        ...(Object.keys(set).length && { settings: set }),
      };
    };
    const content = (definition: Definition, instructions: string) => ({
      kind: "agent",
      id,
      name: definition.name ?? id,
      role: "general",
      runtime: definition.runtime,
      ...fields(definition.settings ?? {}),
      instructions,
      capabilities: definition.capabilities,
      skills: (definition.skills ?? []).map((skill) => ({ id: skill, version: "latest" })),
      tools: [],
    });
    const versions = released.map((row) => ({
      version: offset + row.version,
      ...content(JSON.parse(row.definition) as Definition, row.instructions),
    }));
    const profile = profiles.get(id);
    if (profile) {
      const { provider, ...settings } = profile.agentSelection ?? {};
      const last = versions.at(-1);
      const current = content(
        {
          name: profile.name,
          runtime: provider ?? last?.runtime ?? "",
          capabilities: ["terminal", "filesystem", "git"],
          settings,
          skills: profile.skills,
        },
        profile.instructions ?? "",
      );
      // An edit no Work has read yet has no released version: it becomes the next one.
      if (!last || !isDeepStrictEqual({ ...last, version: 0 }, { version: 0, ...current }))
        versions.push({ version: (last?.version ?? offset) + 1, ...current });
    }
    // Only the newest version of an enabled agent is assignable; a disabled or removed agent has none.
    const active = profile && (profile.enabled ?? true) ? versions.at(-1)?.version : undefined;
    for (const entity of versions) {
      const state = entity.version === active ? "active" : "retired";
      insert.run(id, entity.version, state, JSON.stringify({ ...entity, state }));
    }
  }
  const read = db.prepare("SELECT snapshot FROM orchestration_works WHERE id=?").pluck();
  const write = db.prepare("UPDATE orchestration_works SET snapshot=? WHERE id=?");
  for (const workId of db.prepare("SELECT id FROM orchestration_works").pluck().all() as string[]) {
    const work = JSON.parse(read.get(workId) as string) as {
      route?: {
        agent?: { id: string; version: number; instructionsRef: string; skills?: string[] };
      };
    };
    const agent = work.route?.agent;
    if (!agent?.instructionsRef?.startsWith("catalog:")) continue;
    const offset = offsets.get(agent.id);
    // A reference no released version backs was already refused at run time: leave it as it is.
    if (offset === undefined) continue;
    agent.version += offset;
    agent.instructionsRef = `registry:${encodeURIComponent(agent.id)}:${agent.version}`;
    delete agent.skills;
    write.run(JSON.stringify(work), workId);
  }
};

/** Version 5: the timed steps of each execution, apart from its record so that they can grow. */
const traceSpans: Migration = (db) => {
  db.exec(`
    CREATE TABLE trace_spans (
      id TEXT PRIMARY KEY, work_id TEXT NOT NULL, execution_id TEXT NOT NULL, record TEXT NOT NULL
    );
    CREATE INDEX trace_spans_work ON trace_spans(work_id);
    CREATE INDEX trace_spans_execution ON trace_spans(execution_id);
  `);
};

/** Schema of `execution.db`, shared by every store that opens it. */
export const EXECUTION_MIGRATIONS: readonly Migration[] = [
  baseline,
  liveQueries,
  channelRouting,
  agentRegistry,
  traceSpans,
];
