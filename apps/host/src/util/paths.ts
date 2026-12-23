import { homedir } from "node:os";
import path, { join, resolve, sep } from "node:path";

/** Expands a leading `~`, `~/`, or `~\` path segment against the user's home directory, then resolves it. */
export function expandHomePath(raw: string, home = homedir()): string {
  const trimmed = raw.trim();
  if (!home) return resolve(trimmed);
  if (trimmed === "~") return resolve(home);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\") || trimmed.startsWith(`~${sep}`)) {
    return resolve(join(home, trimmed.slice(2)));
  }
  return resolve(trimmed);
}

/** Return a workspace-relative path, "" for the root itself, or null outside it. */
export function relativePathInside(root: string, target: string, paths = path): string | null {
  const rel = paths.relative(root, target);
  // On Windows relative() returns an absolute path for a different drive or UNC server.
  if (paths.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${paths.sep}`) || rel.includes("\0")) return null;
  return rel.replaceAll("\\", "/");
}

/** Escape a literal path embedded in a batch file with delayed expansion disabled. */
export function batchPath(value: string): string {
  return value.replaceAll("%", "%%");
}

export function isWindowsDeviceName(name: string): boolean {
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name);
}
