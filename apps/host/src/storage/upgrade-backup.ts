// One journal per database, outside the file whose schema is changing. All mutations
// run under the Host data-directory lease (or the offline maintenance lease).
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import type { OpenDbOptions } from "./migrations.ts";

export const DEFAULT_PRE_MIGRATION_BACKUP_TTL_MS = 7 * 24 * 60 * 60_000;
const MiB = 1024 * 1024;

interface Upgrade {
  id: string;
  owner: string;
  identity: string | null;
  from: number;
  target: number;
  directory: string;
  digest: string | null;
  startedAt: number;
  committed: number;
  updatedAt: number;
  settledAt: number | null;
}

export function readDatabaseIdentity(db: Database.Database): string | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_identity'").get()) return null;
  const row = db.prepare("SELECT id, data_epoch FROM host_identity WHERE slot=1").get() as
    | { id: string; data_epoch: string }
    | undefined;
  if (!row) return null;
  if (!row.id || !row.data_epoch) throw new Error("Incomplete SQLite Host identity");
  return JSON.stringify([row.id, row.data_epoch]);
}

function digestFile(file: string): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(MiB);
  const fd = openSync(file, "r");
  try {
    for (;;) {
      const length = readSync(fd, chunk);
      if (!length) return hash.digest("hex");
      hash.update(chunk.subarray(0, length));
    }
  } finally {
    closeSync(fd);
  }
}

function sync(path: string) {
  if (process.platform === "win32" && statSync(path).isDirectory()) return;
  // Windows FlushFileBuffers requires GENERIC_WRITE; opening read-only fails with EPERM.
  const fd = openSync(path, process.platform === "win32" ? "r+" : "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function journal(file: string): Upgrade[] {
  const path = `${file}.upgrades.json`;
  if (!existsSync(path)) return [];
  const records: Upgrade[] = JSON.parse(readFileSync(path, "utf8"));
  if (
    !Array.isArray(records) ||
    records.filter((r) => r.settledAt === null).length > 1 ||
    records.some(
      (r) =>
        !/^[a-f0-9-]{36}$/.test(r.id) ||
        !/^[a-f0-9]{16}$/.test(r.owner) ||
        !Number.isInteger(r.from) ||
        r.from < 1 ||
        !Number.isInteger(r.target) ||
        r.target <= r.from ||
        !Number.isInteger(r.committed) ||
        r.committed < r.from ||
        r.committed > r.target ||
        typeof r.directory !== "string" ||
        (r.digest !== null && !/^[a-f0-9]{64}$/.test(r.digest)) ||
        (r.settledAt !== null && (!Number.isSafeInteger(r.settledAt) || r.committed !== r.target || !r.digest)),
    )
  ) {
    throw new Error("Invalid SQLite upgrade journal. Preserve the database and backups for inspection.");
  }
  return records;
}

// Opening a missing path with SQLite's default flags would create a new Host at the old location.
export function assertDatabasePresent(file: string, expectedHostId?: string) {
  if (existsSync(file) && statSync(file).size > 0) return;
  assertCanInitialize(file, expectedHostId);
}

// A replacement can be a valid, non-zero SQLite file containing no application tables.
export function assertCanInitialize(file: string, expectedHostId?: string) {
  if (journal(file).length)
    throw new Error("Missing or empty SQLite database with an upgrade record. Preserve the backups for inspection.");
  if (expectedHostId)
    throw new Error("Host identity does not match the reviewed local service (missing or empty SQLite database)");
}

function persist(file: string, records: Upgrade[]) {
  const path = `${file}.upgrades.json`;
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(records), { flag: "wx", mode: 0o600, flush: true });
  renameSync(tmp, path);
  sync(dirname(file));
}

