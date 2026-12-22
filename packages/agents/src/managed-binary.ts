import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { access, lstat, open, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AgentVersion, ManagedNpmExecutor } from "@ramulus/core";
import { obj } from "./internal/json.ts";

const CURRENT = "current.json";

function agentDirectory(root: string, id: string): string {
  if (!root || !ManagedNpmExecutor.safeParse(id).success) throw new Error("Invalid managed agent directory or ID");
  return resolve(root, id);
}

// Treat only absence as an absent selection. Permission failures and type mismatches need attention.
async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function executableInStage(directory: string, entry: string): Promise<string> {
  const [stageName, ...parts] = entry.split("/");
  if (
    !stageName ||
    !/^version-[a-z0-9]+$/i.test(stageName) ||
    !parts.length ||
    parts.some((part) => !part || part === "." || part === ".." || /[\\:]/.test(part) || part.includes("\0"))
  ) {
    throw new Error("Invalid managed agent entry path");
  }

  const stage = join(await realpath(directory), stageName);
  if (!(await lstat(stage)).isDirectory()) throw new Error("Invalid managed agent release directory");
  const binary = await realpath(join(stage, ...parts));
  const withinStage = relative(stage, binary);
  if (!withinStage || withinStage === ".." || withinStage.startsWith(`..${sep}`) || isAbsolute(withinStage)) {
    throw new Error("Managed agent binary escapes its release directory");
  }
  if (!(await stat(binary)).isFile()) throw new Error("Managed agent binary must be a regular file");
  await access(binary, process.platform === "win32" ? constants.R_OK : constants.X_OK);
  return binary;
}

export async function readManagedBinary(root: string, id: string): Promise<{ path: string; version: string } | null> {
  const directory = agentDirectory(root, id);
  const owner = await lstatIfPresent(directory);
  if (!owner) return null;
  if (!owner.isDirectory()) throw new Error("Invalid managed agent directory");

  const pointer = join(directory, CURRENT);
  const info = await lstatIfPresent(pointer);
  if (!info) return null;
  if (!info.isFile()) throw new Error("Invalid managed agent selection file");

  const selection = obj(JSON.parse(await readFile(pointer, "utf8")));
  const version = AgentVersion.safeParse(selection.version);
  if (typeof selection.entry !== "string" || !version.success) throw new Error("Invalid managed agent selection");
  return { path: await executableInStage(directory, selection.entry), version: version.data };
}

