-- Separate empty staging database schema for Personal AI Hub (v0.5.0-staging).
-- Strictly isolated from any production or Minecraft database.

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'coordinator',
  status TEXT NOT NULL DEFAULT 'awaiting_execution',
  result TEXT,
  model_used TEXT,
  provider_used TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  mime_type TEXT NOT NULL DEFAULT 'text/plain',
  content TEXT NOT NULL,
  validation_json TEXT,
  source TEXT NOT NULL DEFAULT 'task',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Hashed session tokens only (raw cookie value is never stored).
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- Per-key login brute-force rate limits.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);

-- Atomic daily inference quota ledger (UTC YYYY-MM-DD).
CREATE TABLE IF NOT EXISTS daily_quota (
  day TEXT PRIMARY KEY,
  runs_used INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_kind ON artifacts(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
