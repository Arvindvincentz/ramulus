// Bounded background & offline SQLite compaction for `host.db`:
// 1. Background `compactLegacyToolItemsBatch`: scans `items` monotonically by `rowid` within a strict
//    per-tick time budget (<= 40ms) so legacy uncompressed `diffs`, duplicated edit/write `input`s,
//    and oversized pre-spill inline `output`s shrink gradually without stalling the Host event loop.
// 2. Offline `compactHostDatabase`: acquires the Host `instance.lease`, finishes compacting all
//    legacy `tool_call` rows, enables `PRAGMA auto_vacuum = INCREMENTAL`, runs `VACUUM` + WAL
//    truncation + `PRAGMA optimize`, and optionally prunes obsolete `.pre-v*.bak` backups.
import { existsSync, statfsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compactFileDiffs, compactToolInput, type FileDiff, stripRedundantEditToolInput } from "@ramulus/core";
import { acquireServiceLease } from "@ramulus/host-service/runtime";
import Database from "better-sqlite3";
import { pruneAgedPreMigrationBackups } from "./migrations.ts";
import { INLINE_TOOL_OUTPUT_MAX_BYTES, truncateToolOutput } from "./tool-outputs.ts";

export const COMPACTION_CURSOR_KV_KEY = "storage.compaction.items_rowid_cursor";
export const COMPACTION_VERSION_KV_KEY = "storage.compaction.version";
export const COMPACTION_LOGIC_VERSION = "1";

const DEFAULT_MIN_ITEM_BYTES = 8 * 1024;
const DEFAULT_BATCH_SCAN_LIMIT = 256;
const DEFAULT_TIME_BUDGET_MS = 40;
const VACUUM_MIN_MARGIN_BYTES = 32 * 1024 * 1024;

export interface LegacyCompactionBatchOptions {
  /** Number of rows scanned per batch along `items.rowid` (default 256). */
  scanLimit?: number;
  /** Minimum raw UTF-8 byte length of `items.data` to consider compacting (default 8 KiB). */
  minBytes?: number;
  /** Soft wall-clock time budget in ms per batch so background Host ticks stay responsive (default 40ms). */
  timeBudgetMs?: number;
  /** Start from `rowid = 0` instead of reading the persisted cursor from `host_kv`. */
  resetCursor?: boolean;
  /** When true, computes savings without writing changes or advancing `host_kv`. */
  dryRun?: boolean;
  /** Explicit starting `rowid` cursor (used by `dryRun` loops when `host_kv` is not mutated). */
  startAfterRowid?: number;
}

export interface LegacyCompactionBatchResult {
  scanned: number;
  compacted: number;
  bytesSaved: number;
  lastRowid: number;
  done: boolean;
}

export interface HostDbCompactionOptions {
  /** Host data directory containing `instance.lease` (defaults to `dirname(dbPath)`). */
  dataDir?: string;
  /** Pre-migration backup directory (defaults to `RAMULUS_DB_BACKUP_DIR` or `dirname(dbPath)`). */
  backupDir?: string;
  /** Inspect bloat and estimate savings read-only without mutating the database or taking a lease. */
  dryRun?: boolean;
  /** Also remove obsolete `<db>.pre-v*.bak` pre-migration backups (default false). */
  pruneBackups?: boolean;
  /** Skip `instance.lease` acquisition (only for isolated snapshot copies / unit tests). */
  skipLease?: boolean;
  /** Minimum `items.data` size to inspect (default 8 KiB). */
  minBytes?: number;
  /** Optional free-space probe override for deterministic unit tests. */
  availableBytes?: (dir: string) => number | null;
  env?: NodeJS.ProcessEnv;
}

export interface HostDbCompactionResult {
  dbPath: string;
  dryRun: boolean;
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  pageSize: number;
  pageCountBefore: number;
  pageCountAfter: number;
  freelistBefore: number;
  freelistAfter: number;
  freelistBytesBefore: number;
  autoVacuumBefore: number;
  autoVacuumAfter: number;
  rowsScanned: number;
  rowsCompacted: number;
  itemBytesSaved: number;
  backupsPruned: number;
  backupsBytesFreed: number;
  integrityOk: boolean;
  durationMs: number;
}

