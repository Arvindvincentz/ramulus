// Shared Tier-4 frosted glass selection handoff bar, target Agent picker menu builder,
// and inline Quick Ask surface for Source, Markdown Preview, Diff, and JSON file viewers.
// Desktop floats beside the active selection (clamped inside pane bounds);
// Touch / mobile docks cleanly at the bottom of the pane to avoid OS native selection callouts.

import { isActiveAgentState, isHostFsWorkspaceId } from "@ramulus/core";
import { type CSSProperties, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyUriItem, referenceCopyItem } from "../../model/entity-copy.ts";
import { fileReferenceUri } from "../../model/file-reference.ts";
import "./preview.css";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, FileIcon, Icon } from "../../icons.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { useFormTier, useShell } from "../../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../../shell/environment.ts";
import { type UiState, useOptionalUi, useShortcutChord } from "../../state/ui-store.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import {
  deliverSelectionToTarget,
  type FileSelectionPayload,
  formatSelectionCopyRef,
  formatSelectionRangeLabel,
  type HandoffTarget,
  quickAskWithSelection,
  type ResolvedHandoffTargets,
  rememberHandoffTarget,
  resolveHandoffTargets,
  shortTargetLabel,
  useHandoffMemoryVersion,
} from "../model/selection-handoff.ts";

export interface SelectionAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const EMPTY_GROUPS: UiState["groups"] = {};
const EMPTY_DRAFTS: UiState["drafts"] = {};
const EMPTY_DRAFT_MATERIALS: UiState["draftMaterials"] = {};
const EMPTY_COMP: UiState["comp"] = {};
const EMPTY_SUBMISSIONS: UiState["submissions"] = {};

/** Reactive hook resolving live HandoffTargets for a file pane. */
export function useSelectionTargets(api: ShellApi, sourceWorkspaceId: string, paneId?: string): ResolvedHandoffTargets {
  const agents = useHostTree((s) => s.agents);
  const workspaces = useHostTree((s) => s.workspaces);
  const specs = useHostTree((s) => s.specs);
  const allCompanions = useHostTree((s) => s.allCompanions ?? s.companions);
  const primaryCompanionId = useHostTree((s) => s.primaryCompanionId);
  const groups = useOptionalUi((s) => s.groups, EMPTY_GROUPS);
  const ws = useOptionalUi((s) => s.ws, null);
  const dest = useOptionalUi((s) => s.dest, "workbench");
  const drafts = useOptionalUi((s) => s.drafts, EMPTY_DRAFTS);
  const draftMaterials = useOptionalUi((s) => s.draftMaterials, EMPTY_DRAFT_MATERIALS);
  const comp = useOptionalUi((s) => s.comp, EMPTY_COMP);
  const submissions = useOptionalUi((s) => s.submissions, EMPTY_SUBMISSIONS);
  const memVersion = useHandoffMemoryVersion();

  return useMemo(() => {
    // Depend explicitly on reactive store slices so target routing updates live across pane/agent/draft changes.
    void agents;
    void workspaces;
    void specs;
    void allCompanions;
    void primaryCompanionId;
    void groups;
    void ws;
    void dest;
    void drafts;
    void draftMaterials;
    void comp;
    void submissions;
    void memVersion;
    return resolveHandoffTargets(api, sourceWorkspaceId, paneId);
  }, [
    agents,
    allCompanions,
    api,
    comp,
    dest,
    draftMaterials,
    drafts,
    groups,
    memVersion,
    paneId,
    primaryCompanionId,
    sourceWorkspaceId,
    specs,
    submissions,
    workspaces,
    ws,
  ]);
}

function targetStatusTone(target: HandoffTarget): "running" | "attention" | "error" | "idle" | "draft" | "companion" {
  if (target.kind === "companion") return "companion";
  if (target.kind === "draft" || target.kind === "new_agent") return "draft";
  if (target.state === "running" || target.state === "pending") return "running";
  if (target.state === "failed") return "error";
  if (target.state === "waiting" || target.state === "unknown" || target.state === "interrupted") return "attention";
  return "idle";
}