function ownerKey(file: string, identity: string | null) {
  const stat = statSync(file, { bigint: true });
  // Before Host identity exists, a replaced file must not inherit an old operation.
  return createHash("sha256")
    .update(JSON.stringify([realpathSync(file), identity ?? String(stat.ino)]))
    .digest("hex")
    .slice(0, 16);
}
function snapshotPath(file: string, record: Upgrade) {
  return join(record.directory, `${basename(file)}.pre-v${record.from}.${record.owner}.${record.id}.bak`);
}

// v30–33 leave conversation items and their search trees intact. When the
// conservative estimate would block the upgrade, measure all OTHER trees,
// including indexes and FTS shadow tables. CROSS JOIN keeps dbstat constrained
// to one named tree at a time. Unknown plans retain the full rebuild budget.
function rebuildBytes(db: Database.Database, live: number) {
  const row = db
    .prepare(`
    SELECT sum(d.pgsize) AS bytes FROM sqlite_schema AS s CROSS JOIN dbstat AS d
    WHERE s.rootpage > 0 AND s.tbl_name <> 'items' AND s.tbl_name NOT GLOB 'conv_fts*'
      AND d.name = s.name AND d.aggregate = 1
  `)
    .get() as { bytes: number | null };
  const size = row.bytes;
  return size && Number.isSafeInteger(size) && size > 0 ? Math.min(size, live) : live;
}

function checkUpgradeCapacity(
  db: Database.Database,
  file: string,
  backupDir: string | null,
  current: number,
  target: number,
  options: OpenDbOptions = {},
) {
  const historyUnchanged = !options.migrations && current >= 29 && target <= 33;
  const dbDir = dirname(file);
  // A WAL can contain many revisions of one page. Read one committed view, including
  // uncheckpointed pages, without walking any tables or checkpointing a live Host.
  const { pages, unused, bytes } = db
    .prepare(
      "SELECT page_count AS pages, freelist_count AS unused, page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
    )
    .get() as { pages: number; unused: number; bytes: number };
  const live = (pages - unused) * bytes;
  if (!Number.isSafeInteger(live) || live <= 0 || unused < 0 || !Number.isSafeInteger(pages * bytes))
    throw new Error("Cannot verify SQLite migration page counts");
  // VACUUM INTO omits free pages. Keep room for a live copy each for main-file
  // growth, WAL and temporary rebuilds, plus any outstanding main-file extension.
  const backupBytes = backupDir ? Math.ceil(live * 1.15) + 32 * MiB : 0;
  const checkpoint = Math.max(0, pages * bytes - statSync(file).size);
  const growth = live + checkpoint + 32 * MiB;
  const shared = backupDir && statSync(backupDir).dev === statSync(dbDir).dev;
  let measured: number | undefined;
  const check = (dir: string, base: number, includeRebuild: boolean) => {
    const fs = statfsSync(dir);
    const free = options.availableBytes ? options.availableBytes(dir) : fs.bavail * fs.bsize;
    if (free === null || !Number.isFinite(free)) throw new Error(`Cannot verify SQLite migration space in ${dir}`);
    if (
      includeRebuild &&
      historyUnchanged &&
      free < base + 2 * live &&
      measured === undefined &&
      db.prepare("SELECT sqlite_compileoption_used('ENABLE_DBSTAT_VTAB')").pluck().get() === 1
    )
      measured = rebuildBytes(db, live);
    const required = base + (includeRebuild ? 2 * (measured ?? live) : 0);
    if (free < required)
      throw new Error(
        "Insufficient disk space in " +
          dir +
          " for SQLite migration (need " +
          Math.ceil(required / MiB) +
          " MiB, available " +
          Math.floor(free / MiB) +
          " MiB). " +
          (shared
            ? "Free space or move RAMULUS_DB_BACKUP_DIR to another volume."
            : dir === dbDir
              ? "Free space on the database volume."
              : "Free space on the backup volume (RAMULUS_DB_BACKUP_DIR)."),
      );
  };
  check(dbDir, growth + (shared ? backupBytes : 0), true);
  if (backupDir && backupDir !== dbDir) check(backupDir, backupBytes + (shared ? growth : 0), !!shared);
}

