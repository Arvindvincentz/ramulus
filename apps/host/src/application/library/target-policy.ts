import { type LibraryEntry, resolveLibraryTarget } from "@ramulus/core";

/** A reset can remove an explicit workspace denial even when the caller sets enabled=false. */
export function restoresGlobalTarget(entry: LibraryEntry, workspaceId: string | null, executor: string): boolean {
  return (
    workspaceId !== null &&
    entry.targets.some((t) => t.workspaceId === workspaceId && t.executor === executor) &&
    resolveLibraryTarget({ targets: entry.targets }, null, executor).enabled
  );
}