function fileSizeOrZero(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function dbFootprintBytes(dbPath: string): number {
  return fileSizeOrZero(dbPath) + fileSizeOrZero(`${dbPath}-wal`) + fileSizeOrZero(`${dbPath}-shm`);
}

function defaultAvailableBytes(dir: string): number | null {
  try {
    const info = statfsSync(dir);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return null;
  }
}

function formatMiB(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MiB`;
}

/**
 * Applies all storage compaction transforms to a single settled `tool_call` JSON payload:
 * 1. Compacts full-file `oldText`/`newText` diffs into bounded unified patches (`compactFileDiffs`).
 * 2. Bounds oversized `input` strings (`compactToolInput`) and strips duplicated edit/write payloads
 *    once authoritative `diffs` are present (`stripRedundantEditToolInput`).
 * 3. Truncates legacy oversized inline `output` (> 40 KiB) using the standard head+tail preview format.
 * Returns the compacted JSON string only when it is strictly smaller in UTF-8 bytes, otherwise `null`.
 */
export function compactStoredToolCallJson(rawJson: string): { nextJson: string; bytesSaved: number } | null {
  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(rawJson) as unknown;
    if (!val || typeof val !== "object" || Array.isArray(val)) return null;
    parsed = val as Record<string, unknown>;
  } catch {
    return null;
  }
  if (parsed.kind !== "tool_call" || parsed.status === "running") return null;

  let changed = false;
  const next: Record<string, unknown> = { ...parsed };

  const rawDiffs = Array.isArray(parsed.diffs) ? (parsed.diffs as FileDiff[]) : [];
  let nextDiffs = rawDiffs;
  if (rawDiffs.length > 0) {
    const compacted = compactFileDiffs(rawDiffs);
    if (compacted !== rawDiffs) {
      nextDiffs = compacted;
      next.diffs = compacted;
      changed = true;
    }
  }

  const toolKind = typeof parsed.toolKind === "string" ? parsed.toolKind : "";
  if (parsed.input !== undefined) {
    const boundedInput = compactToolInput(parsed.input);
    const strippedInput = stripRedundantEditToolInput(toolKind, boundedInput, nextDiffs);
    if (strippedInput !== parsed.input) {
      next.input = strippedInput;
      changed = true;
    }
  }

  if (typeof parsed.output === "string" && Buffer.byteLength(parsed.output) > INLINE_TOOL_OUTPUT_MAX_BYTES) {
    const truncated = truncateToolOutput(parsed.output);
    if (truncated.truncated) {
      next.output = truncated.preview;
      next.outputTruncated = true;
      if (typeof parsed.outputTotalBytes !== "number") {
        next.outputTotalBytes = truncated.totalBytes;
      }
      changed = true;
    }
  }

  if (!changed) return null;
  const nextJson = JSON.stringify(next);
  const beforeBytes = Buffer.byteLength(rawJson);
  const afterBytes = Buffer.byteLength(nextJson);
  if (afterBytes >= beforeBytes) return null;
  return { nextJson, bytesSaved: beforeBytes - afterBytes };
}

function readCompactionCursor(db: Database.Database): number {
  try {
    const verRow = db.prepare("SELECT value FROM host_kv WHERE key = ?").get(COMPACTION_VERSION_KV_KEY) as
      | { value: string }
      | undefined;
    if (verRow?.value !== COMPACTION_LOGIC_VERSION) return 0;
    const row = db.prepare("SELECT value FROM host_kv WHERE key = ?").get(COMPACTION_CURSOR_KV_KEY) as
      | { value: string }
      | undefined;
    const n = row ? Number.parseInt(row.value, 10) : 0;
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeCompactionCursor(db: Database.Database, rowid: number): void {
  const now = Date.now();
  const upsert = db.prepare(
    "INSERT INTO host_kv(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  );
  upsert.run(COMPACTION_VERSION_KV_KEY, COMPACTION_LOGIC_VERSION, now);
  upsert.run(COMPACTION_CURSOR_KV_KEY, String(rowid), now);
}

/**
 * Scans a bounded slice of `items` along `rowid` and compacts oversized settled `tool_call` rows.
 * Safe to invoke periodically from the live Host maintenance timer: honors `timeBudgetMs` and persists
 * its `rowid` watermark in `host_kv` so settled rows are never re-scanned needlessly.
 */
export function compactLegacyToolItemsBatch(
  db: Database.Database,
  options: LegacyCompactionBatchOptions = {},
): LegacyCompactionBatchResult {
  const scanLimit = Math.max(1, options.scanLimit ?? DEFAULT_BATCH_SCAN_LIMIT);
  const minBytes = Math.max(1024, options.minBytes ?? DEFAULT_MIN_ITEM_BYTES);
  const timeBudgetMs = Math.max(1, options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const dryRun = options.dryRun === true;

  const startCursor =
    options.startAfterRowid !== undefined
      ? Math.max(0, options.startAfterRowid)
      : options.resetCursor
        ? 0
        : readCompactionCursor(db);

  const startedAt = performance.now();
  const rows = db
    .prepare(
      `SELECT rowid, id, kind, status, length(CAST(data AS BLOB)) AS byte_len
       FROM items
       WHERE rowid > ?
       ORDER BY rowid ASC
       LIMIT ?`,
    )
    .all(startCursor, scanLimit) as Array<{
    rowid: number;
    id: string;
    kind: string;
    status: string | null;
    byte_len: number;
  }>;

  if (rows.length === 0) {
    return { scanned: 0, compacted: 0, bytesSaved: 0, lastRowid: startCursor, done: true };
  }

  const readDataStmt = db.prepare("SELECT data FROM items WHERE id = ?");
  const pendingUpdates: Array<{ id: string; nextJson: string }> = [];
  let scanned = 0;
  let compacted = 0;
  let bytesSaved = 0;
  let lastRowid = startCursor;
  let stoppedEarly = false;

  for (const row of rows) {
    if (scanned > 0 && performance.now() - startedAt >= timeBudgetMs) {
      stoppedEarly = true;
      break;
    }
    scanned += 1;
    lastRowid = row.rowid;
    if (row.kind !== "tool_call" || row.status === "running" || row.byte_len < minBytes) {
      continue;
    }
    const payloadRow = readDataStmt.get(row.id) as { data: string } | undefined;
    if (!payloadRow?.data) continue;
    const result = compactStoredToolCallJson(payloadRow.data);
    if (!result) continue;
    compacted += 1;
    bytesSaved += result.bytesSaved;
    if (!dryRun) {
      pendingUpdates.push({ id: row.id, nextJson: result.nextJson });
    }
  }

  if (!dryRun) {
    const updateStmt = db.prepare("UPDATE items SET data = ? WHERE id = ?");
    const commitBatch = db.transaction(() => {
      for (const u of pendingUpdates) {
        updateStmt.run(u.nextJson, u.id);
      }
      writeCompactionCursor(db, lastRowid);
    });
    commitBatch();
  }

  const done = !stoppedEarly && rows.length < scanLimit;
  return { scanned, compacted, bytesSaved, lastRowid, done };
}

/**
 * Offline database compaction & vacuum tool (`ramulus host compact-db`).
 * - Refuses to mutate a database whose `dataDir/instance.lease` is currently held by a live Host.
 * - Compacts all legacy oversized `tool_call` items, enables `PRAGMA auto_vacuum = INCREMENTAL`,
 *   runs `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)` + `PRAGMA optimize`, and verifies `quick_check`.
 */
export async function compactHostDatabase(
  dbPath: string,
  options: HostDbCompactionOptions = {},
): Promise<HostDbCompactionResult> {
  const startedAt = performance.now();
  const resolvedDbPath = resolve(dbPath);
  if (!existsSync(resolvedDbPath)) {
    throw new Error(`Host database not found at ${resolvedDbPath}`);
  }
  const dryRun = options.dryRun === true;
  const pruneBackups = options.pruneBackups === true;
  const dataDir = resolve(options.dataDir ?? dirname(resolvedDbPath));
  const env = options.env ?? process.env;
  const backupDir = resolve(options.backupDir?.trim() || env.RAMULUS_DB_BACKUP_DIR?.trim() || dirname(resolvedDbPath));
  const minBytes = Math.max(1024, options.minBytes ?? DEFAULT_MIN_ITEM_BYTES);

  let releaseLease: (() => void) | null = null;
  if (!dryRun && !options.skipLease) {
    try {
      releaseLease = acquireServiceLease(join(dataDir, "instance.lease"), "Host data directory");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Cannot compact ${resolvedDbPath} while Ramulus Host is running (${detail}). Stop the local Host first (\`ramulus host review stop\`) or pass \`--dry-run\` to inspect savings read-only.`,
      );
    }
  }

  try {
    const bytesBefore = dbFootprintBytes(resolvedDbPath);
    const db = new Database(resolvedDbPath, dryRun ? { readonly: true } : undefined);
    let pageSize = 4096;
    let pageCountBefore = 0;
    let freelistBefore = 0;
    let autoVacuumBefore = 0;
    let pageCountAfter = 0;
    let freelistAfter = 0;
    let autoVacuumAfter = 0;
    let rowsScanned = 0;
    let rowsCompacted = 0;
    let itemBytesSaved = 0;
    let integrityOk = true;

    try {
      db.pragma("busy_timeout = 5000");
      pageSize = (db.pragma("page_size", { simple: true }) as number) || 4096;
      pageCountBefore = (db.pragma("page_count", { simple: true }) as number) || 0;
      freelistBefore = (db.pragma("freelist_count", { simple: true }) as number) || 0;
      autoVacuumBefore = (db.pragma("auto_vacuum", { simple: true }) as number) || 0;

      if (dryRun) {
        let cursor = 0;
        while (true) {
          const batch = compactLegacyToolItemsBatch(db, {
            dryRun: true,
            startAfterRowid: cursor,
            scanLimit: 512,
            minBytes,
            timeBudgetMs: Number.POSITIVE_INFINITY,
          });
          rowsScanned += batch.scanned;
          rowsCompacted += batch.compacted;
          itemBytesSaved += batch.bytesSaved;
          cursor = batch.lastRowid;
          if (batch.done) break;
        }
        pageCountAfter = pageCountBefore;
        freelistAfter = freelistBefore;
        autoVacuumAfter = autoVacuumBefore;
      } else {
        db.pragma("foreign_keys = ON");
        const freelistBytesBefore = freelistBefore * pageSize;
        const dbDir = dirname(resolvedDbPath);
        const freeBytes = (options.availableBytes ?? defaultAvailableBytes)(dbDir);
        // SQLite VACUUM writes a temporary copy roughly the size of the live non-free pages.
        const liveBytesEstimate = Math.max(0, bytesBefore - freelistBytesBefore);
        const requiredBytes = Math.max(
          VACUUM_MIN_MARGIN_BYTES,
          Math.ceil(liveBytesEstimate * 1.15) + VACUUM_MIN_MARGIN_BYTES,
        );
        if (freeBytes !== null && freeBytes < requiredBytes) {
          throw new Error(
            `Insufficient disk space in ${dbDir} to VACUUM ${basename(resolvedDbPath)} (need ~${formatMiB(requiredBytes)}, available ${formatMiB(freeBytes)}).`,
          );
        }

        let cursor = 0;
        while (true) {
          const batch = compactLegacyToolItemsBatch(db, {
            resetCursor: cursor === 0,
            startAfterRowid: cursor,
            scanLimit: 512,
            minBytes,
            timeBudgetMs: Number.POSITIVE_INFINITY,
          });
          rowsScanned += batch.scanned;
          rowsCompacted += batch.compacted;
          itemBytesSaved += batch.bytesSaved;
          cursor = batch.lastRowid;
          if (batch.done) break;
        }

        // Enable INCREMENTAL auto_vacuum before VACUUM so future deletions/prunes can shrink on disk automatically.
        if (autoVacuumBefore !== 2) {
          db.pragma("auto_vacuum = INCREMENTAL");
        }
        db.exec("VACUUM");
        try {
          db.pragma("wal_checkpoint(TRUNCATE)");
        } catch {
          // Non-WAL mode or passive checkpoint fallback.
        }
        try {
          db.pragma("optimize");
        } catch {
          // Best-effort query planner refresh.
        }
        const check = db.pragma("quick_check(1)", { simple: true });
        integrityOk = check === "ok";
        if (!integrityOk) {
          throw new Error(`SQLite integrity check failed after compaction: ${String(check)}`);
        }
        pageCountAfter = (db.pragma("page_count", { simple: true }) as number) || 0;
        freelistAfter = (db.pragma("freelist_count", { simple: true }) as number) || 0;
        autoVacuumAfter = (db.pragma("auto_vacuum", { simple: true }) as number) || 0;
      }
    } finally {
      db.close();
    }

    const freelistBytesBefore = freelistBefore * pageSize;
    const backupCleanup = pruneBackups
      ? await pruneAgedPreMigrationBackups(backupDir, resolvedDbPath, { maxAgeMs: 0, dryRun })
      : { removed: [], bytesFreed: 0 };

    const bytesAfter = dryRun
      ? Math.max(0, bytesBefore - freelistBytesBefore - itemBytesSaved)
      : dbFootprintBytes(resolvedDbPath);
    const bytesSaved = dryRun ? freelistBytesBefore + itemBytesSaved : Math.max(0, bytesBefore - bytesAfter);

    return {
      dbPath: resolvedDbPath,
      dryRun,
      bytesBefore,
      bytesAfter,
      bytesSaved,
      pageSize,
      pageCountBefore,
      pageCountAfter,
      freelistBefore,
      freelistAfter,
      freelistBytesBefore,
      autoVacuumBefore,
      autoVacuumAfter,
      rowsScanned,
      rowsCompacted,
      itemBytesSaved,
      backupsPruned: backupCleanup.removed.length,
      backupsBytesFreed: backupCleanup.bytesFreed,
      integrityOk,
      durationMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    releaseLease?.();
  }
}
