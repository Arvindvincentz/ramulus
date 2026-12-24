// Upgraded virtualized Git Diff viewer: unified & side-by-side split modes, dual line numbers,
// syntax-highlighted code with intra-line word-diff highlights, collapsible hunks, in-diff ⌘F search,
// hunk navigation, changed-file prev/next stepping, inline stage/unstage/discard and Agent handoff.

import { binaryFilePreview, type ChangeArea, type WorkspaceCommitDetail } from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { fileRevealItems } from "../model/file-reveal.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useReloadFeedback } from "../ui/ReloadButton.tsx";
import { useHoldRepeat } from "../ui/use-hold-repeat.ts";
import { writeClipboardText } from "./actions.tsx";
import { commitDiffKey, diffKey, fileKey } from "./keys.ts";
import { FileView } from "./lazy-surfaces.ts";
import {
  DIFF_RESOURCE_STALE_MS,
  prefetchWorkspaceCommitDiff,
  prefetchWorkspaceDiff,
  prefetchWorkspaceFile,
  preloadFileViewForPath,
} from "./model/file-preload.ts";
import { notifyWorkspaceFilesChanged, requestFileLine } from "./model/file-sessions.ts";
import {
  buildDiffHunkSelection,
  deliverSelectionToTarget,
  type FileSelectionPayload,
  formatSelectionCopyRef,
  LARGE_SELECTION_INLINE_CHARS,
  MAX_STORED_SNIPPET_CHARS,
  resolveHandoffTargets,
} from "./model/selection-handoff.ts";
import { FileNameCopyButton, PreviewStatus } from "./preview/Controls.tsx";
import {
  buildSelectionTargetMenuItems,
  type SelectionAnchorRect,
  SelectionHandoffBar,
} from "./preview/SelectionHandoffBar.tsx";
import { usePreviewKeyboard } from "./preview/use-preview-keyboard.ts";
import "./changes.css";
import { type DiffHunk, parseUnifiedDiff } from "./preview/diff.ts";
import { type DiffLayout, VirtualizedDiff, type VirtualizedDiffHandle } from "./preview/VirtualizedDiff.tsx";

type DiffRead = { kind: "error"; message: string } | { kind: "ready"; patch: string | null };

const DISPLAY_LINES = 5000;