function targetSubLabel(target: HandoffTarget, t: ReturnType<typeof useT>): string {
  if (target.kind === "companion") return t("sel.target.companion", { name: target.name });
  if (target.kind === "new_agent") return t("sel.target.newSub");
  if (target.kind === "draft") {
    return target.inAdjacentPane ? t("sel.target.adjacentSub") : t("sel.target.draftSub");
  }
  const parts: string[] = [];
  if (target.inAdjacentPane) parts.push(t("sel.target.adjacentSub"));
  if (target.crossWorktree && target.branch) parts.push(t("sel.snippet.branchBadge", { branch: target.branch }));
  if (target.state === "running" || target.state === "pending") parts.push(t("sel.target.runningSub"));
  else if (target.state === "failed") parts.push(t("state.failed"));
  else if (target.state === "unknown") parts.push(t("state.unknown"));
  else if (target.state === "waiting") parts.push(t("sel.target.waitingSub"));
  else if (parts.length === 0) parts.push(t("sel.target.idleSub"));
  return parts.join(" · ");
}

function renderTargetMark(target: HandoffTarget) {
  if (target.kind === "companion") {
    return (
      <span className="sel-target-mark is-companion" aria-hidden="true">
        <Icon name="companion" cls="xs" />
      </span>
    );
  }
  if (target.kind === "new_agent") {
    return (
      <span className="sel-target-mark is-new" aria-hidden="true">
        <Icon name="plus" cls="xs" />
      </span>
    );
  }
  if (target.kind === "draft") {
    return (
      <span className="sel-target-mark is-draft" aria-hidden="true">
        <Icon name="edit" cls="xs" />
      </span>
    );
  }
  const tone = targetStatusTone(target);
  return (
    <span className="sel-target-mark is-agent" aria-hidden="true">
      <ExecLogo executor={target.executor} />
      <span className={`sel-status-dot is-${tone}`} />
    </span>
  );
}

function selectionUri(selection: FileSelectionPayload) {
  if (!selection.fromLine || isHostFsWorkspaceId(selection.sourceWorkspaceId) || selection.origin === "diff")
    return undefined;
  return fileReferenceUri({
    kind: "file",
    workspaceId: selection.sourceWorkspaceId,
    path: selection.path,
    line: selection.fromLine,
    endLine: selection.toLine,
  });
}

export function selectionCopyItems(api: ShellApi, selection: FileSelectionPayload): MenuItem[] {
  const uri = selectionUri(selection);
  return [referenceCopyItem(api, formatSelectionCopyRef(selection), uri), ...(uri ? [copyUriItem(api, uri)] : [])];
}

/**
 * Builds grouped MenuItem[] for selecting a target Agent/Draft/Companion to receive a FileSelectionPayload.
 * Shared across the floating split button, context menus, and Diff hunk actions.
 */
