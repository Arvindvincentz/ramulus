import type {
  ExecutorId,
  LibrarySyncKind,
  NativeInventoryItem,
  NativeInventorySource,
  ProjectOwnItem,
} from "@ramulus/core";

export function canonicalAssetSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || raw.trim().toLowerCase()
  );
}

export function formatCompactCount(n: number | null | undefined): string | null {
  if (n == null || !Number.isFinite(n) || n < 0) return null;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(Math.round(n));
}

function normalizeEndpointSignature(summary: string): string | null {
  const s = summary.trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const url = new URL(s);
      url.pathname = url.pathname.replace(/\/+$/, "");
      return `url:${url.href}`;
    } catch {
      return null;
    }
  }
  if (/^(npx|uvx|bunx|node|python3?|docker)\s+/.test(s)) {
    return `cmd:${s.replace(/\s+/g, " ")}`;
  }
  return null;
}

function sourceSortOrder(src: NativeInventorySource): number {
  if (src === "shared-agents") return 0;
  const order = ["claude", "codex", "opencode", "gemini", "agy", "pi", "grok", "copilot"];
  const idx = order.indexOf(src);
  return idx >= 0 ? idx + 1 : 100;
}

export interface AggregatedNativeItem {
  key: string;
  kind: LibrarySyncKind;
  name: string;
  summary: string;
  primary: NativeInventoryItem;
  occurrences: NativeInventoryItem[];
  sources: NativeInventorySource[];
  targetExecutors: ExecutorId[];
  aliases: string[];
  anyManaged: boolean;
  libraryEntryId: string | null;
  canHandOver: boolean;
  isLegacy: boolean;
  isBuiltin: boolean;
  hookUnmapped: boolean;
}

/**
 * Aggregates duplicate native inventory items across multiple agents (e.g. the same skill in
 * `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, or the same MCP server across
 * Claude/Codex/Gemini) into one clean canonical row with combined agent provenance.
 */
export function aggregateNativeInventory(items: readonly NativeInventoryItem[]): AggregatedNativeItem[] {
  const groups: Array<{
    key: string;
    kind: LibrarySyncKind;
    members: NativeInventoryItem[];
  }> = [];
  const byKey = new Map<string, (typeof groups)[number]>();

  for (const item of items) {
    let key: string;
    if (item.kind === "skill" && item.meta?.skillVariant) {
      // Older Hosts and incomplete reads lack a content fingerprint. Keep those copies separate.
      const fingerprint = item.meta.fingerprint;
      key = fingerprint
        ? JSON.stringify(["skill-variant", canonicalAssetSlug(item.name), fingerprint])
        : JSON.stringify(["skill-variant", item.executor, item.name, item.path]);
    } else if (item.kind === "mcp") {
      const endpointSig = normalizeEndpointSignature(item.summary);
      key = endpointSig ? `mcp-endpoint:${endpointSig}` : `mcp-name:${canonicalAssetSlug(item.name)}`;
    } else if (item.kind === "hook") {
      const ev = item.meta?.event ?? item.meta?.nativeEvent ?? "";
      const cmd = item.summary.trim().toLowerCase();
      key = `hook:${ev}:${cmd || canonicalAssetSlug(item.name)}`;
    } else if (item.kind === "instruction" || item.kind === "profile") {
      const fingerprint = item.meta?.fingerprint;
      key = fingerprint
        ? `${item.kind}:fingerprint:${fingerprint}`
        : `${item.kind}:${item.executor}:${canonicalAssetSlug(item.name)}`;
    } else {
      key = `${item.kind}:${canonicalAssetSlug(item.name)}`;
    }

    let group = byKey.get(key);
    if (!group) {
      group = { key, kind: item.kind, members: [] };
      groups.push(group);
      byKey.set(key, group);
    }
    if (!group.members.some((m) => m.executor === item.executor && m.path === item.path && m.name === item.name)) {
      group.members.push(item);
    }
  }

  return groups
    .flatMap((group): AggregatedNativeItem[] => {
      const sorted = [...group.members].sort((a, b) => {
        const score = (x: NativeInventoryItem) =>
          (x.homeOriginEligible ? 0 : 10) + (x.executor === "shared-agents" ? 0 : 2) + (x.managedByRamulus ? 5 : 0);
        const diff = score(a) - score(b);
        if (diff !== 0) return diff;
        return sourceSortOrder(a.executor) - sourceSortOrder(b.executor) || a.executor.localeCompare(b.executor);
      });

      const primary = sorted[0];
      if (!primary) return [];
      const sources: NativeInventorySource[] = [];
      for (const m of sorted) {
        if (!sources.includes(m.executor)) sources.push(m.executor);
      }
      sources.sort((a, b) => sourceSortOrder(a) - sourceSortOrder(b) || a.localeCompare(b));

      const targetExecutors = sources.filter((s): s is ExecutorId => s !== "shared-agents");
      const aliases = [...new Set(sorted.map((m) => m.name).filter((n) => n !== primary.name))];
      const bestSummary =
        sorted.find((m) => m.summary && m.summary !== m.name && !m.summary.startsWith("~"))?.summary ??
        primary.summary ??
        primary.path;

      const isLegacy = sorted.every((m) => m.meta?.legacyRamulusSkill === "true");
      const isBuiltin = sorted.some((m) => m.meta?.builtinSkill === "true");
      const anyManaged = sorted.some((m) => m.managedByRamulus);
      const libraryEntryId = sorted.find((m) => m.libraryEntryId)?.libraryEntryId ?? null;
      const canHandOver =
        group.kind === "skill" &&
        !primary.meta?.skillVariant &&
        !isLegacy &&
        sorted.some((m) => Boolean(m.homeOriginEligible) && !m.managedByRamulus);
      const hookUnmapped = group.kind === "hook" && !sorted.some((m) => Boolean(m.meta?.event));

      return [
        {
          key: group.key,
          kind: group.kind,
          name: primary.name,
          summary: bestSummary,
          primary,
          occurrences: sorted,
          sources,
          targetExecutors,
          aliases,
          anyManaged,
          libraryEntryId,
          canHandOver,
          isLegacy,
          isBuiltin,
          hookUnmapped,
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface AggregatedProjectOwnItem {
  key: string;
  kind: LibrarySyncKind;
  name: string;
  summary: string;
  sources: NativeInventorySource[];
  paths: string[];
}

export function aggregateProjectOwnItems(items: readonly ProjectOwnItem[]): AggregatedProjectOwnItem[] {
  const map = new Map<string, AggregatedProjectOwnItem>();
  for (const item of items) {
    const key = `${item.kind}:${canonicalAssetSlug(item.name)}`;
    const existing = map.get(key);
    if (existing) {
      if (!existing.sources.includes(item.executor)) existing.sources.push(item.executor);
      if (!existing.paths.includes(item.path)) existing.paths.push(item.path);
    } else {
      map.set(key, {
        key,
        kind: item.kind,
        name: item.name,
        summary: item.summary,
        sources: [item.executor],
        paths: [item.path],
      });
    }
  }
  return [...map.values()]
    .map((entry) => ({
      ...entry,
      sources: [...entry.sources].sort((a, b) => sourceSortOrder(a) - sourceSortOrder(b) || a.localeCompare(b)),
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}