function verifySnapshot(path: string, record: Upgrade) {
  if (!lstatSync(path).isFile() || (existsSync(`${path}-wal`) && statSync(`${path}-wal`).size))
    throw new Error("Unsafe SQLite backup");
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (
      db.pragma("user_version", { simple: true }) !== record.from ||
      readDatabaseIdentity(db) !== record.identity ||
      db.pragma("integrity_check", { simple: true }) !== "ok"
    )
      throw new Error("SQLite backup verification failed");
  } finally {
    db.close();
  }
  const digest = digestFile(path);
  if (record.digest !== null && digest !== record.digest) throw new Error("SQLite backup digest mismatch");
  return digest;
}

function hasBackupLinks(db: Database.Database, file: string, record: Upgrade, through: number) {
  const linked = db
    .prepare("SELECT count(*) FROM schema_migrations WHERE version > ? AND version <= ? AND backup_path = ?")
    .pluck()
    .get(record.from, through, snapshotPath(file, record));
  return linked === through - record.from;
}

function assertUpgradeOwner(
  db: Database.Database,
  file: string,
  record: Upgrade,
  identity: string | null,
  current: number,
  target: number,
) {
  // A legacy file without an identity receives one only after schema validation.
  // Its original inode and all committed ledger links must still match the operation.
  const firstIdentity = record.identity === null && current === record.target && record.committed === current;
  if (
    record.owner !== ownerKey(file, record.identity) ||
    (record.identity !== identity && !firstIdentity) ||
    current < record.committed ||
    current > record.target ||
    target < record.target
  ) {
    throw new Error(
      "SQLite upgrade identity, timeline or version mismatch. Preserve the original database and backup.",
    );
  }
  if (current > record.from && !hasBackupLinks(db, file, record, current))
    throw new Error("SQLite migration ledger does not match the protected backup");
}

/** The advisory check must inspect the same protected volume the lease holder will reuse. */
export function preflightUpgradeBackup(
  db: Database.Database,
  file: string,
  identity: string | null,
  current: number,
  target: number,
  env: NodeJS.ProcessEnv,
) {
  file = resolve(file);
  const pending = journal(file).find((record) => record.settledAt === null);
  let needsSnapshot = true;
  if (pending) {
    assertUpgradeOwner(db, file, pending, identity, current, target);
    const path = snapshotPath(file, pending);
    if (existsSync(path)) {
      verifySnapshot(path, pending);
      needsSnapshot = false;
    } else if (pending.digest || pending.from !== current) {
      throw new Error("Missing protected SQLite backup. Check the original backup volume.");
    }
  }
  if (current === target) return;
  for (const path of [dirname(file), file]) accessSync(path, constants.W_OK);
  let destination: string | null = null;
  if (needsSnapshot) {
    destination = pending?.directory ?? resolve(env.RAMULUS_DB_BACKUP_DIR?.trim() || dirname(file));
    while (!existsSync(destination) && destination !== dirname(destination)) destination = dirname(destination);
    if (!statSync(destination).isDirectory()) throw new Error("SQLite backup destination is not a directory");
    accessSync(destination, constants.W_OK | constants.X_OK);
  }
  checkUpgradeCapacity(db, file, destination, current, target);
}

