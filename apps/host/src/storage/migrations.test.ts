import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../host.ts";
import {
  listAppliedMigrations,
  MIGRATIONS,
  MIN_MIGRATABLE_VERSION,
  type MigrationProgressEvent,
  openDb,
  preflightHostUpgrade,
  SCHEMA_VERSION,
  type SchemaMigration,
} from "./db.ts";
import { pruneAgedPreMigrationBackups, validateMigrationChain } from "./migrations.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/**
 * Create a realistic v17 database exhibiting all pre-v18 schema quirks (missing columns,
 * legacy FK-constrained `attachments`, un-backfilled `agents.native_executor/native_id`)
 * plus uncheckpointed WAL frames to verify WAL-consistent backup via VACUUM INTO.
 */
function createLegacyV17Fixture(dbPath: string): void {
  const raw = new Database(dbPath);
  try {
    raw.pragma("journal_mode = WAL");
    raw.pragma("foreign_keys = ON");
    raw.pragma("wal_autocheckpoint = 0");
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        personal INTEGER NOT NULL,
        group_key TEXT,
        avatar TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        host_id TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        role TEXT,
        origin_workspace_id TEXT,
        base_ref TEXT,
        avatar TEXT,
        archived INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (host_id, path)
      );
      CREATE TABLE agents (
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
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0,
        data TEXT NOT NULL
      );
      CREATE TABLE browser_sessions (
        id_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE attachments (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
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
    `);
    raw.prepare("INSERT INTO projects (id, name, personal, created_at) VALUES (?, ?, ?, ?)").run("p1", "Demo", 0, 100);
    raw
      .prepare(
        "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("w1", "p1", "h1", "Main", "/tmp/demo-v17-ws", 0, 100);
    const agentJson = JSON.stringify({
      id: "a1",
      workspaceId: "w1",
      executor: "codex",
      state: "idle",
      title: "Legacy Thread",
      nativeRef: { executor: "codex", nativeId: "native-thread-42" },
      createdAt: 100,
      updatedAt: 200,
    });
    raw
      .prepare(
        "INSERT INTO agents (id, workspace_id, executor, title, native_executor, native_id, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("a1", "w1", "codex", "Legacy Thread", "codex", "native-thread-42", 100, 200, agentJson);
    raw
      .prepare(
        "INSERT INTO attachments (id, workspace_id, agent_id, sha256, kind, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("att1", "w1", "a1", "deadbeef", "image", "shot.png", "image/png", 1234, 250);
    raw.pragma("user_version = 17");
  } finally {
    raw.close();
  }
}

function seedLegacyPetTables(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pets (
      pet_id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      workspace_path TEXT UNIQUE NOT NULL,
      updated_at INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pet_messages (
      message_id TEXT PRIMARY KEY,
      pet_id TEXT NOT NULL REFERENCES pets(pet_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      turn_id TEXT,
      matter_id TEXT,
      role TEXT NOT NULL,
      intent TEXT,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pet_triggers (
      trigger_id TEXT PRIMARY KEY,
      pet_id TEXT NOT NULL REFERENCES pets(pet_id) ON DELETE CASCADE,
      slug TEXT NOT NULL,
      public_hook_id TEXT UNIQUE,
      enabled INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pet_turns (
      turn_id TEXT PRIMARY KEY,
      pet_id TEXT NOT NULL REFERENCES pets(pet_id) ON DELETE CASCADE,
      priority TEXT NOT NULL,
      status TEXT NOT NULL,
      queued_at INTEGER NOT NULL,
      ended_at INTEGER,
      data TEXT NOT NULL
    );
  `);
}

describe("SQLite automatic forward migrations", () => {
  it("retires v29 draft data once, protects recently orphaned files and backs up the original", () => {
    const dir = makeTempDir("ramulus-retire-drafts-");
    const path = join(dir, "host.db");
    const legacy = openDb(path, { targetVersion: 29 });
    try {
      seedLegacyPetTables(legacy);
      expect(legacy.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'synced_drafts%'").all()).toEqual([]);
      legacy.exec(`
        CREATE TABLE synced_drafts(scope TEXT, target_id TEXT, text TEXT, attachments_json TEXT, captures_json TEXT);
        CREATE INDEX synced_drafts_updated ON synced_drafts(target_id);
        CREATE TRIGGER synced_drafts_del_agent AFTER DELETE ON agents BEGIN DELETE FROM synced_drafts WHERE target_id = OLD.id; END;
        CREATE TRIGGER synced_drafts_del_workspace AFTER DELETE ON workspaces BEGIN DELETE FROM synced_drafts WHERE target_id = OLD.id; END;
        CREATE TRIGGER synced_drafts_del_pet AFTER DELETE ON pets BEGIN DELETE FROM synced_drafts WHERE target_id = OLD.pet_id; END;
        INSERT INTO synced_drafts VALUES ('agent','a','private','[{"id":"file"}]','[{"ref":{"id":"shot"}}]'),
          ('pet','p','other','broken','[]');
        INSERT INTO host_kv VALUES ('continuity_draft_seq', '4', 1), ('other', 'keep', 2);
        INSERT INTO attachments(id,workspace_id,sha256,kind,name,mime,size,created_at)
          SELECT value,'ws','hash','file',value,'text/plain',10,1 FROM json_each('["file","shot","unrelated"]');
      `);
    } finally {
      legacy.close();
    }
    expect(preflightHostUpgrade(path, {})).toEqual({ version: 29, target: SCHEMA_VERSION });
    const before = Date.now();
    let backupPath: string | null = null;
    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      try {
        expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
        const step = listAppliedMigrations(db).find((row) => row.version === 30);
        expect(step?.name).toBe("retire_cross_device_drafts");
        expect(step?.backupPath).toContain("host.db.pre-v29.");
        backupPath ??= step!.backupPath;
        expect(step?.backupPath).toBe(backupPath);
        expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'synced_drafts%'").all()).toEqual([]);
        expect(db.prepare("SELECT key FROM host_kv WHERE key IN ('continuity_draft_seq','other')").all()).toEqual([
          { key: "other" },
        ]);
        expect(db.prepare("SELECT id FROM attachments WHERE created_at >= ? ORDER BY id").all(before)).toEqual([
          { id: "file" },
          { id: "shot" },
        ]);
        expect(db.prepare("SELECT count(*) AS n FROM attachments").get()).toEqual({ n: 3 });
      } finally {
        db.close();
      }
    }
    const backup = new Database(backupPath!, { readonly: true });
    try {
      expect(backup.prepare("SELECT text FROM synced_drafts WHERE target_id='a'").get()).toEqual({ text: "private" });
      expect(backup.pragma("user_version", { simple: true })).toBe(29);
    } finally {
      backup.close();
    }
  }, 15_000);

  it("preflights a live database read-only and refuses changed identity or a missing ledger", () => {
    const file = join(makeTempDir("preflight-"), "host.db");
    const live = openDb(file);
    try {
      live.exec("INSERT INTO host_identity VALUES (1,'original','epoch','key')");
      const env = { RAMULUS_MANAGED_HOST_ID: "original" };
      expect(preflightHostUpgrade(file, env)).toEqual({ version: SCHEMA_VERSION, target: SCHEMA_VERSION });
      expect(() => preflightHostUpgrade(file, { RAMULUS_MANAGED_HOST_ID: "different" })).toThrow(/identity/);
      live.exec("DELETE FROM schema_migrations");
      expect(() => preflightHostUpgrade(file, env)).toThrow(/ledger/);
      expect(listAppliedMigrations(live)).toHaveLength(0);
    } finally {
      live.close();
    }
  });

  it.each([MIN_MIGRATABLE_VERSION, SCHEMA_VERSION])(
    "refuses a version stamp without Host tables at v%i before writing anything",
    (version) => {
      const dir = makeTempDir("version-stamp-");
      const file = join(dir, "host.db");
      const raw = new Database(file);
      raw.pragma(`user_version = ${version}`);
      raw.close();
      expect(() => preflightHostUpgrade(file, {})).toThrow();
      expect(() => openDb(file)).toThrow();
      const inspect = new Database(file, { readonly: true });
      try {
        expect(inspect.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
        expect(inspect.pragma("user_version", { simple: true })).toBe(version);
      } finally {
        inspect.close();
      }
      expect(readdirSync(dir).some((name) => name.endsWith(".bak"))).toBe(false);
    },
  );

  it("rejects a truncated ledger prefix after a settled upgrade", () => {
    const file = join(makeTempDir("missing-prefix-"), "host.db");
    createLegacyV17Fixture(file);
    const db = openDb(file);
    db.exec("DELETE FROM schema_migrations WHERE version=18");
    db.close();
    expect(() => preflightHostUpgrade(file, {})).toThrow(/ledger/);
    expect(() => openDb(file)).toThrow(/ledger/);
  });

  it("rejects a missing modern ledger before a Host identity has been issued", () => {
    const file = join(makeTempDir("unbound-ledger-"), "host.db");
    const db = openDb(file);
    db.exec("DELETE FROM schema_migrations");
    db.close();
    expect(() => preflightHostUpgrade(file, {})).toThrow(/ledger/);
    expect(() => openDb(file)).toThrow(/ledger/);
  });

  it("refuses a missing or truncated database while an upgrade record still exists", () => {
    const file = join(makeTempDir("lost-upgrade-db-"), "host.db");
    createLegacyV17Fixture(file);
    const db = openDb(file, { onUpgradeValidated() {} });
    const path = listAppliedMigrations(db)[0]!.backupPath!;
    db.close();
    rmSync(file);
    expect(() => openDb(file)).toThrow(/upgrade record/);
    expect(() => statSync(file)).toThrow();
    writeFileSync(file, "");
    expect(() => openDb(file)).toThrow(/upgrade record/);
    expect(statSync(file).size).toBe(0);
    expect(statSync(path).size).toBeGreaterThan(0);
  });

  it("does not initialize a valid but empty replacement while a protected upgrade exists", () => {
    const file = join(makeTempDir("replaced-upgrade-db-"), "host.db");
    createLegacyV17Fixture(file);
    const upgraded = openDb(file, { onUpgradeValidated() {} });
    const snapshot = listAppliedMigrations(upgraded)[0]!.backupPath!;
    upgraded.close();
    rmSync(file);
    const empty = new Database(file);
    empty.exec("VACUUM");
    empty.close();
    expect(statSync(file).size).toBeGreaterThan(0);
    expect(() => openDb(file)).toThrow(/upgrade record/);
    const inspect = new Database(file, { readonly: true });
    expect(inspect.pragma("user_version", { simple: true })).toBe(0);
    inspect.close();
    expect(statSync(snapshot).size).toBeGreaterThan(0);
  });

  it("retains a settled backup if any of its committed ledger links disagree", async () => {
    const dir = makeTempDir("partial-upgrade-ledger-");
    const file = join(dir, "host.db");
    createLegacyV17Fixture(file);
    const db = openDb(file);
    const path = listAppliedMigrations(db)[0]!.backupPath!;
    db.exec("UPDATE schema_migrations SET backup_path = 'other.bak' WHERE version = 24");
    db.close();
    expect((await pruneAgedPreMigrationBackups(dir, file, { maxAgeMs: 0 })).removed).toEqual([]);
    expect(statSync(path).size).toBeGreaterThan(0);
  });

  it("reopens at each committed intermediate version without replaying earlier steps", { timeout: 20_000 }, () => {
    const file = join(makeTempDir("every-upgrade-step-"), "host.db");
    createLegacyV17Fixture(file);
    const steps: number[] = [];
    for (const { version } of MIGRATIONS) {
      expect(() =>
        openDb(file, {
          onMigrationProgress(event) {
            if (event.phase === "step") steps.push(event.currentVersion);
            if (event.phase === "committed") throw new Error("simulated exit");
          },
        }),
      ).toThrow("simulated exit");
      expect(preflightHostUpgrade(file, {}).version).toBe(version);
    }
    const final = openDb(file);
    expect(steps).toEqual(MIGRATIONS.map((step) => step.version));
    expect(new Set(listAppliedMigrations(final).map((row) => row.backupPath)).size).toBe(1);
    expect(final.pragma("integrity_check", { simple: true })).toBe("ok");
    final.close();
  });

  it("resumes after a legacy database acquired its first Host identity before readiness", () => {
    const file = join(makeTempDir("initial-identity-"), "host.db");
    createLegacyV17Fixture(file);
    const db = openDb(file, { onUpgradeValidated() {} });
    db.exec("INSERT INTO host_identity VALUES (1,'first','epoch','test')");
    db.close();
    expect(preflightHostUpgrade(file, { RAMULUS_MANAGED_HOST_ID: "first" }).version).toBe(SCHEMA_VERSION);
    const next = openDb(file, { expectedHostId: "first" });
    expect(listAppliedMigrations(next)).toHaveLength(MIGRATIONS.length);
    next.close();
  });

  it("rejects a substituted backup path during online preflight and before resuming", () => {
    const file = join(makeTempDir("backup-link-"), "host.db");
    createLegacyV17Fixture(file);
    const db = openDb(file, { onUpgradeValidated() {} });
    db.exec("UPDATE schema_migrations SET backup_path = 'substitute.bak' WHERE version = 24");
    db.close();
    expect(() => preflightHostUpgrade(file, {})).toThrow(/ledger/);
    expect(() => openDb(file)).toThrow(/ledger/);
  });

  it("rechecks a committed step, a pending readiness fence and a damaged recovery point", async () => {
    const dir = makeTempDir("migration-readiness-");
    const file = join(dir, "host.db");
    createLegacyV17Fixture(file);
    expect(() =>
      openDb(file, {
        onMigrationProgress(event) {
          if (event.phase === "committed" && event.currentVersion === 23) throw new Error("shutdown");
        },
      }),
    ).toThrow("shutdown");
    const raw = new Database(file);
    const path = listAppliedMigrations(raw)[0]!.backupPath!;
    raw.prepare("UPDATE schema_migrations SET name='mismatch' WHERE version=23").run();
    expect(() => openDb(file)).toThrow(/ledger/);
    raw
      .prepare("UPDATE schema_migrations SET name=? WHERE version=23")
      .run(MIGRATIONS.find((m) => m.version === 23)!.name);
    raw.close();
    const committed: number[] = [];
    openDb(file, {
      onMigrationProgress(e) {
        if (e.phase === "committed") committed.push(e.currentVersion);
      },
      onUpgradeValidated() {
        /* exit before ready */
      },
    }).close();
    expect(committed[0]).toBe(24);
    expect((await pruneAgedPreMigrationBackups(dir, file, { now: Date.now() + 30 * 86400000 })).removed).toEqual([]);
    writeFileSync(path, "invalid");
    expect(() => preflightHostUpgrade(file, {})).toThrow();
    expect(() => openDb(file)).toThrow();
    expect((await pruneAgedPreMigrationBackups(dir, file, { maxAgeMs: 0 })).removed).toEqual([]);
  });

  it("does not prune recovery points after a different data epoch takes over the same path", async () => {
    const dir = makeTempDir("migration-epoch-");
    const file = join(dir, "host.db");
    createLegacyV17Fixture(file);
    const legacy = new Database(file);
    legacy.exec(
      "CREATE TABLE host_identity(slot INTEGER PRIMARY KEY,id TEXT,data_epoch TEXT,private_key TEXT); INSERT INTO host_identity VALUES (1,'h','first','test')",
    );
    legacy.close();
    const db = openDb(file);
    const path = listAppliedMigrations(db)[0]!.backupPath!;
    db.exec("UPDATE host_identity SET data_epoch='restored'");
    db.close();
    expect((await pruneAgedPreMigrationBackups(dir, file, { maxAgeMs: 0 })).removed).toEqual([]);
    expect(statSync(path).size).toBeGreaterThan(0);
  });

  it("excludes reusable pages and repeated WAL frames without omitting committed data", () => {
    const file = join(makeTempDir("migration-live-pages-"), "host.db");
    const writer = openDb(file, { targetVersion: 29 });
    try {
      writer.pragma("wal_autocheckpoint = 0");
      writer.exec(
        "CREATE TABLE payload(value BLOB); INSERT INTO payload VALUES(zeroblob(8388608)); DELETE FROM payload",
      );
      writer.pragma("wal_checkpoint(TRUNCATE)");
      expect(statSync(file).size).toBeGreaterThan(8 * 1024 ** 2);
      for (let i = 0; i < 20; i++) writer.exec("DELETE FROM payload; INSERT INTO payload VALUES(randomblob(524288))");
      expect(statSync(`${file}-wal`).size).toBeGreaterThan(8 * 1024 ** 2);
      const budget = 80 * 1024 ** 2;
      expect(() => openDb(file, { availableBytes: () => 64 * 1024 ** 2 })).toThrow(/Insufficient disk space/);
      const db = openDb(file, { availableBytes: () => budget });
      const snapshot = new Database(listAppliedMigrations(db).find((m) => m.version === 30)!.backupPath!, {
        readonly: true,
      });
      try {
        expect(snapshot.pragma("user_version", { simple: true })).toBe(29);
        expect(snapshot.prepare("SELECT hex(substr(value, 1, 32)) FROM payload").get()).toEqual(
          db.prepare("SELECT hex(substr(value, 1, 32)) FROM payload").get(),
        );
      } finally {
        snapshot.close();
        db.close();
      }
    } finally {
      writer.close();
    }
  });

  it("reserves a full snapshot and WAL but no item rebuild for the known v29 to v33 chain", () => {
    const file = join(makeTempDir("migration-items-"), "host.db");
    const writer = openDb(file, { targetVersion: 29 });
    writer.exec(`
      INSERT INTO projects (id,name,personal,created_at) VALUES ('p','P',0,1);
      INSERT INTO workspaces (id,project_id,host_id,name,path,archived,created_at) VALUES ('w','p','h','W','/w',0,1);
      INSERT INTO agents (id,workspace_id,data) VALUES ('a','w','{}');
      INSERT INTO turns (id,agent_id,idx,data) VALUES ('t','a',1,'{}');
      INSERT INTO items (id,agent_id,turn_id,data) VALUES ('i','a','t',json_object('text',hex(zeroblob(4194304))));
    `);
    writer.close();
    const limit = { targetVersion: 33, availableBytes: () => 92 * 1024 ** 2 };
    expect(() => openDb(file, { ...limit, migrations: MIGRATIONS })).toThrow(/Insufficient disk space/);
    expect(() => openDb(file, { ...limit, availableBytes: () => 78 * 1024 ** 2 })).toThrow(/Insufficient disk space/);
    const upgraded = openDb(file, limit);
    try {
      expect(upgraded.pragma("user_version", { simple: true })).toBe(33);
      expect(upgraded.prepare("SELECT length(data) FROM items").pluck().get()).toBeGreaterThan(8388608);
    } finally {
      upgraded.close();
    }
  });

  it("checks both the main database and the backup destination before migrating", () => {
    const dir = makeTempDir("migration-space-");
    const file = join(dir, "host.db");
    const backupDir = join(dir, "backups");
    createLegacyV17Fixture(file);
    for (const full of [dir, backupDir]) {
      expect(() => openDb(file, { backupDir, availableBytes: (where) => (where === full ? 1 : 1e12) })).toThrow(
        /Insufficient disk space/,
      );
      const db = new Database(file, { readonly: true });
      expect(db.pragma("user_version", { simple: true })).toBe(17);
      db.close();
    }
  });

  it("pins the original snapshot across repeated v24 failures and every cleanup path", async () => {
    const dir = makeTempDir("migration-retry-");
    const file = join(dir, "host.db");
    createLegacyV17Fixture(file);
    const migrations = MIGRATIONS.map((step) =>
      step.version === 24
        ? {
            ...step,
            up(db: Database.Database) {
              step.up(db);
              throw new Error("interrupt before commit");
            },
          }
        : step,
    );
    const fail = () => openDb(file, { migrations, backupDir: dir });
    expect(fail).toThrow("interrupt before commit");
    const inspect = new Database(file, { readonly: true });
    const original = listAppliedMigrations(inspect)[0]?.backupPath as string;
    expect(inspect.pragma("user_version", { simple: true })).toBe(23);
    inspect.close();
    expect(fail).toThrow("interrupt before commit");
    expect((await pruneAgedPreMigrationBackups(dir, file, { maxAgeMs: 0 })).removed).toEqual([]);
    const backup = new Database(original, { readonly: true });
    expect(backup.pragma("user_version", { simple: true })).toBe(17);
    expect(backup.pragma("integrity_check", { simple: true })).toBe("ok");
    backup.close();
    const db = openDb(file);
    expect(listAppliedMigrations(db).map((r) => r.version)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(new Set(listAppliedMigrations(db).map((r) => r.backupPath))).toEqual(new Set([original]));
    db.close();
  });

  it("keeps two unrelated host.db snapshots in one shared directory", async () => {
    const dir = makeTempDir("migration-shared-");
    const files = ["A", "B"].map((key) => {
      mkdirSync(join(dir, key));
      const file = join(dir, key, "host.db");
      createLegacyV17Fixture(file);
      const raw = new Database(file);
      raw.prepare("UPDATE agents SET title = ?").run(key);
      raw.close();
      const db = openDb(file, { backupDir: dir });
      const snapshot = listAppliedMigrations(db)[0]?.backupPath as string;
      db.close();
      return { file, snapshot };
    });
    expect(files[0]?.snapshot).not.toBe(files[1]?.snapshot);
    expect(
      files.map(({ snapshot }) => {
        const backup = new Database(snapshot, { readonly: true });
        try {
          return backup.prepare("SELECT title FROM agents WHERE id = 'a1'").pluck().get();
        } finally {
          backup.close();
        }
      }),
    ).toEqual(["A", "B"]);
    expect((await pruneAgedPreMigrationBackups(dir, files[0]!.file, { maxAgeMs: 0 })).removed).toEqual([
      files[0]!.snapshot,
    ]);
    expect(statSync(files[1]!.snapshot).size).toBeGreaterThan(0);
  });

  it("yields during live backup verification and cancels pruning before lease release", async () => {
    const dir = makeTempDir("prune-shutdown-");
    const file = join(dir, "host.db");
    createLegacyV17Fixture(file);
    const db = openDb(file);
    const path = listAppliedMigrations(db)[0]!.backupPath!;
    const controller = new AbortController();
    const cleanup = pruneAgedPreMigrationBackups(dir, file, { maxAgeMs: 0, signal: controller.signal });
    controller.abort();
    expect((await cleanup).removed).toEqual([]);
    expect(statSync(path).size).toBeGreaterThan(0);
    db.close();
    expect((await pruneAgedPreMigrationBackups(dir, file, { maxAgeMs: 0 })).removed).toEqual([path]);
  });

  it("initializes fresh databases atomically at SCHEMA_VERSION without creating a backup", () => {
    const dir = makeTempDir("ramulus-mig-fresh-");
    const dbPath = join(dir, "host.db");
    const events: MigrationProgressEvent[] = [];

    const db = openDb(dbPath, {
      onMigrationProgress: (ev) => events.push(ev),
    });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(events).toEqual([]);
      const applied = listAppliedMigrations(db);
      expect(applied).toHaveLength(1);
      expect(applied[0]?.version).toBe(SCHEMA_VERSION);
      expect(applied[0]?.name).toBe("initial_schema");
      expect(applied[0]?.backupPath).toBeNull();
      const backups = readdirSync(dir).filter((f) => f.includes(".pre-v"));
      expect(backups).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("migrates a v17 database to SCHEMA_VERSION with a WAL-consistent rolling backup and preserves all data", () => {
    const dir = makeTempDir("ramulus-mig-v17-");
    const dbPath = join(dir, "host.db");
    createLegacyV17Fixture(dbPath);
    // An unowned legacy file must never be deleted by a basename match.
    const staleBackup = join(dir, "host.db.pre-v16.bak");
    writeFileSync(staleBackup, "stale-old-backup");

    const events: MigrationProgressEvent[] = [];
    const db = openDb(dbPath, {
      onMigrationProgress: (ev) => events.push(ev),
    });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(events.map((e) => e.phase)).toEqual([
        "backup",
        ...MIGRATIONS.flatMap(() => ["step", "committed"]),
        "verifying",
        "done",
      ]);
      expect(events[1]?.currentVersion).toBe(18);
      expect(events[1]?.stepName).toBe("consolidate_v17_repairs_and_migration_ledger");

      // Legacy v17 columns and repairs applied.
      const browserCols = (db.prepare("PRAGMA table_info(browser_sessions)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(browserCols).toContain("label");
      expect(browserCols).toContain("last_seen_at");

      const projectCols = (db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(projectCols).toContain("worktree_bootstrap");

      const workspaceCols = (db.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(workspaceCols).toContain("worktree_bootstrap");

      // Attachments FKs removed and rows preserved.
      expect(db.prepare("PRAGMA foreign_key_list(attachments)").all()).toEqual([]);
      const att = db.prepare("SELECT id, name, sha256 FROM attachments WHERE id = ?").get("att1") as
        | { id: string; name: string; sha256: string }
        | undefined;
      expect(att).toEqual({ id: "att1", name: "shot.png", sha256: "deadbeef" });

      // agent_native_sessions backfilled from agents.
      const nativeRow = db
        .prepare("SELECT agent_id, executor, native_id FROM agent_native_sessions WHERE agent_id = ?")
        .get("a1") as { agent_id: string; executor: string; native_id: string } | undefined;
      expect(nativeRow).toEqual({ agent_id: "a1", executor: "codex", native_id: "native-thread-42" });

      // The verified snapshot is private and the ambiguous file remains available.
      const backups = readdirSync(dir).filter((f) => f.includes(".pre-v") && f.endsWith(".bak"));
      expect(backups).toContain("host.db.pre-v16.bak");
      const backupPath = listAppliedMigrations(db)[0]?.backupPath as string;
      expect(backupPath).toContain("host.db.pre-v17.");
      if (process.platform !== "win32") {
        expect(statSync(backupPath).mode & 0o777).toBe(0o600);
      }

      const backupDb = new Database(backupPath, { readonly: true });
      try {
        expect(backupDb.pragma("user_version", { simple: true })).toBe(17);
        const backedUpAgent = backupDb.prepare("SELECT id, title FROM agents WHERE id = ?").get("a1") as
          | { id: string; title: string }
          | undefined;
        expect(backedUpAgent).toEqual({ id: "a1", title: "Legacy Thread" });
        const backedUpAtt = backupDb.prepare("SELECT id, name FROM attachments WHERE id = ?").get("att1") as
          | { id: string; name: string }
          | undefined;
        expect(backedUpAtt).toEqual({ id: "att1", name: "shot.png" });
      } finally {
        backupDb.close();
      }

      // Migration ledger recorded backup path across sequential steps.
      const ledger = listAppliedMigrations(db);
      expect(ledger.map((m) => m.version)).toEqual(MIGRATIONS.map((m) => m.version));
      expect(ledger[0]?.backupPath).toBe(backupPath);
    } finally {
      db.close();
    }

    // Reopening an already-migrated DB is a no-op with zero migration events.
    const reopenEvents: MigrationProgressEvent[] = [];
    const reopened = openDb(dbPath, {
      onMigrationProgress: (ev) => reopenEvents.push(ev),
    });
    try {
      expect(reopenEvents).toEqual([]);
      expect(reopened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      reopened.close();
    }
  });

  it("honors RAMULUS_DB_BACKUP_DIR override for pre-migration backups", () => {
    const dir = makeTempDir("ramulus-mig-envdir-");
    const customBackupDir = join(dir, "alt-backups");
    const dbPath = join(dir, "host.db");
    createLegacyV17Fixture(dbPath);

    const db = openDb(dbPath, {
      env: { ...process.env, RAMULUS_DB_BACKUP_DIR: customBackupDir },
    });
    try {
      expect(readdirSync(customBackupDir)).toEqual([expect.stringContaining("host.db.pre-v17.")]);
      expect(readdirSync(dir).filter((f) => f.includes(".pre-v"))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("executes multi-step sequential migrations and rolls back failed steps atomically", () => {
    const dir = makeTempDir("ramulus-mig-multi-");
    const dbPath = join(dir, "host.db");

    // First create a clean SCHEMA_VERSION DB.
    const initial = openDb(dbPath);
    initial.close();

    const nextV1 = SCHEMA_VERSION + 1;
    const nextV2 = SCHEMA_VERSION + 2;

    // Now attempt SCHEMA_VERSION -> nextV1 (succeeds) -> nextV2 (writes partial state then fails).
    const events: MigrationProgressEvent[] = [];
    const multiMigrations: SchemaMigration[] = [
      ...MIGRATIONS,
      {
        version: nextV1,
        name: "add_test_notes_next1",
        up(db) {
          db.exec("CREATE TABLE test_notes_next1 (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
          db.prepare("INSERT INTO test_notes_next1 (id, body) VALUES (?, ?)").run("n1", "committed-in-next1");
        },
      },
      {
        version: nextV2,
        name: "broken_step_next2",
        up(db) {
          db.exec("CREATE TABLE test_notes_next2 (id TEXT PRIMARY KEY)");
          db.prepare("INSERT INTO test_notes_next2 (id) VALUES (?)").run("should-rollback");
          throw new Error("simulated schema transform failure");
        },
      },
    ];

    expect(() =>
      openDb(dbPath, {
        targetVersion: nextV2,
        migrations: multiMigrations,
        onMigrationProgress: (ev) => events.push(ev),
      }),
    ).toThrow(
      new RegExp(
        `v${nextV1} -> v${nextV2} \\(broken_step_next2\\) failed and was rolled back.*simulated schema transform failure`,
      ),
    );

    expect(events.map((e) => `${e.phase}:${e.currentVersion}`)).toEqual([
      `backup:${SCHEMA_VERSION}`,
      `step:${nextV1}`,
      `committed:${nextV1}`,
      `step:${nextV2}`,
    ]);

    // Verify DB is cleanly at nextV1 with nextV1 committed, nextV2 completely absent, and pre-SCHEMA_VERSION backup intact.
    const inspect = new Database(dbPath, { readonly: true });
    try {
      expect(inspect.pragma("user_version", { simple: true })).toBe(nextV1);
      const next1Row = inspect.prepare("SELECT body FROM test_notes_next1 WHERE id = ?").get("n1") as
        | { body: string }
        | undefined;
      expect(next1Row).toEqual({ body: "committed-in-next1" });
      const next2Table = inspect
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'test_notes_next2'")
        .get();
      expect(next2Table).toBeUndefined();
      expect(listAppliedMigrations(inspect).map((m) => m.version)).toEqual([SCHEMA_VERSION, nextV1]);
    } finally {
      inspect.close();
    }
    expect(readdirSync(dir)).toContainEqual(expect.stringContaining(`host.db.pre-v${SCHEMA_VERSION}.`));

    // Re-running with fixed nextV2 resumes cleanly from nextV1 -> nextV2!
    const fixedMigrations: SchemaMigration[] = [
      ...multiMigrations.slice(0, -1),
      {
        version: nextV2,
        name: "fixed_step_next2",
        up(db) {
          db.exec("CREATE TABLE test_notes_next2 (id TEXT PRIMARY KEY)");
          db.prepare("INSERT INTO test_notes_next2 (id) VALUES (?)").run("recovered-ok");
        },
      },
    ];
    const resumedEvents: MigrationProgressEvent[] = [];
    const recovered = openDb(dbPath, {
      targetVersion: nextV2,
      migrations: fixedMigrations,
      onMigrationProgress: (ev) => resumedEvents.push(ev),
    });
    try {
      expect(recovered.pragma("user_version", { simple: true })).toBe(nextV2);
      expect(resumedEvents.map((e) => `${e.phase}:${e.currentVersion}`)).toEqual([
        `backup:${nextV1}`,
        `step:${nextV2}`,
        `committed:${nextV2}`,
        `verifying:${nextV2}`,
        `done:${nextV2}`,
      ]);
      const row = recovered.prepare("SELECT id FROM test_notes_next2").get() as { id: string } | undefined;
      expect(row).toEqual({ id: "recovered-ok" });
      // All retries share the first verified snapshot.
      expect(readdirSync(dir).filter((f) => f.endsWith(".bak"))).toEqual([
        expect.stringContaining(`host.db.pre-v${SCHEMA_VERSION}.`),
      ]);
    } finally {
      recovered.close();
    }
  });

  it("migrates v18 to v19: creates runtime_browser_sessions and upgrades agent_grants capabilities", () => {
    const dir = makeTempDir("ramulus-mig-v18-v19-");
    const dbPath = join(dir, "host.db");
    // Keep a real initialization record and remove the table introduced in v19.
    openDb(dbPath, { targetVersion: 18 }).close();
    const raw = new Database(dbPath);
    try {
      raw.pragma("journal_mode = WAL");
      raw.exec(`
        DROP TABLE runtime_browser_sessions;
        CREATE TABLE agent_grants (
          agent_id TEXT PRIMARY KEY,
          data TEXT NOT NULL
        );
      `);
      raw.prepare("INSERT INTO agent_grants (agent_id, data) VALUES (?, ?)").run(
        "a-legacy",
        JSON.stringify({
          grantId: "g-1",
          agentId: "a-legacy",
          capabilities: ["workspace.read", "terminal.use", "computer.observe", "computer.browser"],
        }),
      );
    } finally {
      raw.close();
    }

    const db = openDb(dbPath, { targetVersion: 19 });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(19);
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_browser_sessions'")
        .get() as { name: string } | undefined;
      expect(table?.name).toBe("runtime_browser_sessions");

      const row = db.prepare("SELECT data FROM agent_grants WHERE agent_id = ?").get("a-legacy") as { data: string };
      const grant = JSON.parse(row.data) as { capabilities: string[] };
      expect(grant.capabilities).not.toContain("computer.browser");
      expect(grant.capabilities).toContain("browser.observe");
      expect(grant.capabilities).toContain("browser.act");
      expect(grant.capabilities).toContain("terminal.observe");
    } finally {
      db.close();
    }
  });

  it("rejects and rolls back disableForeignKeys migrations that leave foreign key violations", () => {
    const dir = makeTempDir("ramulus-mig-fk-");
    const dbPath = join(dir, "host.db");
    const base = openDb(dbPath);
    base.close();

    const nextV = SCHEMA_VERSION + 1;
    const badFkMigrations: SchemaMigration[] = [
      ...MIGRATIONS,
      {
        version: nextV,
        name: "orphan_fk_rebuild",
        disableForeignKeys: true,
        up(db) {
          db.exec(`
            CREATE TABLE fk_parent (id TEXT PRIMARY KEY);
            CREATE TABLE fk_child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES fk_parent(id));
            INSERT INTO fk_child (id, parent_id) VALUES ('c1', 'missing-parent');
          `);
        },
      },
    ];

    expect(() =>
      openDb(dbPath, {
        targetVersion: nextV,
        migrations: badFkMigrations,
        skipBackup: true,
      }),
    ).toThrow(new RegExp(`Foreign key integrity check failed after migration v${nextV}`));

    const inspect = new Database(dbPath, { readonly: true });
    try {
      expect(inspect.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(
        inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fk_child'").get(),
      ).toBeUndefined();
    } finally {
      inspect.close();
    }
  });

  it("refuses migration before mutating host.db when backup disk space is insufficient", () => {
    const dir = makeTempDir("ramulus-mig-space-");
    const dbPath = join(dir, "host.db");
    createLegacyV17Fixture(dbPath);

    expect(() =>
      openDb(dbPath, {
        availableBytes: () => 1024, // 1 KiB free — far below 32 MiB margin
      }),
    ).toThrow(/Insufficient disk space.*RAMULUS_DB_BACKUP_DIR/);

    const inspect = new Database(dbPath, { readonly: true });
    try {
      expect(inspect.pragma("user_version", { simple: true })).toBe(17);
    } finally {
      inspect.close();
    }
  });

  it("strictly refuses downgrades and pre-baseline databases without modifying them", () => {
    const dir = makeTempDir("ramulus-mig-bounds-");

    // Future schema version (> SCHEMA_VERSION)
    const futurePath = join(dir, "future.db");
    const futureRaw = new Database(futurePath);
    futureRaw.exec("CREATE TABLE marker (id TEXT PRIMARY KEY)");
    futureRaw.pragma(`user_version = ${SCHEMA_VERSION + 5}`);
    futureRaw.close();

    expect(() => openDb(futurePath)).toThrow(/Downgrading is not supported/);
    const checkFuture = new Database(futurePath, { readonly: true });
    expect(checkFuture.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION + 5);
    checkFuture.close();

    // Ancient pre-baseline version (< MIN_MIGRATABLE_VERSION)
    const oldPath = join(dir, "old.db");
    const oldRaw = new Database(oldPath);
    oldRaw.exec("CREATE TABLE legacy_marker (id TEXT PRIMARY KEY)");
    oldRaw.pragma(`user_version = ${MIN_MIGRATABLE_VERSION - 1}`);
    oldRaw.close();

    expect(() => openDb(oldPath)).toThrow(/predates automatic migrations/);
    const checkOld = new Database(oldPath, { readonly: true });
    expect(checkOld.pragma("user_version", { simple: true })).toBe(MIN_MIGRATABLE_VERSION - 1);
    checkOld.close();
  });

  it("validates contiguous migration chains and catches gaps or duplicates", () => {
    expect(() => validateMigrationChain([], 17, 18)).toThrow(/Missing SQLite migration step for version 18/);
    expect(() =>
      validateMigrationChain(
        [
          { version: 18, name: "a", up() {} },
          { version: 18, name: "b", up() {} },
        ],
        17,
        18,
      ),
    ).toThrow(/Duplicate SQLite migration/);
    expect(() => validateMigrationChain([{ version: 17, name: "bad", up() {} }], 17, 18)).toThrow(
      /Invalid SQLite migration version 17/,
    );
  });

  // Include a full Host startup, shutdown and a second database open on slower hosted disks.
  it("boots a full Host instance cleanly after migrating an existing v17 host.db", async () => {
    const dir = makeTempDir("ramulus-mig-host-boot-");
    const dataDir = join(dir, "host");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = join(dataDir, "host.db");
    createLegacyV17Fixture(dbPath);

    const events: MigrationProgressEvent[] = [];
    const host = createHost(
      {
        home: dir,
        dataDir,
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Migration Host",
      },
      {
        adapters: [],
        probeOnStart: false,
        nativeUsage: { enabled: false },
        onDbMigrationProgress: (ev) => events.push(ev),
      },
    );
    try {
      expect(events.map((e) => e.phase)).toEqual([
        "backup",
        ...MIGRATIONS.flatMap(() => ["step", "committed"]),
        "verifying",
        "done",
      ]);
      expect(readdirSync(dataDir)).toContainEqual(expect.stringContaining("host.db.pre-v17."));
      const snap = host.snapshot();
      expect(snap.projects.some((p) => p.id === "p1")).toBe(true);
      expect(snap.workspaces.some((w) => w.id === "w1")).toBe(true);
      expect(snap.agents.some((a) => a.id === "a1")).toBe(true);
    } finally {
      await host.close();
    }
    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      expect(verifyDb.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(listAppliedMigrations(verifyDb).map((m) => m.version)).toEqual(MIGRATIONS.map((m) => m.version));
    } finally {
      verifyDb.close();
    }
  }, 15_000);

  it("migrates v19 databases to v20 by dropping goals and scrubbing legacy goal events while preserving seq", () => {
    const dir = makeTempDir("ramulus-mig-v19-v20-");
    const dbPath = join(dir, "host.db");
    openDb(dbPath, { targetVersion: 19 }).close();
    const raw = new Database(dbPath);
    try {
      raw.pragma("journal_mode = WAL");
      raw.exec(`
        CREATE TABLE goals (agent_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
      raw
        .prepare("INSERT INTO goals (agent_id, data) VALUES (?, ?)")
        .run("a1", JSON.stringify({ agentId: "a1", text: "Ship v1", status: "active", updatedAt: 100 }));
      raw
        .prepare("INSERT INTO events (data) VALUES (?)")
        .run(JSON.stringify({ type: "goal.upserted", goal: { agentId: "a1", text: "Ship v1" } }));
      raw
        .prepare("INSERT INTO events (data) VALUES (?)")
        .run(JSON.stringify({ type: "project.deleted", projectId: "p-old" }));
      raw.prepare("INSERT INTO events (data) VALUES (?)").run(JSON.stringify({ type: "goal.cleared", agentId: "a1" }));
    } finally {
      raw.close();
    }

    const db = openDb(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const goalsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'goals'").get() as
        | { name?: string }
        | undefined;
      expect(goalsTable).toBeUndefined();
      const eventRows = db.prepare("SELECT seq, data FROM events ORDER BY seq ASC").all() as Array<{
        seq: number;
        data: string;
      }>;
      expect(eventRows).toEqual([
        { seq: 1, data: '{"type":"host.cursor"}' },
        { seq: 2, data: JSON.stringify({ type: "project.deleted", projectId: "p-old" }) },
        { seq: 3, data: '{"type":"host.cursor"}' },
      ]);
      expect(readdirSync(dir)).toContainEqual(expect.stringContaining("host.db.pre-v19."));
    } finally {
      db.close();
    }
  });

  it("migrates v20 databases to v21 by migrating agent_grants onto agents, cleaning library/preferences, and dropping agent_grants", () => {
    const dir = makeTempDir("ramulus-mig-v20-v21-");
    const dbPath = join(dir, "host.db");
    openDb(dbPath, { targetVersion: 20 }).close();
    const raw = new Database(dbPath);
    try {
      raw.pragma("journal_mode = WAL");
      raw.exec(`
        DROP TABLE agents;
        DROP TABLE library_entries;
        DROP TABLE user_preferences;
        CREATE TABLE agents (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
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
          created_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          last_seq INTEGER NOT NULL DEFAULT 0,
          data TEXT NOT NULL
        );
        CREATE TABLE agent_grants (agent_id TEXT PRIMARY KEY, root_agent_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE library_entries (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE user_preferences (slot INTEGER PRIMARY KEY CHECK (slot = 1), updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      `);
      const saveLegacyAgent = (id: string, permissionMode = "auto") => {
        raw.prepare("INSERT INTO agents (id, workspace_id, data) VALUES (?, ?, ?)").run(
          id,
          "ws-1",
          JSON.stringify({
            id,
            workspaceId: "ws-1",
            title: id,
            executor: "codex",
            model: null,
            effort: null,
            permissionMode,
            parentId: null,
            forkOf: null,
            state: "idle",
            attention: null,
            unread: false,
            archived: false,
            pinned: false,
            nativeRef: null,
            createdAt: 100,
            updatedAt: 100,
          }),
        );
      };
      saveLegacyAgent("a-ro", "ask");
      saveLegacyAgent("a-peer", "auto");
      saveLegacyAgent("a-design", "auto");
      saveLegacyAgent("a-spec", "ask");
      saveLegacyAgent("a-wiki", "auto");

      raw.prepare("INSERT INTO agent_grants (agent_id, root_agent_id, data) VALUES (?, ?, ?)").run(
        "a-ro",
        "a-ro",
        JSON.stringify({
          agentId: "a-ro",
          capabilities: ["context.read", "workspace.read", "agent.observe"],
          allowedPeerHostIds: [],
          designWorkId: null,
          revokedAt: null,
        }),
      );
      raw.prepare("INSERT INTO agent_grants (agent_id, root_agent_id, data) VALUES (?, ?, ?)").run(
        "a-peer",
        "a-peer",
        JSON.stringify({
          agentId: "a-peer",
          capabilities: ["context.read", "workspace.write", "agent.spawn", "cross_host.dispatch"],
          allowedPeerHostIds: ["h-peer-1"],
          designWorkId: null,
          revokedAt: null,
        }),
      );
      raw.prepare("INSERT INTO agent_grants (agent_id, root_agent_id, data) VALUES (?, ?, ?)").run(
        "a-design",
        "a-design",
        JSON.stringify({
          agentId: "a-design",
          capabilities: ["context.read", "design.work"],
          allowedPeerHostIds: [],
          designWorkId: "dw-42",
          revokedAt: null,
        }),
      );
      raw.prepare("INSERT INTO agent_grants (agent_id, root_agent_id, data) VALUES (?, ?, ?)").run(
        "a-spec",
        "a-spec",
        JSON.stringify({
          agentId: "a-spec",
          capabilities: ["context.read", "spec.read", "spec.write"],
          allowedPeerHostIds: [],
          designWorkId: null,
          specScope: { allowedSourceIds: ["src-1"], allowedRelativePrefixes: ["changes/foo/"], allowCodeWrite: false },
          specChangeId: "chg-1",
          revokedAt: null,
        }),
      );
      raw.prepare("INSERT INTO agent_grants (agent_id, root_agent_id, data) VALUES (?, ?, ?)").run(
        "a-wiki",
        "a-wiki",
        JSON.stringify({
          agentId: "a-wiki",
          capabilities: ["context.read", "wiki.read", "wiki.write"],
          allowedPeerHostIds: [],
          designWorkId: null,
          wikiScope: { allowedBookIds: ["book-1"], allowCreatePages: true, allowOverwriteGenerated: true },
          revokedAt: null,
        }),
      );

      raw.prepare("INSERT INTO library_entries (id, data) VALUES (?, ?)").run(
        "lib-prof-ro",
        JSON.stringify({
          id: "lib-prof-ro",
          resource: {
            kind: "profile",
            name: "my-auditor",
            description: "Auditor",
            text: "# Audit",
            grantPreset: "readonly",
            capabilities: ["workspace.read"],
            bundledSkills: [
              {
                kind: "skill",
                name: "s1",
                description: "s1",
                text: "# s1",
                requiresAnyCapabilities: ["workspace.read"],
              },
            ],
          },
        }),
      );
      raw.prepare("INSERT INTO library_entries (id, data) VALUES (?, ?)").run(
        "lib-suite",
        JSON.stringify({
          id: "lib-suite",
          resource: {
            kind: "suite",
            name: "my-suite",
            description: "Suite",
            text: "# Suite",
            profiles: [
              {
                kind: "profile",
                name: "lead",
                description: "Lead",
                text: "# Lead",
                grantPreset: "coordinator",
                capabilities: ["agent.spawn"],
              },
            ],
            sharedSkills: [
              {
                kind: "skill",
                name: "shared",
                description: "shared",
                text: "# s",
                requiresAnyCapabilities: ["agent.spawn"],
              },
            ],
          },
        }),
      );
      raw.prepare("INSERT INTO user_preferences (slot, updated_at, data) VALUES (?, ?, ?)").run(
        1,
        100,
        JSON.stringify({
          version: 1,
          updatedAt: 100,
          data: {
            composer: {
              version: 1,
              orchByWorkspace: {
                "ws-1": { suite: "council", profile: "reviewer", grantOverride: "readonly", updatedAt: 100 },
              },
            },
          },
        }),
      );
    } finally {
      raw.close();
    }

    const db = openDb(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_grants'").get(),
      ).toBeUndefined();

      const readAgent = (id: string) =>
        JSON.parse((db.prepare("SELECT data FROM agents WHERE id = ?").get(id) as { data: string }).data) as Record<
          string,
          unknown
        >;
      expect(readAgent("a-ro").permissionMode).toBe("read-only");
      expect(readAgent("a-peer").allowedPeerHostIds).toEqual(["h-peer-1"]);
      // v21 migrates legacy designWorkId -> scopeFence.kind="design", then v25 (retire_design_studio) strips the retired design fence.
      expect(readAgent("a-design").scopeFence).toBeUndefined();
      // v21 migrates legacy specScope -> scopeFence.kind="spec", then v32 (consolidate_spec_model) simplifies it.
      expect(readAgent("a-spec").scopeFence).toEqual({
        kind: "spec",
        specId: "chg-1",
        allowCodeWrite: false,
      });
      // v21 migrates legacy wikiScope -> scopeFence.kind="wiki", then v23 (remove_wiki) strips the retired wiki fence.
      expect(readAgent("a-wiki").scopeFence).toBeUndefined();

      const profEntry = JSON.parse(
        (db.prepare("SELECT data FROM library_entries WHERE id = ?").get("lib-prof-ro") as { data: string }).data,
      ) as { resource: Record<string, unknown> };
      expect(profEntry.resource.access).toBe("read-only");
      expect(profEntry.resource.grantPreset).toBeUndefined();
      expect(profEntry.resource.capabilities).toBeUndefined();
      expect(
        (profEntry.resource.bundledSkills as Array<Record<string, unknown>>)[0]?.requiresAnyCapabilities,
      ).toBeUndefined();

      const suiteEntry = JSON.parse(
        (db.prepare("SELECT data FROM library_entries WHERE id = ?").get("lib-suite") as { data: string }).data,
      ) as { resource: { profiles: Array<Record<string, unknown>>; sharedSkills: Array<Record<string, unknown>> } };
      expect(suiteEntry.resource.profiles[0]?.access).toBe("workspace");
      expect(suiteEntry.resource.profiles[0]?.grantPreset).toBeUndefined();
      expect(suiteEntry.resource.sharedSkills[0]?.requiresAnyCapabilities).toBeUndefined();

      const prefs = JSON.parse(
        (db.prepare("SELECT data FROM user_preferences WHERE slot = ?").get(1) as { data: string }).data,
      ) as {
        version: number;
        updatedAt: number;
        data: { composer: { orchByWorkspace: Record<string, Record<string, unknown>> } };
      };
      expect(prefs.data.composer.orchByWorkspace["ws-1"]).toEqual({
        suite: "council",
        profile: "reviewer",
        updatedAt: 100,
      });
      expect(readdirSync(dir)).toContainEqual(expect.stringContaining("host.db.pre-v20."));
    } finally {
      db.close();
    }
  });

  it("migrates v21 legacy 16-cap DeviceGrants, peer_hosts, and 4-tier Pet grants/connectors cleanly into v22", () => {
    const dir = makeTempDir("ramulus-mig-v21-v22-");
    const dbPath = join(dir, "host.db");

    openDb(dbPath, { targetVersion: 21 }).close();

    const raw = new Database(dbPath);
    try {
      raw
        .prepare("INSERT INTO device_grants (id, token_hash, expires_at, revoked_at, data) VALUES (?, ?, ?, ?, ?)")
        .run(
          "dg-legacy-dispatch",
          "hash-legacy-dispatch",
          2_000_000_000_000,
          null,
          JSON.stringify({
            id: "dg-legacy-dispatch",
            name: "Legacy Peer Mac",
            scope: "selected_workspaces",
            workspaceIds: ["ws-1"],
            capabilities: ["read", "run", "answer", "stop", "configure", "worktrees", "computer.view"],
            agentDispatchWorkspaceIds: ["ws-1"],
            devicePublicKey: "pk-legacy-1",
            paths: ["lan"],
            expiresAt: 2_000_000_000_000,
            revokedAt: null,
          }),
        );
      raw
        .prepare("INSERT INTO device_grants (id, token_hash, expires_at, revoked_at, data) VALUES (?, ?, ?, ?, ?)")
        .run(
          "dg-legacy-admin",
          "hash-legacy-admin",
          2_000_000_000_000,
          null,
          JSON.stringify({
            id: "dg-legacy-admin",
            name: "Legacy Owner Phone",
            scope: "full",
            workspaceIds: [],
            capabilities: ["read", "pet", "register", "manage_software", "manage_auth", "computer.control"],
            devicePublicKey: "pk-legacy-2",
            paths: ["lan", "tailscale"],
            expiresAt: 2_000_000_000_000,
            revokedAt: null,
          }),
        );
      raw.prepare("INSERT INTO peer_hosts (host_id, created_at, data) VALUES (?, ?, ?)").run(
        "h-peer-legacy",
        100,
        JSON.stringify({
          enabled: true,
          binding: {
            hostId: "h-peer-legacy",
            dataEpoch: "ep-1",
            publicKey: "pk-host",
            routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }],
            name: "Peer",
            token: "tok-peer-secret-1234567890",
            mode: "auto",
            grant: {
              id: "dg-peer-1",
              name: "Peer Device",
              scope: "all_workspaces",
              workspaceIds: [],
              capabilities: ["read", "run", "terminal"],
              agentDispatchWorkspaceIds: ["ws-remote-1"],
              devicePublicKey: "pk-peer-dev",
              paths: ["lan"],
              expiresAt: 2_000_000_000_000,
              revokedAt: null,
            },
          },
        }),
      );
      seedLegacyPetTables(raw);
      raw
        .prepare(
          "INSERT INTO pets (pet_id, slug, is_primary, status, workspace_path, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "pet-legacy-1",
          "ramulus",
          1,
          "active",
          "/tmp/pet",
          100,
          JSON.stringify({
            petId: "pet-legacy-1",
            hostId: "h-local",
            dataEpoch: "ep-local",
            slug: "ramulus",
            isPrimary: true,
            status: "active",
            workspacePath: "/tmp/pet",
            isCustomDirectory: false,
            workspaceGrants: [
              { scopeKind: "workspace", scopeId: "ws-ro", access: "readonly", grantedAt: 100, grantedBy: "local" },
              { scopeKind: "workspace", scopeId: "ws-wr", access: "write", grantedAt: 100, grantedBy: "local" },
              { scopeKind: "project", scopeId: "pr-ds", access: "dispatch", grantedAt: 100, grantedBy: "local" },
              { scopeKind: "workspace", scopeId: "ws-fl", access: "full", grantedAt: 100, grantedBy: "local" },
            ],
            connectorGrants: [
              { libraryEntryId: "lib-mcp-1", slug: "github", allowedTools: ["*"], grantedAt: 100 },
              { libraryEntryId: "lib-mcp-dup", slug: "linear", allowedTools: ["*"], grantedAt: 100 },
            ],
            libraryBindings: [{ entryId: "lib-mcp-dup", mode: "enable" }],
          }),
        );
    } finally {
      raw.close();
    }

    const db22 = openDb(dbPath, { targetVersion: 22 });
    try {
      expect(db22.pragma("user_version", { simple: true })).toBe(22);
      expect(readdirSync(dir)).toContainEqual(expect.stringContaining("host.db.pre-v21."));

      const dgDispatch = JSON.parse(
        (db22.prepare("SELECT data FROM device_grants WHERE id = ?").get("dg-legacy-dispatch") as { data: string })
          .data,
      ) as { capabilities: string[]; agentDispatchWorkspaceIds?: string[] };
      expect(dgDispatch.capabilities).toEqual(["read", "operate", "computer", "dispatch"]);
      expect(dgDispatch.agentDispatchWorkspaceIds).toEqual(["ws-1"]);

      const dgAdmin = JSON.parse(
        (db22.prepare("SELECT data FROM device_grants WHERE id = ?").get("dg-legacy-admin") as { data: string }).data,
      ) as { capabilities: string[] };
      expect(dgAdmin.capabilities).toEqual(["read", "operate", "computer", "admin"]);

      const peer = JSON.parse(
        (db22.prepare("SELECT data FROM peer_hosts WHERE host_id = ?").get("h-peer-legacy") as { data: string }).data,
      ) as { binding: { grant: { capabilities: string[] } } };
      expect(peer.binding.grant.capabilities).toEqual(["read", "operate", "dispatch"]);

      const pet = JSON.parse(
        (db22.prepare("SELECT data FROM pets WHERE pet_id = ?").get("pet-legacy-1") as { data: string }).data,
      ) as {
        workspaceGrants: Array<{ scopeId: string; access: string }>;
        connectorGrants?: unknown;
        libraryBindings: Array<{ entryId: string; mode: string }>;
      };
      expect(pet.workspaceGrants.map((g) => [g.scopeId, g.access])).toEqual([
        ["ws-ro", "read-only"],
        ["ws-wr", "workspace"],
        ["pr-ds", "workspace"],
        ["ws-fl", "workspace"],
      ]);
      expect(pet.connectorGrants).toBeUndefined();
      expect(pet.libraryBindings).toEqual([
        { entryId: "lib-mcp-dup", mode: "enable" },
        { entryId: "lib-mcp-1", mode: "enable" },
      ]);
    } finally {
      db22.close();
    }
    const dbLatest = openDb(dbPath);
    try {
      expect(dbLatest.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      dbLatest.close();
    }
  });

  it("migrates v22 databases into v23 by removing Wiki tables/rows/refs while preserving Spec data and events.seq", () => {
    const dir = makeTempDir("ramulus-mig-v22-v23-");
    const dbPath = join(dir, "host.db");

    openDb(dbPath, { targetVersion: 22 }).close();

    const raw = new Database(dbPath);
    try {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_sources (
          id TEXT PRIMARY KEY,
          domain TEXT NOT NULL,
          scope TEXT NOT NULL,
          host_id TEXT,
          project_id TEXT,
          workspace_id TEXT,
          repo_key TEXT,
          root_path TEXT NOT NULL,
          label TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS doc_entries (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          title TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          word_count INTEGER NOT NULL,
          indexed_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
          entry_id UNINDEXED, source_id UNINDEXED, domain UNINDEXED, rel_path, title, headings, body
        );
        CREATE TABLE IF NOT EXISTS spec_changes (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          slug TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          segment TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE wiki_books (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope TEXT NOT NULL,
          workspace_id TEXT,
          repo_key TEXT,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE wiki_jobs (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        ALTER TABLE doc_entries ADD COLUMN lang TEXT NOT NULL DEFAULT 'en';
        ALTER TABLE doc_entries ADD COLUMN ownership TEXT NOT NULL DEFAULT 'manual';
        ALTER TABLE doc_entries ADD COLUMN source_commit TEXT;
        ALTER TABLE doc_entries ADD COLUMN drift_status TEXT NOT NULL DEFAULT 'fresh';
        CREATE INDEX doc_entries_source_commit ON doc_entries(source_id, source_commit);
      `);

      // Seed parent rows required by foreign keys
      raw
        .prepare("INSERT INTO projects (id, name, personal, created_at) VALUES (?, ?, ?, ?)")
        .run("p-1", "App", 0, 100);
      raw
        .prepare(
          "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("ws-1", "p-1", "h-1", "app", "/tmp/repo", 0, 100);
      seedLegacyPetTables(raw);
      raw
        .prepare(
          "INSERT INTO pets (pet_id, slug, is_primary, status, workspace_path, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("pet-1", "main", 1, "active", "/tmp/pet", 100, JSON.stringify({ petId: "pet-1" }));

      // Seed one Spec source (must survive) and one Wiki source (must be deleted)
      raw
        .prepare(
          `INSERT INTO knowledge_sources
            (id, domain, scope, host_id, project_id, workspace_id, repo_key, root_path, label, created_at, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ks-spec-1",
          "spec",
          "project",
          "h-1",
          "p-1",
          "ws-1",
          null,
          "/tmp/repo/specs",
          "Project Spec",
          100,
          100,
          JSON.stringify({ id: "ks-spec-1", domain: "spec", scope: "project", label: "Project Spec" }),
        );
      raw
        .prepare(
          `INSERT INTO knowledge_sources
            (id, domain, scope, host_id, project_id, workspace_id, repo_key, root_path, label, created_at, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ks-wiki-1",
          "wiki",
          "global_bound",
          "h-1",
          "p-1",
          "ws-1",
          null,
          "/tmp/wiki",
          "Legacy Wiki",
          100,
          100,
          JSON.stringify({ id: "ks-wiki-1", domain: "wiki", scope: "global_bound", label: "Legacy Wiki" }),
        );
      raw
        .prepare(
          "INSERT INTO wiki_books (id, source_id, kind, scope, workspace_id, repo_key, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("wb-1", "ks-wiki-1", "codebase_auto", "global_bound", "ws-1", null, 100, JSON.stringify({ id: "wb-1" }));
      raw
        .prepare(
          "INSERT INTO wiki_jobs (id, book_id, kind, status, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("wj-1", "wb-1", "generate", "done", 100, 100, JSON.stringify({ id: "wj-1" }));

      // Spec + Wiki doc_entries and doc_fts
      raw
        .prepare(
          `INSERT INTO doc_entries
            (id, source_id, rel_path, title, content_sha256, size_bytes, mtime_ms, word_count, indexed_at, data, lang, ownership, source_commit, drift_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "de-spec-1",
          "ks-spec-1",
          "changes/auth/proposal.md",
          "Auth Spec",
          "sha-spec",
          120,
          100,
          20,
          100,
          JSON.stringify({
            id: "de-spec-1",
            sourceId: "ks-spec-1",
            relPath: "changes/auth/proposal.md",
            title: "Auth Spec",
            lang: "en",
            ownership: "manual",
            sourceGlobs: [],
            sourceCommit: null,
            driftStatus: "fresh",
            drift: null,
          }),
          "en",
          "manual",
          null,
          "fresh",
        );
      raw
        .prepare(
          `INSERT INTO doc_entries
            (id, source_id, rel_path, title, content_sha256, size_bytes, mtime_ms, word_count, indexed_at, data, lang, ownership, source_commit, drift_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "de-wiki-1",
          "ks-wiki-1",
          "overview.md",
          "Overview",
          "sha-wiki",
          100,
          100,
          15,
          100,
          JSON.stringify({ id: "de-wiki-1", sourceId: "ks-wiki-1", relPath: "overview.md", title: "Overview" }),
          "en",
          "generated",
          "abc123",
          "fresh",
        );
      raw
        .prepare(
          "INSERT INTO doc_fts (entry_id, source_id, domain, rel_path, title, headings, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("de-spec-1", "ks-spec-1", "spec", "changes/auth/proposal.md", "Auth Spec", "", "auth requirement");
      raw
        .prepare(
          "INSERT INTO doc_fts (entry_id, source_id, domain, rel_path, title, headings, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("de-wiki-1", "ks-wiki-1", "wiki", "overview.md", "Overview", "", "legacy wiki text");

      // Spec change with affectedWikiBookIds
      raw
        .prepare(
          "INSERT INTO spec_changes (id, source_id, slug, mode, status, segment, rel_path, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "spc-1",
          "ks-spec-1",
          "auth",
          "structured",
          "review",
          "changes",
          "changes/auth",
          100,
          JSON.stringify({
            id: "spc-1",
            sourceId: "ks-spec-1",
            slug: "auth",
            affectedWikiBookIds: ["wb-1"],
          }),
        );

      // Sequenced events including wiki.* events
      raw.prepare("INSERT INTO events (seq, data) VALUES (?, ?)").run(1, JSON.stringify({ type: "project.upserted" }));
      raw
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(2, JSON.stringify({ type: "wiki.book.upserted", book: { id: "wb-1" } }));
      raw
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(3, JSON.stringify({ type: "wiki.drift.updated", bookId: "wb-1", staleCount: 1, brokenAnchorCount: 0 }));

      // Recent tabs
      raw
        .prepare(
          "INSERT INTO recent_tabs (tab_key, kind, title, workspace_id, device_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("wiki:wb-1", "wiki", "Legacy Wiki", "ws-1", "Mac", 100);
      raw
        .prepare(
          "INSERT INTO recent_tabs (tab_key, kind, title, workspace_id, device_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("spec:spc-1", "spec", "Auth Spec", "ws-1", "Mac", 101);

      // Agent with wiki scopeFence + library_adoptions + user_preferences
      raw
        .prepare(
          `INSERT INTO agents (id, workspace_id, executor, state, archived, pinned, title, created_at, updated_at, last_seq, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "a-wiki-mig",
          "ws-1",
          "codex",
          "idle",
          0,
          0,
          "Wiki Agent",
          100,
          100,
          0,
          JSON.stringify({
            id: "a-wiki-mig",
            workspaceId: "ws-1",
            scopeFence: {
              kind: "wiki",
              allowedBookIds: ["wb-1"],
              allowCreatePages: true,
              allowOverwriteGenerated: true,
            },
          }),
        );
      raw.prepare("INSERT INTO library_adoptions (agent_id, data) VALUES (?, ?)").run(
        "a-wiki-mig",
        JSON.stringify({
          guidanceScenario: "wiki",
          envContext: { workspaceName: "app", wikiBookCount: 2, activeSpecChangeCount: 1 },
          skills: [
            { kind: "skill", name: "ramulus-wiki", source: "builtin" },
            { kind: "skill", name: "ramulus-spec", source: "builtin" },
          ],
        }),
      );
      raw.prepare("INSERT INTO user_preferences (slot, updated_at, data) VALUES (?, ?, ?)").run(
        1,
        100,
        JSON.stringify({
          version: 1,
          updatedAt: 100,
          data: {
            rail: { order: ["home", "spec", "wiki", "library"], hidden: ["wiki"] },
            shortcuts: { bindings: { "go-wiki": "Mod+7", "go-spec": "Mod+6" } },
          },
        }),
      );

      // Pet message and orchestration assignment with wiki refs
      raw
        .prepare("INSERT INTO pet_messages (message_id, pet_id, seq, role, created_at, data) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          "pm-1",
          "pet-1",
          1,
          "assistant",
          100,
          JSON.stringify({
            messageId: "pm-1",
            refs: [
              { kind: "wiki", bookId: "wb-1", relPath: "overview.md" },
              { kind: "spec", sourceId: "ks-spec-1", relPath: "changes/auth/proposal.md" },
            ],
          }),
        );
      raw.prepare("INSERT INTO assignments (id, coordination_id, created_at, data) VALUES (?, ?, ?, ?)").run(
        "asg-1",
        "coord-1",
        100,
        JSON.stringify({
          id: "asg-1",
          context: {
            refs: [
              { kind: "wiki", bookId: "wb-1", pagePath: "overview.md" },
              { kind: "spec", sourceId: "ks-spec-1", changeId: "spc-1" },
            ],
          },
        }),
      );
    } finally {
      raw.close();
    }

    const db = openDb(dbPath, { targetVersion: 23 });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(23);
      expect(readdirSync(dir)).toContainEqual(expect.stringContaining("host.db.pre-v22."));

      // Wiki tables dropped
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('wiki_books', 'wiki_jobs')").all(),
      ).toEqual([]);

      // Spec source preserved; Wiki source deleted
      const sources = db.prepare("SELECT id, domain FROM knowledge_sources").all() as Array<{
        id: string;
        domain: string;
      }>;
      expect(sources).toEqual([{ id: "ks-spec-1", domain: "spec" }]);

      // doc_entries rebuilt without wiki columns, preserving Spec entry
      const entryCols = (db.prepare("PRAGMA table_info(doc_entries)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(entryCols).not.toContain("lang");
      expect(entryCols).not.toContain("ownership");
      expect(entryCols).not.toContain("drift_status");
      const entries = db.prepare("SELECT id, data FROM doc_entries").all() as Array<{ id: string; data: string }>;
      expect(entries.map((e) => e.id)).toEqual(["de-spec-1"]);
      const specEntryData = JSON.parse(entries[0]!.data) as Record<string, unknown>;
      expect(specEntryData.lang).toBeUndefined();
      expect(specEntryData.driftStatus).toBeUndefined();

      // doc_fts preserves Spec row and drops Wiki row
      const ftsRows = db.prepare("SELECT entry_id, domain FROM doc_fts").all() as Array<{
        entry_id: string;
        domain: string;
      }>;
      expect(ftsRows).toEqual([{ entry_id: "de-spec-1", domain: "spec" }]);

      // Events scrubbed to host.cursor while preserving seq
      const evRows = db.prepare("SELECT seq, data FROM events ORDER BY seq").all() as Array<{
        seq: number;
        data: string;
      }>;
      expect(evRows.map((e) => [e.seq, JSON.parse(e.data).type])).toEqual([
        [1, "project.upserted"],
        [2, "host.cursor"],
        [3, "host.cursor"],
      ]);

      // recent_tabs removes wiki, keeps spec
      const tabs = db.prepare("SELECT tab_key, kind FROM recent_tabs").all() as Array<{
        tab_key: string;
        kind: string;
      }>;
      expect(tabs).toEqual([{ tab_key: "spec:spc-1", kind: "spec" }]);

      // Agent wiki scopeFence stripped
      const agent = JSON.parse(
        (db.prepare("SELECT data FROM agents WHERE id = ?").get("a-wiki-mig") as { data: string }).data,
      ) as Record<string, unknown>;
      expect(agent.scopeFence).toBeUndefined();

      // Spec change affectedWikiBookIds stripped
      const spc = JSON.parse(
        (db.prepare("SELECT data FROM spec_changes WHERE id = ?").get("spc-1") as { data: string }).data,
      ) as Record<string, unknown>;
      expect(spc.affectedWikiBookIds).toBeUndefined();

      // library_adoptions cleaned
      const adopt = JSON.parse(
        (db.prepare("SELECT data FROM library_adoptions WHERE agent_id = ?").get("a-wiki-mig") as { data: string })
          .data,
      ) as { guidanceScenario: string; envContext: Record<string, unknown>; skills: Array<{ name: string }> };
      expect(adopt.guidanceScenario).toBe("default");
      expect(adopt.envContext.wikiBookCount).toBeUndefined();
      expect(adopt.skills.map((s) => s.name)).toEqual(["ramulus-spec"]);

      // user_preferences scrubbed
      const prefs = JSON.parse(
        (db.prepare("SELECT data FROM user_preferences WHERE slot = 1").get() as { data: string }).data,
      ) as { data: { rail: { order: string[]; hidden: string[] }; shortcuts: { bindings: Record<string, string> } } };
      expect(prefs.data.rail).toEqual({ order: ["home", "spec", "library"], hidden: [] });
      expect(prefs.data.shortcuts.bindings).toEqual({ "go-spec": "Mod+6" });

      // pet_messages & assignments wiki refs filtered
      const petMsg = JSON.parse(
        (db.prepare("SELECT data FROM pet_messages WHERE message_id = ?").get("pm-1") as { data: string }).data,
      ) as { refs: Array<{ kind: string }> };
      expect(petMsg.refs.map((r) => r.kind)).toEqual(["spec"]);

      const asg = JSON.parse(
        (db.prepare("SELECT data FROM assignments WHERE id = ?").get("asg-1") as { data: string }).data,
      ) as { context: { refs: Array<{ kind: string }> } };
      expect(asg.context.refs.map((r) => r.kind)).toEqual(["spec"]);
    } finally {
      db.close();
    }
    const dbLatest = openDb(dbPath);
    try {
      expect(dbLatest.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const specs = dbLatest.prepare("SELECT id, slug, status FROM specs").all() as Array<{
        id: string;
        slug: string;
        status: string;
      }>;
      expect(specs).toEqual([{ id: "spc-1", slug: "auth", status: "active" }]);
    } finally {
      dbLatest.close();
    }
  });

  it("migrates v23 -> v24: drops mcp_bundles, converts connector triggers/turns/events to mcp, and scrubs extensions rail/shortcut prefs", () => {
    const dir = makeTempDir("v23-to-v24-");
    const dbPath = join(dir, "host.db");

    openDb(dbPath, { targetVersion: 23 }).close();

    const raw = new Database(dbPath);
    try {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS mcp_bundles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          display_name TEXT NOT NULL,
          version TEXT NOT NULL,
          description TEXT NOT NULL,
          runtime TEXT NOT NULL,
          library_entry_id TEXT NOT NULL,
          install_dir TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          configured_keys_json TEXT NOT NULL,
          vault_credential_id TEXT,
          installed_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      raw
        .prepare(
          `INSERT INTO mcp_bundles
            (id, name, display_name, version, description, runtime, library_entry_id, install_dir, enabled, configured_keys_json, vault_credential_id, installed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("bnd-1", "demo", "Demo Bundle", "1.0.0", "desc", "bun", "lib-1", "/tmp/demo", 1, "[]", null, 100, 100);

      seedLegacyPetTables(raw);
      raw
        .prepare(
          "INSERT INTO pets (pet_id, slug, is_primary, status, workspace_path, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("pet-1", "ramulus", 1, "active", "/tmp/pet-1", 100, JSON.stringify({ petId: "pet-1", slug: "ramulus" }));

      raw
        .prepare(
          "INSERT INTO pet_triggers (trigger_id, pet_id, slug, public_hook_id, enabled, data) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          "trig-1",
          "pet-1",
          "gh-watch",
          null,
          1,
          JSON.stringify({
            triggerId: "trig-1",
            petId: "pet-1",
            slug: "gh-watch",
            source: { type: "connector", connectorSlug: "github", eventKind: "tool_called", libraryEntryId: "lib-gh" },
          }),
        );

      raw
        .prepare(
          "INSERT INTO pet_turns (turn_id, pet_id, priority, status, queued_at, ended_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "turn-1",
          "pet-1",
          "P2",
          "completed",
          100,
          110,
          JSON.stringify({ turnId: "turn-1", petId: "pet-1", sourceKind: "connector" }),
        );

      raw.prepare("INSERT INTO events (seq, data) VALUES (?, ?)").run(
        501,
        JSON.stringify({
          seq: 501,
          type: "pet.trigger.upserted",
          at: 100,
          trigger: {
            triggerId: "trig-1",
            source: { type: "connector", connectorSlug: "github", eventKind: "tool_called", libraryEntryId: "lib-gh" },
          },
        }),
      );
      raw.prepare("INSERT INTO events (seq, data) VALUES (?, ?)").run(
        502,
        JSON.stringify({
          seq: 502,
          type: "pet.turn.upserted",
          at: 110,
          turn: { turnId: "turn-1", sourceKind: "connector" },
        }),
      );

      raw.prepare("INSERT OR REPLACE INTO user_preferences (slot, updated_at, data) VALUES (?, ?, ?)").run(
        1,
        100,
        JSON.stringify({
          data: {
            rail: { order: ["workbench", "library", "extensions"], hidden: ["extensions"] },
            shortcuts: { bindings: { "go-library": "Mod+7", "go-extensions": "Mod+8" } },
          },
        }),
      );
    } finally {
      raw.close();
    }

    const db = openDb(dbPath, { targetVersion: 24 });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(24);
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mcp_bundles'").get(),
      ).toBeUndefined();

      const trig = JSON.parse(
        (db.prepare("SELECT data FROM pet_triggers WHERE trigger_id = ?").get("trig-1") as { data: string }).data,
      ) as { source: Record<string, unknown> };
      expect(trig.source).toEqual({
        type: "mcp",
        serverName: "github",
        eventKind: "tool_called",
        libraryEntryId: "lib-gh",
      });

      const turn = JSON.parse(
        (db.prepare("SELECT data FROM pet_turns WHERE turn_id = ?").get("turn-1") as { data: string }).data,
      ) as { sourceKind: string };
      expect(turn.sourceKind).toBe("mcp");

      const evTrig = JSON.parse(
        (db.prepare("SELECT data FROM events WHERE seq = 501").get() as { data: string }).data,
      ) as { trigger: { source: Record<string, unknown> } };
      expect(evTrig.trigger.source).toEqual({
        type: "mcp",
        serverName: "github",
        eventKind: "tool_called",
        libraryEntryId: "lib-gh",
      });

      const evTurn = JSON.parse(
        (db.prepare("SELECT data FROM events WHERE seq = 502").get() as { data: string }).data,
      ) as { turn: { sourceKind: string } };
      expect(evTurn.turn.sourceKind).toBe("mcp");

      const prefs = JSON.parse(
        (db.prepare("SELECT data FROM user_preferences WHERE slot = 1").get() as { data: string }).data,
      ) as { data: { rail: { order: string[]; hidden: string[] }; shortcuts: { bindings: Record<string, string> } } };
      expect(prefs.data.rail).toEqual({ order: ["workbench", "library"], hidden: [] });
      expect(prefs.data.shortcuts.bindings).toEqual({ "go-library": "Mod+7" });
    } finally {
      db.close();
    }
    const dbLatest = openDb(dbPath);
    try {
      expect(dbLatest.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      dbLatest.close();
    }
  });

  // This fixture opens the database at v24, v25 and the current schema, including both backups.
  it("migrates v24 -> v25 by retiring design_works, design events, recent tabs, scopeFence, refs, adoptions, and user preferences", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-mig-v25-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "host.db");

    openDb(dbPath, { targetVersion: 24 }).close();

    const raw = new Database(dbPath);
    try {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS design_works (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          agent_id TEXT,
          data TEXT NOT NULL
        );
      `);
      raw
        .prepare("INSERT INTO design_works (id, workspace_id, agent_id, data) VALUES (?, ?, ?, ?)")
        .run("dw-1", "ws-1", "a-design", JSON.stringify({ id: "dw-1", title: "Hero" }));

      raw.prepare("INSERT INTO projects (id, name, personal, created_at) VALUES (?, ?, ?, ?)").run("p-1", "P", 0, 1);
      raw
        .prepare(
          "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("ws-1", "p-1", "local", "WS", "/tmp/ws", 0, 1);
      raw.prepare("INSERT INTO agents (id, workspace_id, archived, data) VALUES (?, ?, ?, ?)").run(
        "a-design",
        "ws-1",
        0,
        JSON.stringify({
          id: "a-design",
          workspaceId: "ws-1",
          title: "Design agent",
          scopeFence: { kind: "design", workId: "dw-1" },
        }),
      );
      raw.prepare("INSERT INTO agents (id, workspace_id, archived, data) VALUES (?, ?, ?, ?)").run(
        "a-spec",
        "ws-1",
        0,
        JSON.stringify({
          id: "a-spec",
          workspaceId: "ws-1",
          title: "Spec agent",
          scopeFence: { kind: "spec", allowedSourceIds: ["src-1"], allowedRelativePrefixes: [], allowCodeWrite: false },
        }),
      );
      raw
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(601, JSON.stringify({ seq: 601, type: "design.work.upserted", work: { id: "dw-1" } }));
      raw
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(602, JSON.stringify({ seq: 602, type: "agent.upserted", agent: { id: "a-spec" } }));
      raw
        .prepare(
          "INSERT INTO recent_tabs (tab_key, kind, title, workspace_id, device_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("design:dw-1", "design", "Hero", "ws-1", null, 100);
      raw
        .prepare(
          "INSERT INTO recent_tabs (tab_key, kind, title, workspace_id, device_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("agent:a-spec", "agent", "Spec", "ws-1", null, 101);

      seedLegacyPetTables(raw);
      raw
        .prepare(
          "INSERT INTO pets (pet_id, slug, is_primary, status, workspace_path, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("pet-1", "ramulus", 1, "active", "/tmp/pet-1", 100, JSON.stringify({ petId: "pet-1", slug: "ramulus" }));
      raw
        .prepare("INSERT INTO pet_messages (message_id, pet_id, seq, role, created_at, data) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          "pm-1",
          "pet-1",
          1,
          "pet",
          100,
          JSON.stringify({
            messageId: "pm-1",
            refs: [
              { kind: "design", workId: "dw-1", title: "Hero" },
              { kind: "file", workspaceId: "ws-1", path: "README.md" },
            ],
          }),
        );
      raw.prepare("INSERT INTO library_adoptions (agent_id, data) VALUES (?, ?)").run(
        "a-design",
        JSON.stringify({
          guidanceScenario: "design",
          envContext: { workspaceName: "WS", designWorkCount: 2 },
          skills: [
            { name: "ramulus-design", source: "builtin" },
            { name: "ramulus-core", source: "builtin" },
          ],
        }),
      );
      raw.prepare("INSERT OR REPLACE INTO user_preferences (slot, updated_at, data) VALUES (?, ?, ?)").run(
        1,
        100,
        JSON.stringify({
          data: {
            rail: { order: ["workbench", "design", "library"], hidden: ["design"] },
            shortcuts: { bindings: { "go-design": "Mod+3", "go-library": "Mod+6" } },
            permissions: { surfaceDefaults: { design: "auto", plans: "ask" } },
          },
        }),
      );
    } finally {
      raw.close();
    }

    const db = openDb(dbPath, { targetVersion: 25 });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(25);
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'design_works'").get(),
      ).toBeUndefined();

      const designAgent = JSON.parse(
        (db.prepare("SELECT data FROM agents WHERE id = ?").get("a-design") as { data: string }).data,
      ) as Record<string, unknown>;
      expect(designAgent.scopeFence).toBeUndefined();
      const specAgent = JSON.parse(
        (db.prepare("SELECT data FROM agents WHERE id = ?").get("a-spec") as { data: string }).data,
      ) as { scopeFence?: { kind: string } };
      expect(specAgent.scopeFence?.kind).toBe("spec");

      const ev601 = JSON.parse(
        (db.prepare("SELECT data FROM events WHERE seq = 601").get() as { data: string }).data,
      ) as { type: string };
      expect(ev601.type).toBe("host.cursor");
      const ev602 = JSON.parse(
        (db.prepare("SELECT data FROM events WHERE seq = 602").get() as { data: string }).data,
      ) as { type: string };
      expect(ev602.type).toBe("agent.upserted");

      const tabs = db.prepare("SELECT tab_key FROM recent_tabs").all() as Array<{ tab_key: string }>;
      expect(tabs.map((t) => t.tab_key)).toEqual(["agent:a-spec"]);

      const pm = JSON.parse(
        (db.prepare("SELECT data FROM pet_messages WHERE message_id = ?").get("pm-1") as { data: string }).data,
      ) as { refs: Array<{ kind: string }> };
      expect(pm.refs).toEqual([{ kind: "file", workspaceId: "ws-1", path: "README.md" }]);

      const adoption = JSON.parse(
        (db.prepare("SELECT data FROM library_adoptions WHERE agent_id = ?").get("a-design") as { data: string }).data,
      ) as { guidanceScenario: string; envContext: Record<string, unknown>; skills: Array<{ name: string }> };
      expect(adoption.guidanceScenario).toBe("default");
      expect(adoption.envContext).toEqual({ workspaceName: "WS" });
      expect(adoption.skills.map((s) => s.name)).toEqual(["ramulus-core"]);

      const prefs = JSON.parse(
        (db.prepare("SELECT data FROM user_preferences WHERE slot = 1").get() as { data: string }).data,
      ) as {
        data: {
          rail: { order: string[]; hidden: string[] };
          shortcuts: { bindings: Record<string, string> };
          permissions: { surfaceDefaults: Record<string, string> };
        };
      };
      expect(prefs.data.rail).toEqual({ order: ["workbench", "library"], hidden: [] });
      expect(prefs.data.shortcuts.bindings).toEqual({ "go-library": "Mod+6" });
      expect(prefs.data.permissions.surfaceDefaults).toEqual({ plans: "ask" });
    } finally {
      db.close();
    }
    const dbLatest = openDb(dbPath);
    try {
      expect(dbLatest.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      dbLatest.close();
    }
  }, 15_000);

  // This case writes and backs up about 48 MiB before checking both migration boundaries.
  it("migrates v25 to v26: upgrades to slim contentless FTS5 split, adds agents.modified_files & doc_fts_map, sets history_reindex_needed, and prunes bloated events", () => {
    const dir = makeTempDir("ramulus-mig-v25-v26-");
    const dbPath = join(dir, "host.db");

    // Create a realistic v25 database using openDb(..., { targetVersion: 25 }) and seed legacy FTS + bloated events.
    const v25 = openDb(dbPath, { targetVersion: 25 });
    try {
      expect(v25.pragma("user_version", { simple: true })).toBe(25);
      // Recreate v25's legacy conv_fts_docs/conv_fts shape + legacy native cache/FTS tables to test full drop/recreate.
      v25.exec(`
        DROP TABLE IF EXISTS conv_fts;
        DROP TABLE IF EXISTS conv_fts_aux;
        DROP TABLE IF EXISTS conv_fts_docs;
        CREATE TABLE conv_fts_docs (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          doc_key TEXT NOT NULL UNIQUE,
          agent_id TEXT NOT NULL,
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
          content TEXT NOT NULL DEFAULT '',
          aux TEXT NOT NULL DEFAULT ''
        );
        CREATE VIRTUAL TABLE conv_fts USING fts5(
          title, meta, content, aux,
          content='conv_fts_docs', content_rowid='rowid', tokenize='trigram'
        );
        INSERT INTO conv_fts_docs (doc_key, agent_id, workspace_id, kind, field_hint, created_at, title, content, aux)
        VALUES ('agent:a1', 'a1', 'w1', 'agent_meta', 'title', 100, 'Legacy', 'legacy body', 'legacy aux');
        INSERT INTO conv_fts(rowid, title, meta, content, aux) VALUES (1, 'Legacy', '', 'legacy body', 'legacy aux');

        CREATE TABLE IF NOT EXISTS native_sessions_cache (
          cache_key TEXT PRIMARY KEY,
          executor TEXT NOT NULL,
          native_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR REPLACE INTO native_sessions_cache (cache_key, executor, native_id, updated_at)
        VALUES ('codex:legacy-1', 'codex', 'legacy-1', 100);
        CREATE TABLE IF NOT EXISTS native_fts_docs (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          doc_key TEXT NOT NULL UNIQUE,
          cache_key TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT ''
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS native_fts USING fts5(title, content='native_fts_docs', content_rowid='rowid', tokenize='trigram');

        CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
          entry_id UNINDEXED, source_id UNINDEXED, domain UNINDEXED, rel_path, title, headings, body
        );
        INSERT INTO doc_fts (entry_id, source_id, domain, rel_path, title, headings, body)
        VALUES ('e1', 'src1', 'knowledge', 'docs/guide.md', 'Guide', 'Intro', 'hello');
        DROP TABLE IF EXISTS doc_fts_map;
      `);
      // Seed 600 events (~48 MiB total -> should prune down to <= 32 MiB while keeping >= 500 newest).
      const bigPayload = JSON.stringify({ type: "agent.item", blob: "x".repeat(80_000) });
      const insEv = v25.prepare("INSERT INTO events (seq, data) VALUES (?, ?)");
      v25.transaction(() => {
        for (let i = 1; i <= 600; i++) {
          insEv.run(i, bigPayload);
        }
      })();
    } finally {
      v25.close();
    }

    const db = openDb(dbPath, { targetVersion: 26 });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(26);

      // 1. agents.modified_files promoted column exists.
      const agentCols = (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(agentCols).toContain("modified_files");

      // 2. conv_fts_docs is slim (no content/aux body columns; has text_hash, has_primary, has_aux).
      const convDocCols = (db.prepare("PRAGMA table_info(conv_fts_docs)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(convDocCols).not.toContain("content");
      expect(convDocCols).not.toContain("aux");
      expect(convDocCols).toContain("text_hash");
      expect(convDocCols).toContain("has_primary");
      expect(convDocCols).toContain("has_aux");

      // 3. Split contentless Ramulus FTS5 tables exist and pass integrity-check; legacy native history tables are dropped.
      for (const tbl of ["conv_fts", "conv_fts_aux"] as const) {
        expect(() => db.exec(`INSERT INTO ${tbl}(${tbl}) VALUES('integrity-check')`)).not.toThrow();
      }
      for (const removed of ["native_sessions_cache", "native_fts_docs", "native_fts", "native_fts_aux"] as const) {
        expect(
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(removed),
        ).toBeUndefined();
      }

      // 4. doc_fts_map backfilled from existing doc_fts rows.
      const docMap = db.prepare("SELECT entry_id, source_id, fts_rowid FROM doc_fts_map WHERE entry_id = 'e1'").get() as
        | { entry_id: string; source_id: string; fts_rowid: number }
        | undefined;
      expect(docMap?.source_id).toBe("src1");
      expect(typeof docMap?.fts_rowid).toBe("number");

      // 5. host_kv history_reindex_needed flagged for chunked background reindex.
      const flag = db.prepare("SELECT value FROM host_kv WHERE key = 'history_reindex_needed'").get() as
        | { value: string }
        | undefined;
      expect(flag?.value).toBe("1");

      // 6. Bloated events table pruned while keeping >= 500 newest rows.
      const evStats = db.prepare("SELECT count(*) AS n, min(seq) AS minSeq, max(seq) AS maxSeq FROM events").get() as {
        n: number;
        minSeq: number;
        maxSeq: number;
      };
      expect(evStats.n).toBe(500);
      expect(evStats.minSeq).toBe(101);
      expect(evStats.maxSeq).toBe(600);
    } finally {
      db.close();
    }

    // Continuing to SCHEMA_VERSION drops legacy doc_fts / doc_fts_map cleanly.
    const finalDb = openDb(dbPath);
    try {
      expect(finalDb.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(
        finalDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('doc_fts', 'doc_fts_map')")
          .all(),
      ).toEqual([]);
    } finally {
      finalDb.close();
    }
  }, 30_000);

  it("upgrades v33 workspace creators without fabricating links", () => {
    const dbPath = join(makeTempDir("ramulus-links-"), "host.db");
    const old = openDb(dbPath, { targetVersion: 33 });
    old.exec(`
      ALTER TABLE workspaces DROP COLUMN linked_agent_id;
      INSERT INTO projects (id, name, personal, created_at) VALUES ('p1', 'Project', 0, 1);
      INSERT INTO workspaces (id, project_id, host_id, name, path, created_by_agent_id, archived, created_at)
      VALUES ('w1', 'p1', 'h1', 'Feature', '/repo', 'creator', 0, 2);
    `);
    old.close();
    const db = openDb(dbPath);
    try {
      expect(db.prepare("SELECT created_by_agent_id, linked_agent_id FROM workspaces WHERE id = 'w1'").get()).toEqual({
        created_by_agent_id: "creator",
        linked_agent_id: null,
      });
      expect(listAppliedMigrations(db).some((step) => step.version === 34 && step.backupPath)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("migrates a v26 database to v27 adding workspaces.created_by_agent_id while preserving existing rows", () => {
    const dir = makeTempDir("ramulus-mig-v26-v27-");
    const dbPath = join(dir, "host.db");

    openDb(dbPath, { targetVersion: 26 }).close();

    const v26 = new Database(dbPath);
    try {
      v26.pragma("foreign_keys = OFF");
      v26.exec(`
        CREATE TABLE workspaces_v26 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id),
          host_id TEXT NOT NULL,
          name TEXT NOT NULL,
          path TEXT NOT NULL,
          role TEXT,
          origin_workspace_id TEXT,
          base_ref TEXT,
          avatar TEXT,
          worktree_bootstrap TEXT,
          archived INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (host_id, path)
        );
        INSERT INTO projects (id, name, personal, created_at) VALUES ('p1', 'Ramulus', 0, 100);
        INSERT INTO workspaces_v26 (id, project_id, host_id, name, path, role, origin_workspace_id, base_ref, avatar, worktree_bootstrap, archived, created_at)
        VALUES ('w1', 'p1', 'h1', 'main', '/tmp/main', NULL, NULL, NULL, NULL, NULL, 0, 100);
        DROP TABLE workspaces;
        ALTER TABLE workspaces_v26 RENAME TO workspaces;
        CREATE INDEX IF NOT EXISTS workspaces_project ON workspaces(project_id);
      `);
      v26.pragma("foreign_keys = ON");
    } finally {
      v26.close();
    }

    const db = openDb(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const cols = (db.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toContain("created_by_agent_id");
      const row = db.prepare("SELECT id, name, created_by_agent_id FROM workspaces WHERE id = 'w1'").get() as
        | { id: string; name: string; created_by_agent_id: string | null }
        | undefined;
      expect(row).toEqual({ id: "w1", name: "main", created_by_agent_id: null });
    } finally {
      db.close();
    }
  });

  it("migrates v28 databases to v29 by removing retired visual capability slot and remapping visual archetypes to critic", () => {
    const dir = makeTempDir("ramulus-v29-");
    const dbPath = join(dir, "host.db");

    openDb(dbPath, { targetVersion: 28 }).close();

    const v28 = new Database(dbPath);
    try {
      v28.exec(`
        INSERT INTO projects (id, name, personal, created_at) VALUES ('p','Project',0,1);
        INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES ('w','p','h','Workspace','/w',0,1);
        INSERT INTO agents (id, workspace_id, data) VALUES ('a-1','w','{}');
        INSERT INTO turns (id, agent_id, idx, data) VALUES ('t-1','a-1',1,'{}');
      `);
      v28.prepare("INSERT OR REPLACE INTO library_settings (id, data) VALUES (1, ?)").run(
        JSON.stringify({
          activeInstructionSetId: "default",
          instructionSets: [{ id: "default", name: "Default" }],
          capabilityRouting: {
            enabled: true,
            preferHeterogeneousReview: true,
            slots: {
              builder: { executor: "codex", model: null, effort: null, fallback: "inherit" },
              visual: { executor: "claude", model: null, effort: null, fallback: "inherit" },
            },
            suiteOverrides: {},
          },
        }),
      );
      v28.prepare("INSERT INTO library_entries (id, created_at, data) VALUES (?, ?, ?)").run(
        "lib-prof-1",
        100,
        JSON.stringify({
          id: "lib-prof-1",
          kind: "profile",
          name: "custom-qa",
          revision: 1,
          createdAt: 100,
          updatedAt: 100,
          resource: {
            kind: "profile",
            name: "custom-qa",
            description: "Visual QA role",
            text: "# QA",
            archetype: "visual",
          },
          targets: [],
        }),
      );
      v28.prepare("INSERT INTO library_entries (id, created_at, data) VALUES (?, ?, ?)").run(
        "lib-suite-1",
        101,
        JSON.stringify({
          id: "lib-suite-1",
          kind: "suite",
          name: "custom-suite",
          revision: 1,
          createdAt: 101,
          updatedAt: 101,
          resource: {
            kind: "suite",
            name: "custom-suite",
            description: "Suite with visual profile",
            text: "# Suite",
            orchestration: { schemaVersion: 1, mode: "hub-spoke", entryProfile: "lead" },
            profiles: [{ kind: "profile", name: "lead", description: "Lead", text: "# Lead", archetype: "visual" }],
          },
          targets: [],
        }),
      );
      v28.prepare("INSERT INTO library_entry_revisions (entry_id, revision, data) VALUES (?, ?, ?)").run(
        "lib-prof-1",
        1,
        JSON.stringify({
          kind: "profile",
          name: "custom-qa",
          description: "Visual QA role",
          text: "# QA",
          archetype: "visual",
        }),
      );
      v28
        .prepare("INSERT INTO assignments (id, coordination_id, created_at, data) VALUES (?, ?, ?, ?)")
        .run("asg-v28", "coord-1", 102, JSON.stringify({ id: "asg-v28", archetype: "visual", status: "completed" }));
      v28
        .prepare("INSERT INTO items (id, agent_id, turn_id, kind, status, data) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          "itm-v28",
          "a-1",
          "t-1",
          "delegation",
          "done",
          JSON.stringify({ id: "itm-v28", kind: "delegation", archetype: "visual" }),
        );
      v28
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(1, JSON.stringify({ type: "item.added", item: { id: "itm-v28", archetype: "visual" } }));
      v28.pragma("foreign_keys = ON");
    } finally {
      v28.close();
    }

    const db = openDb(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const settingsRow = db.prepare("SELECT data FROM library_settings WHERE id = 1").get() as { data: string };
      const settings = JSON.parse(settingsRow.data);
      expect(settings.capabilityRouting.slots.visual).toBeUndefined();
      expect(settings.capabilityRouting.slots.builder.executor).toBe("codex");

      const profRow = db.prepare("SELECT data FROM library_entries WHERE id = 'lib-prof-1'").get() as { data: string };
      expect(JSON.parse(profRow.data).resource.archetype).toBe("critic");

      const suiteRow = db.prepare("SELECT data FROM library_entries WHERE id = 'lib-suite-1'").get() as {
        data: string;
      };
      expect(JSON.parse(suiteRow.data).resource.profiles[0].archetype).toBe("critic");

      const revRow = db
        .prepare("SELECT data FROM library_entry_revisions WHERE entry_id = 'lib-prof-1' AND revision = 1")
        .get() as { data: string };
      expect(JSON.parse(revRow.data).archetype).toBe("critic");

      const asgRow = db.prepare("SELECT data FROM assignments WHERE id = 'asg-v28'").get() as { data: string };
      expect(JSON.parse(asgRow.data).archetype).toBe("critic");

      const itmRow = db.prepare("SELECT data FROM items WHERE id = 'itm-v28'").get() as { data: string };
      expect(JSON.parse(itmRow.data).archetype).toBe("critic");

      const evtRow = db.prepare("SELECT data FROM events WHERE seq = 1").get() as { data: string };
      expect(JSON.parse(evtRow.data).item.archetype).toBe("critic");
    } finally {
      db.close();
    }
  });

  it("migrates v30 -> v31: replaces unshipped pet_* tables with companion_* + memory sidecar tables while preserving all workspace Plans, WorkRuns, and non-pet notifications", () => {
    const dir = makeTempDir("ramulus-mig-v30-v31-");
    const dbPath = join(dir, "host.db");

    const v30 = openDb(dbPath, { targetVersion: 30 });
    try {
      expect(v30.pragma("user_version", { simple: true })).toBe(30);
      v30.pragma("foreign_keys = OFF");
      seedLegacyPetTables(v30);
      // Simulate pre-v31 schedules/work_runs/notifications columns referencing legacy pets
      v30.exec(`
        DROP TABLE IF EXISTS work_runs;
        DROP TABLE IF EXISTS schedules;
        DROP TABLE IF EXISTS notifications;
        CREATE TABLE schedules (
          id TEXT PRIMARY KEY,
          workspace_id TEXT REFERENCES workspaces(id),
          pet_id TEXT REFERENCES pets(pet_id) ON DELETE CASCADE,
          trigger_id TEXT,
          next_at INTEGER,
          is_deleted INTEGER NOT NULL,
          data TEXT NOT NULL,
          CHECK (workspace_id IS NOT NULL OR pet_id IS NOT NULL)
        );
        CREATE TABLE work_runs (
          id TEXT PRIMARY KEY,
          workspace_id TEXT REFERENCES workspaces(id),
          pet_id TEXT REFERENCES pets(pet_id) ON DELETE CASCADE,
          trigger_id TEXT,
          schedule_id TEXT REFERENCES schedules(id),
          scheduled_at INTEGER,
          agent_id TEXT REFERENCES agents(id),
          turn_id TEXT UNIQUE REFERENCES turns(id),
          pending INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          data TEXT NOT NULL,
          CHECK (workspace_id IS NOT NULL OR pet_id IS NOT NULL)
        );
        CREATE TABLE notifications (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          priority TEXT NOT NULL,
          workspace_id TEXT,
          agent_id TEXT,
          pet_id TEXT,
          group_key TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          read_at INTEGER,
          dismissed_at INTEGER,
          data TEXT NOT NULL
        );
      `);
      v30
        .prepare("INSERT INTO projects (id, name, personal, created_at) VALUES (?, ?, ?, ?)")
        .run("p-keep", "Keep", 0, 100);
      v30
        .prepare(
          "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("ws-keep", "p-keep", "h-1", "KeepWS", "/tmp/keep-ws", 0, 100);
      v30
        .prepare(
          "INSERT INTO pets (pet_id, slug, is_primary, status, workspace_path, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("pet-exp", "ramulus", 1, "active", "/tmp/pet-exp", 100, JSON.stringify({ petId: "pet-exp" }));
      v30
        .prepare(
          "INSERT INTO schedules (id, workspace_id, pet_id, trigger_id, next_at, is_deleted, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("sch-ws", "ws-keep", null, null, 999, 0, JSON.stringify({ schedule: { id: "sch-ws" } }));
      v30
        .prepare(
          "INSERT INTO schedules (id, workspace_id, pet_id, trigger_id, next_at, is_deleted, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("sch-pet", null, "pet-exp", "trig-1", 999, 0, JSON.stringify({ schedule: { id: "sch-pet" } }));
      v30
        .prepare(
          "INSERT INTO work_runs (id, workspace_id, pet_id, trigger_id, schedule_id, scheduled_at, agent_id, turn_id, pending, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "run-ws",
          "ws-keep",
          null,
          null,
          "sch-ws",
          500,
          null,
          null,
          0,
          500,
          JSON.stringify({ run: { id: "run-ws" } }),
        );
      v30
        .prepare(
          "INSERT INTO notifications (id, kind, priority, workspace_id, agent_id, pet_id, group_key, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "n-keep",
          "agent.completed",
          "normal",
          "ws-keep",
          null,
          null,
          null,
          100,
          100,
          JSON.stringify({ id: "n-keep" }),
        );
      v30
        .prepare(
          "INSERT INTO notifications (id, kind, priority, workspace_id, agent_id, pet_id, group_key, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("n-pet", "pet.question", "high", null, null, "pet-exp", null, 101, 101, JSON.stringify({ id: "n-pet" }));
      v30
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(1, JSON.stringify({ type: "pet.upserted", petId: "pet-exp" }));
      v30
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(2, JSON.stringify({ type: "project.upserted", id: "p-keep" }));
      v30.pragma("foreign_keys = ON");
    } finally {
      v30.close();
    }

    const db = openDb(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      // All legacy pet_* tables dropped
      const legacyTables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name = 'pets' OR name LIKE 'pet_%')")
        .all();
      expect(legacyTables).toEqual([]);

      // Fresh companion_* + memory sidecar tables created
      const compTables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND (name = 'companions' OR name LIKE 'companion_%') ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(compTables).toContain("companions");
      expect(compTables).toContain("companion_memory_stats");
      expect(compTables).toContain("companion_memory_runs");

      // Workspace schedules & work_runs preserved, unshipped pet schedule removed
      expect(db.prepare("SELECT id FROM schedules ORDER BY id").all()).toEqual([{ id: "sch-ws" }]);
      expect(db.prepare("SELECT id FROM work_runs ORDER BY id").all()).toEqual([{ id: "run-ws" }]);

      // Non-pet notifications preserved & column renamed to companion_id
      const notifCols = (db.prepare("PRAGMA table_info(notifications)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(notifCols).toContain("companion_id");
      expect(notifCols).not.toContain("pet_id");
      expect(db.prepare("SELECT id FROM notifications ORDER BY id").all()).toEqual([{ id: "n-keep" }]);

      // Stale pet.* events pruned while project.* events remain
      const evTypes = (db.prepare("SELECT data FROM events ORDER BY seq").all() as Array<{ data: string }>).map(
        (r) => (JSON.parse(r.data) as { type: string }).type,
      );
      expect(evTypes).toEqual(["project.upserted"]);
    } finally {
      db.close();
    }
  });

  it("migrates v31 databases to v32 (consolidate_spec_model) by consolidating specs, simplifying scopeFence, scrubbing events, and dropping 9 legacy tables", () => {
    const dir = makeTempDir("ramulus-v32-");
    const dbPath = join(dir, "host.db");

    openDb(dbPath, { targetVersion: 31 }).close();

    const v31 = new Database(dbPath);
    try {
      v31.pragma("foreign_keys = OFF");
      v31.exec(`
        DROP TABLE IF EXISTS specs;
        CREATE TABLE knowledge_sources (
          id TEXT PRIMARY KEY,
          domain TEXT NOT NULL,
          scope TEXT NOT NULL,
          host_id TEXT,
          project_id TEXT,
          workspace_id TEXT,
          repo_key TEXT,
          root_path TEXT NOT NULL,
          label TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE spec_changes (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          slug TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          segment TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE spec_comments (id TEXT PRIMARY KEY, change_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE spec_task_links (id TEXT PRIMARY KEY, change_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE doc_entries (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, rel_path TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE doc_links (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE doc_code_anchors (id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE VIRTUAL TABLE doc_fts USING fts5(entry_id UNINDEXED, source_id UNINDEXED, domain UNINDEXED, rel_path, title, headings, body);
        CREATE TABLE doc_fts_map (entry_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, fts_rowid INTEGER NOT NULL);
      `);
      v31
        .prepare("INSERT INTO projects (id, name, personal, created_at) VALUES (?, ?, ?, ?)")
        .run("p-1", "Ramulus", 0, 100);
      v31
        .prepare(
          "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("ws-1", "p-1", "h-1", "ramulus", "/tmp/ramulus", 0, 100);

      // 1. In-repo project source + active change
      v31
        .prepare(
          `INSERT INTO knowledge_sources
            (id, domain, scope, host_id, project_id, workspace_id, repo_key, root_path, label, created_at, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ks-repo",
          "spec",
          "project",
          "h-1",
          "p-1",
          "ws-1",
          "repo-1",
          "/tmp/ramulus/specs",
          "Repo Specs",
          100,
          100,
          "{}",
        );
      v31
        .prepare(
          `INSERT INTO spec_changes (id, source_id, slug, mode, status, segment, rel_path, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "spc-repo-1",
          "ks-repo",
          "auth-v2",
          "structured",
          "approved",
          "changes",
          "changes/auth-v2",
          200,
          JSON.stringify({
            id: "spc-repo-1",
            title: "Auth v2",
            linkedAgentIds: ["a-1"],
            coordinationId: "coord-1",
            taskTotal: 4,
            taskDone: 2,
          }),
        );

      // 2. Managed project source + archived change
      v31
        .prepare(
          `INSERT INTO knowledge_sources
            (id, domain, scope, host_id, project_id, workspace_id, repo_key, root_path, label, created_at, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ks-proj",
          "spec",
          "global_bound",
          "h-1",
          "p-1",
          "ws-1",
          null,
          "/tmp/data/specs/proj",
          "Project Specs",
          100,
          100,
          "{}",
        );
      v31
        .prepare(
          `INSERT INTO spec_changes (id, source_id, slug, mode, status, segment, rel_path, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "spc-proj-arch",
          "ks-proj",
          "old-plan",
          "quick",
          "archived",
          "archive",
          "archive/old-plan",
          150,
          JSON.stringify({ id: "spc-proj-arch", title: "Old Plan", archivedAt: 150, taskTotal: 3, taskDone: 3 }),
        );

      // 3. Global source + abandoned change (maps to archived)
      v31
        .prepare(
          `INSERT INTO knowledge_sources
            (id, domain, scope, host_id, project_id, workspace_id, repo_key, root_path, label, created_at, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ks-global",
          "spec",
          "global_shared",
          "h-1",
          null,
          null,
          null,
          "/tmp/data/specs/global",
          "Global Specs",
          100,
          100,
          "{}",
        );
      v31
        .prepare(
          `INSERT INTO spec_changes (id, source_id, slug, mode, status, segment, rel_path, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "spc-global-1",
          "ks-global",
          "principles",
          "structured",
          "abandoned",
          "changes",
          "changes/principles",
          180,
          JSON.stringify({ id: "spc-global-1", title: "Principles" }),
        );

      // Legacy agent scopeFences (explicit changeId + allowedSourceIds fallback)
      v31
        .prepare(
          `INSERT INTO agents (id, workspace_id, executor, state, archived, pinned, title, created_at, updated_at, last_seq, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "a-spec-change",
          "ws-1",
          "codex",
          "idle",
          0,
          0,
          "Planner",
          100,
          100,
          0,
          JSON.stringify({
            id: "a-spec-change",
            workspaceId: "ws-1",
            scopeFence: {
              kind: "spec",
              allowedSourceIds: ["ks-repo"],
              allowedRelativePrefixes: ["changes/auth-v2/"],
              allowCodeWrite: false,
              changeId: "spc-repo-1",
            },
          }),
        );
      v31
        .prepare(
          `INSERT INTO agents (id, workspace_id, executor, state, archived, pinned, title, created_at, updated_at, last_seq, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "a-spec-source",
          "ws-1",
          "codex",
          "idle",
          0,
          0,
          "Source Planner",
          100,
          100,
          0,
          JSON.stringify({
            id: "a-spec-source",
            workspaceId: "ws-1",
            scopeFence: {
              kind: "spec",
              allowedSourceIds: ["ks-repo"],
              allowedRelativePrefixes: [],
              allowCodeWrite: true,
            },
          }),
        );

      // Legacy library_adoptions activeSpecChangeCount
      v31.prepare("INSERT INTO library_adoptions (agent_id, data) VALUES (?, ?)").run(
        "a-spec-change",
        JSON.stringify({
          guidanceScenario: "spec",
          envContext: { workspaceName: "ramulus", activeSpecChangeCount: 2 },
          skills: [],
        }),
      );

      // Events including retired spec/knowledge events
      v31.prepare("INSERT INTO events (seq, data) VALUES (?, ?)").run(1, JSON.stringify({ type: "project.upserted" }));
      v31
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(2, JSON.stringify({ type: "knowledge.source.upserted", source: { id: "ks-repo" } }));
      v31
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(3, JSON.stringify({ type: "spec.change.upserted", change: { id: "spc-repo-1" } }));
      v31
        .prepare("INSERT INTO events (seq, data) VALUES (?, ?)")
        .run(4, JSON.stringify({ type: "doc.index.updated", sourceId: "ks-repo" }));
      v31.pragma("foreign_keys = ON");
    } finally {
      v31.close();
    }

    const db = openDb(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(db.pragma("foreign_key_check")).toEqual([]);

      // 1. All 9 legacy tables dropped.
      const legacyTables = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
            'knowledge_sources', 'spec_changes', 'spec_comments', 'spec_task_links',
            'doc_entries', 'doc_links', 'doc_code_anchors', 'doc_fts', 'doc_fts_map'
          )`,
        )
        .all();
      expect(legacyTables).toEqual([]);

      // 2. Consolidated `specs` rows preserve paths, scope, storageKind, 2-state status, and metadata.
      const specs = (
        db.prepare("SELECT id, data FROM specs ORDER BY id").all() as Array<{ id: string; data: string }>
      ).map((r) => JSON.parse(r.data) as Record<string, unknown>);
      expect(specs).toEqual([
        expect.objectContaining({
          id: "spc-global-1",
          scope: "global",
          projectId: null,
          workspaceId: null,
          storageKind: "managed",
          rootPath: join("/tmp/data/specs/global", "changes/principles"),
          slug: "principles",
          title: "Principles",
          status: "archived",
          lastVerify: null,
        }),
        expect.objectContaining({
          id: "spc-proj-arch",
          scope: "project",
          projectId: "p-1",
          workspaceId: "ws-1",
          storageKind: "managed",
          rootPath: join("/tmp/data/specs/proj", "archive/old-plan"),
          slug: "old-plan",
          title: "Old Plan",
          status: "archived",
          taskTotal: 3,
          taskDone: 3,
        }),
        expect.objectContaining({
          id: "spc-repo-1",
          scope: "project",
          projectId: "p-1",
          workspaceId: "ws-1",
          repoKey: "repo-1",
          storageKind: "in_repo",
          rootPath: join("/tmp/ramulus/specs", "changes/auth-v2"),
          slug: "auth-v2",
          title: "Auth v2",
          status: "active",
          linkedAgentIds: ["a-1"],
          coordinationId: "coord-1",
          taskTotal: 4,
          taskDone: 2,
        }),
      ]);

      // 3. Agent scopeFences simplified cleanly.
      const readAgent = (id: string) =>
        JSON.parse((db.prepare("SELECT data FROM agents WHERE id = ?").get(id) as { data: string }).data) as Record<
          string,
          unknown
        >;
      expect(readAgent("a-spec-change").scopeFence).toEqual({
        kind: "spec",
        specId: "spc-repo-1",
        allowCodeWrite: false,
      });
      expect(readAgent("a-spec-source").scopeFence).toEqual({
        kind: "spec",
        specId: "spc-repo-1",
        allowCodeWrite: true,
      });

      // 4. library_adoptions activeSpecChangeCount renamed to activeSpecCount.
      const adopt = JSON.parse(
        (db.prepare("SELECT data FROM library_adoptions WHERE agent_id = ?").get("a-spec-change") as { data: string })
          .data,
      ) as { envContext: Record<string, unknown> };
      expect(adopt.envContext.activeSpecCount).toBe(2);
      expect(adopt.envContext.activeSpecChangeCount).toBeUndefined();

      // 5. Retired events scrubbed in-place to host.cursor while preserving seq.
      const evRows = db.prepare("SELECT seq, data FROM events ORDER BY seq").all() as Array<{
        seq: number;
        data: string;
      }>;
      expect(evRows.map((e) => [e.seq, JSON.parse(e.data).type])).toEqual([
        [1, "project.upserted"],
        [2, "host.cursor"],
        [3, "host.cursor"],
        [4, "host.cursor"],
      ]);
    } finally {
      db.close();
    }
  });
});
