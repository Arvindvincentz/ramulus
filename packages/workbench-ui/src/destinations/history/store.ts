// Presentation-only Zustand store and pure formatting/highlighting helpers for the History destination.
import {
  computeHighlightRanges,
  type HighlightRange,
  type HistoryFacets,
  type HistoryHasFlag,
  type HistoryHostState,
  type HistoryLifecycleFilter,
  type HistoryMatchField,
  type HistorySessionSummary,
  type HistorySortBy,
  type HistoryTimeBucket,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { create } from "zustand";
import type { T } from "../../i18n.tsx";
import { saveClientFile } from "../../platform-io.ts";
import type { HistoryFocusRequest } from "../../workbench/model/conversation-jump.ts";

export type HistorySeg = "time" | "project" | "workspace" | "agent";

const RECENT_SEARCHES_KEY = "ramulus.history.recentSearches.v1";
const MAX_RECENT_SEARCHES = 6;

function loadRecentSearches(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

function saveRecentSearches(list: readonly string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(list.slice(0, MAX_RECENT_SEARCHES)));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

export function sameHistoryNativeSession(a: HistorySessionSummary | null, b: HistorySessionSummary) {
  return Boolean(
    a?.nativeRef &&
      b.nativeRef &&
      a.hostId === b.hostId &&
      a.nativeRef.nativeId === b.nativeRef.nativeId &&
      a.nativeRef.executor.toLowerCase() === b.nativeRef.executor.toLowerCase(),
  );
}

export interface HistoryPreviewJump {
  turnIndex?: number | null;
  itemId?: string | null;
  query?: string | null;
}

export interface HistoryUiState {
  /** Live search input text. */
  query: string;
  /** Committed query string sent to `history.search` (debounced 180ms or Enter). */
  submittedQuery: string;
  seg: HistorySeg;
  bucket: HistoryTimeBucket;
  projectId: string | null;
  workspaceId: string | null;
  executor: string | null;
  hostId: string;
  lifecycle: HistoryLifecycleFilter;
  flags: HistoryHasFlag[];
  sort: HistorySortBy;
  sortExplicit: boolean;
  includeAux: boolean;

  /** Currently selected session for Master–Detail read-only preview. */
  selectedKey: string | null;
  selectedSession: HistorySessionSummary | null;
  previewJumpTurn: number | null;
  previewJumpItemId: string | null;
  previewQuery: string | null;
  previewExpanded: boolean;

  /** Batch selection mode (applies to Ramulus sessions via `agent.archiveBatch`). */
  selectMode: boolean;
  selectedKeys: string[];

  /** Persisted recent search queries (up to 6). */
  recentSearches: string[];

  /** Shared live facets & hostStates populated by HistoryPage and read by HistorySidebar. */
  facets: HistoryFacets | null;
  hostStates: HistoryHostState[];
  /** Bounded cache of recently observed HistorySessionSummary entries (for entity chips & synthetic jump hydration). */
  knownSessions: Record<string, HistorySessionSummary>;
  reindexing: boolean;
  refreshNonce: number;
  focusInputSeq: number;

  setQuery: (q: string) => void;
  commitQuery: (q: string, recordRecent?: boolean) => void;
  setSeg: (seg: HistorySeg) => void;
  setBucket: (bucket: HistoryTimeBucket) => void;
  setProjectId: (projectId: string | null) => void;
  setWorkspaceId: (workspaceId: string | null) => void;
  setExecutor: (executor: string | null) => void;
  setHostId: (hostId: string) => void;
  setLifecycle: (lifecycle: HistoryLifecycleFilter) => void;
  toggleFlag: (flag: HistoryHasFlag) => void;
  setFlags: (flags: HistoryHasFlag[]) => void;
  setSort: (sort: HistorySortBy) => void;
  setIncludeAux: (includeAux: boolean) => void;
  clearFilters: () => void;

  selectPreview: (session: HistorySessionSummary | null, jump?: HistoryPreviewJump) => void;
  selectPreviewByKey: (key: string | null) => void;
  syncSelectedSession: (session: HistorySessionSummary) => void;
  cacheSessions: (sessions: readonly HistorySessionSummary[]) => void;
  setPreviewExpanded: (expanded: boolean) => void;

  setSelectMode: (on: boolean) => void;
  toggleSelectedKey: (key: string) => void;
  clearSelection: () => void;

  addRecentSearch: (q: string) => void;
  removeRecentSearch: (q: string) => void;
  clearRecentSearches: () => void;

  setFacetsAndHostStates: (facets: HistoryFacets | null, hostStates: HistoryHostState[]) => void;
  setReindexing: (reindexing: boolean) => void;
  bumpRefresh: () => void;
  requestInputFocus: () => void;
  applyFocusRequest: (req: HistoryFocusRequest) => void;
  resetForTest: () => void;
}

export function hasHistoryFilters(s: HistoryUiState) {
  return (
    s.submittedQuery.trim().length > 0 ||
    s.bucket !== "all" ||
    s.projectId !== null ||
    s.workspaceId !== null ||
    s.executor !== null ||
    s.hostId !== "all" ||
    s.lifecycle !== "all" ||
    s.flags.length > 0
  );
}

const DEFAULT_DATA = {
  query: "",
  submittedQuery: "",
  seg: "time" as HistorySeg,
  bucket: "all" as HistoryTimeBucket,
  projectId: null as string | null,
  workspaceId: null as string | null,
  executor: null as string | null,
  hostId: "all",
  lifecycle: "all" as HistoryLifecycleFilter,
  flags: [] as HistoryHasFlag[],
  sort: "updated" as HistorySortBy,
  sortExplicit: false,
  includeAux: false,
  selectedKey: null as string | null,
  selectedSession: null as HistorySessionSummary | null,
  previewJumpTurn: null as number | null,
  previewJumpItemId: null as string | null,
  previewQuery: null as string | null,
  previewExpanded: false,
  selectMode: false,
  selectedKeys: [] as string[],
  facets: null as HistoryFacets | null,
  hostStates: [] as HistoryHostState[],
  knownSessions: {} as Record<string, HistorySessionSummary>,
  reindexing: false,
  refreshNonce: 0,
  focusInputSeq: 0,
};

export const useHistoryUi = create<HistoryUiState>((set) => ({
  ...DEFAULT_DATA,
  recentSearches: loadRecentSearches(),

  setQuery: (query) => set({ query }),

  commitQuery: (raw, recordRecent = false) =>
    set((s) => {
      const next = raw.trim();
      const prevHas = s.submittedQuery.trim().length > 0;
      const nextHas = next.length > 0;
      let sort = s.sort;
      let sortExplicit = s.sortExplicit;
      if (nextHas && !prevHas && !sortExplicit) {
        sort = "relevance";
      } else if (!nextHas && prevHas) {
        if (!sortExplicit || sort === "relevance") {
          sort = "updated";
          sortExplicit = false;
        }
      }
      let recentSearches = s.recentSearches;
      if (recordRecent && next.length > 0) {
        recentSearches = [next, ...s.recentSearches.filter((x) => x !== next)].slice(0, MAX_RECENT_SEARCHES);
        saveRecentSearches(recentSearches);
      }
      return {
        submittedQuery: next,
        sort,
        sortExplicit,
        recentSearches,
      };
    }),

  setSeg: (seg) => set({ seg }),
  setBucket: (bucket) => set({ bucket }),
  setProjectId: (projectId) => set({ projectId, ...(projectId ? { workspaceId: null } : {}) }),
  setWorkspaceId: (workspaceId) => set({ workspaceId, ...(workspaceId ? { projectId: null } : {}) }),
  setExecutor: (executor) => set({ executor }),
  setHostId: (hostId) => set({ hostId }),
  setLifecycle: (lifecycle) => set({ lifecycle }),
  toggleFlag: (flag) =>
    set((s) => ({
      flags: s.flags.includes(flag) ? s.flags.filter((f) => f !== flag) : [...s.flags, flag],
    })),
  setFlags: (flags) => set({ flags }),
  setSort: (sort) => set({ sort, sortExplicit: true }),
  setIncludeAux: (includeAux) => set({ includeAux }),

  clearFilters: () =>
    set((s) => ({
      query: "",
      submittedQuery: "",
      bucket: "all",
      projectId: null,
      workspaceId: null,
      executor: null,
      hostId: "all",
      lifecycle: "all",
      flags: [],
      sort: "updated",
      sortExplicit: false,
      selectedKeys: s.selectMode ? [] : s.selectedKeys,
    })),

  selectPreview: (session, jump) =>
    set({
      selectedKey: session?.key ?? null,
      selectedSession: session,
      previewJumpTurn: jump?.turnIndex ?? null,
      previewJumpItemId: jump?.itemId ?? null,
      previewQuery: jump?.query ?? null,
      ...(!session ? { previewExpanded: false } : {}),
    }),

  selectPreviewByKey: (key) =>
    set((s) => ({
      selectedKey: key,
      selectedSession: key && s.selectedSession?.key === key ? s.selectedSession : null,
      previewJumpTurn: null,
      previewJumpItemId: null,
      ...(!key ? { previewExpanded: false, previewQuery: null } : {}),
    })),

  syncSelectedSession: (session) =>
    set((s) => {
      const matchesKey = s.selectedKey === session.key;
      const matchesNative = sameHistoryNativeSession(s.selectedSession, session);
      if (!matchesKey && !matchesNative) return s;
      return { selectedKey: session.key, selectedSession: session };
    }),

  cacheSessions: (sessions) =>
    set((s) => {
      if (sessions.length === 0) return s;
      let changed = false;
      const next: Record<string, HistorySessionSummary> = { ...s.knownSessions };
      for (const sess of sessions) {
        const prev = next[sess.key];
        if (
          !prev ||
          prev.updatedAt !== sess.updatedAt ||
          prev.title !== sess.title ||
          prev.turnCount !== sess.turnCount ||
          prev.workspaceId !== sess.workspaceId ||
          prev.hostId !== sess.hostId ||
          prev.nativeRef?.executor !== sess.nativeRef?.executor ||
          prev.nativeRef?.nativeId !== sess.nativeRef?.nativeId
        ) {
          next[sess.key] = sess;
          changed = true;
        }
      }
      if (!changed) return s;
      const keys = Object.keys(next);
      if (keys.length > 400) {
        const drop = keys.length - 400;
        for (let i = 0; i < drop; i++) {
          const k = keys[i];
          if (k) delete next[k];
        }
      }
      return { knownSessions: next };
    }),

  setPreviewExpanded: (previewExpanded) => set({ previewExpanded }),

  setSelectMode: (selectMode) =>
    set((s) => ({
      selectMode,
      selectedKeys: selectMode ? s.selectedKeys : [],
    })),

  toggleSelectedKey: (key) =>
    set((s) => ({
      selectedKeys: s.selectedKeys.includes(key) ? s.selectedKeys.filter((k) => k !== key) : [...s.selectedKeys, key],
    })),

  clearSelection: () => set({ selectedKeys: [] }),

  addRecentSearch: (raw) =>
    set((s) => {
      const q = raw.trim();
      if (!q) return s;
      const next = [q, ...s.recentSearches.filter((x) => x !== q)].slice(0, MAX_RECENT_SEARCHES);
      saveRecentSearches(next);
      return { recentSearches: next };
    }),

  removeRecentSearch: (q) =>
    set((s) => {
      const next = s.recentSearches.filter((x) => x !== q);
      saveRecentSearches(next);
      return { recentSearches: next };
    }),

  clearRecentSearches: () => {
    saveRecentSearches([]);
    set({ recentSearches: [] });
  },

  setFacetsAndHostStates: (facets, hostStates) => set({ facets, hostStates }),
  setReindexing: (reindexing) => set({ reindexing }),
  bumpRefresh: () => set((s) => ({ refreshNonce: s.refreshNonce + 1 })),
  requestInputFocus: () => set((s) => ({ focusInputSeq: s.focusInputSeq + 1 })),

  applyFocusRequest: (req) =>
    set((s) => {
      const patch: Partial<HistoryUiState> = {};
      if (req.query !== undefined && req.query !== null) {
        const trimmed = req.query.trim();
        patch.query = req.query;
        patch.submittedQuery = trimmed;
        if (trimmed && !s.sortExplicit) patch.sort = "relevance";
        if (trimmed) {
          const nextRecent = [trimmed, ...s.recentSearches.filter((x) => x !== trimmed)].slice(0, MAX_RECENT_SEARCHES);
          saveRecentSearches(nextRecent);
          patch.recentSearches = nextRecent;
        }
      }
      if (req.workspaceId !== undefined) {
        patch.workspaceId = req.workspaceId;
        if (req.workspaceId) patch.projectId = null;
      }
      if (req.projectId !== undefined) {
        patch.projectId = req.projectId;
        if (req.projectId) patch.workspaceId = null;
      }
      if (req.seg !== undefined && req.seg !== null) {
        patch.seg = req.seg;
      }
      if (req.lifecycle !== undefined && req.lifecycle !== null) {
        patch.lifecycle = req.lifecycle;
      }
      if (req.selectKey !== undefined && req.selectKey !== null) {
        patch.selectedKey = req.selectKey;
        patch.selectedSession = s.selectedSession?.key === req.selectKey ? s.selectedSession : null;
        patch.previewJumpTurn = null;
        patch.previewJumpItemId = null;
      }
      if (req.focusInput) {
        patch.focusInputSeq = s.focusInputSeq + 1;
      }
      return patch;
    }),

  resetForTest: () => set({ ...DEFAULT_DATA, recentSearches: [] }),
}));

// ── Safe text highlighting & formatting helpers ──────────────────────────────

export interface HighlightSegment {
  text: string;
  mark: boolean;
}

/**
 * Splits `text` into plain / highlighted segments using precomputed UTF-16 `[start, end)` ranges
 * or by running `@ramulus/core`'s `computeHighlightRanges`. Never produces HTML strings.
 */
export function splitHighlightSegments(
  text: string,
  ranges?: readonly HighlightRange[] | null,
  needles?: readonly string[] | null,
): HighlightSegment[] {
  if (!text) return [];
  const resolved =
    ranges && ranges.length > 0 ? ranges : needles && needles.length > 0 ? computeHighlightRanges(text, needles) : [];
  if (resolved.length === 0) return [{ text, mark: false }];

  const out: HighlightSegment[] = [];
  let cursor = 0;
  for (const [rawStart, rawEnd] of resolved) {
    const start = Math.max(cursor, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (start > cursor) out.push({ text: text.slice(cursor, start), mark: false });
    if (end > start) out.push({ text: text.slice(start, end), mark: true });
    cursor = end;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), mark: false });
  return out;
}

export function formatRelativeTime(ts: number, t: T): string {
  const diff = Math.max(0, Date.now() - ts);
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < min) return t("time.relativeJustNow");
  if (diff < hour) return t("time.minsAgo", { n: Math.floor(diff / min) });
  if (diff < day) return t("time.hoursAgo", { n: Math.floor(diff / hour) });
  if (diff < 2 * day) return t("time.yesterday");
  return t("time.daysAgo", { n: Math.floor(diff / day) });
}

