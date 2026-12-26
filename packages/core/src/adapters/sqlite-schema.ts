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

/** Schema of `execution.db`, shared by every store that opens it. */
export const EXECUTION_MIGRATIONS: readonly Migration[] = [baseline];
