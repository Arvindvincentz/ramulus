// Automatic pre-write backup manager for Opt-in Host Native Sync (keeps last 30 snapshots).
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { NativeSyncBackupSummary } from "@ramulus/core";

const MAX_BACKUPS = 30;

interface BackupManifest {
  id: string;
  createdAt: number;
  reason: string;
  files: Array<{ originalPath: string; relFile: string; existed: boolean }>;
}

export class NativeSyncBackupStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Creates a point-in-time snapshot of all existing files in `paths` before modifying them. */
  snapshot(paths: readonly string[], reason: string, now = Date.now()): NativeSyncBackupSummary | null {
    const unique = [...new Set(paths)];
    const existing = unique.filter((p) => {
      try {
        return existsSync(p) && statSync(p).isFile();
      } catch {
        return false;
      }
    });
    if (existing.length === 0) return null;

    const id = `${new Date(now).toISOString().replaceAll(/[:.]/g, "-")}_${randomUUID().slice(0, 8)}`;
    const snapDir = join(this.dir, id);
    mkdirSync(join(snapDir, "files"), { recursive: true, mode: 0o700 });

    const manifest: BackupManifest = { id, createdAt: now, reason, files: [] };
    for (const [i, originalPath] of existing.entries()) {
      const relFile = `files/${i}.bak`;
      try {
        const bytes = readFileSync(originalPath);
        writeFileSync(join(snapDir, relFile), bytes, { mode: 0o600 });
        manifest.files.push({ originalPath, relFile, existed: true });
      } catch {
        // skip unreadable file
      }
    }
    if (manifest.files.length === 0) {
      rmSync(snapDir, { recursive: true, force: true });
      return null;
    }
    writeFileSync(join(snapDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    this.prune();
    return {
      id: manifest.id,
      createdAt: manifest.createdAt,
      reason: manifest.reason,
      fileCount: manifest.files.length,
      paths: manifest.files.map((f) => f.originalPath),
    };
  }

  list(): NativeSyncBackupSummary[] {
    if (!existsSync(this.dir)) return [];
    const entries = readdirSync(this.dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    const out: NativeSyncBackupSummary[] = [];
    for (const e of entries) {
      const manifestPath = join(this.dir, e.name, "manifest.json");
      if (!existsSync(manifestPath)) continue;
      try {
        const m = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
        out.push({
          id: m.id,
          createdAt: m.createdAt,
          reason: m.reason,
          fileCount: m.files.length,
          paths: m.files.map((f) => f.originalPath),
        });
      } catch {
        // ignore corrupt backup dir
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  restore(backupId: string): { restoredPaths: string[] } {
    if (backupId.includes("/") || backupId.includes("\\") || backupId.includes("..")) {
      throw new Error("Invalid backup ID");
    }
    const snapDir = join(this.dir, backupId);
    const manifestPath = join(snapDir, "manifest.json");
    if (!existsSync(manifestPath)) throw new Error(`Backup not found: ${backupId}`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
    if (manifest.id !== backupId || !manifest.files.length) throw new Error("Invalid backup manifest");
    // Read every source before creating a new snapshot: retention may prune the oldest backup.
    const writes = manifest.files.map(({ originalPath: path, relFile }) => {
      if (!isAbsolute(path) || !/^files\/\d+\.bak$/.test(relFile)) throw new Error("Invalid backup path");
      const src = join(snapDir, relFile);
      if (!lstatSync(src).isFile()) throw new Error("Invalid backup file");
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info && !info.isFile()) throw new Error("Restore requires a regular file");
      return {
        path,
        bytes: readFileSync(src),
        before: info ? readFileSync(path) : null,
        mode: info ? info.mode & 0o777 : 0o600,
      };
    });
    const existing = writes.filter((w) => w.before !== null && !w.bytes.equals(w.before)).map((w) => w.path);
    if (existing.length) {
      const saved = this.snapshot(existing, "before-restore");
      if (!existing.every((path) => saved?.paths.includes(path)))
        throw new Error("Could not back up current files before restoring");
    }
    const restoredPaths: string[] = [];
    for (const { path, bytes, before, mode } of writes) {
      if (!before?.equals(bytes)) {
        mkdirSync(dirname(path), { recursive: true });
        const temp = `${path}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temp, bytes, { flag: "wx", mode });
          if (before === null) linkSync(temp, path);
          else {
            if (!lstatSync(path).isFile() || !readFileSync(path).equals(before))
              throw new Error("File changed while restoring");
            renameSync(temp, path);
          }
        } finally {
          rmSync(temp, { force: true });
        }
      }
      restoredPaths.push(path);
    }
    return { restoredPaths };
  }

  private prune() {
    const all = this.list();
    if (all.length <= MAX_BACKUPS) return;
    for (const old of all.slice(MAX_BACKUPS)) {
      rmSync(join(this.dir, old.id), { recursive: true, force: true });
    }
  }
}
