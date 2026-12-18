// SQLite schema & versioned forward migrations.
// Fresh databases initialize directly at SCHEMA_VERSION; existing databases at >= MIN_MIGRATABLE_VERSION
// take a WAL-consistent rolling backup and run sequential transactional migrations up to SCHEMA_VERSION.
import { totalmem } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  applySchemaAndMigrations,
  listAppliedMigrations,
  type MigrationProgressEvent,
  type OpenDbOptions,
  SCHEMA_MIGRATIONS_TABLE_SQL,
  type SchemaMigration,
  validateMigrationChain,
  verifyLedger,
} from "./migrations.ts";
import { SCHEDULING_SCHEMA } from "./scheduling.ts";
import {
  assertCanInitialize,
  assertDatabasePresent,
  preflightUpgradeBackup,
  readDatabaseIdentity,
} from "./upgrade-backup.ts";

export type { MigrationProgressEvent, OpenDbOptions, SchemaMigration };
export { listAppliedMigrations };

export type Db = Database.Database & {
  snapshotRevision(): number;
  historyRevision(): number;
  stmt<P extends unknown[] = unknown[], R = unknown>(sql: string): Database.Statement<P, R>;
};

export const MIN_MIGRATABLE_VERSION = 17;
export const SCHEMA_VERSION = 34;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Scales SQLite mmap_size conservatively to host RAM so 8–16 GiB laptops avoid memory-pressure paging. */
export function resolveSqliteMmapBytes(totalMemBytes: number = totalmem()): number {
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 8 * GIB) return 64 * MIB;
  if (totalMemBytes <= 16 * GIB) return 128 * MIB;
  if (totalMemBytes <= 32 * GIB) return 256 * MIB;
  return 512 * MIB;
}

const MAX_CACHED_STMTS = 512;
const stmtCaches = new WeakMap<Database.Database, Map<string, Database.Statement<unknown[], unknown>>>();

