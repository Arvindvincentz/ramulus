// Unified chunk preloading, syntax grammar warming, and speculative ResourceCache prefetching
// for Workbench & Companion file/diff/tab opening. Eliminates serial lazy-chunk waterfalls,
// React 19's 300ms Suspense fallback stalls, late HTTP fetches, and frame-0 FileSession churn.
import type { HostStore } from "@ramulus/client";
import { binaryFilePreview, type ChangeArea, type FileContent } from "@ramulus/core";
import { diffTarget, keyType, wsAndRest } from "../keys.ts";
import { preloadComposerEditor } from "../LazyComposerEditor.tsx";
import {
  BrowserView,
  ComputerTabView,
  ContextInspector,
  Conversation,
  DevicesView,
  DiffView,
  FileView,
  GoalEditorView,
  GraphView,
  NewAgentDraft,
  ProjectDetail,
  TerminalView,
  WorktreeDiffView,
} from "../lazy-surfaces.ts";
import {
  CsvPreview,
  DocumentPreview,
  HtmlPreview,
  JsonPreview,
  MediaPreview,
  OfficePreview,
  PdfPreview,
  SourcePreview,
} from "../preview/lazy-previews.ts";
import { cachedLocalPreview } from "../preview/local-media.ts";
import { warmPreviewImageBlob } from "../rich/image-decode-cache.ts";
import { prepareSvgTextBlob } from "../rich/svg-utils.ts";
import { type FileViewMode, getFileViewMode, hydrateFileSession } from "./file-sessions.ts";

export const FILE_RESOURCE_STALE_MS = 30_000;
export const DIFF_RESOURCE_STALE_MS = 10_000;
export const HOVER_PREFETCH_DELAY_MS = 65;

const MAX_HOVER_PREFETCHES = 2;
const STREAM_TICKET_PREFETCH_TTL_MS = 15_000;
const MAX_PREFETCHED_STREAM_TICKETS = 12;

export type PrefetchPriority = "hover" | "commit";

interface PrefetchedStreamTicket {
  url: string;
  size: number;
  mime: string;
  expiresAt?: number;
}

export type StreamTicketPrefetchLookup =
  | { status: "ready"; ticket: PrefetchedStreamTicket }
  | { status: "pending"; promise: Promise<PrefetchedStreamTicket | null> };

interface StreamCapableClient {
  createFileStreamTicket?: (ws: string, path: string, signal?: AbortSignal) => Promise<PrefetchedStreamTicket | null>;
}

type HighlightModule = typeof import("../preview/source-highlight.ts");

let highlightModPromise: Promise<HighlightModule> | null = null;
const idlePrewarms = new Map<"workbench" | "files", () => void>();
let activeHoverPrefetches = 0;

const prefetchedStreamTickets = new Map<string, { ticket: PrefetchedStreamTicket; expiresAt: number }>();
const inFlightStreamTickets = new Map<string, Promise<PrefetchedStreamTicket | null>>();

export function fileResourceBytes(resource: FileContent | Blob): number {
  return resource instanceof Blob ? resource.size : (resource.text?.length ?? 0) * 2;
}

function getHighlightModule(): Promise<HighlightModule> {
  if (!highlightModPromise) {
    highlightModPromise = import("../preview/source-highlight.ts").catch((err) => {
      highlightModPromise = null;
      throw err;
    });
  }
  return highlightModPromise;
}

function isDataSaverEnabled(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (!conn) return false;
  return Boolean(conn.saveData || conn.effectiveType === "2g" || conn.effectiveType === "slow-2g");
}

function isVitestEnv(): boolean {
  return Boolean(
    typeof process !== "undefined" && (process as { env?: Record<string, string | undefined> }).env?.VITEST,
  );
}

/** Lazily loads the Lezer syntax grammar for `path` without pulling CodeMirror into the entry bundle. */
function preloadLanguageForPath(path: string): Promise<void> {
  if (!path) return Promise.resolve();
  return getHighlightModule()
    .then((m) => m.loadLanguageForPath(path))
    .then(
      () => undefined,
      () => undefined,
    );
}