export function formatExactTimestamp(ts: number, locale?: string): string {
  try {
    return new Date(ts).toLocaleString(locale);
  } catch {
    return String(ts);
  }
}

export function formatTokensCompact(
  input: number | null | undefined,
  output: number | null | undefined,
): string | null {
  const total = (input ?? 0) + (output ?? 0);
  if (total <= 0) return null;
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(total >= 10_000 ? 0 : 1)}k tok`;
  return `${total} tok`;
}

export function formatCostUsd(costUsd: number | null | undefined): string | null {
  if (costUsd == null || !Number.isFinite(costUsd) || costUsd <= 0) return null;
  if (costUsd < 0.01) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function fileBasename(filePath: string): string {
  const clean = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = clean.split("/");
  return parts.at(-1) || clean;
}

export const HISTORY_BUCKET_LABELS: Record<HistoryTimeBucket, MessageKey> = {
  all: "history.allTime",
  day: "history.day",
  yesterday: "history.yesterday",
  week: "history.week",
  month: "history.month",
  older: "history.older",
};

export const HISTORY_FIELD_LABELS: Record<HistoryMatchField, MessageKey> = {
  title: "history.field.title",
  user: "history.field.user",
  assistant: "history.field.assistant",
  tool: "history.field.tool",
  diff: "history.field.diff",
  file: "history.field.file",
  error: "history.field.error",
  report: "history.field.report",
  reasoning: "history.field.reasoning",
  note: "history.field.note",
  branch: "history.field.branch",
  objective: "history.field.objective",
};

export const HISTORY_FLAG_LABELS: Record<HistoryHasFlag, MessageKey> = {
  diff: "history.flag.diff",
  tool: "history.flag.tool",
  error: "history.flag.error",
  plan: "history.flag.plan",
  attachment: "history.flag.attachment",
  fork: "history.flag.fork",
  report: "history.flag.report",
  schedule: "history.flag.schedule",
};

export const HISTORY_SORT_LABELS: Record<HistorySortBy, MessageKey> = {
  relevance: "history.sort.relevance",
  updated: "history.sort.updated",
  created: "history.sort.created",
  turns: "history.sort.turns",
  cost: "history.sort.cost",
};

export function triggerTextDownload(content: string, filename: string, mime: string): void {
  void saveClientFile({ filename, text: content, mimeType: mime });
}