function prepareCached<P extends unknown[] = unknown[], R = unknown>(
  db: Database.Database,
  sql: string,
): Database.Statement<P, R> {
  let cache = stmtCaches.get(db);
  if (!cache) {
    cache = new Map();
    stmtCaches.set(db, cache);
  }
  const hit = cache.get(sql);
  if (hit) {
    // Promote on hit for true LRU eviction of rarely-used dynamic SQL statements.
    cache.delete(sql);
    cache.set(sql, hit);
    return hit as Database.Statement<P, R>;
  }
  const compiled = db.prepare(sql);
  cache.set(sql, compiled);
  if (cache.size > MAX_CACHED_STMTS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return compiled as Database.Statement<P, R>;
}

// Keep the predicate identical to the partial index. One malformed row must not hide other approvals.
const pendingAgentFilter = `archived = 0 AND
  CASE WHEN json_valid(data) THEN json_extract(data, '$.attention') END IN ('approval', 'question')`;

export function countPendingAgents(db: Db): number {
  return db.stmt<[], { n: number }>(`SELECT COUNT(*) AS n FROM agents WHERE ${pendingAgentFilter}`).get()?.n ?? 0;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS host_identity (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  id TEXT NOT NULL,
  data_epoch TEXT NOT NULL,
  private_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  grant_id TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS device_invites_expires ON device_invites(expires_at, grant_id);
CREATE TABLE IF NOT EXISTS device_grants (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS receipt_bindings (
  command_id TEXT PRIMARY KEY,
  authority_id TEXT NOT NULL,
  digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  personal INTEGER NOT NULL,
  group_key TEXT,
  avatar TEXT,
  worktree_bootstrap TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  host_id TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  role TEXT,
  origin_workspace_id TEXT,
  created_by_agent_id TEXT,
  linked_agent_id TEXT,
  base_ref TEXT,
  avatar TEXT,
  worktree_bootstrap TEXT,
  archived INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (host_id, path)
);
CREATE INDEX IF NOT EXISTS workspaces_project ON workspaces(project_id);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  executor TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'idle',
  archived INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  native_executor TEXT,
  native_id TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  has_diff INTEGER NOT NULL DEFAULT 0,
  has_error INTEGER NOT NULL DEFAULT 0,
  modified_files TEXT,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agents_workspace ON agents(workspace_id);
CREATE INDEX IF NOT EXISTS agents_archived_state ON agents(archived, state);
CREATE INDEX IF NOT EXISTS agents_pending_attention ON agents(archived) WHERE ${pendingAgentFilter};
CREATE INDEX IF NOT EXISTS agents_updated_desc ON agents(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agents_archived_updated ON agents(archived, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agents_ws_updated ON agents(workspace_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agents_ws_archived_updated ON agents(workspace_id, archived, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agents_exec_updated ON agents(executor, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agents_native_ref ON agents(native_executor, native_id) WHERE native_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS agent_native_sessions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  executor TEXT NOT NULL,
  native_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, executor, native_id)
);
CREATE INDEX IF NOT EXISTS agent_native_sessions_ref ON agent_native_sessions(executor, native_id);
CREATE TABLE IF NOT EXISTS library_entries (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS library_entry_revisions (
  entry_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (entry_id, revision)
);
CREATE TABLE IF NOT EXISTS library_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_preferences (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS library_native_applied (
  id TEXT PRIMARY KEY,
  executor TEXT NOT NULL,
  kind TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS library_native_applied_exec ON library_native_applied(executor, kind);
CREATE TABLE IF NOT EXISTS library_adoptions (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  idx INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS turns_agent ON turns(agent_id, idx);
CREATE INDEX IF NOT EXISTS turns_status ON turns(status);
CREATE INDEX IF NOT EXISTS turns_agent_idx_desc ON turns(agent_id, idx DESC);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  kind TEXT NOT NULL DEFAULT '',
  status TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_agent ON items(agent_id);
CREATE INDEX IF NOT EXISTS items_agent_turn ON items(agent_id, turn_id);
CREATE INDEX IF NOT EXISTS items_agent_kind ON items(agent_id, kind);
CREATE INDEX IF NOT EXISTS items_kind_status ON items(kind, status, agent_id);
CREATE INDEX IF NOT EXISTS items_delegation ON items(agent_id, json_extract(data, '$.assignmentId')) WHERE kind = 'delegation';
CREATE INDEX IF NOT EXISTS items_cross_question ON items(agent_id, json_extract(data, '$.questionId')) WHERE kind = 'cross_question';
CREATE INDEX IF NOT EXISTS items_turn_order ON items(agent_id, turn_id, json_extract(data, '$.order'));
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS receipts (
  command_id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS browser_sessions (
  id_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS companion_defaults (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companions (
  companion_id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  workspace_path TEXT UNIQUE NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_messages (
  message_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  turn_id TEXT,
  matter_id TEXT,
  role TEXT NOT NULL,
  intent TEXT,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  UNIQUE(companion_id, seq)
);
CREATE INDEX IF NOT EXISTS companion_messages_companion_seq ON companion_messages(companion_id, seq DESC);
CREATE INDEX IF NOT EXISTS companion_messages_companion_matter_seq ON companion_messages(companion_id, matter_id, seq);
CREATE INDEX IF NOT EXISTS companion_messages_companion_question ON companion_messages(companion_id) WHERE intent = 'question';
CREATE INDEX IF NOT EXISTS companion_messages_companion_created ON companion_messages(companion_id, created_at DESC);
CREATE TABLE IF NOT EXISTS companion_artifacts (
  artifact_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_artifacts_companion_msg ON companion_artifacts(companion_id, message_id);
CREATE INDEX IF NOT EXISTS companion_artifacts_companion_turn ON companion_artifacts(companion_id, turn_id);
CREATE TABLE IF NOT EXISTS companion_turns (
  turn_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  priority TEXT NOT NULL,
  status TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  ended_at INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_turns_companion_queued ON companion_turns(companion_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS companion_turns_status_queued ON companion_turns(status, queued_at);
CREATE TABLE IF NOT EXISTS companion_publish_ops (
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  op_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(companion_id, op_id)
);
CREATE TABLE IF NOT EXISTS companion_workers (
  worker_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  matter_id TEXT,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_workers_companion_updated ON companion_workers(companion_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS companion_workers_companion_status ON companion_workers(companion_id, status);
CREATE TABLE IF NOT EXISTS companion_delegations (
  delegation_id TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  from_host_id TEXT NOT NULL,
  from_companion_id TEXT NOT NULL,
  to_host_id TEXT NOT NULL,
  to_companion_id TEXT NOT NULL,
  op_id TEXT,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS companion_delegations_from_op ON companion_delegations(from_host_id, from_companion_id, op_id) WHERE op_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS companion_delegations_updated ON companion_delegations(updated_at DESC);
CREATE INDEX IF NOT EXISTS companion_delegations_from_companion ON companion_delegations(from_companion_id, status);
CREATE INDEX IF NOT EXISTS companion_delegations_to_companion ON companion_delegations(to_companion_id, status);
CREATE TABLE IF NOT EXISTS companion_matters (
  matter_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  UNIQUE(companion_id, slug)
);
CREATE TABLE IF NOT EXISTS companion_memory_stats (
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  last_accessed_at INTEGER NOT NULL,
  access_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (companion_id, rel_path)
);
CREATE INDEX IF NOT EXISTS companion_memory_stats_recent ON companion_memory_stats(companion_id, last_accessed_at DESC);
CREATE TABLE IF NOT EXISTS companion_memory_runs (
  run_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_memory_runs_companion_created ON companion_memory_runs(companion_id, created_at DESC);
CREATE TABLE IF NOT EXISTS companion_triggers (
  trigger_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  public_hook_id TEXT UNIQUE,
  enabled INTEGER NOT NULL,
  data TEXT NOT NULL,
  UNIQUE(companion_id, slug)
);
CREATE TABLE IF NOT EXISTS companion_trigger_runs (
  run_id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  event_id TEXT,
  outcome TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_trigger_runs_dedup ON companion_trigger_runs(companion_id, trigger_id, event_id);
CREATE INDEX IF NOT EXISTS companion_trigger_runs_companion_created ON companion_trigger_runs(companion_id, created_at DESC);
CREATE TABLE IF NOT EXISTS companion_notification_rules (
  rule_id TEXT PRIMARY KEY,
  companion_id TEXT UNIQUE REFERENCES companions(companion_id) ON DELETE CASCADE,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_notification_deliveries (
  delivery_id TEXT PRIMARY KEY,
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_notification_deliveries_companion_created ON companion_notification_deliveries(companion_id, created_at DESC);
CREATE TABLE IF NOT EXISTS worktree_operations (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS worktree_operations_created ON worktree_operations(created_at DESC);
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  coordination_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS assignments_coordination ON assignments(coordination_id);
CREATE INDEX IF NOT EXISTS assignments_active_parent ON assignments(json_extract(data, '$.fromAgent.agentId')) WHERE json_extract(data, '$.status') NOT IN ('completed', 'failed', 'cancelled');
CREATE INDEX IF NOT EXISTS assignments_active_tree ON assignments(coordination_id) WHERE json_extract(data, '$.status') NOT IN ('completed', 'failed', 'cancelled');
CREATE INDEX IF NOT EXISTS assignments_target_agent ON assignments(json_extract(data, '$.toAgent.hostId'), json_extract(data, '$.toAgent.agentId')) WHERE json_extract(data, '$.toAgent.agentId') IS NOT NULL;
CREATE INDEX IF NOT EXISTS assignments_queued_workspace ON assignments(json_extract(data, '$.targetHostId'), json_extract(data, '$.targetWorkspaceId'), created_at) WHERE json_extract(data, '$.status') = 'queued';
CREATE TABLE IF NOT EXISTS agent_reports (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  coordination_id TEXT,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_reports_coordination ON agent_reports(coordination_id);
CREATE INDEX IF NOT EXISTS agent_reports_agent_created ON agent_reports(agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_reports_projection ON agent_reports(agent_id, coordination_id, json_extract(data, '$.assignmentId'), created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS cross_questions (
  id TEXT PRIMARY KEY,
  coordination_id TEXT,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cross_questions_coordination ON cross_questions(coordination_id);
CREATE TABLE IF NOT EXISTS peer_hosts (
  host_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT,
  sha256 TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  lqip TEXT,
  meta_json TEXT,
  bound_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_ws_hash ON attachments(workspace_id, sha256);
CREATE INDEX IF NOT EXISTS attachments_orphan ON attachments(bound_at, created_at);
CREATE INDEX IF NOT EXISTS attachments_sha256 ON attachments(sha256);
CREATE INDEX IF NOT EXISTS attachments_agent ON attachments(agent_id) WHERE agent_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS attachment_extractions (
  sha256 TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  text TEXT NOT NULL,
  summary TEXT,
  page_count INTEGER,
  sheet_names_json TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (sha256, extractor_version)
);
CREATE TABLE IF NOT EXISTS turn_checkpoints (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  files_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reverted_at INTEGER
);
CREATE INDEX IF NOT EXISTS turn_checkpoints_agent ON turn_checkpoints(agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS turn_checkpoints_turn ON turn_checkpoints(turn_id);
CREATE TABLE IF NOT EXISTS computer_sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT,
  workspace_id TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS computer_sessions_state_updated ON computer_sessions(state, updated_at DESC);
CREATE TABLE IF NOT EXISTS computer_audit_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  outcome TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS computer_audit_session ON computer_audit_events(session_id, created_at);
CREATE INDEX IF NOT EXISTS computer_audit_created ON computer_audit_events(created_at DESC);
CREATE TABLE IF NOT EXISTS computer_settings (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_browser_sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  agent_id TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runtime_browser_sessions_ws ON runtime_browser_sessions(workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS runtime_browser_sessions_state ON runtime_browser_sessions(state, updated_at DESC);
CREATE TABLE IF NOT EXISTS vault_credentials (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_profiles (
  id TEXT PRIMARY KEY,
  executor TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_profiles_executor ON agent_profiles(executor);
CREATE TABLE IF NOT EXISTS executor_bindings (
  id TEXT PRIMARY KEY,
  executor TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (executor, scope_kind, scope_id)
);
CREATE TABLE IF NOT EXISTS account_pools (
  id TEXT PRIMARY KEY,
  executor TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS account_pools_executor ON account_pools(executor);
CREATE TABLE IF NOT EXISTS account_pool_member_health (
  pool_id TEXT NOT NULL REFERENCES account_pools(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  status TEXT NOT NULL,
  cooldown_until INTEGER,
  last_error_code TEXT,
  last_error_message TEXT,
  last_rate_limited_at INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (pool_id, member_id)
);
CREATE TABLE IF NOT EXISTS turn_usage (
  turn_id TEXT PRIMARY KEY REFERENCES turns(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  context_window INTEGER,
  cost_usd REAL,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS turn_usage_agent ON turn_usage(agent_id, recorded_at);
CREATE INDEX IF NOT EXISTS turn_usage_recorded ON turn_usage(recorded_at DESC);
CREATE TABLE IF NOT EXISTS specs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_id TEXT,
  workspace_id TEXT,
  repo_key TEXT,
  storage_kind TEXT NOT NULL,
  root_path TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS specs_scope_status ON specs(scope, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS specs_workspace ON specs(workspace_id);
CREATE INDEX IF NOT EXISTS specs_repo ON specs(repo_key);
CREATE TABLE IF NOT EXISTS conv_fts_docs (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_key TEXT UNIQUE NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  turn_id TEXT,
  turn_idx INTEGER,
  item_id TEXT,
  kind TEXT NOT NULL,
  field_hint TEXT NOT NULL,
  context_label TEXT,
  created_at INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '',
  text_hash TEXT NOT NULL DEFAULT '',
  has_primary INTEGER NOT NULL DEFAULT 0,
  has_aux INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS conv_fts_docs_agent ON conv_fts_docs(agent_id, turn_idx);
CREATE INDEX IF NOT EXISTS conv_fts_docs_ws_created ON conv_fts_docs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS conv_fts_docs_created ON conv_fts_docs(created_at DESC);
CREATE INDEX IF NOT EXISTS conv_fts_docs_perm ON conv_fts_docs(kind) WHERE kind = 'permission_request';
CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts USING fts5(
  title,
  meta,
  content,
  content='',
  contentless_delete=1,
  tokenize='trigram'
);
CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts_aux USING fts5(
  aux,
  content='',
  contentless_delete=1,
  tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS remote_access_config (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_push_tokens (
  device_grant_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  token TEXT NOT NULL,
  device_label TEXT,
  muted_events_json TEXT NOT NULL DEFAULT '[]',
  locale TEXT,
  dnd_until INTEGER,
  quiet_hours_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_grant_id, token)
);
CREATE INDEX IF NOT EXISTS device_push_tokens_grant ON device_push_tokens(device_grant_id);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  priority TEXT NOT NULL,
  workspace_id TEXT,
  agent_id TEXT,
  companion_id TEXT,
  group_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  read_at INTEGER,
  dismissed_at INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_updated ON notifications(updated_at DESC);
CREATE INDEX IF NOT EXISTS notifications_active_updated ON notifications(updated_at DESC) WHERE dismissed_at IS NULL;
CREATE INDEX IF NOT EXISTS notifications_unread ON notifications(read_at, dismissed_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS notifications_agent ON notifications(agent_id);
CREATE INDEX IF NOT EXISTS notifications_group ON notifications(group_key);
CREATE TABLE IF NOT EXISTS agent_read_anchors (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  last_read_turn_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recent_tabs (
  tab_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  workspace_id TEXT,
  device_name TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recent_tabs_updated ON recent_tabs(updated_at DESC);
CREATE TABLE IF NOT EXISTS host_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_binding (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  control_plane_origin TEXT NOT NULL,
  account_id TEXT NOT NULL,
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  plan TEXT NOT NULL DEFAULT 'free',
  user_created_at INTEGER NOT NULL DEFAULT 0,
  entitlements_json TEXT,
  entitlements_jwt TEXT,
  jwks_json TEXT,
  bound_at INTEGER NOT NULL,
  last_heartbeat_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS genui_surfaces (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  workspace_id TEXT,
  turn_id TEXT,
  op_id TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  kind TEXT NOT NULL,
  libs_json TEXT NOT NULL,
  height_hint INTEGER,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS genui_surfaces_owner ON genui_surfaces(owner_kind, owner_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS genui_surfaces_owner_op ON genui_surfaces(owner_kind, owner_id, op_id) WHERE op_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS genui_surfaces_sha ON genui_surfaces(sha256);
CREATE INDEX IF NOT EXISTS genui_surfaces_workspace ON genui_surfaces(workspace_id) WHERE workspace_id IS NOT NULL;
${SCHEDULING_SCHEMA}
${SCHEMA_MIGRATIONS_TABLE_SQL}
`;

export const MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 18,
    name: "consolidate_v17_repairs_and_migration_ledger",
    up(db) {
      db.exec(SCHEMA);
      const browserSessionCols = new Set(
        (db.prepare("PRAGMA table_info(browser_sessions)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!browserSessionCols.has("label")) {
        db.exec("ALTER TABLE browser_sessions ADD COLUMN label TEXT NOT NULL DEFAULT ''");
      }
      if (!browserSessionCols.has("last_seen_at")) {
        db.exec("ALTER TABLE browser_sessions ADD COLUMN last_seen_at INTEGER");
      }
      const projectCols = new Set(
        (db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!projectCols.has("worktree_bootstrap")) {
        db.exec("ALTER TABLE projects ADD COLUMN worktree_bootstrap TEXT");
      }
      const workspaceCols = new Set(
        (db.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!workspaceCols.has("worktree_bootstrap")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN worktree_bootstrap TEXT");
      }
      db.exec(
        `INSERT OR IGNORE INTO agent_native_sessions (agent_id, executor, native_id, updated_at)
         SELECT id, native_executor, native_id, updated_at
         FROM agents
         WHERE native_executor IS NOT NULL AND native_id IS NOT NULL`,
      );
      const attachmentFks = db.prepare("PRAGMA foreign_key_list(attachments)").all() as Array<unknown>;
      if (attachmentFks.length > 0) {
        db.exec(`
          CREATE TABLE attachments_new (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            agent_id TEXT,
            sha256 TEXT NOT NULL,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            mime TEXT NOT NULL,
            size INTEGER NOT NULL,
            width INTEGER,
            height INTEGER,
            lqip TEXT,
            meta_json TEXT,
            bound_at INTEGER,
            created_at INTEGER NOT NULL
          );
          INSERT INTO attachments_new (
            id, workspace_id, agent_id, sha256, kind, name, mime, size,
            width, height, lqip, meta_json, bound_at, created_at
          )
          SELECT
            id, workspace_id, agent_id, sha256, kind, name, mime, size,
            width, height, lqip, meta_json, bound_at, created_at
          FROM attachments;
          DROP TABLE attachments;
          ALTER TABLE attachments_new RENAME TO attachments;
          CREATE INDEX IF NOT EXISTS attachments_ws_hash ON attachments(workspace_id, sha256);
          CREATE INDEX IF NOT EXISTS attachments_orphan ON attachments(bound_at, created_at);
          CREATE INDEX IF NOT EXISTS attachments_sha256 ON attachments(sha256);
          CREATE INDEX IF NOT EXISTS attachments_agent ON attachments(agent_id) WHERE agent_id IS NOT NULL;
        `);
      }
    },
  },
  {
    version: 19,
    name: "runtime_browser_sessions_and_grant_caps",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS runtime_browser_sessions (
          id TEXT PRIMARY KEY,
          workspace_id TEXT,
          agent_id TEXT,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS runtime_browser_sessions_ws ON runtime_browser_sessions(workspace_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS runtime_browser_sessions_state ON runtime_browser_sessions(state, updated_at DESC);
      `);
      const hasAgentGrants = Boolean(
        (
          db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'agent_grants'").get() as
            | { ok?: number }
            | undefined
        )?.ok,
      );
      if (!hasAgentGrants) return;
      const rows = db.prepare("SELECT agent_id, data FROM agent_grants").all() as Array<{
        agent_id: string;
        data: string;
      }>;
      const updateStmt = db.prepare("UPDATE agent_grants SET data = ? WHERE agent_id = ?");
      for (const row of rows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(row.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!Array.isArray(parsed.capabilities)) continue;
        const orig = parsed.capabilities.filter((c): c is string => typeof c === "string");
        const nextSet = new Set<string>();
        let changed = false;
        for (const cap of orig) {
          if (cap === "computer.browser") {
            nextSet.add("browser.observe");
            nextSet.add("browser.act");
            changed = true;
          } else {
            nextSet.add(cap);
          }
        }
        if (nextSet.has("terminal.use") && !nextSet.has("terminal.observe")) {
          nextSet.add("terminal.observe");
          changed = true;
        }
        if (nextSet.has("computer.observe") && !nextSet.has("browser.observe")) {
          nextSet.add("browser.observe");
          changed = true;
        }
        if (changed) {
          parsed.capabilities = [...nextSet];
          updateStmt.run(JSON.stringify(parsed), row.agent_id);
        }
      }
    },
  },
  {
    version: 20,
    name: "remove_goals",
    up(db) {
      db.exec("DROP TABLE IF EXISTS goals;");
      const hasEvents = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get() as { ok?: number } | undefined;
      if (hasEvents?.ok) {
        db.exec(
          `UPDATE events SET data = '{"type":"host.cursor"}' WHERE json_valid(data) = 1 AND json_extract(data, '$.type') IN ('goal.upserted', 'goal.cleared');`,
        );
      }
    },
  },
  {
    version: 21,
    name: "remove_agent_grants",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(
          (
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
              | { ok?: number }
              | undefined
          )?.ok,
        );

      const MUTATING_LEGACY_CAPS = new Set([
        "workspace.write",
        "workspace.register",
        "worktree.manage",
        "project.manage",
        "terminal.use",
        "agent.spawn",
        "agent.control",
        "schedule.manage",
        "schedule.trigger",
        "library.manage",
        "design.work",
        "spec.write",
        "spec.dispatch",
        "wiki.write",
        "wiki.generate",
        "browser.act",
        "computer.act",
        "computer.display",
        "computer.script",
        "computer.foreground",
        "cross_host.dispatch",
      ]);

      if (hasTable("agent_grants") && hasTable("agents")) {
        const rows = db
          .prepare(
            `SELECT g.agent_id, g.data AS grant_data, a.data AS agent_data
             FROM agent_grants g
             JOIN agents a ON a.id = g.agent_id`,
          )
          .all() as Array<{ agent_id: string; grant_data: string; agent_data: string }>;
        const updateAgent = db.prepare("UPDATE agents SET data = ? WHERE id = ?");
        for (const row of rows) {
          let grant: Record<string, unknown>;
          let agent: Record<string, unknown>;
          try {
            grant = JSON.parse(row.grant_data) as Record<string, unknown>;
            agent = JSON.parse(row.agent_data) as Record<string, unknown>;
          } catch {
            continue;
          }
          let changed = false;

          // Migrate internal domain fences (designWorkId / specScope / wikiScope) to agent.scopeFence.
          if (typeof grant.designWorkId === "string" && grant.designWorkId) {
            agent.scopeFence = { kind: "design", workId: grant.designWorkId };
            changed = true;
          } else if (grant.specScope && typeof grant.specScope === "object") {
            const s = grant.specScope as Record<string, unknown>;
            agent.scopeFence = {
              kind: "spec",
              allowedSourceIds: Array.isArray(s.allowedSourceIds) ? s.allowedSourceIds : [],
              allowedRelativePrefixes: Array.isArray(s.allowedRelativePrefixes) ? s.allowedRelativePrefixes : [],
              allowCodeWrite: Boolean(s.allowCodeWrite),
              changeId: typeof grant.specChangeId === "string" ? grant.specChangeId : null,
            };
            if (!s.allowCodeWrite) {
              agent.permissionMode = "read-only";
            }
            changed = true;
          } else if (grant.wikiScope && typeof grant.wikiScope === "object") {
            const w = grant.wikiScope as Record<string, unknown>;
            agent.scopeFence = {
              kind: "wiki",
              allowedBookIds: Array.isArray(w.allowedBookIds) ? w.allowedBookIds : [],
              allowCreatePages: typeof w.allowCreatePages === "boolean" ? w.allowCreatePages : true,
              allowOverwriteGenerated:
                typeof w.allowOverwriteGenerated === "boolean" ? w.allowOverwriteGenerated : true,
            };
            changed = true;
          } else if (Array.isArray(grant.capabilities)) {
            const caps = grant.capabilities.filter((c): c is string => typeof c === "string");
            const hasMutating = caps.some((c) => MUTATING_LEGACY_CAPS.has(c));
            if (!hasMutating) {
              agent.permissionMode = "read-only";
              changed = true;
            }
          }

          if (Array.isArray(grant.allowedPeerHostIds)) {
            const peers = grant.allowedPeerHostIds.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            );
            if (peers.length > 0) {
              agent.allowedPeerHostIds = peers;
              changed = true;
            }
          }

          if (changed) {
            updateAgent.run(JSON.stringify(agent), row.agent_id);
          }
        }
      }

      db.exec("DROP TABLE IF EXISTS agent_grants;");

      // Clean legacy grantPreset / capabilities / requiresAnyCapabilities from persisted Library entries.
      if (hasTable("library_entries")) {
        const cleanProfile = (p: Record<string, unknown>): boolean => {
          let dirty = false;
          if (typeof p.grantPreset === "string") {
            if (p.access === undefined) {
              p.access = p.grantPreset === "readonly" ? "read-only" : "workspace";
            }
            delete p.grantPreset;
            dirty = true;
          }
          if ("capabilities" in p) {
            delete p.capabilities;
            dirty = true;
          }
          if (Array.isArray(p.bundledSkills)) {
            for (const s of p.bundledSkills) {
              if (s && typeof s === "object" && "requiresAnyCapabilities" in s) {
                delete (s as Record<string, unknown>).requiresAnyCapabilities;
                dirty = true;
              }
            }
          }
          return dirty;
        };

        const rows = db.prepare("SELECT id, data FROM library_entries").all() as Array<{ id: string; data: string }>;
        const updateLib = db.prepare("UPDATE library_entries SET data = ? WHERE id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const resource = parsed.resource as Record<string, unknown> | undefined;
          if (!resource || typeof resource !== "object") continue;
          let changed = false;
          if (resource.kind === "profile") {
            changed = cleanProfile(resource) || changed;
          } else if (resource.kind === "suite") {
            if (Array.isArray(resource.profiles)) {
              for (const prof of resource.profiles) {
                if (prof && typeof prof === "object") {
                  changed = cleanProfile(prof as Record<string, unknown>) || changed;
                }
              }
            }
            if (Array.isArray(resource.sharedSkills)) {
              for (const s of resource.sharedSkills) {
                if (s && typeof s === "object" && "requiresAnyCapabilities" in s) {
                  delete (s as Record<string, unknown>).requiresAnyCapabilities;
                  changed = true;
                }
              }
            }
          } else if (resource.kind === "skill" && "requiresAnyCapabilities" in resource) {
            delete resource.requiresAnyCapabilities;
            changed = true;
          }
          if (changed) {
            updateLib.run(JSON.stringify(parsed), row.id);
          }
        }
      }

      // Strip legacy grantOverride from synced user preferences.
      if (hasTable("user_preferences")) {
        const rows = db.prepare("SELECT slot, data FROM user_preferences").all() as Array<{
          slot: number;
          data: string;
        }>;
        const updatePref = db.prepare("UPDATE user_preferences SET data = ? WHERE slot = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const root =
            parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
              ? (parsed.data as Record<string, unknown>)
              : parsed;
          const composer = root.composer as Record<string, unknown> | undefined;
          const orchByWs = composer?.orchByWorkspace as Record<string, unknown> | undefined;
          if (!orchByWs || typeof orchByWs !== "object") continue;
          let changed = false;
          for (const entry of Object.values(orchByWs)) {
            if (entry && typeof entry === "object" && "grantOverride" in entry) {
              delete (entry as Record<string, unknown>).grantOverride;
              changed = true;
            }
          }
          if (changed) {
            updatePref.run(JSON.stringify(parsed), row.slot);
          }
        }
      }
    },
  },
  {
    version: 22,
    name: "simplify_device_and_pet_grants",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(
          (
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
              | { ok?: number }
              | undefined
          )?.ok,
        );

      const OPERATE_LEGACY = new Set([
        "operate",
        "run",
        "answer",
        "stop",
        "configure",
        "terminal",
        "pet",
        "plans",
        "library",
        "projects",
        "worktrees",
      ]);
      const COMPUTER_LEGACY = new Set(["computer", "computer.view", "computer.control"]);
      const ADMIN_LEGACY = new Set(["admin", "register", "manage_software", "manage_auth"]);

      const migrateDeviceCaps = (rawCaps: unknown, dispatchIds: unknown): { caps: string[]; changed: boolean } => {
        if (!Array.isArray(rawCaps)) return { caps: ["read"], changed: false };
        const input = rawCaps.filter((c): c is string => typeof c === "string");
        const next = new Set<string>(["read"]);
        for (const c of input) {
          if (OPERATE_LEGACY.has(c)) next.add("operate");
          if (COMPUTER_LEGACY.has(c)) next.add("computer");
          if (ADMIN_LEGACY.has(c)) next.add("admin");
          if (c === "dispatch") next.add("dispatch");
        }
        if (Array.isArray(dispatchIds) && dispatchIds.length > 0) {
          next.add("dispatch");
        }
        const out = ["read", "operate", "computer", "admin", "dispatch"].filter((c) => next.has(c));
        const changed = out.length !== input.length || out.some((c, i) => input[i] !== c);
        return { caps: out, changed };
      };

      // 1. Migrate device_grants (16 legacy capabilities -> 5 converged capabilities).
      if (hasTable("device_grants")) {
        const rows = db.prepare("SELECT id, data FROM device_grants").all() as Array<{ id: string; data: string }>;
        const update = db.prepare("UPDATE device_grants SET data = ? WHERE id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const { caps, changed } = migrateDeviceCaps(parsed.capabilities, parsed.agentDispatchWorkspaceIds);
          if (changed) {
            parsed.capabilities = caps;
            update.run(JSON.stringify(parsed), row.id);
          }
        }
      }

      // 2. Migrate persisted peer_hosts bindings (binding.grant.capabilities).
      if (hasTable("peer_hosts")) {
        const rows = db.prepare("SELECT host_id, data FROM peer_hosts").all() as Array<{
          host_id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE peer_hosts SET data = ? WHERE host_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const binding = parsed.binding as Record<string, unknown> | undefined;
          const grant = binding?.grant as Record<string, unknown> | undefined;
          if (!grant || typeof grant !== "object") continue;
          const { caps, changed } = migrateDeviceCaps(grant.capabilities, grant.agentDispatchWorkspaceIds);
          if (changed) {
            grant.capabilities = caps;
            update.run(JSON.stringify(parsed), row.host_id);
          }
        }
      }

      // 3. Migrate pets: collapse 4-tier workspaceGrants -> 2-tier ("read-only" | "workspace") and fold connectorGrants into libraryBindings.
      if (hasTable("pets")) {
        const rows = db.prepare("SELECT pet_id, data FROM pets").all() as Array<{ pet_id: string; data: string }>;
        const update = db.prepare("UPDATE pets SET data = ? WHERE pet_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          let changed = false;
          if (Array.isArray(parsed.workspaceGrants)) {
            for (const g of parsed.workspaceGrants) {
              if (!g || typeof g !== "object") continue;
              const rec = g as Record<string, unknown>;
              if (rec.access === "readonly") {
                rec.access = "read-only";
                changed = true;
              } else if (rec.access === "write" || rec.access === "dispatch" || rec.access === "full") {
                rec.access = "workspace";
                changed = true;
              }
            }
          }
          if ("connectorGrants" in parsed) {
            const legacyConnectors = Array.isArray(parsed.connectorGrants) ? parsed.connectorGrants : [];
            const bindings = Array.isArray(parsed.libraryBindings)
              ? (parsed.libraryBindings as Array<Record<string, unknown>>)
              : [];
            const existingIds = new Set(
              bindings.map((b) => (typeof b?.entryId === "string" ? b.entryId : "")).filter(Boolean),
            );
            for (const c of legacyConnectors) {
              if (c && typeof c === "object") {
                const entryId = (c as Record<string, unknown>).libraryEntryId;
                if (typeof entryId === "string" && entryId && !existingIds.has(entryId)) {
                  bindings.push({ entryId, mode: "enable" });
                  existingIds.add(entryId);
                }
              }
            }
            parsed.libraryBindings = bindings;
            delete parsed.connectorGrants;
            changed = true;
          }
          if (changed) {
            update.run(JSON.stringify(parsed), row.pet_id);
          }
        }
      }
    },
  },
  {
    version: 23,
    name: "remove_wiki",
    disableForeignKeys: true,
    up(db) {
      const hasTable = (name: string) =>
        Boolean(
          (
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
              | { ok?: number }
              | undefined
          )?.ok,
        );

      // 1. Drop Wiki tables and legacy Wiki index.
      db.exec("DROP TABLE IF EXISTS wiki_jobs;");
      db.exec("DROP TABLE IF EXISTS wiki_books;");
      db.exec("DROP INDEX IF EXISTS doc_entries_source_commit;");

      // 2. Remove Wiki rows from shared Knowledge & FTS tables (preserving all Spec data).
      if (hasTable("doc_fts")) {
        db.exec("DELETE FROM doc_fts WHERE domain = 'wiki';");
      }
      if (hasTable("knowledge_sources")) {
        if (hasTable("doc_links")) {
          db.exec("DELETE FROM doc_links WHERE source_id IN (SELECT id FROM knowledge_sources WHERE domain = 'wiki');");
        }
        if (hasTable("doc_code_anchors")) {
          db.exec(
            "DELETE FROM doc_code_anchors WHERE source_id IN (SELECT id FROM knowledge_sources WHERE domain = 'wiki');",
          );
        }
        if (hasTable("doc_entries")) {
          db.exec(
            "DELETE FROM doc_entries WHERE source_id IN (SELECT id FROM knowledge_sources WHERE domain = 'wiki');",
          );
        }
        db.exec("DELETE FROM knowledge_sources WHERE domain = 'wiki';");
      }

      // 3. Slim down `doc_entries` table if legacy Wiki columns exist, preserving Spec index rows.
      if (hasTable("doc_entries")) {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(doc_entries)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (cols.has("lang") || cols.has("ownership") || cols.has("drift_status")) {
          const existingRows = db
            .prepare(
              "SELECT id, source_id, rel_path, title, content_sha256, size_bytes, mtime_ms, word_count, indexed_at, data FROM doc_entries",
            )
            .all() as Array<{
            id: string;
            source_id: string;
            rel_path: string;
            title: string;
            content_sha256: string;
            size_bytes: number;
            mtime_ms: number;
            word_count: number;
            indexed_at: number;
            data: string;
          }>;
          db.exec(`
            CREATE TABLE doc_entries_new (
              id TEXT PRIMARY KEY,
              source_id TEXT NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
              rel_path TEXT NOT NULL,
              title TEXT NOT NULL,
              content_sha256 TEXT NOT NULL,
              size_bytes INTEGER NOT NULL,
              mtime_ms REAL NOT NULL,
              word_count INTEGER NOT NULL,
              indexed_at INTEGER NOT NULL,
              data TEXT NOT NULL,
              UNIQUE (source_id, rel_path)
            );
          `);
          const insert = db.prepare(
            `INSERT INTO doc_entries_new
              (id, source_id, rel_path, title, content_sha256, size_bytes, mtime_ms, word_count, indexed_at, data)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const row of existingRows) {
            let nextData = row.data;
            try {
              const parsed = JSON.parse(row.data) as Record<string, unknown>;
              delete parsed.lang;
              delete parsed.ownership;
              delete parsed.sourceGlobs;
              delete parsed.sourceCommit;
              delete parsed.driftStatus;
              delete parsed.drift;
              nextData = JSON.stringify(parsed);
            } catch {
              // Keep raw row JSON if malformed; reader tolerates/reindexes.
            }
            insert.run(
              row.id,
              row.source_id,
              row.rel_path,
              row.title,
              row.content_sha256,
              row.size_bytes,
              row.mtime_ms,
              row.word_count,
              row.indexed_at,
              nextData,
            );
          }
          db.exec(`
            DROP TABLE doc_entries;
            ALTER TABLE doc_entries_new RENAME TO doc_entries;
            CREATE INDEX IF NOT EXISTS doc_entries_source ON doc_entries(source_id);
          `);
        }
      }

      // 4. Scrub legacy `wiki.*` event rows while preserving `events.seq`.
      if (hasTable("events")) {
        db.exec(
          `UPDATE events SET data = '{"type":"host.cursor"}'
           WHERE json_valid(data) = 1
             AND json_extract(data, '$.type') IN ('wiki.book.upserted', 'wiki.book.removed', 'wiki.job.upserted', 'wiki.drift.updated');`,
        );
      }

      // 5. Remove Wiki entries from recent_tabs.
      if (hasTable("recent_tabs")) {
        db.exec("DELETE FROM recent_tabs WHERE kind = 'wiki' OR tab_key LIKE 'wiki:%';");
      }

      // 6. Strip retired `scopeFence.kind === "wiki"` from persisted Agents.
      if (hasTable("agents")) {
        const rows = db.prepare("SELECT id, data FROM agents").all() as Array<{ id: string; data: string }>;
        const update = db.prepare("UPDATE agents SET data = ? WHERE id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const fence = parsed.scopeFence as Record<string, unknown> | null | undefined;
          if (fence && typeof fence === "object" && fence.kind === "wiki") {
            delete parsed.scopeFence;
            update.run(JSON.stringify(parsed), row.id);
          }
        }
      }

      // 7. Strip `affectedWikiBookIds` from Spec changes.
      if (hasTable("spec_changes")) {
        const rows = db.prepare("SELECT id, data FROM spec_changes").all() as Array<{ id: string; data: string }>;
        const update = db.prepare("UPDATE spec_changes SET data = ? WHERE id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          if ("affectedWikiBookIds" in parsed) {
            delete parsed.affectedWikiBookIds;
            update.run(JSON.stringify(parsed), row.id);
          }
        }
      }

      // 8. Strip retired `kind === "wiki"` refs from Pet messages and Orchestration assignments.
      if (hasTable("pet_messages")) {
        const rows = db.prepare("SELECT message_id, data FROM pet_messages").all() as Array<{
          message_id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE pet_messages SET data = ? WHERE message_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!Array.isArray(parsed.refs)) continue;
          const filtered = parsed.refs.filter(
            (r) => !(r && typeof r === "object" && (r as { kind?: unknown }).kind === "wiki"),
          );
          if (filtered.length !== parsed.refs.length) {
            parsed.refs = filtered;
            update.run(JSON.stringify(parsed), row.message_id);
          }
        }
      }
      if (hasTable("assignments")) {
        const rows = db.prepare("SELECT id, data FROM assignments").all() as Array<{ id: string; data: string }>;
        const update = db.prepare("UPDATE assignments SET data = ? WHERE id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const ctx = parsed.context as Record<string, unknown> | undefined;
          if (!ctx || !Array.isArray(ctx.refs)) continue;
          const filtered = ctx.refs.filter(
            (r) => !(r && typeof r === "object" && (r as { kind?: unknown }).kind === "wiki"),
          );
          if (filtered.length !== ctx.refs.length) {
            ctx.refs = filtered;
            update.run(JSON.stringify(parsed), row.id);
          }
        }
      }

      // 9. Clean `guidanceScenario: "wiki"`, `wikiBookCount`, and `ramulus-wiki` from persisted library adoptions.
      if (hasTable("library_adoptions")) {
        const rows = db.prepare("SELECT agent_id, data FROM library_adoptions").all() as Array<{
          agent_id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE library_adoptions SET data = ? WHERE agent_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          let changed = false;
          if (parsed.guidanceScenario === "wiki") {
            parsed.guidanceScenario = "default";
            changed = true;
          }
          if (parsed.envContext && typeof parsed.envContext === "object" && "wikiBookCount" in parsed.envContext) {
            delete (parsed.envContext as Record<string, unknown>).wikiBookCount;
            changed = true;
          }
          if (Array.isArray(parsed.skills)) {
            const nextSkills = parsed.skills.filter(
              (s) =>
                !(
                  s &&
                  typeof s === "object" &&
                  (s as { name?: unknown; source?: unknown }).name === "ramulus-wiki" &&
                  (s as { source?: unknown }).source === "builtin"
                ),
            );
            if (nextSkills.length !== parsed.skills.length) {
              parsed.skills = nextSkills;
              changed = true;
            }
          }
          if (changed) {
            update.run(JSON.stringify(parsed), row.agent_id);
          }
        }
      }

      // 10. Scrub `wiki` rail entries and `go-wiki` shortcut bindings from synced user_preferences.
      if (hasTable("user_preferences")) {
        const rows = db.prepare("SELECT slot, data FROM user_preferences").all() as Array<{
          slot: number;
          data: string;
        }>;
        const update = db.prepare("UPDATE user_preferences SET data = ? WHERE slot = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const root =
            parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
              ? (parsed.data as Record<string, unknown>)
              : parsed;
          let changed = false;
          const rail = root.rail as Record<string, unknown> | undefined;
          if (rail && typeof rail === "object") {
            if (Array.isArray(rail.order)) {
              const nextOrder = rail.order.filter((id) => id !== "wiki");
              if (nextOrder.length !== rail.order.length) {
                rail.order = nextOrder;
                changed = true;
              }
            }
            if (Array.isArray(rail.hidden)) {
              const nextHidden = rail.hidden.filter((id) => id !== "wiki");
              if (nextHidden.length !== rail.hidden.length) {
                rail.hidden = nextHidden;
                changed = true;
              }
            }
          }
          const shortcuts = root.shortcuts as Record<string, unknown> | undefined;
          const bindings = shortcuts?.bindings as Record<string, unknown> | undefined;
          if (bindings && typeof bindings === "object" && "go-wiki" in bindings) {
            delete bindings["go-wiki"];
            changed = true;
          }
          if (changed) {
            update.run(JSON.stringify(parsed), row.slot);
          }
        }
      }
    },
  },
  {
    version: 24,
    name: "remove_mcp_bundles_and_connectors",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(
          (
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
              | { ok?: number }
              | undefined
          )?.ok,
        );

      const convertConnectorSource = (source: unknown): Record<string, unknown> | null => {
        if (!source || typeof source !== "object" || Array.isArray(source)) return null;
        const rec = source as Record<string, unknown>;
        if (rec.type !== "connector") return null;
        return {
          type: "mcp",
          serverName: typeof rec.connectorSlug === "string" ? rec.connectorSlug : "",
          eventKind: typeof rec.eventKind === "string" ? rec.eventKind : "*",
          libraryEntryId: typeof rec.libraryEntryId === "string" ? rec.libraryEntryId : null,
        };
      };

      // 1. Drop retired .mcpb / .dxt desktop extension bundles table.
      db.exec("DROP TABLE IF EXISTS mcp_bundles;");

      // 2. Migrate persisted pet_triggers from `source.type = "connector"` to `"mcp"`.
      if (hasTable("pet_triggers")) {
        const rows = db.prepare("SELECT trigger_id, data FROM pet_triggers").all() as Array<{
          trigger_id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE pet_triggers SET data = ? WHERE trigger_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const nextSource = convertConnectorSource(parsed.source);
          if (nextSource) {
            parsed.source = nextSource;
            update.run(JSON.stringify(parsed), row.trigger_id);
          }
        }
      }

      // 3. Migrate persisted pet_turns from `sourceKind = "connector"` to `"mcp"`.
      if (hasTable("pet_turns")) {
        const rows = db.prepare("SELECT turn_id, data FROM pet_turns").all() as Array<{
          turn_id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE pet_turns SET data = ? WHERE turn_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (parsed.sourceKind === "connector") {
            parsed.sourceKind = "mcp";
            update.run(JSON.stringify(parsed), row.turn_id);
          }
        }
      }

      // 4. Rewrite historical pet trigger/turn event rows in place so durable SSE replay stays valid.
      if (hasTable("events")) {
        const rows = db.prepare("SELECT seq, data FROM events WHERE data LIKE '%\"connector\"%'").all() as Array<{
          seq: number;
          data: string;
        }>;
        const update = db.prepare("UPDATE events SET data = ? WHERE seq = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          let changed = false;
          if (parsed.type === "pet.trigger.upserted" && parsed.trigger && typeof parsed.trigger === "object") {
            const trigger = parsed.trigger as Record<string, unknown>;
            const nextSource = convertConnectorSource(trigger.source);
            if (nextSource) {
              trigger.source = nextSource;
              changed = true;
            }
          } else if (parsed.type === "pet.turn.upserted" && parsed.turn && typeof parsed.turn === "object") {
            const turn = parsed.turn as Record<string, unknown>;
            if (turn.sourceKind === "connector") {
              turn.sourceKind = "mcp";
              changed = true;
            }
          }
          if (changed) {
            update.run(JSON.stringify(parsed), row.seq);
          }
        }
      }

      // 5. Scrub retired `extensions` rail entries and `go-extensions` shortcut bindings from synced user_preferences.
      if (hasTable("user_preferences")) {
        const rows = db.prepare("SELECT slot, data FROM user_preferences").all() as Array<{
          slot: number;
          data: string;
        }>;
        const update = db.prepare("UPDATE user_preferences SET data = ? WHERE slot = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const root =
            parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
              ? (parsed.data as Record<string, unknown>)
              : parsed;
          let changed = false;
          const rail = root.rail as Record<string, unknown> | undefined;
          if (rail && typeof rail === "object") {
            if (Array.isArray(rail.order)) {
              const nextOrder = rail.order.filter((id) => id !== "extensions");
              if (nextOrder.length !== rail.order.length) {
                rail.order = nextOrder;
                changed = true;
              }
            }
            if (Array.isArray(rail.hidden)) {
              const nextHidden = rail.hidden.filter((id) => id !== "extensions");
              if (nextHidden.length !== rail.hidden.length) {
                rail.hidden = nextHidden;
                changed = true;
              }
            }
          }
          const shortcuts = root.shortcuts as Record<string, unknown> | undefined;
          const bindings = shortcuts?.bindings as Record<string, unknown> | undefined;
          if (bindings && typeof bindings === "object" && "go-extensions" in bindings) {
            delete bindings["go-extensions"];
            changed = true;
          }
          if (changed) {
            update.run(JSON.stringify(parsed), row.slot);
          }
        }
      }
    },
  },
  {
    version: 25,
    name: "retire_design_studio",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(
          (
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
              | { ok?: number }
              | undefined
          )?.ok,
        );

      // 1. Drop retired Design Studio table (its indexes drop automatically).
      db.exec("DROP TABLE IF EXISTS design_works;");

      // 2. Scrub retired `design.*` event rows while preserving `events.seq`.
      if (hasTable("events")) {
        db.exec(
          `UPDATE events SET data = '{"type":"host.cursor"}'
           WHERE json_valid(data) = 1
             AND json_extract(data, '$.type') IN ('design.work.upserted', 'design.work.removed', 'design.render.upserted');`,
        );
      }

      // 3. Remove retired Design entries from recent_tabs.
      if (hasTable("recent_tabs")) {
        db.exec("DELETE FROM recent_tabs WHERE kind = 'design' OR tab_key LIKE 'design:%';");
      }

      // 4. Strip retired `scopeFence.kind === "design"` from persisted Agents.
      if (hasTable("agents")) {
        const rows = db.prepare("SELECT id, data FROM agents").all() as Array<{ id: string; data: string }>;
        const update = db.prepare("UPDATE agents SET data = ? WHERE id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const fence = parsed.scopeFence as Record<string, unknown> | null | undefined;
          if (fence && typeof fence === "object" && fence.kind === "design") {
            delete parsed.scopeFence;
            update.run(JSON.stringify(parsed), row.id);
          }
        }
      }

      // 5. Strip retired `kind === "design"` refs from Pet messages and Orchestration assignments.
      if (hasTable("pet_messages")) {
        const rows = db.prepare("SELECT message_id, data FROM pet_messages").all() as Array<{
          message_id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE pet_messages SET data = ? WHERE message_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!Array.isArray(parsed.refs)) continue;
          const nextRefs = parsed.refs.filter(
            (r) => !(r && typeof r === "object" && (r as Record<string, unknown>).kind === "design"),
          );
          if (nextRefs.length !== parsed.refs.length) {
            parsed.refs = nextRefs;
            update.run(JSON.stringify(parsed), row.message_id);
          }
        }
      }
      if (hasTable("assignments")) {
        const rows = db.prepare("SELECT id, data FROM assignments").all() as Array<{ id: string; data: string }>;
        const update = db.prepare("UPDATE assignments SET data = ? WHERE id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const ctx = parsed.context as Record<string, unknown> | undefined;
          if (!ctx || !Array.isArray(ctx.refs)) continue;
          const filtered = ctx.refs.filter(
            (r) => !(r && typeof r === "object" && (r as { kind?: unknown }).kind === "design"),
          );
          if (filtered.length !== ctx.refs.length) {
            ctx.refs = filtered;
            update.run(JSON.stringify(parsed), row.id);
          }
        }
      }

      // 6. Clean `guidanceScenario: "design"`, `designWorkCount`, and `ramulus-design` from persisted library adoptions.
      if (hasTable("library_adoptions")) {
        const rows = db.prepare("SELECT agent_id, data FROM library_adoptions").all() as Array<{
          agent_id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE library_adoptions SET data = ? WHERE agent_id = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          let changed = false;
          if (parsed.guidanceScenario === "design") {
            parsed.guidanceScenario = "default";
            changed = true;
          }
          if (parsed.envContext && typeof parsed.envContext === "object" && "designWorkCount" in parsed.envContext) {
            delete (parsed.envContext as Record<string, unknown>).designWorkCount;
            changed = true;
          }
          if (Array.isArray(parsed.skills)) {
            const nextSkills = parsed.skills.filter(
              (s) =>
                !(
                  s &&
                  typeof s === "object" &&
                  (s as { name?: unknown; source?: unknown }).name === "ramulus-design" &&
                  (s as { source?: unknown }).source === "builtin"
                ),
            );
            if (nextSkills.length !== parsed.skills.length) {
              parsed.skills = nextSkills;
              changed = true;
            }
          }
          if (changed) {
            update.run(JSON.stringify(parsed), row.agent_id);
          }
        }
      }

      // 7. Scrub retired `design` destination, `go-design` shortcut, and `permissions.surfaceDefaults.design` from user_preferences.
      if (hasTable("user_preferences")) {
        const rows = db.prepare("SELECT slot, data FROM user_preferences").all() as Array<{
          slot: number;
          data: string;
        }>;
        const update = db.prepare("UPDATE user_preferences SET data = ? WHERE slot = ?");
        for (const row of rows) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const root =
            parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
              ? (parsed.data as Record<string, unknown>)
              : parsed;
          let changed = false;
          const rail = root.rail as Record<string, unknown> | undefined;
          if (rail && typeof rail === "object") {
            if (Array.isArray(rail.order)) {
              const nextOrder = rail.order.filter((id) => id !== "design");
              if (nextOrder.length !== rail.order.length) {
                rail.order = nextOrder;
                changed = true;
              }
            }
            if (Array.isArray(rail.hidden)) {
              const nextHidden = rail.hidden.filter((id) => id !== "design");
              if (nextHidden.length !== rail.hidden.length) {
                rail.hidden = nextHidden;
                changed = true;
              }
            }
          }
          const shortcuts = root.shortcuts as Record<string, unknown> | undefined;
          const bindings = shortcuts?.bindings as Record<string, unknown> | undefined;
          if (bindings && typeof bindings === "object" && "go-design" in bindings) {
            delete bindings["go-design"];
            changed = true;
          }
          const permissions = root.permissions as Record<string, unknown> | undefined;
          const surfaceDefaults = permissions?.surfaceDefaults as Record<string, unknown> | undefined;
          if (surfaceDefaults && typeof surfaceDefaults === "object" && "design" in surfaceDefaults) {
            delete surfaceDefaults.design;
            changed = true;
          }
          if (changed) {
            update.run(JSON.stringify(parsed), row.slot);
          }
        }
      }
    },
  },
  {
    version: 26,
    name: "history_fts_compact_and_perf",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(
          (
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
              | { ok?: number }
              | undefined
          )?.ok,
        );

      // 1. Add promoted `agents.modified_files` column so History session hydration never parses full `items.data` blobs.
      if (hasTable("agents")) {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (!cols.has("modified_files")) {
          db.exec("ALTER TABLE agents ADD COLUMN modified_files TEXT;");
        }
      }

      // 2. Drop oversized 4-column duplicated FTS tables AND retired external native history cache/FTS tables;
      //    recreate slim Ramulus-only metadata + split contentless FTS5 tables (`conv_fts` + `conv_fts_aux`).
      //    Actual re-indexing runs asynchronously in yielded 200-agent chunks after Host startup so migration stays fast.
      db.exec(`
        DROP TABLE IF EXISTS conv_fts;
        DROP TABLE IF EXISTS conv_fts_aux;
        DROP TABLE IF EXISTS conv_fts_docs;
        DROP TABLE IF EXISTS native_fts;
        DROP TABLE IF EXISTS native_fts_aux;
        DROP TABLE IF EXISTS native_fts_docs;
        DROP TABLE IF EXISTS native_sessions_cache;

        CREATE TABLE IF NOT EXISTS conv_fts_docs (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          doc_key TEXT UNIQUE NOT NULL,
          agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          workspace_id TEXT NOT NULL,
          turn_id TEXT,
          turn_idx INTEGER,
          item_id TEXT,
          kind TEXT NOT NULL,
          field_hint TEXT NOT NULL,
          context_label TEXT,
          created_at INTEGER NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          meta TEXT NOT NULL DEFAULT '',
          text_hash TEXT NOT NULL DEFAULT '',
          has_primary INTEGER NOT NULL DEFAULT 0,
          has_aux INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS conv_fts_docs_agent ON conv_fts_docs(agent_id, turn_idx);
        CREATE INDEX IF NOT EXISTS conv_fts_docs_ws_created ON conv_fts_docs(workspace_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS conv_fts_docs_created ON conv_fts_docs(created_at DESC);
        CREATE INDEX IF NOT EXISTS conv_fts_docs_perm ON conv_fts_docs(kind) WHERE kind = 'permission_request';
        CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts USING fts5(
          title,
          meta,
          content,
          content='',
          contentless_delete=1,
          tokenize='trigram'
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts_aux USING fts5(
          aux,
          content='',
          contentless_delete=1,
          tokenize='trigram'
        );

        INSERT INTO conv_fts(conv_fts, rank) VALUES('automerge', 8);
        INSERT INTO conv_fts_aux(conv_fts_aux, rank) VALUES('automerge', 8);

        CREATE TABLE IF NOT EXISTS doc_fts_map (
          entry_id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          fts_rowid INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS doc_fts_map_source ON doc_fts_map(source_id);
      `);

      // 3. Populate `doc_fts_map` so future Knowledge deletes are O(1) by rowid instead of full scans on `doc_fts`.
      if (hasTable("doc_fts")) {
        db.exec(`
          INSERT OR REPLACE INTO doc_fts_map (entry_id, source_id, fts_rowid)
          SELECT entry_id, source_id, rowid FROM doc_fts WHERE entry_id IS NOT NULL AND source_id IS NOT NULL;
        `);
      }

      // 4. Flag asynchronous chunked Ramulus FTS + `agents.modified_files` backfill on startup.
      if (hasTable("host_kv")) {
        db.prepare("INSERT OR REPLACE INTO host_kv (key, value, updated_at) VALUES (?, ?, ?)").run(
          "history_reindex_needed",
          "1",
          Date.now(),
        );
      }

      // 6. Enforce 32 MiB byte cap on pre-upgrade `events` (keeping at least the newest 500 events).
      if (hasTable("events")) {
        const stats = db
          .prepare("SELECT COALESCE(SUM(length(data)), 0) AS total_bytes, count(*) AS row_count FROM events")
          .get() as { total_bytes: number; row_count: number } | undefined;
        const maxBytes = 32 * 1024 * 1024;
        const minKeep = 500;
        if (stats && stats.total_bytes > maxBytes && stats.row_count > minKeep) {
          const rows = db.prepare("SELECT seq, length(data) AS bytes FROM events ORDER BY seq DESC").all() as Array<{
            seq: number;
            bytes: number;
          }>;
          let acc = 0;
          let cutoffSeq: number | null = null;
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            if (!row) continue;
            acc += row.bytes;
            if (i >= minKeep && acc > maxBytes) {
              cutoffSeq = row.seq;
              break;
            }
          }
          if (cutoffSeq !== null) {
            db.prepare("DELETE FROM events WHERE seq <= ?").run(cutoffSeq);
          }
        }
      }
    },
  },
  {
    version: 27,
    name: "workspace_created_by_agent_id",
    up(db) {
      const hasWorkspaces = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'").get(),
      );
      if (!hasWorkspaces) return;
      const cols = db.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "created_by_agent_id")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN created_by_agent_id TEXT;");
      }
    },
  },
  {
    version: 28,
    name: "cloud_binding_table",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cloud_binding (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          control_plane_origin TEXT NOT NULL,
          account_id TEXT NOT NULL,
          email TEXT,
          email_verified INTEGER NOT NULL DEFAULT 0,
          display_name TEXT NOT NULL,
          avatar_url TEXT,
          plan TEXT NOT NULL DEFAULT 'free',
          user_created_at INTEGER NOT NULL DEFAULT 0,
          entitlements_json TEXT,
          entitlements_jwt TEXT,
          jwks_json TEXT,
          bound_at INTEGER NOT NULL,
          last_heartbeat_at INTEGER,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 29,
    name: "converge_role_archetypes",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(
          (
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
              | { ok?: number }
              | undefined
          )?.ok,
        );

      const remapLibraryResource = (resource: unknown): boolean => {
        if (!resource || typeof resource !== "object") return false;
        const r = resource as Record<string, unknown>;
        let changed = false;
        if (r.kind === "profile" && r.archetype === "visual") {
          r.archetype = "critic";
          changed = true;
        }
        if (r.kind === "suite" && Array.isArray(r.profiles)) {
          for (const p of r.profiles) {
            if (p && typeof p === "object" && (p as Record<string, unknown>).archetype === "visual") {
              (p as Record<string, unknown>).archetype = "critic";
              changed = true;
            }
          }
        }
        return changed;
      };

      // 1. Remove retired `visual` slot from persisted `library_settings.capabilityRouting.slots`.
      if (hasTable("library_settings")) {
        const row = db.prepare("SELECT data FROM library_settings WHERE id = 1").get() as { data: string } | undefined;
        if (row) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            const cr = parsed.capabilityRouting as Record<string, unknown> | undefined;
            const slots = cr?.slots as Record<string, unknown> | undefined;
            if (slots && typeof slots === "object" && "visual" in slots) {
              delete slots.visual;
              db.prepare("UPDATE library_settings SET data = ? WHERE id = 1").run(JSON.stringify(parsed));
            }
          } catch {
            // Preserve unreadable row untouched
          }
        }
      }

      // 2. Remap `archetype: "visual"` -> `"critic"` on custom library entries & revisions.
      if (hasTable("library_entries")) {
        const rows = db.prepare("SELECT id, data FROM library_entries WHERE data LIKE '%\"visual\"%'").all() as Array<{
          id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE library_entries SET data = ? WHERE id = ?");
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            if (remapLibraryResource(parsed.resource)) {
              update.run(JSON.stringify(parsed), row.id);
            }
          } catch {
            // Skip malformed row
          }
        }
      }
      if (hasTable("library_entry_revisions")) {
        const rows = db
          .prepare("SELECT entry_id, revision, data FROM library_entry_revisions WHERE data LIKE '%\"visual\"%'")
          .all() as Array<{ entry_id: string; revision: number; data: string }>;
        const update = db.prepare("UPDATE library_entry_revisions SET data = ? WHERE entry_id = ? AND revision = ?");
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            if (remapLibraryResource(parsed.resource ?? parsed)) {
              update.run(JSON.stringify(parsed), row.entry_id, row.revision);
            }
          } catch {
            // Skip malformed row
          }
        }
      }

      // 3. Remap `archetype: "visual"` -> `"critic"` on persisted assignments and delegation items.
      if (hasTable("assignments")) {
        const rows = db.prepare("SELECT id, data FROM assignments WHERE data LIKE '%\"visual\"%'").all() as Array<{
          id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE assignments SET data = ? WHERE id = ?");
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            if (parsed.archetype === "visual") {
              parsed.archetype = "critic";
              update.run(JSON.stringify(parsed), row.id);
            }
          } catch {
            // Skip malformed row
          }
        }
      }
      if (hasTable("items")) {
        const rows = db.prepare("SELECT id, data FROM items WHERE data LIKE '%\"visual\"%'").all() as Array<{
          id: string;
          data: string;
        }>;
        const update = db.prepare("UPDATE items SET data = ? WHERE id = ?");
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            if (parsed.archetype === "visual") {
              parsed.archetype = "critic";
              update.run(JSON.stringify(parsed), row.id);
            }
          } catch {
            // Skip malformed row
          }
        }
      }

      // 4. Sanitize historical SSE events carrying `visual` archetype or capability routing slot.
      if (hasTable("events")) {
        const rows = db.prepare("SELECT seq, data FROM events WHERE data LIKE '%\"visual\"%'").all() as Array<{
          seq: number;
          data: string;
        }>;
        const update = db.prepare("UPDATE events SET data = ? WHERE seq = ?");
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            let changed = false;
            const patchObj = (obj: unknown): void => {
              if (!obj || typeof obj !== "object") return;
              const rec = obj as Record<string, unknown>;
              if (rec.archetype === "visual") {
                rec.archetype = "critic";
                changed = true;
              }
              if (remapLibraryResource(rec.resource)) changed = true;
              const cr = rec.capabilityRouting as Record<string, unknown> | undefined;
              const slots = cr?.slots as Record<string, unknown> | undefined;
              if (slots && typeof slots === "object" && "visual" in slots) {
                delete slots.visual;
                changed = true;
              }
            };
            patchObj(parsed);
            if (parsed.item) patchObj(parsed.item);
            if (parsed.assignment) patchObj(parsed.assignment);
            if (parsed.entry) patchObj(parsed.entry);
            if (parsed.settings) patchObj(parsed.settings);
            if (changed) update.run(JSON.stringify(parsed), row.seq);
          } catch {
            // Skip malformed row
          }
        }
      }
    },
  },
  {
    version: 30,
    name: "retire_cross_device_drafts",
    up(db) {
      // Earlier upgrades may have skipped creating one or both optional tables.
      const hasTable = (name: string) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
      if (hasTable("synced_drafts") && hasTable("attachments")) {
        // Give local drafts a full orphan grace period after losing their old retention references.
        db.prepare(`UPDATE attachments SET created_at = max(created_at, ?)
          WHERE bound_at IS NULL AND id IN (
            SELECT json_extract(a.value, '$.id') FROM synced_drafts d,
              json_each(CASE WHEN json_valid(d.attachments_json) THEN d.attachments_json ELSE '[]' END) a
              WHERE a.type = 'object'
            UNION ALL
            SELECT json_extract(c.value, '$.ref.id') FROM synced_drafts d,
              json_each(CASE WHEN json_valid(d.captures_json) THEN d.captures_json ELSE '[]' END) c
              WHERE c.type = 'object'
          )`).run(Date.now());
      }
      db.exec(`
        DROP TRIGGER IF EXISTS synced_drafts_del_agent;
        DROP TRIGGER IF EXISTS synced_drafts_del_workspace;
        DROP TRIGGER IF EXISTS synced_drafts_del_pet;
        DROP TABLE IF EXISTS synced_drafts;
      `);
      if (hasTable("host_kv")) db.exec("DELETE FROM host_kv WHERE key = 'continuity_draft_seq'");
    },
  },
  {
    version: 31,
    name: "rename_pet_to_companion",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      const hasCol = (table: string, col: string) => {
        if (!hasTable(table)) return false;
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        return cols.some((c) => c.name === col);
      };

      // 1. Create fresh Companion tables (Pet was unshipped experimental data; preserve all non-Pet tables).
      db.exec(`
        CREATE TABLE IF NOT EXISTS companion_defaults (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS companions (
          companion_id TEXT PRIMARY KEY,
          slug TEXT UNIQUE NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          workspace_path TEXT UNIQUE NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS companion_messages (
          message_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          turn_id TEXT,
          matter_id TEXT,
          role TEXT NOT NULL,
          intent TEXT,
          created_at INTEGER NOT NULL,
          data TEXT NOT NULL,
          UNIQUE(companion_id, seq)
        );
        CREATE INDEX IF NOT EXISTS companion_messages_companion_seq ON companion_messages(companion_id, seq DESC);
        CREATE INDEX IF NOT EXISTS companion_messages_companion_matter_seq ON companion_messages(companion_id, matter_id, seq);
        CREATE INDEX IF NOT EXISTS companion_messages_companion_question ON companion_messages(companion_id) WHERE intent = 'question';
        CREATE INDEX IF NOT EXISTS companion_messages_companion_created ON companion_messages(companion_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS companion_artifacts (
          artifact_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          message_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_artifacts_companion_msg ON companion_artifacts(companion_id, message_id);
        CREATE INDEX IF NOT EXISTS companion_artifacts_companion_turn ON companion_artifacts(companion_id, turn_id);
        CREATE TABLE IF NOT EXISTS companion_turns (
          turn_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          priority TEXT NOT NULL,
          status TEXT NOT NULL,
          queued_at INTEGER NOT NULL,
          ended_at INTEGER,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_turns_companion_queued ON companion_turns(companion_id, queued_at DESC);
        CREATE INDEX IF NOT EXISTS companion_turns_status_queued ON companion_turns(status, queued_at);
        CREATE TABLE IF NOT EXISTS companion_publish_ops (
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          op_id TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          message_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          data TEXT NOT NULL,
          PRIMARY KEY(companion_id, op_id)
        );
        CREATE TABLE IF NOT EXISTS companion_workers (
          worker_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          matter_id TEXT,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_workers_companion_updated ON companion_workers(companion_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS companion_workers_companion_status ON companion_workers(companion_id, status);
        CREATE TABLE IF NOT EXISTS companion_delegations (
          delegation_id TEXT PRIMARY KEY,
          direction TEXT NOT NULL,
          from_host_id TEXT NOT NULL,
          from_companion_id TEXT NOT NULL,
          to_host_id TEXT NOT NULL,
          to_companion_id TEXT NOT NULL,
          op_id TEXT,
          status TEXT NOT NULL,
          version INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS companion_delegations_from_op ON companion_delegations(from_host_id, from_companion_id, op_id) WHERE op_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS companion_delegations_updated ON companion_delegations(updated_at DESC);
        CREATE INDEX IF NOT EXISTS companion_delegations_from_companion ON companion_delegations(from_companion_id, status);
        CREATE INDEX IF NOT EXISTS companion_delegations_to_companion ON companion_delegations(to_companion_id, status);
        CREATE TABLE IF NOT EXISTS companion_matters (
          matter_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          slug TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL,
          UNIQUE(companion_id, slug)
        );
        CREATE TABLE IF NOT EXISTS companion_memory_stats (
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          rel_path TEXT NOT NULL,
          last_accessed_at INTEGER NOT NULL,
          access_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (companion_id, rel_path)
        );
        CREATE INDEX IF NOT EXISTS companion_memory_stats_recent ON companion_memory_stats(companion_id, last_accessed_at DESC);
        CREATE TABLE IF NOT EXISTS companion_memory_runs (
          run_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_memory_runs_companion_created ON companion_memory_runs(companion_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS companion_triggers (
          trigger_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          slug TEXT NOT NULL,
          public_hook_id TEXT UNIQUE,
          enabled INTEGER NOT NULL,
          data TEXT NOT NULL,
          UNIQUE(companion_id, slug)
        );
        CREATE TABLE IF NOT EXISTS companion_trigger_runs (
          run_id TEXT PRIMARY KEY,
          trigger_id TEXT NOT NULL,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          event_id TEXT,
          outcome TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_trigger_runs_dedup ON companion_trigger_runs(companion_id, trigger_id, event_id);
        CREATE INDEX IF NOT EXISTS companion_trigger_runs_companion_created ON companion_trigger_runs(companion_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS companion_notification_rules (
          rule_id TEXT PRIMARY KEY,
          companion_id TEXT UNIQUE REFERENCES companions(companion_id) ON DELETE CASCADE,
          data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS companion_notification_deliveries (
          delivery_id TEXT PRIMARY KEY,
          companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
          message_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_notification_deliveries_companion_created ON companion_notification_deliveries(companion_id, created_at DESC);
      `);

      // 2. Rebuild schedules and work_runs so FK points to companions(companion_id) while preserving all workspace Plans & WorkRuns.
      if (hasCol("schedules", "pet_id") || hasCol("work_runs", "pet_id")) {
        db.exec(`
          CREATE TABLE schedules_v31 (
            id TEXT PRIMARY KEY,
            workspace_id TEXT REFERENCES workspaces(id),
            companion_id TEXT REFERENCES companions(companion_id) ON DELETE CASCADE,
            trigger_id TEXT,
            next_at INTEGER,
            is_deleted INTEGER NOT NULL,
            data TEXT NOT NULL,
            CHECK (workspace_id IS NOT NULL OR companion_id IS NOT NULL)
          );
          INSERT INTO schedules_v31 (id, workspace_id, companion_id, trigger_id, next_at, is_deleted, data)
            SELECT id, workspace_id, NULL, trigger_id, next_at, is_deleted, data
            FROM schedules WHERE workspace_id IS NOT NULL;
          CREATE TABLE work_runs_v31 (
            id TEXT PRIMARY KEY,
            workspace_id TEXT REFERENCES workspaces(id),
            companion_id TEXT REFERENCES companions(companion_id) ON DELETE CASCADE,
            trigger_id TEXT,
            schedule_id TEXT REFERENCES schedules_v31(id),
            scheduled_at INTEGER,
            agent_id TEXT REFERENCES agents(id),
            turn_id TEXT UNIQUE REFERENCES turns(id),
            pending INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            data TEXT NOT NULL,
            CHECK (workspace_id IS NOT NULL OR companion_id IS NOT NULL),
            UNIQUE (schedule_id, scheduled_at)
          );
          INSERT INTO work_runs_v31 (id, workspace_id, companion_id, trigger_id, schedule_id, scheduled_at, agent_id, turn_id, pending, created_at, data)
            SELECT id, workspace_id, NULL, trigger_id,
              CASE WHEN schedule_id IN (SELECT id FROM schedules_v31) THEN schedule_id ELSE NULL END,
              scheduled_at, agent_id, turn_id, pending, created_at, data
            FROM work_runs WHERE workspace_id IS NOT NULL;
          DROP TABLE work_runs;
          DROP TABLE schedules;
          ALTER TABLE schedules_v31 RENAME TO schedules;
          ALTER TABLE work_runs_v31 RENAME TO work_runs;
          CREATE INDEX IF NOT EXISTS schedules_due ON schedules(next_at) WHERE next_at IS NOT NULL;
          CREATE INDEX IF NOT EXISTS schedules_deleted ON schedules(is_deleted);
          CREATE INDEX IF NOT EXISTS schedules_companion ON schedules(companion_id) WHERE companion_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS work_runs_pending ON work_runs(created_at, id) WHERE pending = 1;
          CREATE INDEX IF NOT EXISTS work_runs_sched_ws_created ON work_runs(schedule_id, workspace_id, created_at DESC, id DESC);
          CREATE INDEX IF NOT EXISTS work_runs_sched_ws_companion_created ON work_runs(schedule_id, workspace_id, companion_id, created_at DESC, id DESC);
          CREATE INDEX IF NOT EXISTS work_runs_workspace ON work_runs(workspace_id);
          CREATE INDEX IF NOT EXISTS work_runs_companion ON work_runs(companion_id) WHERE companion_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS work_runs_agent ON work_runs(agent_id);
        `);
      }

      // 3. Rename notifications.pet_id -> companion_id and drop unshipped pet notifications.
      if (hasCol("notifications", "pet_id")) {
        db.exec("DELETE FROM notifications WHERE pet_id IS NOT NULL OR kind LIKE 'pet.%'");
        db.exec("ALTER TABLE notifications RENAME COLUMN pet_id TO companion_id");
      }

      // 4. Prune unshipped pet.* events so durable SSE replay stays valid.
      if (hasTable("events")) {
        db.exec("DELETE FROM events WHERE json_valid(data) AND json_extract(data, '$.type') LIKE 'pet.%'");
      }

      // 5. Drop unshipped legacy pet_* tables in child-first order.
      db.exec(`
        DROP TRIGGER IF EXISTS synced_drafts_del_pet;
        DROP TABLE IF EXISTS pet_notification_deliveries;
        DROP TABLE IF EXISTS pet_notification_rules;
        DROP TABLE IF EXISTS pet_trigger_runs;
        DROP TABLE IF EXISTS pet_triggers;
        DROP TABLE IF EXISTS pet_compactions;
        DROP TABLE IF EXISTS pet_matters;
        DROP TABLE IF EXISTS pet_delegations;
        DROP TABLE IF EXISTS pet_workers;
        DROP TABLE IF EXISTS pet_publish_ops;
        DROP TABLE IF EXISTS pet_turns;
        DROP TABLE IF EXISTS pet_artifacts;
        DROP TABLE IF EXISTS pet_messages;
        DROP TABLE IF EXISTS pets;
        DROP TABLE IF EXISTS pet_defaults;
      `);
    },
  },
  {
    version: 32,
    name: "add_account_pools",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS account_pools (
          id TEXT PRIMARY KEY,
          executor TEXT NOT NULL,
          data TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS account_pools_executor ON account_pools(executor);
        CREATE TABLE IF NOT EXISTS account_pool_member_health (
          pool_id TEXT NOT NULL REFERENCES account_pools(id) ON DELETE CASCADE,
          member_id TEXT NOT NULL,
          status TEXT NOT NULL,
          cooldown_until INTEGER,
          last_error_code TEXT,
          last_error_message TEXT,
          last_rate_limited_at INTEGER,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          last_used_at INTEGER,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (pool_id, member_id)
        );
      `);
    },
  },
  {
    version: 33,
    name: "consolidate_spec_model",
    up(db) {
      const hasTable = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name));

      db.exec(`
        CREATE TABLE IF NOT EXISTS specs (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          project_id TEXT,
          workspace_id TEXT,
          repo_key TEXT,
          storage_kind TEXT NOT NULL,
          root_path TEXT NOT NULL,
          slug TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS specs_scope_status ON specs(scope, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS specs_workspace ON specs(workspace_id);
        CREATE INDEX IF NOT EXISTS specs_repo ON specs(repo_key);
      `);

      const sourceToSpec = new Map<string, string>();
      if (hasTable("knowledge_sources") && hasTable("spec_changes")) {
        const rows = db
          .prepare(
            `SELECT c.id, c.source_id, c.slug, c.status, c.segment, c.rel_path, c.updated_at, c.data AS change_data,
                    s.scope AS source_scope, s.project_id, s.workspace_id, s.repo_key, s.root_path AS source_root
             FROM spec_changes c
             JOIN knowledge_sources s ON s.id = c.source_id`,
          )
          .all() as Array<{
          id: string;
          source_id: string;
          slug: string;
          status: string;
          segment: string;
          rel_path: string;
          updated_at: number;
          change_data: string;
          source_scope: string;
          project_id: string | null;
          workspace_id: string | null;
          repo_key: string | null;
          source_root: string;
        }>;

        const insertSpec = db.prepare(
          `INSERT OR REPLACE INTO specs
            (id, scope, project_id, workspace_id, repo_key, storage_kind, root_path, slug, title, status, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (const row of rows) {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(row.change_data) as Record<string, unknown>;
          } catch {
            // Fall back to column values if JSON is malformed.
          }
          const scope = row.source_scope === "global_shared" ? "global" : "project";
          const storageKind = row.source_scope === "project" ? "in_repo" : "managed";
          const rootPath = row.rel_path ? join(row.source_root, row.rel_path) : row.source_root;
          const isArchived =
            row.status === "archived" ||
            row.status === "abandoned" ||
            row.segment === "archive" ||
            Boolean(parsed.archivedAt);
          const status = isArchived ? "archived" : "active";
          const workspaceId =
            typeof parsed.linkedWorkspaceId === "string" && parsed.linkedWorkspaceId
              ? parsed.linkedWorkspaceId
              : row.workspace_id;
          const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : row.slug;
          const linkedAgentIds = Array.isArray(parsed.linkedAgentIds)
            ? parsed.linkedAgentIds.filter((x): x is string => typeof x === "string")
            : [];
          const coordinationId = typeof parsed.coordinationId === "string" ? parsed.coordinationId : null;
          const taskTotal = typeof parsed.taskTotal === "number" && parsed.taskTotal >= 0 ? parsed.taskTotal : 0;
          const taskDone = typeof parsed.taskDone === "number" && parsed.taskDone >= 0 ? parsed.taskDone : 0;

          const specObj = {
            id: row.id,
            scope,
            projectId: row.project_id,
            workspaceId,
            repoKey: row.repo_key,
            storageKind,
            rootPath,
            slug: row.slug,
            title,
            status,
            linkedAgentIds,
            coordinationId,
            taskTotal,
            taskDone,
            lastVerify: null,
            updatedAt: row.updated_at,
          };
          insertSpec.run(
            specObj.id,
            specObj.scope,
            specObj.projectId,
            specObj.workspaceId,
            specObj.repoKey,
            specObj.storageKind,
            specObj.rootPath,
            specObj.slug,
            specObj.title,
            specObj.status,
            specObj.updatedAt,
            JSON.stringify(specObj),
          );
          if (!sourceToSpec.has(row.source_id)) sourceToSpec.set(row.source_id, row.id);
        }
      }

      if (hasTable("agents")) {
        const agentRows = db.prepare("SELECT id, data FROM agents WHERE data LIKE '%\"scopeFence\"%'").all() as Array<{
          id: string;
          data: string;
        }>;
        const updateAgent = db.prepare("UPDATE agents SET data = ? WHERE id = ?");
        for (const row of agentRows) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            const fence = parsed.scopeFence as Record<string, unknown> | null | undefined;
            if (fence && fence.kind === "spec") {
              const allowedSources = Array.isArray(fence.allowedSourceIds) ? fence.allowedSourceIds : [];
              const mappedSpecId =
                (typeof fence.specId === "string" && fence.specId) ||
                (typeof fence.changeId === "string" && fence.changeId) ||
                (typeof allowedSources[0] === "string" ? (sourceToSpec.get(allowedSources[0]) ?? null) : null);
              parsed.scopeFence = {
                kind: "spec",
                specId: mappedSpecId,
                allowCodeWrite: Boolean(fence.allowCodeWrite),
              };
              updateAgent.run(JSON.stringify(parsed), row.id);
            }
          } catch {
            // Skip malformed row
          }
        }
      }

      if (hasTable("library_adoptions")) {
        const adoptionRows = db
          .prepare("SELECT agent_id, data FROM library_adoptions WHERE data LIKE '%\"activeSpecChangeCount\"%'")
          .all() as Array<{ agent_id: string; data: string }>;
        const updateAdoption = db.prepare("UPDATE library_adoptions SET data = ? WHERE agent_id = ?");
        for (const row of adoptionRows) {
          try {
            const parsed = JSON.parse(row.data) as Record<string, unknown>;
            const env = parsed.envContext as Record<string, unknown> | undefined;
            if (env && typeof env === "object" && "activeSpecChangeCount" in env) {
              if (!("activeSpecCount" in env)) {
                env.activeSpecCount = env.activeSpecChangeCount;
              }
              delete env.activeSpecChangeCount;
              updateAdoption.run(JSON.stringify(parsed), row.agent_id);
            }
          } catch {
            // Skip malformed row
          }
        }
      }

      if (hasTable("events")) {
        db.exec(`
          UPDATE events SET data = '{"type":"host.cursor"}'
          WHERE json_valid(data) = 1
            AND json_extract(data, '$.type') IN (
              'knowledge.source.upserted',
              'knowledge.source.removed',
              'doc.index.updated',
              'spec.change.upserted',
              'spec.change.removed',
              'spec.comment.upserted',
              'spec.task.upserted'
            );
        `);
      }

      db.exec(`
        DROP TABLE IF EXISTS doc_fts_map;
        DROP TABLE IF EXISTS doc_fts;
        DROP TABLE IF EXISTS doc_code_anchors;
        DROP TABLE IF EXISTS doc_links;
        DROP TABLE IF EXISTS doc_entries;
        DROP TABLE IF EXISTS spec_task_links;
        DROP TABLE IF EXISTS spec_comments;
        DROP TABLE IF EXISTS spec_changes;
        DROP TABLE IF EXISTS knowledge_sources;
      `);
    },
  },
  {
    version: 34,
    name: "worktree_agent_link",
    up(db) {
      const columns = db.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>;
      if (columns.length && !columns.some((column) => column.name === "linked_agent_id")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN linked_agent_id TEXT");
      }
    },
  },
];

/** Advisory check in the replacement runtime while the current Host still owns its lease. */
export function preflightHostUpgrade(file: string, env: NodeJS.ProcessEnv) {
  const chain = validateMigrationChain(MIGRATIONS, MIN_MIGRATABLE_VERSION, SCHEMA_VERSION);
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 1500 });
  try {
    const version = db.pragma("user_version", { simple: true }) as number;
    if (version > SCHEMA_VERSION || version < MIN_MIGRATABLE_VERSION)
      throw new Error(`Incompatible SQLite schema version v${version}`);
    const identity = readDatabaseIdentity(db);
    if (env.RAMULUS_MANAGED_HOST_ID && (!identity || JSON.parse(identity)[0] !== env.RAMULUS_MANAGED_HOST_ID))
      throw new Error("SQLite Host identity mismatch");
    verifyLedger(db, version, chain);
    preflightUpgradeBackup(db, file, identity, version, SCHEMA_VERSION, env);
    return { version, target: SCHEMA_VERSION };
  } finally {
    db.close();
  }
}

export function openDb(file: string, options?: OpenDbOptions): Db {
  if (file !== ":memory:") assertDatabasePresent(file, options?.expectedHostId);
  const db = new Database(file);
  try {
    // Enable incremental auto_vacuum on fresh databases so pruned events/FTS pages can shrink on disk.
    const initVer = db.pragma("user_version", { simple: true }) as number;
    if (initVer === 0) {
      const tableCount = (
        db
          .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .get() as {
          n: number;
        }
      ).n;
      if (tableCount === 0) {
        if (file !== ":memory:") assertCanInitialize(file, options?.expectedHostId);
        db.pragma("auto_vacuum = INCREMENTAL");
      }
    }
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    // A journal fsync must never get ahead of the SQLite commits it describes.
    const upgrading = initVer > 0 && initVer < (options?.targetVersion ?? SCHEMA_VERSION);
    db.pragma(upgrading ? "synchronous = FULL" : "synchronous = NORMAL");
    db.pragma("temp_store = MEMORY");
    db.pragma("cache_size = -64000");
    db.pragma(`mmap_size = ${resolveSqliteMmapBytes()}`);
    db.pragma("journal_size_limit = 67108864");
    applySchemaAndMigrations({
      db,
      file,
      schemaSql: SCHEMA,
      minMigratableVersion: MIN_MIGRATABLE_VERSION,
      targetVersion: options?.targetVersion ?? SCHEMA_VERSION,
      migrations: options?.migrations ?? MIGRATIONS,
      ...(options ? { options } : {}),
    });
    if (upgrading) db.pragma("synchronous = NORMAL");
    if (initVer === 0) {
      for (const fts of ["conv_fts", "conv_fts_aux"] as const) {
        try {
          db.exec(`INSERT INTO ${fts}(${fts}, rank) VALUES('automerge', 8)`);
        } catch {
          // Best-effort FTS5 segment merge tuning.
        }
      }
    }
    const wrapped = db as Db;
    // Connection-local triggers cover direct writes as well as published Repo events. Private
    // receipt, history-index, streaming-item and KV writes do not alter the snapshot.
    const snapshotTables = [
      "projects",
      "workspaces",
      "agents",
      "library_entries",
      "library_settings",
      "schedules",
      "work_runs",
      "companion_defaults",
      "companions",
      "companion_messages",
      "companion_artifacts",
      "companion_turns",
      "companion_workers",
      "companion_delegations",
      "companion_matters",
      "companion_memory_runs",
      "assignments",
      "agent_reports",
      "cross_questions",
      "worktree_operations",
      "peer_hosts",
      "computer_sessions",
      "computer_settings",
      "runtime_browser_sessions",
      "vault_credentials",
      "agent_profiles",
      "executor_bindings",
      "specs",
      "notifications",
      "user_preferences",
      "device_grants",
    ];
    let snapshotRevision = 0;
    let historyRevision = 0;
    db.function("ramulus_snapshot_changed", () => ++snapshotRevision);
    db.function("ramulus_history_changed", () => ++historyRevision);
    // `snapshotAgents()` only reads `agents.data`; exclude history-only promoted counters
    // (`turn_count`, `has_diff`, `has_error`) so routine turn/diff writes do not bust `/api/snapshot`.
    const AGENT_SNAPSHOT_COLS =
      "workspace_id, executor, state, archived, archived_at, pinned, title, native_executor, native_id, created_at, updated_at, data";
    const AGENT_HISTORY_COLS =
      "workspace_id, executor, state, archived, archived_at, pinned, title, native_executor, native_id, turn_count, has_diff, has_error, created_at, updated_at, data";
    for (const table of snapshotTables) {
      for (const action of ["insert", "update", "delete"]) {
        // Streaming item/turn writes update only `agents.last_seq`; skip invalidating snapshot cache for those.
        const clause = table === "agents" && action === "update" ? `update OF ${AGENT_SNAPSHOT_COLS}` : action;
        db.exec(`CREATE TEMP TRIGGER snapshot_${table}_${action} AFTER ${clause} ON main.${table}
          BEGIN SELECT ramulus_snapshot_changed(); END`);
      }
    }
    const historyTables = ["projects", "workspaces", "agents", "agent_native_sessions"];
    for (const table of historyTables) {
      for (const action of ["insert", "update", "delete"]) {
        const clause = table === "agents" && action === "update" ? `update OF ${AGENT_HISTORY_COLS}` : action;
        db.exec(`CREATE TEMP TRIGGER history_${table}_${action} AFTER ${clause} ON main.${table}
          BEGIN SELECT ramulus_history_changed(); END`);
      }
    }
    wrapped.snapshotRevision = () => snapshotRevision;
    wrapped.historyRevision = () => historyRevision;
    wrapped.stmt = <P extends unknown[] = unknown[], R = unknown>(sql: string) => prepareCached<P, R>(db, sql);
    const originalClose = db.close.bind(db);
    Object.defineProperty(wrapped, "close", {
      configurable: true,
      writable: true,
      value: () => {
        if (db.open) {
          try {
            db.pragma("optimize");
          } catch {
            // Best-effort query planner maintenance on clean close.
          }
        }
        stmtCaches.delete(db);
        return originalClose();
      },
    });
    return wrapped;
  } catch (error) {
    db.close();
    throw error;
  }
}

export type FtsTableName = "conv_fts" | "conv_fts_aux";

const FTS_TABLE_DDL: Record<FtsTableName, string> = {
  conv_fts: `CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts USING fts5(
    title,
    meta,
    content,
    content='',
    contentless_delete=1,
    tokenize='trigram'
  );`,
  conv_fts_aux: `CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts_aux USING fts5(
    aux,
    content='',
    contentless_delete=1,
    tokenize='trigram'
  );`,
};

const CONTENTLESS_FTS_META: Partial<
  Record<FtsTableName, { docsTable: "conv_fts_docs"; flagCol: "has_primary" | "has_aux" }>
> = {
  conv_fts: { docsTable: "conv_fts_docs", flagCol: "has_primary" },
  conv_fts_aux: { docsTable: "conv_fts_docs", flagCol: "has_aux" },
};

/**
 * Probes a derived FTS5 virtual table and repairs it cleanly WITHOUT blocking the main thread on
 * multi-minute synchronous FTS5 `'rebuild'` scans.
 * - For contentless History FTS5 tables (`conv_fts`, `conv_fts_aux`):
 *   validates B-tree integrity (`rank=0`, ~1 ms) plus metadata/docsize count & orphan-rowid drift.
 *   When corrupt or drifted, drops and recreates the empty virtual table (`~1 ms`) and sets
 *   `needsReindex: true` so the caller schedules non-blocking chunked re-indexing.
 * - Never touches authoritative primary tables.
 */
export function repairFtsIndexIfCorrupt(
  db: Database.Database,
  table: FtsTableName,
  options?: { fast?: boolean },
): { status: "ok" | "rebuilt" | "recreated"; needsReindex?: boolean; error?: string } {
  const meta = CONTENTLESS_FTS_META[table];
  try {
    if (meta) {
      db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', 0)`);
      const docsizeTable = `${table}_docsize`;
      const drift = db
        .prepare(
          `SELECT
             (SELECT count(*) FROM ${meta.docsTable} WHERE ${meta.flagCol} = 1) AS docsCount,
             (SELECT count(*) FROM ${docsizeTable}) AS indexCount,
             EXISTS(SELECT 1 FROM ${docsizeTable} d LEFT JOIN ${meta.docsTable} c ON c.rowid = d.id WHERE c.rowid IS NULL) AS hasOrphan`,
        )
        .get() as { docsCount: number; indexCount: number; hasOrphan: number };
      if (drift.docsCount !== drift.indexCount || drift.hasOrphan !== 0) {
        throw new Error(
          `database disk image is malformed (${table} drift: docs=${drift.docsCount}, indexed=${drift.indexCount}, orphan=${drift.hasOrphan})`,
        );
      }
      return { status: "ok" };
    }
    // `doc_fts` holds its own content (typically small): honor `fast` on startup to avoid synchronous re-tokenization.
    db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', ${options?.fast ? 0 : 1})`);
    return { status: "ok" };
  } catch (probeErr) {
    const reason = probeErr instanceof Error ? probeErr.message : String(probeErr);
    if (meta) {
      // Contentless FTS5 cannot run `'rebuild'`; drop & recreate instantaneously and let async chunked reindex repopulate.
      const wasDriftOnly = reason.includes("drift:");
      db.exec(`DROP TABLE IF EXISTS ${table}`);
      db.exec(FTS_TABLE_DDL[table]);
      try {
        db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('automerge', 8)`);
      } catch {
        // Best-effort
      }
      // Reset the index presence flag so counts stay consistent (`0 === 0`) immediately until async chunked reindex repopulates.
      db.exec(`UPDATE ${meta.docsTable} SET ${meta.flagCol} = 0 WHERE ${meta.flagCol} = 1`);
      return { status: wasDriftOnly ? "rebuilt" : "recreated", needsReindex: true, error: reason };
    }
    try {
      db.exec(`INSERT INTO ${table}(${table}) VALUES('rebuild')`);
      return { status: "rebuilt", error: reason };
    } catch {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
      db.exec(FTS_TABLE_DDL[table]);
      return { status: "recreated", needsReindex: true, error: reason };
    }
  }
}

/** Runs a bounded incremental FTS5 B-tree segment merge + optional incremental_vacuum slice without freezing the event loop. */
export function runFtsAndVacuumMaintenance(db: Database.Database, mergePages = 64, vacuumPages = 256): void {
  for (const table of ["conv_fts", "conv_fts_aux"] as const) {
    try {
      db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('merge', ${mergePages})`);
    } catch {
      // Best-effort segment merge
    }
  }
  try {
    const mode = db.pragma("auto_vacuum", { simple: true }) as number;
    if (mode === 2) {
      db.pragma(`incremental_vacuum(${vacuumPages})`);
    }
  } catch {
    // Best-effort incremental vacuum
  }
}