/** Preloads the specific preview renderer chunk(s) and syntax grammar needed for `path`. */
export function preloadPreviewRendererForPath(path: string, explicitMode?: FileViewMode): void {
  if (!path) return;
  const format = binaryFilePreview(path);
  const svg = format?.mime === "image/svg+xml";

  if (format && !svg) {
    if (format.kind === "pdf") {
      void PdfPreview.preload();
    } else if (format.kind === "docx" || format.kind === "xlsx" || format.kind === "pptx") {
      void OfficePreview.preload();
    } else {
      void MediaPreview.preload();
    }
    return;
  }

  const markdown = /\.(md|markdown|mdx)$/i.test(path);
  const markup = /\.html?$/i.test(path);
  const delimited = /\.(csv|tsv)$/i.test(path);
  const jsonFile = /\.json$/i.test(path);

  if (svg) {
    void MediaPreview.preload();
    if (explicitMode === "source" || explicitMode === "split") {
      void SourcePreview.preload();
      void preloadLanguageForPath(path);
    }
    return;
  }

  if (markdown) {
    if (explicitMode === "source") {
      void SourcePreview.preload();
      void preloadLanguageForPath(path);
    } else if (explicitMode === "split") {
      void DocumentPreview.preload();
      void SourcePreview.preload();
      void preloadLanguageForPath(path);
    } else {
      void DocumentPreview.preload();
    }
    return;
  }

  if (markup) {
    if (explicitMode === "source") {
      void SourcePreview.preload();
      void preloadLanguageForPath(path);
    } else if (explicitMode === "split") {
      void HtmlPreview.preload();
      void SourcePreview.preload();
      void preloadLanguageForPath(path);
    } else {
      void HtmlPreview.preload();
    }
    return;
  }

  if (delimited) {
    if (explicitMode === "source") {
      void SourcePreview.preload();
    } else {
      void CsvPreview.preload();
    }
    return;
  }

  if (jsonFile) {
    if (explicitMode === "preview") {
      void JsonPreview.preload();
    } else {
      void SourcePreview.preload();
      void preloadLanguageForPath(path);
    }
    return;
  }

  void SourcePreview.preload();
  void preloadLanguageForPath(path);
}

/** Preloads `FileView` + the matched previewer chunk + syntax grammar in parallel. */
export function preloadFileViewForPath(path: string, explicitMode?: FileViewMode): void {
  void FileView.preload();
  if (path) preloadPreviewRendererForPath(path, explicitMode);
}

/** Preloads `DiffView` + syntax grammar for `path` in parallel. */
export function preloadDiffViewForPath(path?: string): void {
  void DiffView.preload();
  if (path) void preloadLanguageForPath(path);
}

/** Preloads the lazy surface chunk for any Workbench/Companion tab key. */
function preloadWorkbenchTabSurface(tabKey: string): void {
  if (!tabKey) return;
  const type = keyType(tabKey);
  switch (type) {
    case "agent":
      void Conversation.preload();
      break;
    case "new":
      void NewAgentDraft.preload();
      break;
    case "file": {
      const { ws, rest } = wsAndRest(tabKey);
      preloadFileViewForPath(rest, ws ? getFileViewMode(ws, rest) : undefined);
      break;
    }
    case "diff": {
      const { path } = diffTarget(tabKey);
      preloadDiffViewForPath(path);
      break;
    }
    case "wtdiff":
      void WorktreeDiffView.preload();
      break;
    case "term":
      void TerminalView.preload();
      break;
    case "browser":
      void BrowserView.preload();
      break;
    case "devices":
      void DevicesView.preload();
      break;
    case "computer":
      void ComputerTabView.preload();
      break;
    case "context":
      void ContextInspector.preload();
      break;
    case "goal":
      void GoalEditorView.preload();
      break;
    case "graph":
      void GraphView.preload();
      break;
    case "project":
      void ProjectDetail.preload();
      break;
    default:
      break;
  }
}

function streamCacheKey(ws: string, path: string): string {
  return `${ws}\0${path}`;
}