export function DiffView({
  ws,
  path,
  area,
  commit,
  paneId,
  hidden = false,
}: {
  ws: string;
  path: string;
  area: ChangeArea;
  commit?: string;
  paneId?: string;
  hidden?: boolean;
}) {
  const host = useHostStore();
  const api = useShell();
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const t = useT();
  const isCommitDiff = Boolean(commit);
  const format = binaryFilePreview(path);
  const binaryPreview = !isCommitDiff && !!format && format.mime !== "image/svg+xml";
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const workspace = useHostTree((s) => s.workspaces.find((w) => w.id === ws));
  const connection = useHostTree((s) => host.connectionForWorkspace?.(ws) ?? s.connection);
  const changesData = useHostTree((s) => (isCommitDiff ? null : (s.changesByWorkspace[ws]?.data ?? null)));
  const live = connection === "live";
  const unauthorized = connection === "unauthorized";
  const [mutating, setMutating] = useState(false);
  const canWrite =
    !isCommitDiff &&
    !workspace?.unavailable &&
    !workspace?.archived &&
    live &&
    (host.canWriteWorkspace ? host.canWriteWorkspace(ws) : true) &&
    Boolean(host.client.stageChanges);

  useEffect(() => {
    if (isCommitDiff || hidden || !live || workspace?.unavailable) return;
    const release = host.watchWorkspaceChanges?.(ws);
    // A restored tab can be the first Git reader, before the Changes sidebar mounts.
    if (binaryPreview) host.loadWorkspaceChanges(ws, { whileObserved: true });
    return release;
  }, [binaryPreview, hidden, host, isCommitDiff, live, workspace?.unavailable, ws]);

  useEffect(() => {
    // Warm the viewer alongside the patch, but wait for the patch before reading any file bytes.
    if (binaryPreview && !hidden) preloadFileViewForPath(path);
  }, [binaryPreview, hidden, path]);

  const commitDetailTags = useMemo(() => ["commits", `commits:${ws}`], [ws]);
  const commitDetail = useHostResource<WorkspaceCommitDetail>(
    host,
    isCommitDiff && !unauthorized && host.client.workspaceCommitDetail ? `commit:${ws}:${commit}` : null,
    (signal) => {
      const reader = host.client.workspaceCommitDetail;
      if (!reader || !commit) {
        return Promise.reject(new Error("Commit detail unavailable"));
      }
      return reader(ws, commit, signal);
    },
    {
      staleTimeMs: 300_000,
      tags: commitDetailTags,
      enabled: isCommitDiff && live && !hidden && Boolean(host.client.workspaceCommitDetail),
    },
  );

  const orderedFiles = useMemo(() => {
    if (isCommitDiff) {
      return [...(commitDetail.data?.files ?? [])]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((f) => ({ path: f.path, area: "staged" as ChangeArea, status: f.status, untracked: false }));
    }
    const list = changesData?.files ?? [];
    const byPath = new Map<
      string,
      { path: string; area: ChangeArea; status: string; untracked?: boolean | undefined }
    >();
    for (const f of list) {
      const existing = byPath.get(f.path);
      if (!existing || f.area === "unstaged") {
        byPath.set(f.path, f);
      }
    }
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [changesData, commitDetail.data?.files, isCommitDiff]);

  const currentIdx = useMemo(() => {
    if (isCommitDiff) return orderedFiles.findIndex((f) => f.path === path);
    const exact = orderedFiles.findIndex((f) => f.area === area && f.path === path);
    return exact >= 0 ? exact : orderedFiles.findIndex((f) => f.path === path);
  }, [area, isCommitDiff, orderedFiles, path]);
  const currentEntry = currentIdx >= 0 ? orderedFiles[currentIdx] : null;
  const oppositeArea: ChangeArea = area === "staged" ? "unstaged" : "staged";
  const currentChange = useMemo(
    () => changesData?.files.find((f) => f.area === area && f.path === path),
    [area, changesData?.files, path],
  );
  const hasCurrentArea = Boolean(currentChange);
  const hasOpposite = useMemo(
    () => !isCommitDiff && (changesData?.files ?? []).some((f) => f.area === oppositeArea && f.path === path),
    [changesData?.files, isCommitDiff, oppositeArea, path],
  );
  const prevEntry = currentIdx > 0 ? orderedFiles[currentIdx - 1] : null;
  const nextEntry = currentIdx >= 0 && currentIdx < orderedFiles.length - 1 ? orderedFiles[currentIdx + 1] : null;

  // When a file is toggled between staged/unstaged from the Changes sidebar, follow it smoothly
  // instead of stranding the open diff tab on "This change is no longer present."
  useEffect(() => {
    if (isCommitDiff || hidden || !changesData || hasCurrentArea || !hasOpposite) return;
    api.replaceKey(diffKey(ws, area, path), diffKey(ws, oppositeArea, path));
  }, [api, area, changesData, hasCurrentArea, hasOpposite, hidden, isCommitDiff, oppositeArea, path, ws]);

  const currentTabKey = commit ? commitDiffKey(ws, commit, path) : diffKey(ws, area, path);

  const openChangedEntry = useCallback(
    (entry: { area: ChangeArea; path: string }) => {
      const nextKey = commit ? commitDiffKey(ws, commit, entry.path) : diffKey(ws, entry.area, entry.path);
      if (paneId) api.replaceKey(currentTabKey, nextKey);
      else api.openTab(nextKey, { dest: api.ui.getState().dest === "companion" ? "companion" : "workbench" });
    },
    [api, commit, currentTabKey, paneId, ws],
  );

  const defaultDiffLayout = useUi((s) => s.prefs.editor.diffLayout);
  const [layout, setLayout] = useState<DiffLayout>(() => defaultDiffLayout);
  const userToggledLayoutRef = useRef(false);
  useEffect(() => {
    if (!userToggledLayoutRef.current) setLayout(defaultDiffLayout);
  }, [defaultDiffLayout]);
  const [narrowSplit, setNarrowSplit] = useState(false);
  const [wrap, setWrap] = useState(
    () => tier === "mobile" || (typeof window !== "undefined" && window.innerWidth < 640),
  );
  const userToggledWrapRef = useRef(false);
  const [activeHunk, setActiveHunk] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<number[]>([]);
  const [searchIdx, setSearchIdx] = useState(0);
  const [diffSelection, setDiffSelection] = useState<{
    payload: FileSelectionPayload;
    rect: SelectionAnchorRect | null;
  } | null>(null);
  const [quickAskSeq, setQuickAskSeq] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const diffRef = useRef<VirtualizedDiffHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prevDiffTargetRef = useRef(`${commit ?? area}\0${path}`);
  const focused = useUi((s) => !paneId || (s.groups[api.scope(s)]?.focus ?? "p1") === paneId);

  // Reset per-file hunk/search scroll when DiffView stays mounted across in-place changed-file stepping.
  useEffect(() => {
    const nextTarget = `${commit ?? area}\0${path}`;
    if (prevDiffTargetRef.current === nextTarget) return;
    prevDiffTargetRef.current = nextTarget;
    setActiveHunk(0);
    setSearchIdx(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [area, commit, path]);

  useEffect(() => {
    if (tier === "mobile" && !userToggledWrapRef.current) {
      setWrap(true);
    }
  }, [tier]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let pendingWidth: number | null = null;
    const sync = (width: number) => {
      if (width > 0) {
        setNarrowSplit(width < 660);
        if (width < 640 && !userToggledWrapRef.current) setWrap(true);
      }
    };
    sync(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      if (isShellResizing()) {
        pendingWidth = w;
        return;
      }
      sync(w);
    });
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingWidth !== null) {
        const w = pendingWidth;
        pendingWidth = null;
        sync(w);
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      stopShellResize();
    };
  }, []);

  const effectiveLayout: DiffLayout = narrowSplit ? "unified" : layout;

  const diffTags = useMemo(
    () => (isCommitDiff ? ["commits", `commits:${ws}`] : ["changes", `changes:${ws}`]),
    [isCommitDiff, ws],
  );
  const diffResourceKey = unauthorized
    ? null
    : commit
      ? host.client.workspaceCommitDiff
        ? `commit-diff:${ws}:${commit}:${path}`
        : null
      : `diff:${ws}:${area}:${path}`;
  const resource = useHostResource<{ patch: string | null }>(
    host,
    diffResourceKey,
    (signal) =>
      commit && host.client.workspaceCommitDiff
        ? host.client.workspaceCommitDiff(ws, commit, path, signal)
        : host.client.workspaceDiff(ws, path, area, signal),
    {
      staleTimeMs: isCommitDiff ? 300_000 : DIFF_RESOURCE_STALE_MS,
      tags: diffTags,
      enabled: live && !hidden,
      keepPreviousData: true,
    },
  );

  const visible = useMemo<DiffRead | null>(() => {
    if (unauthorized) return null;
    if (resource.data !== null) return { kind: "ready", patch: resource.data.patch };
    if (resource.error) return { kind: "error", message: resource.error };
    return null;
  }, [resource.data, resource.error, unauthorized]);

  const parsed = useMemo(
    () => (visible?.kind === "ready" && visible.patch ? parseUnifiedDiff(visible.patch, DISPLAY_LINES) : null),
    [visible],
  );

  const name = path.split("/").at(-1) ?? path;
  const dir = path.slice(0, -name.length);
  const reloadFeedback = useReloadFeedback(currentTabKey, {
    onDone: () => api.overlays.toast(t("file.reloadedToast", { name }), { kind: "ok", ms: 1600 }),
  });

  const reload = () => {
    if (!live) return;
    triggerHaptic(api.platform, api.ui, "light");
    void reloadFeedback.run(() => resource.refresh(true));
  };

  const toggleStageCurrent = useCallback(async () => {
    if (!canWrite || mutating) return;
    const fn = area === "unstaged" ? host.client.stageChanges : host.client.unstageChanges;
    if (!fn) return;
    setMutating(true);
    triggerHaptic(api.platform, api.ui, "light");
    try {
      const fresh = await fn(ws, [path]);
      host.primeWorkspaceChanges?.(ws, fresh);
      const nowInOpposite = fresh.files.some((f) => f.area === oppositeArea && f.path === path);
      if (nowInOpposite) {
        api.replaceKey(diffKey(ws, area, path), diffKey(ws, oppositeArea, path));
      } else {
        void resource.refresh(true);
      }
    } catch (err: unknown) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setMutating(false);
    }
  }, [api, area, canWrite, host, mutating, oppositeArea, path, resource.refresh, t, ws]);

  const discardCurrent = useCallback(async () => {
    if (!canWrite || mutating || area !== "unstaged" || !host.client.discardChanges) return;
    const ok = await api.overlays.confirm({
      title: t("changes.discardTitle"),
      body: currentEntry?.untracked
        ? t("changes.discardUntrackedBody", { path })
        : t("changes.discardFileBody", { path }),
      ok: t("changes.discardOk"),
      danger: true,
    });
    if (!ok) return;
    setMutating(true);
    triggerHaptic(api.platform, api.ui, "medium");
    try {
      const fresh = await host.client.discardChanges(ws, { paths: [path] });
      host.primeWorkspaceChanges?.(ws, fresh);
      notifyWorkspaceFilesChanged(host, ws);
      api.overlays.toast(t("changes.discarded"), { kind: "ok" });
      void resource.refresh(true);
    } catch (err: unknown) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setMutating(false);
    }
  }, [api, area, canWrite, currentEntry?.untracked, host, mutating, path, resource.refresh, t, ws]);

  const openAtLine = useCallback(
    (line?: number) => {
      if (line && line > 0) requestFileLine(ws, path, line);
      api.openTab(fileKey(ws, path), {
        dest: api.ui.getState().dest === "companion" ? "companion" : "workbench",
        beside: paneId ? { paneId } : true,
      });
    },
    [api, paneId, path, ws],
  );

  const jumpHunk = (dir: -1 | 1) => {
    const total = parsed?.hunks.length ?? 0;
    if (!total) return;
    const next = (activeHunk + dir + total) % total;
    setActiveHunk(next);
    diffRef.current?.scrollToHunk(next);
  };

  const prevFileHold = useHoldRepeat({
    disabled: !prevEntry,
    onStep: () => {
      if (prevEntry) openChangedEntry(prevEntry);
    },
    haptic: () => triggerHaptic(api.platform, api.ui, "selection"),
  });

  const nextFileHold = useHoldRepeat({
    disabled: !nextEntry,
    onStep: () => {
      if (nextEntry) openChangedEntry(nextEntry);
    },
    haptic: () => triggerHaptic(api.platform, api.ui, "selection"),
  });

  const canSendToAgent = Boolean(workspace && !workspace.archived);

  const syncDiffSelection = useCallback(() => {
    if (!canSendToAgent) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const container = scrollRef.current;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    if (!container.contains(sel.anchorNode) || !container.contains(sel.focusNode)) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const text = sel.toString().replace(/\r\n?/g, "\n").trim();
    if (text.length < 2) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const lineOfNode = (node: Node | null): number | null => {
      const el = node instanceof Element ? node : node?.parentElement;
      const rowEl = el?.closest<HTMLElement>("[data-new-line], [data-old-line]");
      if (!rowEl) return null;
      const raw = rowEl.getAttribute("data-new-line") ?? rowEl.getAttribute("data-old-line");
      const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const l1 = lineOfNode(range.startContainer);
    const l2 = lineOfNode(range.endContainer);
    const fromLine = l1 != null && l2 != null ? Math.min(l1, l2) : (l1 ?? l2 ?? undefined);
    const toLine = l1 != null && l2 != null ? Math.max(l1, l2) : (l1 ?? l2 ?? undefined);
    const fileName = path.split("/").at(-1) ?? path;
    const charCount = text.length;
    setDiffSelection({
      payload: {
        sourceWorkspaceId: ws,
        path,
        name: fileName,
        ...(fromLine != null ? { fromLine } : {}),
        ...(toLine != null ? { toLine } : {}),
        text: text.slice(0, MAX_STORED_SNIPPET_CHARS),
        charCount,
        lang: "diff",
        referenceOnly: charCount > LARGE_SELECTION_INLINE_CHARS,
        sourceBranch: workspace?.branch ?? null,
        origin: "diff",
      },
      rect:
        rect.width > 0 || rect.height > 0
          ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
          : null,
    });
  }, [canSendToAgent, path, workspace?.branch, ws]);

  useEffect(() => {
    if (!canSendToAgent || typeof document === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onSelectionChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (rootRef.current?.querySelector(".sel-ask-card")) return;
        const container = scrollRef.current;
        const sel = window.getSelection();
        if (!container || !sel || sel.isCollapsed) {
          setDiffSelection((prev) => (prev === null ? prev : null));
          return;
        }
        if (container.contains(sel.anchorNode) && container.contains(sel.focusNode)) {
          syncDiffSelection();
        }
      }, 90);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      if (timer) clearTimeout(timer);
    };
  }, [canSendToAgent, syncDiffSelection]);

  useEffect(() => {
    if (!diffSelection) return;
    const onDown = (ev: PointerEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".sel-handoff-float, .sel-handoff-dock, .pop, .menu")) return;
      if (!scrollRef.current?.contains(target)) setDiffSelection(null);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [diffSelection]);

  usePreviewKeyboard({
    enabled: !hidden && focused,
    rootRef,
    onKeyDown: (e) => {
      if (diffSelection?.payload) {
        const action = resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["editor"] });
        if (action === "file-send-selection") {
          e.preventDefault();
          e.stopPropagation();
          const resolved = resolveHandoffTargets(api, diffSelection.payload.sourceWorkspaceId, paneId);
          if (resolved.defaultTarget) {
            deliverSelectionToTarget(api, diffSelection.payload, resolved.defaultTarget, {
              paneId,
              adjacentTabKey: resolved.adjacentTabKey,
            });
          }
          return;
        }
        if (action === "file-quick-ask") {
          e.preventDefault();
          e.stopPropagation();
          setQuickAskSeq((n) => n + 1);
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f" && parsed?.hunks.length) {
        e.preventDefault();
        e.stopPropagation();
        setSearchOpen(true);
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey) {
        if ((e.key === "ArrowUp" || e.key === "ArrowLeft") && prevEntry) {
          e.preventDefault();
          openChangedEntry(prevEntry);
          return;
        }
        if ((e.key === "ArrowDown" || e.key === "ArrowRight") && nextEntry) {
          e.preventDefault();
          openChangedEntry(nextEntry);
          return;
        }
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey && parsed && parsed.hunks.length > 1) {
        if (e.key === "[") {
          e.preventDefault();
          jumpHunk(-1);
        } else if (e.key === "]") {
          e.preventDefault();
          jumpHunk(1);
        }
      }
    },
  });

  const handleMatchesChange = useCallback((indices: number[]) => {
    setSearchMatches(indices);
    setSearchIdx(0);
    if (indices[0] !== undefined) diffRef.current?.scrollToRow(indices[0]);
  }, []);

  const stepSearch = (dir: -1 | 1) => {
    if (!searchMatches.length) return;
    const next = (searchIdx + dir + searchMatches.length) % searchMatches.length;
    setSearchIdx(next);
    const target = searchMatches[next];
    if (target !== undefined) diffRef.current?.scrollToRow(target);
  };

  const giveDiffToAgent = () => {
    if (!workspace || workspace.archived) return;
    const resolved = resolveHandoffTargets(api, ws, paneId);
    if (!resolved.defaultTarget) return;
    const tag = commit ? (commitDetail.data?.shortHash ?? commit.slice(0, 7)) : t(`changes.${area}`);
    const patchText = visible?.kind === "ready" && visible.patch ? visible.patch : "";
    const charCount = patchText.length;
    const payload: FileSelectionPayload = {
      sourceWorkspaceId: ws,
      path,
      name,
      locationLabel: parsed ? `${tag} (+${parsed.additions} −${parsed.deletions})` : tag,
      text: patchText.slice(0, MAX_STORED_SNIPPET_CHARS),
      charCount,
      lang: "diff",
      referenceOnly: charCount === 0 || charCount > LARGE_SELECTION_INLINE_CHARS,
      sourceBranch: workspace.branch ?? null,
      origin: "diff",
    };
    deliverSelectionToTarget(api, payload, resolved.defaultTarget, {
      paneId,
      adjacentTabKey: resolved.adjacentTabKey,
    });
  };

  const handleSendHunk = useCallback(
    (hunk: DiffHunk, anchor: HTMLElement) => {
      if (!canSendToAgent) return;
      const resolved = resolveHandoffTargets(api, ws, paneId);
      if (!resolved.defaultTarget) return;
      const payload = buildDiffHunkSelection({
        sourceWorkspaceId: ws,
        path,
        hunk,
        sourceBranch: workspace?.branch ?? null,
      });
      const copyRef = formatSelectionCopyRef(payload);
      const items = buildSelectionTargetMenuItems({
        api,
        selection: payload,
        resolved,
        paneId,
        onSelectTarget: (target, extra) => {
          deliverSelectionToTarget(api, payload, target, {
            paneId,
            stayInFile: extra?.stayInFile,
            adjacentTabKey: resolved.adjacentTabKey,
          });
        },
        onCopyRef: () => {
          void writeClipboardText(copyRef).then((ok) => {
            if (ok) api.overlays.toast(t("sel.refCopied", { ref: copyRef }), { kind: "ok", ms: 2000 });
          });
        },
        includeAuxiliary: true,
      });
      if (items.length > 0) api.overlays.menu(anchor, items, { align: "end" });
    },
    [api, canSendToAgent, paneId, path, t, workspace?.branch, ws],
  );

  const prefetchEntry = useCallback(
    (entry: { area: ChangeArea; path: string } | null | undefined) => {
      if (!entry) return;
      if (commit) prefetchWorkspaceCommitDiff(host, ws, commit, entry.path, { priority: "hover" });
      else prefetchWorkspaceDiff(host, ws, entry.area, entry.path, { priority: "hover" });
    },
    [commit, host, ws],
  );

  // Quietly pre-warm ±1 adjacent files once the current diff settles so prev/next stepping feels instant over Relay.
  useEffect(() => {
    if (!live || hidden || visible?.kind !== "ready") return;
    if (!prevEntry && !nextEntry) return;
    const timer = setTimeout(() => {
      if (nextEntry) prefetchEntry(nextEntry);
      if (prevEntry) prefetchEntry(prevEntry);
    }, 180);
    return () => clearTimeout(timer);
  }, [hidden, live, nextEntry, prefetchEntry, prevEntry, visible?.kind]);

  const openDiffMenu = (anchor: HTMLElement, viewerItems: MenuItem[] = [], reloadPreview?: () => void) => {
    const items: MenuItem[] = [];
    if (parsed && parsed.hunks.length > 0) {
      items.push(
        {
          label: t("preview.find"),
          icon: "search",
          ...(isVirtualKb ? {} : { kbd: "⌘F" }),
          run: () => {
            setSearchOpen(true);
            requestAnimationFrame(() => {
              searchInputRef.current?.focus();
              searchInputRef.current?.select();
            });
          },
        },
        {
          label: t("preview.wrap"),
          checked: wrap,
          run: () => {
            userToggledWrapRef.current = true;
            setWrap((v) => !v);
          },
        },
      );
      if (parsed.hunks.length > 1) {
        items.push(
          {
            label: `${t("diff.prevHunk")} (${Math.min(activeHunk + 1, parsed.hunks.length)}/${parsed.hunks.length})`,
            icon: "arrowUp",
            ...(isVirtualKb ? {} : { kbd: "[" }),
            run: () => jumpHunk(-1),
          },
          {
            label: t("diff.nextHunk"),
            icon: "arrowDown",
            ...(isVirtualKb ? {} : { kbd: "]" }),
            run: () => jumpHunk(1),
          },
        );
      }
      items.push({ sep: true });
    }
    items.push(
      {
        label: t("changes.openFile"),
        icon: "file",
        disabled: currentEntry?.status === "D",
        run: () => openAtLine(),
      },
      ...(!commit && currentEntry?.status !== "D" ? fileRevealItems(api, ws, path) : []),
      {
        label: t("file.giveToAgent"),
        icon: "agent",
        disabled: !workspace || workspace.archived,
        run: giveDiffToAgent,
      },
      {
        label: t("file.reload"),
        icon: "reload",
        disabled: !live,
        run: reloadPreview
          ? () => {
              reloadPreview();
              void resource.refresh(true);
            }
          : reload,
      },
    );
    if (viewerItems.length) items.push({ sep: true }, ...viewerItems);
    if (canWrite && currentEntry && area === "unstaged") {
      items.push(
        { sep: true },
        {
          label: t("changes.discard"),
          icon: "undo",
          danger: true,
          disabled: mutating,
          run: () => void discardCurrent(),
        },
      );
    }
    api.overlays.menu(anchor, items, { align: "end" });
  };

  const changeControls = (
    <>
      {orderedFiles.length > 1 && currentIdx >= 0 ? (
        <div className="diff-file-nav">
          <button
            type="button"
            className="ibtn sm"
            disabled={!prevEntry}
            data-tip={t("changes.previous")}
            aria-label={t("changes.previous")}
            onPointerEnter={() => prefetchEntry(prevEntry)}
            onFocus={() => prefetchEntry(prevEntry)}
            {...prevFileHold.bind}
          >
            <Icon name="arrowUp" cls="sm" />
          </button>
          <span className="preview-meta num">
            {t("diff.fileProgress", { current: currentIdx + 1, total: orderedFiles.length })}
          </span>
          <button
            type="button"
            className="ibtn sm"
            disabled={!nextEntry}
            data-tip={t("changes.next")}
            aria-label={t("changes.next")}
            onPointerEnter={() => prefetchEntry(nextEntry)}
            onFocus={() => prefetchEntry(nextEntry)}
            {...nextFileHold.bind}
          >
            <Icon name="arrowDown" cls="sm" />
          </button>
        </div>
      ) : null}
      {parsed && parsed.hunks.length > 0 && !narrowSplit ? (
        <fieldset className="seg diff-mode-seg" aria-label={t("diff.layout")}>
          <button
            type="button"
            aria-pressed={layout === "unified"}
            onClick={() => {
              userToggledLayoutRef.current = true;
              setLayout("unified");
            }}
          >
            {t("diff.unified")}
          </button>
          <button
            type="button"
            aria-pressed={layout === "split"}
            onClick={() => {
              userToggledLayoutRef.current = true;
              setLayout("split");
            }}
          >
            {t("diff.split")}
          </button>
        </fieldset>
      ) : null}
      {canWrite && currentEntry ? (
        <button
          type="button"
          className="btn xs ghost diff-stage-btn"
          disabled={mutating}
          aria-busy={mutating || undefined}
          onClick={() => void toggleStageCurrent()}
        >
          {mutating ? (
            <span className="spin" aria-hidden="true" />
          ) : (
            <Icon name={area === "unstaged" ? "plus" : "minus"} cls="xs" />
          )}
          <span>{t(area === "unstaged" ? "changes.stage" : "changes.unstage")}</span>
        </button>
      ) : null}
    </>
  );

  // FileView reads the working tree. Never substitute it for history, a deletion or a
  // partially staged file whose index and working copy can contain different bytes.
  const previewWorkingFile =
    binaryPreview &&
    !resource.isPreviousData &&
    (area === "unstaged" || (hasCurrentArea && !hasOpposite)) &&
    (!currentChange || currentChange.status === "A" || currentChange.status === "M") &&
    visible?.kind === "ready" &&
    // Untracked binaries have a null patch. For tracked files Git reports no line
    // counts and a localized binary marker. Preserve real hunks and empty diffs.
    (visible.patch === null ||
      (visible.patch !== "" &&
        !parsed?.hunks.length &&
        currentChange?.additions === null &&
        currentChange.deletions === null));

  const refreshError =
    visible?.kind === "ready" && resource.error ? (
      <div className="preview-banner preview-error-bar" role="alert">
        <Icon name="info" cls="sm" />
        <span className="preview-banner-text">{t("diff.refreshFailed", { message: resource.error })}</span>
        <button type="button" className="btn xs ghost" disabled={!live} onClick={reload}>
          {t("common.retry")}
        </button>
      </div>
    ) : null;

  if (previewWorkingFile) {
    return (
      <div ref={rootRef} className="file-preview diff-view" tabIndex={-1}>
        {refreshError}
        <FileView
          key={path}
          ws={ws}
          path={path}
          {...(paneId ? { paneId } : {})}
          embedded={{ navigation: { controls: changeControls, openMenu: openDiffMenu } }}
        />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="file-preview diff-view" tabIndex={-1}>
      {resource.refreshing ? <div className="swr-bar" aria-hidden="true" /> : null}
      <div className="fv-head">
        <span className="fv-icon" aria-hidden="true">
          <FileIcon name={name} />
        </span>
        <span className="fv-path" title={path}>
          {dir ? <span className="fv-dir">{dir}</span> : null}
          <FileNameCopyButton name={name} resetKey={currentTabKey} />
        </span>
        {commit ? (
          <span className="tag mono diff-commit-tag" title={commitDetail.data?.subject ?? commit}>
            {commitDetail.data?.shortHash ?? commit.slice(0, 7)}
          </span>
        ) : !canWrite || !currentEntry ? (
          <span className={`tag diff-area-tag is-${area}`}>{t(`changes.${area}`)}</span>
        ) : null}
        {parsed && (parsed.additions > 0 || parsed.deletions > 0) ? (
          <span className="diff-stat-pill">
            <span className="diffn num">
              {parsed.additions > 0 ? <span className="p">+{parsed.additions}</span> : null}
              {parsed.deletions > 0 ? <span className="m">−{parsed.deletions}</span> : null}
            </span>
          </span>
        ) : null}
        {changeControls}
        <button
          type="button"
          className="ibtn"
          data-tip={t("common.more")}
          aria-label={t("common.more")}
          aria-haspopup="menu"
          onPointerEnter={() => prefetchWorkspaceFile(host, ws, path, { priority: "hover" })}
          onClick={(e) => openDiffMenu(e.currentTarget)}
        >
          <Icon name="more" cls="sm" />
        </button>
      </div>

      {searchOpen && parsed && parsed.hunks.length > 0 ? (
        <div className="preview-subbar">
          <label className="preview-search-box">
            <Icon name="search" cls="sm" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              placeholder={t("diff.searchPlaceholder")}
              aria-label={t("preview.find")}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  setSearchOpen(false);
                  setSearchQuery("");
                }
              }}
            />
          </label>
          <span className="preview-meta num">
            {searchQuery.trim()
              ? searchMatches.length > 0
                ? t("diff.matchCount", { current: searchIdx + 1, total: searchMatches.length })
                : t("right.noMatch")
              : ""}
          </span>
          <button
            type="button"
            className="ibtn sm"
            disabled={!searchMatches.length}
            aria-label={t("preview.findPrevious")}
            onClick={() => stepSearch(-1)}
          >
            <Icon name="chev" cls="sm preview-prev" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            disabled={!searchMatches.length}
            aria-label={t("preview.findNext")}
            onClick={() => stepSearch(1)}
          >
            <Icon name="chev" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("common.close")}
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      ) : null}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: captures diff line selection for Agent handoff */}
      <div ref={scrollRef} className="change-diff" data-wrap={wrap ? "true" : undefined} onMouseUp={syncDiffSelection}>
        {!live ? (
          <div className="empty-note" role="status">
            {t("changes.offline")}
          </div>
        ) : null}
        {refreshError}
        {visible?.kind === "ready" ? (
          visible.patch && parsed ? (
            parsed.hunks.length > 0 ? (
              <VirtualizedDiff
                ref={diffRef}
                parsed={parsed}
                path={path}
                layout={effectiveLayout}
                wrap={wrap}
                scrollRef={scrollRef}
                searchQuery={searchOpen ? searchQuery : ""}
                activeMatchIndex={searchIdx}
                onSearchMatchesChange={handleMatchesChange}
                onActiveHunkChange={setActiveHunk}
                onOpenLine={openAtLine}
                onSendHunk={canSendToAgent ? handleSendHunk : undefined}
                truncatedLabel={t("changes.diffLimited", { n: DISPLAY_LINES })}
              />
            ) : (
              <RawPatchFallback patch={visible.patch} />
            )
          ) : (
            <EmptyState
              surface="stage"
              scene={visible.patch === null ? "files" : "changes-clean"}
              tone={visible.patch === null ? "brand" : "accepted"}
              title={t(visible.patch === null ? "changes.diffUnavailable" : "changes.diffEmpty")}
              actions={
                visible.patch === null && !isCommitDiff && currentEntry?.status !== "D" ? (
                  <button type="button" className="btn sm" onClick={() => openAtLine()}>
                    <Icon name="file" cls="sm" />
                    {t("changes.openFile")}
                  </button>
                ) : visible.patch !== null && hasOpposite ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => openChangedEntry({ area: oppositeArea, path })}
                  >
                    <Icon name="compare" cls="sm" />
                    {t(oppositeArea === "staged" ? "changes.viewOppositeStaged" : "changes.viewOppositeUnstaged")}
                  </button>
                ) : undefined
              }
            />
          )
        ) : visible?.kind === "error" ? (
          <EmptyState
            surface="stage"
            scene="error"
            tone="error"
            title={t("file.error")}
            body={visible.message}
            actions={
              <button type="button" className="btn sm" disabled={!live} onClick={reload}>
                {t("common.retry")}
              </button>
            }
          />
        ) : live ? (
          <PreviewStatus skeletonKind="code" />
        ) : null}
      </div>

      {canSendToAgent ? (
        <SelectionHandoffBar
          selection={diffSelection?.payload ?? null}
          anchorRect={diffSelection?.rect ?? null}
          containerRef={rootRef}
          paneId={paneId}
          quickAskSeq={quickAskSeq}
          onDelivered={() => {
            setDiffSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
          onDismiss={() => {
            setDiffSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
        />
      ) : null}
    </div>
  );
}

function RawPatchFallback({ patch }: { patch: string }) {
  const seen = new Map<string, number>();
  const lines = patch
    .replace(/\n$/, "")
    .split("\n", DISPLAY_LINES)
    .map((text) => {
      const count = (seen.get(text) ?? 0) + 1;
      seen.set(text, count);
      return { key: count === 1 ? text : `${text}#${count}`, text };
    });
  return (
    <pre className="change-patch">
      {lines.map((line) => (
        <span key={line.key} data-tone="meta">
          {line.text || " "}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}
