import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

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