function pruneExpiredStreamTickets(now: number): void {
  for (const [k, entry] of prefetchedStreamTickets) {
    if (entry.expiresAt <= now) prefetchedStreamTickets.delete(k);
  }
  while (prefetchedStreamTickets.size > MAX_PREFETCHED_STREAM_TICKETS) {
    const oldest = prefetchedStreamTickets.keys().next().value;
    if (oldest === undefined) break;
    prefetchedStreamTickets.delete(oldest);
  }
}

/**
 * Consumes a prefetched or in-flight Range stream ticket for video/audio/PDF files so
 * `FileView` avoids a redundant POST round-trip immediately after `pointerdown` / `openTab`.
 */
export function takePrefetchedStreamTicket(ws: string, path: string): StreamTicketPrefetchLookup | null {
  const key = streamCacheKey(ws, path);
  const now = Date.now();
  const ready = prefetchedStreamTickets.get(key);
  if (ready) {
    prefetchedStreamTickets.delete(key);
    if (ready.expiresAt > now) {
      return { status: "ready", ticket: ready.ticket };
    }
  }
  const pending = inFlightStreamTickets.get(key);
  if (pending) {
    inFlightStreamTickets.delete(key);
    return { status: "pending", promise: pending };
  }
  return null;
}

/**
 * Speculatively preloads chunks, syntax grammar, and Host file content into the shared `ResourceCache`
 * (and eagerly hydrates `FileSession` on text reads so `FileView` mounts editable on frame 0).
 */
export function prefetchWorkspaceFile(
  host: HostStore,
  ws: string,
  path: string,
  opts?: { priority?: PrefetchPriority; mode?: FileViewMode },
): void {
  if (!ws || !path) return;
  const priority: PrefetchPriority = opts?.priority ?? "hover";
  const resolvedMode = opts?.mode ?? getFileViewMode(ws, path);

  // Always warm the JS chunks + grammar first (pure static asset cache, zero Host API traffic).
  preloadFileViewForPath(path, resolvedMode);

  if (isDataSaverEnabled()) return;
  const conn = host.connectionForWorkspace?.(ws) ?? host.getState().connection;
  if (conn !== "live") return;

  const format = binaryFilePreview(path);
  const svg = format?.mime === "image/svg+xml";
  const isStreamableBinary = format?.kind === "video" || format?.kind === "audio" || format?.kind === "pdf";

  if (isStreamableBinary) {
    // Only mint Host stream tickets on explicit press/open intent (never on casual hover).
    if (priority !== "commit" || cachedLocalPreview(host, ws, path)) return;
    const streamClient = host.client as unknown as StreamCapableClient;
    if (typeof streamClient.createFileStreamTicket !== "function") return;
    const sKey = streamCacheKey(ws, path);
    const now = Date.now();
    const existingReady = prefetchedStreamTickets.get(sKey);
    if (existingReady && existingReady.expiresAt > now) return;
    if (inFlightStreamTickets.has(sKey)) return;

    const promise = streamClient
      .createFileStreamTicket(ws, path)
      .then((ticket) => {
        if (inFlightStreamTickets.get(sKey) === promise) {
          inFlightStreamTickets.delete(sKey);
          if (ticket?.url) {
            const ts = Date.now();
            prefetchedStreamTickets.set(sKey, { ticket, expiresAt: ts + STREAM_TICKET_PREFETCH_TTL_MS });
            pruneExpiredStreamTickets(ts);
          }
        }
        return ticket?.url ? ticket : null;
      })
      .catch(() => {
        if (inFlightStreamTickets.get(sKey) === promise) inFlightStreamTickets.delete(sKey);
        return null;
      });
    inFlightStreamTickets.set(sKey, promise);
    return;
  }

  if (!host.resources) return;
  const resourceKey = format && !svg ? `filePreview:${ws}:${path}` : `file:${ws}:${path}`;
  const cached = host.resources.peek<FileContent | Blob>(resourceKey);
  if (cached && !cached.stale && Date.now() - cached.updatedAt < FILE_RESOURCE_STALE_MS) {
    // Ensure FileSession is already hydrated even if ResourceCache was primed elsewhere.
    if (!(cached.data instanceof Blob) && cached.data.text !== null) {
      hydrateFileSession(ws, cached.data);
      if (svg) {
        const svgBlob = prepareSvgTextBlob(cached.data.text);
        if (svgBlob) void warmPreviewImageBlob("file-preview", `${ws}:${path}`, svgBlob);
      }
    } else if (format?.kind === "image" && cached.data instanceof Blob) {
      void warmPreviewImageBlob("file-preview", `${ws}:${path}`, cached.data);
    }
    return;
  }

  if (priority === "hover") {
    // Bound concurrent speculative hover fetches, skip heavy office binaries on hover,
    // and never speculatively pull binary files on casual hover over Relay routes.
    if (format && (format.kind === "docx" || format.kind === "xlsx" || format.kind === "pptx")) return;
    if (format && (host.routeKindForResource?.(ws) ?? host.client.getRouteKind?.()) === "relay") return;
    if (activeHoverPrefetches >= MAX_HOVER_PREFETCHES) return;
    activeHoverPrefetches += 1;
  }

  const tags = ["files", `files:${ws}`];
  const readPromise = host.resources.read<FileContent | Blob>(
    resourceKey,
    async (signal) => {
      if (svg) {
        const content = await host.client.readFile(ws, path, signal);
        if (content.text !== null) return content;
        return await host.client.readFilePreview(ws, path, signal);
      }
      if (format) {
        const previous = host.resources?.peek<FileContent | Blob>(resourceKey)?.data;
        return await host.client.readFilePreview(ws, path, signal, previous instanceof Blob ? previous : undefined);
      }
      return await host.client.readFile(ws, path, signal);
    },
    {
      staleTimeMs: FILE_RESOURCE_STALE_MS,
      sizeOf: fileResourceBytes,
      tags,
    },
  );

  void readPromise
    .then((data) => {
      if (!(data instanceof Blob) && data.text !== null) {
        hydrateFileSession(ws, data);
        if (svg) {
          const svgBlob = prepareSvgTextBlob(data.text);
          if (svgBlob) void warmPreviewImageBlob("file-preview", `${ws}:${path}`, svgBlob);
        }
      } else if (format?.kind === "image" && data instanceof Blob) {
        void warmPreviewImageBlob("file-preview", `${ws}:${path}`, data);
      }
    })
    .catch(() => {})
    .finally(() => {
      if (priority === "hover") activeHoverPrefetches = Math.max(0, activeHoverPrefetches - 1);
    });
}