export function prepareUpgrade(
  db: Database.Database,
  file: string,
  current: number,
  target: number,
  options: OpenDbOptions,
) {
  file = resolve(file);
  const records = journal(file);
  const previous = records.find((r) => r.settledAt === null);
  if (!previous && (current === target || options.skipBackup)) return null;
  const identity = readDatabaseIdentity(db);
  const owner = ownerKey(file, identity);
  const directory =
    previous?.directory ??
    resolve(options.backupDir?.trim() || (options.env ?? process.env).RAMULUS_DB_BACKUP_DIR?.trim() || dirname(file));
  const record: Upgrade = previous ?? {
    id: randomUUID(),
    owner,
    identity,
    directory,
    from: current,
    target,
    digest: null,
    committed: current,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    settledAt: null,
  };
  if (previous) assertUpgradeOwner(db, file, record, identity, current, target);
  const path = snapshotPath(file, record);
  const update = (committed: number, settle = false) => {
    record.committed = committed;
    record.updatedAt = Date.now();
    if (settle) record.settledAt = record.updatedAt;
    persist(file, records);
  };
  if (current < target) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    checkUpgradeCapacity(db, file, existsSync(path) ? null : directory, current, target, options);
  }
  if (!previous) {
    records.push(record);
    persist(file, records);
  }
  if (!existsSync(path)) {
    if (record.digest || record.from !== current)
      throw new Error("Missing protected SQLite backup. Check the original backup volume.");
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      closeSync(openSync(tmp, "wx", 0o600));
      db.prepare("VACUUM INTO ?").run(tmp);
      if (process.platform !== "win32") chmodSync(tmp, 0o600);
      record.digest = verifySnapshot(tmp, record);
      sync(tmp);
      renameSync(tmp, path);
      sync(directory);
    } finally {
      rmSync(tmp, { force: true });
    }
  } else {
    // Includes a crash between publishing a complete snapshot and recording its digest.
    record.digest = verifySnapshot(path, record);
  }
  record.target = target;
  update(current);
  return { path, from: record.from, commit: update, settle: () => update(target, true) };
}

// Hash incrementally so retention cannot monopolize the live Host's event loop.
// File identity, journal and ledger must still agree after asynchronous I/O.
export async function pruneAgedPreMigrationBackups(
  backupDir: string,
  file: string,
  options?: { maxAgeMs?: number; now?: number; dryRun?: boolean; signal?: AbortSignal },
) {
  const removed: string[] = [];
  let bytesFreed = 0;
  try {
    file = resolve(file);
    const candidates = journal(file);
    const now = options?.now ?? Date.now();
    const age = Math.max(0, options?.maxAgeMs ?? DEFAULT_PRE_MIGRATION_BACKUP_TTL_MS);
    for (const record of candidates) {
      if (options?.signal?.aborted) break;
      if (
        record.settledAt === null ||
        !record.digest ||
        record.directory !== resolve(backupDir) ||
        record.owner !== ownerKey(file, record.identity) ||
        now - record.settledAt < age
      )
        continue;
      const path = snapshotPath(file, record);
      if (!existsSync(path) || existsSync(`${path}-wal`)) continue;
      const before = lstatSync(path, { bigint: true });
      if (!before.isFile()) continue;
      const hash = createHash("sha256");
      const stream = createReadStream(path, { highWaterMark: 256 * 1024, signal: options?.signal });
      for await (const chunk of stream) hash.update(chunk);
      options?.signal?.throwIfAborted();
      const after = lstatSync(path, { bigint: true });
      if (
        !after.isFile() ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.ctimeNs !== after.ctimeNs ||
        hash.digest("hex") !== record.digest ||
        existsSync(`${path}-wal`)
      )
        continue;
      const records = journal(file);
      const current = records.find((entry) => entry.id === record.id);
      if (!current || JSON.stringify(current) !== JSON.stringify(record)) continue;
      const active = new Database(file, { readonly: true, fileMustExist: true, timeout: 250 });
      try {
        const identity = readDatabaseIdentity(active);
        const version = active.pragma("user_version", { simple: true }) as number;
        if (
          record.identity !== identity ||
          record.owner !== ownerKey(file, identity) ||
          version < record.target ||
          !hasBackupLinks(active, file, record, record.target)
        )
          continue;
      } finally {
        active.close();
      }
      if (!options?.dryRun) {
        rmSync(path);
        persist(
          file,
          records.filter((entry) => entry !== current),
        );
      }
      removed.push(path);
      bytesFreed += Number(after.size);
    }
  } catch {
    /* Unknown ownership, shutdown or an incomplete journal must never authorize deletion. */
  }
  return { removed, bytesFreed };
}
