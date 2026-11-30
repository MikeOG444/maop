/**
 * SQLite schema for the shared task record.
 * Everything agents coordinate through lives here (guiding principle 3).
 */
export const SCHEMA_VERSION = 5

export const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL DEFAULT 'default',
  parent_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  role TEXT,
  verify_role TEXT NOT NULL DEFAULT 'verifier',
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  scope TEXT NOT NULL DEFAULT '{}',
  deps TEXT NOT NULL DEFAULT '[]',
  context TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  attempts INTEGER NOT NULL DEFAULT 0,
  verify_attempts INTEGER NOT NULL DEFAULT 0,
  requires_ack INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'intake',
  run_after TEXT,
  blocked_reason TEXT,
  superseded_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  size TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  children TEXT NOT NULL DEFAULT '[]',
  stop_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plans_task ON plans(task_id, created_at);

CREATE TABLE IF NOT EXISTS task_revisions (
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  spec TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, revision)
);

CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  step TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL,
  role_version TEXT,
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  session_id TEXT,
  claimed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);
-- One active claim per task+step, ever. This is the atomic-claim guarantee.
CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_active
  ON claims(task_id, step) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_claims_task ON claims(task_id, claimed_at);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  task_id TEXT,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  artifact TEXT NOT NULL,
  checks TEXT NOT NULL DEFAULT '[]',
  unresolved TEXT NOT NULL DEFAULT '[]',
  evidence TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_task ON deliveries(task_id, created_at);

CREATE TABLE IF NOT EXISTS verifications (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  delivery_id TEXT,
  verdict TEXT NOT NULL,
  criteria TEXT NOT NULL DEFAULT '[]',
  evidence TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verifications_task ON verifications(task_id, created_at);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  kind TEXT NOT NULL DEFAULT 'decision',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT 'null',
  payload_hash TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  decided_by TEXT,
  decided_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, created_at);

CREATE TABLE IF NOT EXISTS checkpoints (
  task_id TEXT NOT NULL,
  step TEXT NOT NULL,
  data TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, step)
);

CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  roles TEXT NOT NULL DEFAULT '[]',
  runner TEXT NOT NULL DEFAULT 'mock',
  status TEXT NOT NULL DEFAULT 'online',
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS external_actions (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT 'null',
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  decision_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_status ON external_actions(status, created_at);

CREATE TABLE IF NOT EXISTS role_pins (
  name TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  step TEXT NOT NULL,
  role TEXT NOT NULL,
  role_version TEXT,
  agent_id TEXT NOT NULL,
  runner TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,
  turns INTEGER,
  duration_ms INTEGER,
  outcome_status TEXT NOT NULL,
  transition TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_role ON runs(role, created_at);

-- v5: the project registry. id is the slug stored in tasks.project, so every
-- task ever recorded attaches to its project without rewriting rows.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT,
  source TEXT NOT NULL DEFAULT 'legacy',
  remote_url TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  retention_days INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_path ON projects(path) WHERE path IS NOT NULL;

-- v5: owner settings shared by the CLI and the dashboard (e.g. projectsFolder).
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project, state);
`

/**
 * Columns added after a table first shipped. CREATE TABLE IF NOT EXISTS never
 * alters an existing table, so each is added with a guarded ALTER TABLE on
 * every open, building fresh and upgraded databases the same way.
 */
export const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  // v3: the handoff contract
  { table: 'tasks', column: 'deliverable', ddl: `deliverable TEXT NOT NULL DEFAULT ''` },
  { table: 'task_revisions', column: 'kind', ddl: `kind TEXT NOT NULL DEFAULT 'spec'` },
  { table: 'verifications', column: 'subject', ddl: `subject TEXT` },
  // v4: the durable work tree
  { table: 'tasks', column: 'lineage', ddl: `lineage TEXT` },
  { table: 'tasks', column: 'plan_key', ddl: `plan_key TEXT` },
  { table: 'tasks', column: 'plan_spec_hash', ddl: `plan_spec_hash TEXT` },
  { table: 'tasks', column: 'closing', ddl: `closing TEXT` },
]

/** Indexes over ADDED_COLUMNS, created once the columns exist. */
export const ADDED_INDEXES_SQL = /* sql */ `
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_plan_key ON tasks(parent_id, plan_key) WHERE plan_key IS NOT NULL;
`