/** Speculatively preloads `DiffView`, syntax grammar, and workspace diff into `ResourceCache`. */
export function prefetchWorkspaceDiff(
  host: HostStore,
  ws: string,
  area: ChangeArea,
  path: string,
  opts?: { priority?: PrefetchPriority },
): void {
  if (!ws || !path) return;
  const priority: PrefetchPriority = opts?.priority ?? "hover";

  preloadDiffViewForPath(path);

  if (isDataSaverEnabled() || !host.resources) return;
  const conn = host.connectionForWorkspace?.(ws) ?? host.getState().connection;
  if (conn !== "live") return;

  const resourceKey = `diff:${ws}:${area}:${path}`;
  const cached = host.resources.peek<{ patch: string | null }>(resourceKey);
  if (cached && !cached.stale && Date.now() - cached.updatedAt < DIFF_RESOURCE_STALE_MS) return;

  if (priority === "hover") {
    if (activeHoverPrefetches >= MAX_HOVER_PREFETCHES) return;
    activeHoverPrefetches += 1;
  }

  void host.resources
    .read<{ patch: string | null }>(resourceKey, (signal) => host.client.workspaceDiff(ws, path, area, signal), {
      staleTimeMs: DIFF_RESOURCE_STALE_MS,
      tags: ["changes", `changes:${ws}`],
    })
    .catch(() => {})
    .finally(() => {
      if (priority === "hover") activeHoverPrefetches = Math.max(0, activeHoverPrefetches - 1);
    });
}

