import {
  type LibraryEntry,
  type LibraryProfile,
  type LibrarySkill,
  type NativeSyncStatus,
  portableMcpServer,
  resolveLibraryTarget,
} from "@ramulus/core";
import type { T } from "../../i18n.tsx";
import { inheritsParentTarget, type LibraryAgent, readsSharedSkill, targetEligibility } from "./target-catalog.ts";

export const batchLimit = 200;
export type ConfirmedCounts = { changed: number; unchanged: number; skipped: number; unknown: number };
export function batchCounts(unchanged = 0, skipped = 0): ConfirmedCounts {
  return { changed: 0, unknown: 0, unchanged, skipped };
}
export function countReceipt(totals: ConfirmedCounts, size: number, raw: string | undefined) {
  const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n > size) {
    totals.unknown += size;
    return;
  }
  totals.changed += n;
  totals.unchanged += size - n;
}

export function describeCounts(t: T, counts: ConfirmedCounts) {
  return [
    counts.changed || counts.unchanged
      ? t("library.agents.result", { count: counts.changed, remaining: counts.unchanged })
      : "",
    counts.skipped ? t("library.bulk.skip", { count: counts.skipped }) : "",
    counts.unknown
      ? [t("host.operation.unknown"), t("library.wysiwyg.selectedCount", { count: counts.unknown })].join(" · ")
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
export type BulkAction = "pause" | "resume" | "offHere" | "onHere" | "group" | "ungroup" | "delete";
export type AssignmentAction = "enable" | "disable" | "inherit";

export function changeSelection(
  selected: ReadonlySet<string>,
  ids: readonly string[],
  op: "add" | "remove" | "invert",
) {
  const next = new Set(selected);
  for (const id of new Set(ids)) {
    if (op === "remove" || (op === "invert" && selected.has(id))) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function selectRange(
  selected: ReadonlySet<string>,
  ordered: readonly string[],
  id: string,
  anchor: string | null,
) {
  const start = anchor ? ordered.indexOf(anchor) : -1;
  const end = ordered.indexOf(id);
  const range = start < 0 || end < 0 ? [id] : ordered.slice(Math.min(start, end), Math.max(start, end) + 1);
  return changeSelection(selected, range, selected.has(id) ? "remove" : "add");
}

export function bulkCandidates(entries: readonly LibraryEntry[], action: BulkAction, group?: string) {
  return entries.filter((e) => {
    switch (action) {
      case "pause":
        return !e.disabled;
      case "resume":
        return !!e.disabled;
      case "offHere":
        return !e.offHere;
      case "onHere":
        return !!e.offHere;
      case "group":
        return e.resource.kind === "skill" && (group === undefined || e.group !== group);
      case "ungroup":
        return e.resource.kind === "skill" && !!e.group;
      case "delete":
        return true;
      default:
        return false;
    }
  });
}

export function entryChunks<T>(rows: readonly T[], size = batchLimit) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError("Invalid batch size");
  const parts: T[][] = [];
  for (let i = 0; i < rows.length; i += size) parts.push(rows.slice(i, i + size));
  return parts;
}

export function assignmentPlan(
  rows: readonly LibraryEntry[],
  agent: LibraryAgent,
  workspaceId: string | null,
  status: NativeSyncStatus | null | undefined,
  sharedDir: boolean,
) {
  const plan = {
    enable: [] as LibraryEntry[],
    disable: [] as LibraryEntry[],
    inherit: [] as LibraryEntry[],
    shared: 0,
    retained: new Set<string>(),
    skipped: [] as LibraryEntry[],
  };
  for (const entry of rows) {
    if (entry.disabled || entry.offHere || entry.resource.kind === "suite") {
      plan.skipped.push(entry);
      continue;
    }
    const res = resolveLibraryTarget(entry, workspaceId, agent.id);
    const indirect =
      readsSharedSkill(entry, agent, sharedDir, workspaceId) || inheritsParentTarget(entry, agent, workspaceId);
    const reason = targetEligibility(agent, entry.resource, workspaceId, status);
    if (
      workspaceId &&
      (res.source === "workspace" || res.source === "workspace-disabled") &&
      (!reason || !resolveLibraryTarget(entry, null, agent.id).enabled)
    )
      plan.inherit.push(entry);
    if (res.enabled) {
      plan.disable.push(entry);
      if (indirect) plan.retained.add(entry.id);
    } else if (indirect) plan.shared++;
    else if (!reason) plan.enable.push(entry);
    else plan.skipped.push(entry);
  }
  return plan;
}

export function groupCoverage(
  entries: LibraryEntry[],
  agents: Iterable<LibraryAgent>,
  workspaceId: string | null,
  status: NativeSyncStatus | null | undefined,
  sharedDir: boolean,
) {
  let full = 0,
    partial = 0,
    adjustable = 0,
    shared = 0;
  for (const agent of agents) {
    const p = assignmentPlan(entries, agent, workspaceId, status, sharedDir);
    const available = p.enable.length + p.disable.length;
    shared += p.shared;
    if (!available) continue;
    adjustable++;
    if (!p.disable.length) continue;
    if (p.enable.length) partial++;
    else full++;
  }
  return { full, partial, adjustable, shared };
}

export function groupedRows(entries: readonly LibraryEntry[], groupSkills: boolean) {
  const groups = new Map<string, LibraryEntry[]>(),
    ungrouped: LibraryEntry[] = [],
    inactive: LibraryEntry[] = [];
  for (const entry of entries) {
    if (entry.disabled || entry.offHere) {
      inactive.push(entry);
      continue;
    }
    if (!groupSkills || !entry.group || entry.resource.kind !== "skill") {
      ungrouped.push(entry);
      continue;
    }
    let bucket = groups.get(entry.group);
    if (!bucket) {
      bucket = [];
      groups.set(entry.group, bucket);
    }
    bucket.push(entry);
  }
  const grouped = Array.from(groups.entries());
  const active = [...grouped.flatMap(([, list]) => list), ...ungrouped];
  return { grouped, ungrouped, inactive, active, ordered: [...active, ...inactive] };
}

export function enablesTarget(entry: LibraryEntry, executor: string, action: AssignmentAction) {
  return action === "enable" || (action === "inherit" && resolveLibraryTarget(entry, null, executor).enabled);
}

export function needsHookApproval(entry: LibraryEntry, executor: string, action: AssignmentAction) {
  return entry.resource.kind === "hook" && enablesTarget(entry, executor, action);
}

function portableSkill(skill: LibrarySkill) {
  const { linkedDir: _local, ...fields } = skill;
  return fields;
}

function portableProfile(profile: LibraryProfile): LibraryProfile | null {
  const bundledMcp = [];
  for (const { name, server } of profile.bundledMcp ?? []) {
    const safe = portableMcpServer(server, name);
    if (!safe) return null;
    bundledMcp.push({ name, server: safe });
  }
  return {
    ...profile,
    ...(profile.bundledMcp ? { bundledMcp } : {}),
    ...(profile.bundledSkills ? { bundledSkills: profile.bundledSkills.map(portableSkill) } : {}),
  };
}

/** Both the full and selected bundle omit local file bindings and credential references. */
export function portableLibraryItem(entry: LibraryEntry) {
  let resource = entry.resource;
  if (resource.kind === "skill") {
    resource = portableSkill(resource);
  } else if (resource.kind === "profile") {
    const profile = portableProfile(resource);
    if (!profile) return null;
    resource = profile;
  } else if (resource.kind === "suite") {
    const profiles = [];
    for (const profile of resource.profiles) {
      const next = portableProfile(profile);
      if (!next) return null;
      profiles.push(next);
    }
    resource = {
      ...resource,
      profiles,
      ...(resource.sharedSkills ? { sharedSkills: resource.sharedSkills.map(portableSkill) } : {}),
    };
  } else if (resource.kind === "instruction") {
    const { linkedFile: _, ...portable } = resource;
    resource = portable;
  } else if (resource.kind === "mcp") {
    const server = portableMcpServer(resource.server, resource.name);
    if (!server) return null;
    resource = { ...resource, server };
  }
  return { resource, ...(entry.group ? { group: entry.group } : {}), ...(entry.note ? { note: entry.note } : {}) };
}