export function buildSelectionTargetMenuItems(opts: {
  api: ShellApi;
  selection: FileSelectionPayload;
  resolved: ResolvedHandoffTargets;
  paneId?: string | undefined;
  onSelectTarget: (target: HandoffTarget, extra?: { stayInFile?: boolean }) => void;
  onOpenAnnotate?: (() => void) | undefined;
  onOpenQuickAsk?: (() => void) | undefined;
  onCopyRef?: (() => void) | undefined;
  includeAuxiliary?: boolean | undefined;
}): MenuItem[] {
  const {
    api,
    selection,
    resolved,
    onSelectTarget,
    onOpenAnnotate,
    onOpenQuickAsk,
    onCopyRef,
    includeAuxiliary = true,
  } = opts;
  const t = api.t;
  const items: MenuItem[] = [];
  const defaultId = resolved.defaultTarget?.id;

  const adjacent = resolved.targets.filter((x) => (x.kind === "agent" || x.kind === "draft") && x.inAdjacentPane);
  const openTabs = resolved.targets.filter(
    (x) => (x.kind === "agent" || x.kind === "draft") && x.inOpenTab && !x.inAdjacentPane,
  );
  const recentSameWs = resolved.targets.filter(
    (x) => x.kind === "agent" && !x.inOpenTab && !x.inAdjacentPane && !x.crossWorktree,
  );
  const worktreeAgents = resolved.targets.filter(
    (x) => x.kind === "agent" && !x.inOpenTab && !x.inAdjacentPane && x.crossWorktree,
  );
  const others = resolved.targets.filter((x) => x.kind === "new_agent" || x.kind === "companion");

  const appendGroup = (groupTitle: string, list: HandoffTarget[]) => {
    if (list.length === 0) return;
    if (items.length > 0) items.push({ sep: true });
    items.push({ group: groupTitle });
    for (const target of list) {
      items.push({
        label: shortTargetLabel(target, t),
        sub: targetSubLabel(target, t),
        mark: renderTargetMark(target),
        checked: target.id === defaultId,
        run: () =>
          target.kind === "companion"
            ? api.requestCompanionPreview(() => onSelectTarget(target))
            : onSelectTarget(target),
      });
    }
  };

  appendGroup(t("sel.group.adjacent"), adjacent);
  appendGroup(t("sel.group.open"), openTabs);
  appendGroup(t("sel.group.recent"), recentSameWs);
  appendGroup(t("sel.group.worktrees"), worktreeAgents);
  appendGroup(t("sel.group.other"), others);

  if (includeAuxiliary) {
    if (items.length > 0) items.push({ sep: true });
    if (resolved.defaultTarget) {
      const defTarget = resolved.defaultTarget;
      items.push({
        label: t("sel.addAndStay"),
        sub: shortTargetLabel(defTarget, t),
        icon: "plus",
        run: () => onSelectTarget(defTarget, { stayInFile: true }),
      });
    }
    if (onOpenAnnotate && resolved.defaultTarget) {
      items.push({
        label: t("sel.annotate"),
        icon: "annotate",
        run: onOpenAnnotate,
      });
    }
    if (onOpenQuickAsk && resolved.defaultTarget) {
      items.push({
        label: t("sel.askInline"),
        icon: "comment",
        run: onOpenQuickAsk,
      });
    }
    if (onCopyRef) {
      const [copy, ...links] = selectionCopyItems(api, selection);
      items.push({ ...copy, run: onCopyRef }, ...links);
    }
  }

  return items;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function SelectionHandoffBar({
  selection,
  anchorRect,
  containerRef,
  paneId,
  quickAskSeq = 0,
  annotateSeq = 0,
  onDelivered,
  onDismiss,
}: {
  selection: FileSelectionPayload | null;
  /** Viewport coordinates of the active selection (used for desktop floating placement). */
  anchorRect?: SelectionAnchorRect | null | undefined;
  /** Bounding container element (the preview root) inside which the bar clamps cleanly. */
  containerRef: RefObject<HTMLElement | null>;
  paneId?: string | undefined;
  /** Incrementing signal from keyboard shortcut (`file-quick-ask`) to open inline Quick Ask. */
  quickAskSeq?: number | undefined;
  /** Incrementing signal from context menu to open inline Annotate card. */
  annotateSeq?: number | undefined;
  onDelivered?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const sendKbd = useShortcutChord("file-send-selection");
  const askKbd = useShortcutChord("file-quick-ask");
  const isTouchDock =
    tier === "mobile" || env.input.primaryPointer === "coarse" || env.input.keyboardMode === "virtual";

  const sourceWsId = selection?.sourceWorkspaceId ?? "";
  const resolved = useSelectionTargets(api, sourceWsId, paneId);
  const activeTarget = resolved.defaultTarget;

  const [cardMode, setCardMode] = useState<"none" | "ask" | "annotate">("none");
  const cardOpen = cardMode !== "none";
  const [askText, setAskText] = useState("");
  const [askSending, setAskSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const askInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAskSeqRef = useRef(quickAskSeq);
  const lastAnnotateSeqRef = useRef(annotateSeq);

  // Close Quick Ask / Annotate cleanly when selection disappears.
  useEffect(() => {
    if (!selection) {
      setCardMode("none");
      setAskText("");
      setAskSending(false);
    }
  }, [selection]);

  // Open Quick Ask when triggered via keyboard shortcut or menu.
  useEffect(() => {
    if (quickAskSeq > lastAskSeqRef.current && selection && activeTarget) {
      lastAskSeqRef.current = quickAskSeq;
      setCardMode("ask");
    } else {
      lastAskSeqRef.current = quickAskSeq;
    }
  }, [activeTarget, quickAskSeq, selection]);

  // Open Annotate when triggered via context menu.
  useEffect(() => {
    if (annotateSeq > lastAnnotateSeqRef.current && selection && activeTarget) {
      lastAnnotateSeqRef.current = annotateSeq;
      setCardMode("annotate");
    } else {
      lastAnnotateSeqRef.current = annotateSeq;
    }
  }, [activeTarget, annotateSeq, selection]);

  useEffect(() => {
    if (cardMode === "none") return;
    const raf = requestAnimationFrame(() => askInputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [cardMode]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopyRef = useCallback(() => {
    if (!selection) return;
    const refStr = formatSelectionCopyRef(selection);
    referenceCopyItem(api, refStr, selectionUri(selection), () => {
      triggerHaptic(api.platform, api.ui, "light");
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }).run?.();
  }, [api, selection]);

  const handleDeliver = useCallback(
    (target: HandoffTarget, extra?: { stayInFile?: boolean; note?: string }) => {
      if (!selection) return;
      deliverSelectionToTarget(api, selection, target, {
        paneId,
        stayInFile: extra?.stayInFile,
        adjacentTabKey: resolved.adjacentTabKey,
        note: extra?.note,
      });
      setCardMode("none");
      setAskText("");
      onDelivered?.();
    },
    [api, onDelivered, paneId, resolved.adjacentTabKey, selection],
  );

  const openTargetMenu = useCallback(
    (anchorEl: HTMLElement) => {
      if (!selection) return;
      const items = buildSelectionTargetMenuItems({
        api,
        selection,
        resolved,
        paneId,
        onSelectTarget: (target, extra) => {
          if (cardOpen) {
            rememberHandoffTarget(selection.sourceWorkspaceId, resolved.adjacentTabKey, target);
          } else {
            handleDeliver(target, extra);
          }
        },
        onOpenAnnotate: cardOpen ? undefined : () => setCardMode("annotate"),
        onOpenQuickAsk: cardOpen ? undefined : () => setCardMode("ask"),
        onCopyRef: handleCopyRef,
        includeAuxiliary: !cardOpen,
      });
      if (items.length > 0) {
        api.overlays.menu(anchorEl, items, { align: "start", side: isTouchDock ? "top" : "bottom" });
      }
    },
    [api, cardOpen, handleCopyRef, handleDeliver, isTouchDock, paneId, resolved, selection],
  );

  const handleCardSubmit = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (!selection || !activeTarget || askSending) return;
      if (cardMode === "annotate") {
        const trimmed = askText.trim();
        handleDeliver(activeTarget, { stayInFile: true, ...(trimmed ? { note: trimmed } : {}) });
        return;
      }
      setAskSending(true);
      try {
        await quickAskWithSelection(api, selection, activeTarget, askText, {
          paneId,
          adjacentTabKey: resolved.adjacentTabKey,
        });
        setAskText("");
        setCardMode("none");
        onDelivered?.();
      } finally {
        setAskSending(false);
      }
    },
    [
      activeTarget,
      api,
      askSending,
      askText,
      cardMode,
      handleDeliver,
      onDelivered,
      paneId,
      resolved.adjacentTabKey,
      selection,
    ],
  );

  // Compute clamped container-relative coordinates on desktop.
  const floatingStyle = useMemo<CSSProperties | undefined>(() => {
    if (isTouchDock || !anchorRect) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;
    const box = container.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return undefined;

    const pad = 8;
    const availW = Math.max(0, box.width - pad * 2);
    const estW = Math.min(cardOpen ? 420 : 410, availW);
    const estH = cardOpen ? 96 : 36;

    const rawCenterX = (anchorRect.left + anchorRect.right) / 2 - box.left;
    const minCenter = estW / 2 + pad;
    const maxCenter = box.width - estW / 2 - pad;
    const clampedX = minCenter >= maxCenter ? box.width / 2 : clamp(rawCenterX, minCenter, maxCenter);

    const spaceAbove = anchorRect.top - box.top;
    const preferBelow = spaceAbove < estH + 14;
    const rawTop = preferBelow ? anchorRect.bottom - box.top + 8 : anchorRect.top - box.top - estH - 8;
    const clampedTop = clamp(rawTop, pad, Math.max(pad, box.height - estH - pad));

    return {
      left: `${Math.round(clampedX)}px`,
      top: `${Math.round(clampedTop)}px`,
    };
  }, [anchorRect, cardOpen, containerRef, isTouchDock]);

  if (!selection || !activeTarget) return null;

  const rangeLabel = formatSelectionRangeLabel(selection);
  const targetLabel = shortTargetLabel(activeTarget, t, true);
  const fullTargetLabel = shortTargetLabel(activeTarget, t, false);
  const copyRef = formatSelectionCopyRef(selection);
  const tone = targetStatusTone(activeTarget);
  const isLiveAgent =
    activeTarget.kind === "agent" &&
    (api.host.connectionForWorkspace?.(activeTarget.workspaceId) ?? api.host.getState().connection) === "live";
  const isAnnotateMode = cardMode === "annotate";
  const cardSubmitLabel = isAnnotateMode
    ? askText.trim()
      ? t("sel.annotateSave")
      : t("sel.addToChat")
    : isLiveAgent
      ? isActiveAgentState(activeTarget.state)
        ? t("sel.askQueue")
        : t("sel.askSend")
      : t("sel.askOpenDraft");
  const cardPlaceholder = isAnnotateMode
    ? t("sel.annotatePlaceholder")
    : t("sel.askPlaceholder", { target: targetLabel });

  const surfaceCls = isTouchDock || !floatingStyle ? "sel-handoff-dock" : "sel-handoff-float";

  return (
    <div
      className={`${surfaceCls}${cardOpen ? " is-asking" : ""}`}
      style={floatingStyle}
      role="toolbar"
      aria-label={t("sel.sendSelectionToAgent")}
      onMouseDown={(e) => {
        // Keep CodeMirror / DOM text selection alive while clicking toolbar controls.
        if (!cardOpen) e.preventDefault();
      }}
    >
      {cardOpen ? (
        <form className="sel-ask-card" onSubmit={(e) => void handleCardSubmit(e)}>
          <div className="sel-ask-head">
            <span className="sel-ask-source">
              {isAnnotateMode ? (
                <Icon name="annotate" cls="xs sel-ask-mode-ic" />
              ) : (
                <span className="sel-ask-file-ic" aria-hidden="true">
                  <FileIcon name={selection.name} />
                </span>
              )}
              <span className="ell">{selection.name}</span>
              {rangeLabel ? <span className="sel-handoff-loc num">{rangeLabel}</span> : null}
            </span>
            <button
              type="button"
              className="sel-ask-target-btn"
              aria-haspopup="menu"
              aria-label={t("sel.pickTarget")}
              onClick={(e) => openTargetMenu(e.currentTarget)}
            >
              <span className={`sel-status-dot is-${tone}`} aria-hidden="true" />
              <span className="ell">{targetLabel}</span>
              <Icon name="down" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn xs"
              aria-label={t("common.close")}
              onClick={() => {
                setCardMode("none");
                onDismiss?.();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
          <div className="sel-ask-row">
            <input
              ref={askInputRef}
              className="sel-ask-input"
              value={askText}
              disabled={askSending}
              placeholder={cardPlaceholder}
              aria-label={cardPlaceholder}
              onChange={(e) => setAskText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setCardMode("none");
                  onDismiss?.();
                }
              }}
            />
            <button
              type="submit"
              className="btn xs primary sel-ask-submit"
              disabled={askSending || (!isAnnotateMode && isLiveAgent && !askText.trim())}
            >
              {askSending ? (
                <span className="spin" />
              ) : (
                <Icon name={isAnnotateMode ? (askText.trim() ? "annotate" : "quote") : "up"} cls="xs" />
              )}
              <span>{cardSubmitLabel}</span>
            </button>
          </div>
        </form>
      ) : (
        <div className="sel-handoff-pill">
          <div className="sel-handoff-split">
            <button
              type="button"
              className="sel-handoff-main"
              data-tip={
                isTouchDock ? undefined : `${t("sel.addTo", { target: fullTargetLabel })} · ${t("sel.addAndStayHint")}`
              }
              data-kbd={isTouchDock ? undefined : sendKbd}
              onClick={(e) => handleDeliver(activeTarget, { stayInFile: e.altKey })}
            >
              <span className="sel-handoff-ic" aria-hidden="true">
                {activeTarget.kind === "companion" ? (
                  <Icon name="companion" cls="xs" />
                ) : activeTarget.kind === "agent" ? (
                  <span className={`sel-status-dot is-${tone}`} />
                ) : (
                  <Icon name="agent" cls="xs" />
                )}
              </span>
              <span className="sel-handoff-label ell">{t("sel.addTo", { target: targetLabel })}</span>
              {rangeLabel ? <span className="sel-handoff-loc num">{rangeLabel}</span> : null}
            </button>
            <button
              type="button"
              className="sel-handoff-caret"
              aria-haspopup="menu"
              aria-label={t("sel.pickTarget")}
              data-tip={isTouchDock ? undefined : t("sel.pickTarget")}
              onClick={(e) => openTargetMenu(e.currentTarget)}
            >
              <Icon name="down" cls="xs" />
            </button>
          </div>

          <span className="sel-handoff-sep" aria-hidden="true" />

          <button
            type="button"
            className="sel-handoff-act"
            aria-label={t("sel.annotate")}
            data-tip={isTouchDock ? undefined : t("sel.annotate")}
            onClick={() => setCardMode("annotate")}
          >
            <Icon name="annotate" cls="xs" />
            {!isTouchDock ? <span className="sel-handoff-act-lbl">{t("sel.annotate")}</span> : null}
          </button>

          <button
            type="button"
            className="sel-handoff-act"
            aria-label={t("sel.askInline")}
            data-tip={isTouchDock ? undefined : t("sel.askInline")}
            data-kbd={isTouchDock ? undefined : askKbd}
            onClick={() => setCardMode("ask")}
          >
            <Icon name="comment" cls="xs" />
            {!isTouchDock ? <span className="sel-handoff-act-lbl">{t("sel.askInline")}</span> : null}
          </button>

          <button
            type="button"
            className="sel-handoff-act is-icon"
            data-copied={copied ? "true" : undefined}
            aria-label={t("sel.copyRefWithLoc", { ref: copyRef })}
            data-tip={isTouchDock ? undefined : t("sel.copyRefWithLoc", { ref: copyRef })}
            onClick={handleCopyRef}
          >
            <span className="copy-morph" data-copied={copied ? "true" : undefined} aria-hidden="true">
              <span className="copy-ic is-copy">
                <Icon name="copy" cls="xs" />
              </span>
              <span className="copy-ic is-check">
                <Icon name="check" cls="xs" />
              </span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
