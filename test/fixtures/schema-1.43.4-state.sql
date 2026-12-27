CREATE TABLE credentials(organization_id TEXT PRIMARY KEY,access_token TEXT NOT NULL,refresh_token TEXT,expires_at INTEGER);
CREATE TABLE linear_webhook_inbox(delivery_id TEXT PRIMARY KEY,payload TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
CREATE TABLE linear_work_sessions(session_id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,issue_id TEXT NOT NULL);
CREATE TABLE linear_execution_replies(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,delivered INTEGER NOT NULL DEFAULT 0);