/** Select an already verified release. The Host owns staging and retains previous releases. */
export async function publishManagedBinary(root: string, id: string, version: string, binary: string): Promise<void> {
  const directory = agentDirectory(root, id);
  if (!AgentVersion.safeParse(version).success) throw new Error("Invalid managed agent version");
  if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid managed agent directory");

  const realDirectory = await realpath(directory);
  const resolvedBinary = resolve(binary);
  const fromReal = relative(realDirectory, resolvedBinary);
  const entry = (fromReal.startsWith("..") ? relative(directory, resolvedBinary) : fromReal).split(sep).join("/");
  const validated = await executableInStage(directory, entry);
  if (validated !== (await realpath(binary))) throw new Error("Managed agent binary does not match its entry path");

  const temp = join(directory, `.selection-${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify({ version, entry }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, join(directory, CURRENT));
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export interface ManagedReleaseRecord {
  version: string;
  stageName: string;
  entry: string;
  path: string;
  isCurrent: boolean;
  mtimeMs: number;
}

const RELEASE_META = "release.json";

/** Write lightweight metadata inside a stage directory so rollback can locate its entry cleanly. */
export async function recordManagedStageMeta(stageDir: string, version: string, entry: string): Promise<void> {
  const path = join(stageDir, RELEASE_META);
  const temp = join(stageDir, `.meta-${randomUUID()}.tmp`);
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify({ version, entry }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** List all retained valid release stages for a managed executor, newest first. */
export async function listManagedVersions(root: string, id: string): Promise<ManagedReleaseRecord[]> {
  const directory = agentDirectory(root, id);
  const owner = await lstatIfPresent(directory);
  if (!owner?.isDirectory()) return [];

  let currentEntry: string | null = null;
  try {
    const pointer = await readFile(join(directory, CURRENT), "utf8");
    const parsed = obj(JSON.parse(pointer));
    if (typeof parsed.entry === "string") currentEntry = parsed.entry;
  } catch {
    currentEntry = null;
  }

  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const records: ManagedReleaseRecord[] = [];
  for (const dirent of entries) {
    if (!dirent.isDirectory() || !/^version-[a-z0-9]+$/i.test(dirent.name)) continue;
    const stageDir = join(directory, dirent.name);
    let meta: { version?: unknown; entry?: unknown } = {};
    try {
      meta = obj(JSON.parse(await readFile(join(stageDir, RELEASE_META), "utf8")));
    } catch {
      // Fall back to current.json if this stage is the active one from an older publish.
      if (currentEntry?.startsWith(`${dirent.name}/`)) {
        try {
          meta = obj(JSON.parse(await readFile(join(directory, CURRENT), "utf8")));
        } catch {
          continue;
        }
      } else {
        continue;
      }
    }
    const version = AgentVersion.safeParse(meta.version);
    const entry = typeof meta.entry === "string" ? meta.entry : null;
    if (!version.success || !entry?.startsWith(`${dirent.name}/`)) continue;
    try {
      const binaryPath = await executableInStage(directory, entry);
      const info = await stat(stageDir);
      records.push({
        version: version.data,
        stageName: dirent.name,
        entry,
        path: binaryPath,
        isCurrent: entry === currentEntry,
        mtimeMs: info.mtimeMs,
      });
    } catch {
      // Skip incomplete or corrupted stages.
    }
  }
  records.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return records;
}

/** Switch current.json back to a previous retained release stage. */
export async function rollbackManagedBinary(
  root: string,
  id: string,
  targetVersion?: string,
): Promise<{ path: string; version: string }> {
  const releases = await listManagedVersions(root, id);
  const target = targetVersion
    ? (releases.find((item) => item.version === targetVersion && !item.isCurrent) ??
      releases.find((item) => item.version === targetVersion))
    : releases.find((item) => !item.isCurrent);
  if (!target) {
    throw new Error(
      targetVersion
        ? `No rollback release found for version ${targetVersion}`
        : "No previous managed release available for rollback",
    );
  }
  await publishManagedBinary(root, id, target.version, target.path);
  return { path: target.path, version: target.version };
}

/** Retain the active release plus up to `keep - 1` most recent inactive releases. */
export async function pruneOldManagedVersions(
  root: string,
  id: string,
  keep = 2,
  previousPath?: string | null,
): Promise<string[]> {
  const directory = agentDirectory(root, id);
  const releases = await listManagedVersions(root, id);
  const retained = new Set<string>();
  for (const item of releases) {
    if (item.isCurrent) retained.add(item.stageName);
  }
  // After a rollback the most recently written stage may be the broken one.
  const previous = releases.find((item) => item.path === previousPath);
  if (previous && retained.size < keep) retained.add(previous.stageName);
  for (const item of releases) {
    if (retained.size >= Math.max(1, keep)) break;
    retained.add(item.stageName);
  }
  const removed: string[] = [];
  for (const item of releases) {
    if (retained.has(item.stageName)) continue;
    await rm(join(directory, item.stageName), { recursive: true, force: true }).catch(() => undefined);
    removed.push(item.version);
  }
  return removed;
}

/** Remove all Ramulus-managed releases for an executor (never touches external binaries). */
export async function removeManagedBinary(root: string, id: string): Promise<boolean> {
  const directory = agentDirectory(root, id);
  const owner = await lstatIfPresent(directory);
  if (!owner) return false;
  await rm(directory, { recursive: true, force: true });
  return true;
}
