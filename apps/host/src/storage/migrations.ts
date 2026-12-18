// Versioned, transactional forward SQLite schema migration runner with WAL-consistent pre-migration backup.
import { prepareUpgrade, readDatabaseIdentity } from "./upgrade-backup.ts";

export { pruneAgedPreMigrationBackups } from "./upgrade-backup.ts";

import type Database from "better-sqlite3";

export interface SchemaMigration {
  /** Target schema version reached after this migration step commits (strictly sequential N -> N+1). */
  readonly version: number;
  /** Short machine-readable identifier recorded in `schema_migrations`. */
  readonly name: string;
  /**
   * Set true only when this step rebuilds tables and needs `PRAGMA foreign_keys = OFF` outside the transaction.
   * The runner enforces `PRAGMA foreign_key_check` before COMMIT and always restores `foreign_keys = ON`.
   */
  readonly disableForeignKeys?: boolean;
  /** Execute the migration inside the runner's exclusive `BEGIN IMMEDIATE` transaction. */
  up(db: Database.Database): void;
}

export interface MigrationProgressEvent {
  phase: "backup" | "step" | "committed" | "verifying" | "done";
  fromVersion: number;
  toVersion: number;
  currentVersion: number;
  stepName?: string;
  backupPath?: string | null;
}

export interface OpenDbOptions {
  /** Directory for pre-migration rolling backups (defaults to `RAMULUS_DB_BACKUP_DIR` or `dirname(file)`). */
  backupDir?: string;
  expectedHostId?: string;
  /** Managed startup keeps the snapshot pinned through listener and service readiness. */
  onUpgradeValidated?: (settle: () => void) => void;
  /** Skip pre-migration backup (defaults to false for file-backed DBs; always skipped for `:memory:`). */
  skipBackup?: boolean;
  /** Optional progress hook forwarded to Supervisor IPC during managed Host startup. */
  onMigrationProgress?: (event: MigrationProgressEvent) => void;
  /** Optional custom migration list for deterministic unit/recovery tests. */
  migrations?: readonly SchemaMigration[];
  /** Optional target schema version override paired with `migrations` in tests. */
  targetVersion?: number;
  /** Optional free-space probe override for deterministic low-disk tests. */
  availableBytes?: (dir: string) => number | null;
  /** Optional environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  appliedAt: number;
  durationMs: number;
  backupPath: string | null;
}

export const SCHEMA_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  backup_path TEXT
);
`;

export function verifyLedger(db: Database.Database, version: number, chain: Map<number, SchemaMigration>) {
  const rows = listAppliedMigrations(db);
  // v18 introduced the ledger. A direct initialization anchors later versions,
  // otherwise the complete chain must start at the first migration from v17.
  const first = rows[0];
  if (!first) {
    if (version !== 17) throw new Error("Missing SQLite migration ledger for an initialized Host");
    db.prepare("SELECT id, name FROM projects LIMIT 0");
    db.prepare("SELECT id, project_id, host_id FROM workspaces LIMIT 0");
    db.prepare("SELECT id, workspace_id, data FROM agents LIMIT 0");
    return;
  }
  if (first.name === "initial_schema" ? first.version < 17 || first.backupPath !== null : first.version !== 18)
    throw new Error("SQLite migration ledger is missing its starting record");
  for (const [i, row] of rows.entries()) {
    if (
      row.version !== version - rows.length + i + 1 ||
      (row.name === "initial_schema" ? i !== 0 : row.name !== chain.get(row.version)?.name)
    ) {
      throw new Error(
        "SQLite migration ledger disagrees with the committed schema. Check the database before continuing.",
      );
    }
  }
  // Verify the critical structures before idempotent schema declarations can mask a missing table.
  db.prepare("SELECT command_id, data FROM receipts LIMIT 0");
  db.prepare("SELECT seq, data FROM events LIMIT 0");
  db.prepare("SELECT id, native_executor, native_id FROM agents LIMIT 0");
  db.prepare("SELECT id, data_epoch, private_key FROM host_identity LIMIT 0");
  if (version >= 26) db.prepare("SELECT modified_files FROM agents LIMIT 0");
  if (version >= 27) db.prepare("SELECT created_by_agent_id FROM workspaces LIMIT 0");
  if (version >= 34) db.prepare("SELECT linked_agent_id FROM workspaces LIMIT 0");
  if (version >= 28) db.prepare("SELECT account_id FROM cloud_binding LIMIT 0");
  if (version >= 32) {
    db.prepare("SELECT id, executor, data FROM account_pools LIMIT 0");
    db.prepare("SELECT pool_id, member_id, cooldown_until FROM account_pool_member_health LIMIT 0");
  }
  if (version >= 33) {
    db.prepare("SELECT id, scope, workspace_id, status, data FROM specs LIMIT 0");
  }
}

export function validateMigrationChain(
  migrations: readonly SchemaMigration[],
  minVersion: number,
  targetVersion: number,
): Map<number, SchemaMigration> {
  const byVersion = new Map<number, SchemaMigration>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= minVersion) {
      throw new Error(`Invalid SQLite migration version ${migration.version} (must be > ${minVersion})`);
    }
    if (byVersion.has(migration.version)) {
      throw new Error(`Duplicate SQLite migration registered for version ${migration.version}`);
    }
    byVersion.set(migration.version, migration);
  }
  for (let v = minVersion + 1; v <= targetVersion; v += 1) {
    if (!byVersion.has(v)) {
      throw new Error(
        `Missing SQLite migration step for version ${v} (expected contiguous chain up to ${targetVersion})`,
      );
    }
  }
  return byVersion;
}

export function listAppliedMigrations(db: Database.Database): AppliedMigrationRecord[] {
  const exists = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get() as { ok?: number } | undefined;
  if (!exists?.ok) return [];
  const rows = db
    .prepare("SELECT version, name, applied_at, duration_ms, backup_path FROM schema_migrations ORDER BY version ASC")
    .all() as Array<{
    version: number;
    name: string;
    applied_at: number;
    duration_ms: number;
    backup_path: string | null;
  }>;
  return rows.map((row) => ({
    version: row.version,
    name: row.name,
    appliedAt: row.applied_at,
    durationMs: row.duration_ms,
    backupPath: row.backup_path,
  }));
}

export function applySchemaAndMigrations(params: {
  db: Database.Database;
  file: string;
  schemaSql: string;
  minMigratableVersion: number;
  targetVersion: number;
  migrations: readonly SchemaMigration[];
  options?: OpenDbOptions;
}): { migratedFrom: number | null; backupPath: string | null } {
  const { db, file, schemaSql, minMigratableVersion, targetVersion, migrations, options = {} } = params;
  const currentVersion = db.pragma("user_version", { simple: true }) as number;
  const hasTables =
    (
      db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get() as {
        n: number;
      }
    ).n > 0;

  const byVersion = validateMigrationChain(migrations, minMigratableVersion, targetVersion);
  const identity = readDatabaseIdentity(db);
  if (options.expectedHostId && (!identity || JSON.parse(identity)[0] !== options.expectedHostId)) {
    throw new Error("Host identity does not match the reviewed local service");
  }
  if (!hasTables && currentVersion === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(schemaSql);
      db.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
      db.prepare(
        "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at, duration_ms, backup_path) VALUES (?, ?, ?, ?, ?)",
      ).run(targetVersion, "initial_schema", Date.now(), 0, null);
      db.pragma(`user_version = ${targetVersion}`);
      db.exec("COMMIT");
    } catch (error) {
      if (db.inTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve original init error if rollback fails.
        }
      }
      throw error;
    }
    return { migratedFrom: null, backupPath: null };
  }

  if (currentVersion > targetVersion) {
    throw new Error(
      `Host database schema version is v${currentVersion}, which is newer than this Host build (v${targetVersion}). Downgrading is not supported; install a newer Ramulus build or restore a pre-migration backup.`,
    );
  }

  if (currentVersion < minMigratableVersion) {
    throw new Error(
      `Host database schema version is v${currentVersion}, which predates automatic migrations (minimum supported baseline: v${minMigratableVersion}). Preserve ${file} and use a compatible migration tool.`,
    );
  }

  verifyLedger(db, currentVersion, byVersion);
  const progress = options.onMigrationProgress;
  const fileBacked = Boolean(file) && file !== ":memory:";
  if (currentVersion < targetVersion && fileBacked && !options.skipBackup) {
    progress?.({ phase: "backup", fromVersion: currentVersion, toVersion: targetVersion, currentVersion });
  }
  const upgrade = fileBacked ? prepareUpgrade(db, file, currentVersion, targetVersion, options) : null;
  if (currentVersion === targetVersion && !upgrade) {
    db.exec(schemaSql);
    db.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
    return { migratedFrom: null, backupPath: null };
  }
  const fromVersion = upgrade?.from ?? currentVersion;
  const backupPath = upgrade?.path ?? null;
  db.exec(SCHEMA_MIGRATIONS_TABLE_SQL);

  for (let next = currentVersion + 1; next <= targetVersion; next += 1) {
    const migration = byVersion.get(next);
    if (!migration) {
      throw new Error(`Missing SQLite migration step for version ${next}`);
    }
    progress?.({
      phase: "step",
      fromVersion,
      toVersion: targetVersion,
      currentVersion: next,
      stepName: migration.name,
      backupPath,
    });
    const startedAt = Date.now();
    if (migration.disableForeignKeys) {
      db.pragma("foreign_keys = OFF");
    }
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        migration.up(db);
        if (migration.disableForeignKeys) {
          const violations = db.pragma("foreign_key_check") as unknown[];
          if (violations.length > 0) {
            throw new Error(
              `Foreign key integrity check failed after migration v${next} (${migration.name}): ${violations.length} violation(s)`,
            );
          }
        }
        const durationMs = Math.max(0, Date.now() - startedAt);
        db.prepare(
          "INSERT INTO schema_migrations (version, name, applied_at, duration_ms, backup_path) VALUES (?, ?, ?, ?, ?)",
        ).run(next, migration.name, Date.now(), durationMs, backupPath);
        db.pragma(`user_version = ${next}`);
        db.exec("COMMIT");
      } catch (error) {
        if (db.inTransaction) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Preserve original migration failure if rollback itself throws.
          }
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `SQLite migration v${next - 1} -> v${next} (${migration.name}) failed and was rolled back: ${detail}${backupPath ? ` (pre-migration backup: ${backupPath})` : ""}`,
        );
      }
    } finally {
      if (migration.disableForeignKeys) {
        db.pragma("foreign_keys = ON");
      }
    }
    upgrade?.commit(next);
    progress?.({ phase: "committed", fromVersion, toVersion: targetVersion, currentVersion: next, backupPath });
  }

  progress?.({ phase: "verifying", fromVersion, toVersion: targetVersion, currentVersion: targetVersion, backupPath });
  db.exec(schemaSql);
  verifyLedger(db, targetVersion, byVersion);
  if (
    db.pragma("user_version", { simple: true }) !== targetVersion ||
    readDatabaseIdentity(db) !== identity ||
    db.pragma("quick_check", { simple: true }) !== "ok" ||
    db.pragma("foreign_key_check", { simple: true }) !== undefined
  ) {
    throw new Error("SQLite migration integrity or identity check failed. Preserve the database and protected backup.");
  }
  progress?.({
    phase: "done",
    fromVersion,
    toVersion: targetVersion,
    currentVersion: targetVersion,
    backupPath,
  });

  if (upgrade) {
    if (options.onUpgradeValidated) options.onUpgradeValidated(upgrade.settle);
    else upgrade.settle();
  }
  return { migratedFrom: fromVersion, backupPath };
}