/** Speculatively preloads `DiffView`, syntax grammar, and commit diff into `ResourceCache`. */
export function prefetchWorkspaceCommitDiff(
  host: HostStore,
  ws: string,
  commit: string,
  path: string,
  opts?: { priority?: PrefetchPriority },
): void {
  if (!ws || !commit || !path || !host.client.workspaceCommitDiff) return;
  const priority: PrefetchPriority = opts?.priority ?? "hover";

  preloadDiffViewForPath(path);

  if (isDataSaverEnabled() || !host.resources) return;
  const conn = host.connectionForWorkspace?.(ws) ?? host.getState().connection;
  if (conn !== "live") return;

  const resourceKey = `commit-diff:${ws}:${commit}:${path}`;
  const cached = host.resources.peek<{ patch: string | null }>(resourceKey);
  if (cached && !cached.stale && Date.now() - cached.updatedAt < 300_000) return;

  if (priority === "hover") {
    if (activeHoverPrefetches >= MAX_HOVER_PREFETCHES) return;
    activeHoverPrefetches += 1;
  }

  const reader = host.client.workspaceCommitDiff;
  void host.resources
    .read<{ patch: string | null }>(resourceKey, (signal) => reader(ws, commit, path, signal), {
      staleTimeMs: 300_000,
      tags: ["commits", `commits:${ws}`],
    })
    .catch(() => {})
    .finally(() => {
      if (priority === "hover") activeHoverPrefetches = Math.max(0, activeHoverPrefetches - 1);
    });
}

/** Unified tab prefetch hook called by `ShellApi.openTab`, `replaceKey`, and tab strip intent handlers. */
export function prefetchWorkbenchTab(host: HostStore, key: string, priority: PrefetchPriority = "commit"): void {
  if (!key) return;
  const type = keyType(key);
  if (type === "file") {
    const { ws, rest } = wsAndRest(key);
    prefetchWorkspaceFile(host, ws, rest, { priority });
    return;
  }
  if (type === "diff") {
    const { ws, area, path, commit } = diffTarget(key);
    if (commit) prefetchWorkspaceCommitDiff(host, ws, commit, path, { priority });
    else prefetchWorkspaceDiff(host, ws, area, path, { priority });
    return;
  }
  preloadWorkbenchTabSurface(key);
}

/** Warm the active surface only. Opening a conversation should not parse the entire file inspector. */
export function scheduleWorkbenchIdlePrewarm(opts?: { forceInTest?: boolean; files?: boolean }): void {
  const surface = opts?.files ? "files" : "workbench";
  if (idlePrewarms.has(surface) || typeof window === "undefined" || isDataSaverEnabled()) return;
  if (!opts?.forceInTest && isVitestEnv()) return;
  const steps: Array<() => Promise<unknown>> = opts?.files
    ? [() => FileView.preload(), () => SourcePreview.preload(), () => DocumentPreview.preload()]
    : [() => preloadComposerEditor(), () => NewAgentDraft.preload(), () => Conversation.preload()];
  let cancelled = false;
  let timer: number | undefined;
  let idle: number | undefined;
  const schedule = () => {
    if (cancelled || steps.length === 0) return;
    if (document.hidden) {
      document.addEventListener("visibilitychange", schedule, { once: true });
      return;
    }
    // An idle callback's timeout is a deadline, not a delay. Give clicks and first paint a real head start.
    timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(runNext, { timeout: 1500 });
      } else runNext();
    }, 600);
  };
  const runNext = () => {
    if (cancelled) return;
    if (document.hidden) return schedule();
    if (isDataSaverEnabled()) {
      idlePrewarms.delete(surface);
      return;
    }
    const task = steps.shift();
    if (task) void task().then(schedule, schedule);
  };
  idlePrewarms.set(surface, () => {
    cancelled = true;
    window.clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback?.(idle);
    document.removeEventListener("visibilitychange", schedule);
  });
  schedule();
}

/** Test helper: resets idle prewarm flag, hover counters, and stream ticket cache between isolated test runs. */
export function resetFilePreloadForTest(): void {
  for (const cancel of idlePrewarms.values()) cancel();
  idlePrewarms.clear();
  activeHoverPrefetches = 0;
  prefetchedStreamTickets.clear();
  inFlightStreamTickets.clear();
}
