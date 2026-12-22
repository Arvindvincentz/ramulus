// Unified floating text-selection toolbar & inline Annotate / Ask-in-fork surface for
// Conversation, History Preview, and Companion streams.
// Reuses Ramulus's Tier-4 frosted glass `.sel-handoff-*` / `.sel-ask-*` primitives:
// desktop floats clamped beside the selection; touch/mobile docks cleanly above the composer.
import { type CSSProperties, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./preview/preview.css";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { extractCleanTextFromRange } from "../markdown.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import type { DraftMaterial } from "../state/draft-store.ts";
import { newId } from "../state/ui-store.ts";
import { writeClipboardText } from "./actions.tsx";
import { MAX_STORED_SNIPPET_CHARS, pulseDraftMaterial } from "./model/selection-handoff.ts";
import type { SelectionAnchorRect } from "./preview/SelectionHandoffBar.tsx";

export type ThreadSelectionSurface = "conversation" | "history" | "companion";

export interface ThreadSelectionQuote {
  text: string;
  turnId?: string | null | undefined;
  turnIndex?: number | null | undefined;
  role?: "user" | "assistant" | "companion" | null | undefined;
  messageId?: string | null | undefined;
}

const EXCLUDED_SELECTION_SELECTOR =
  'input, textarea, [contenteditable="true"], .composer, .sel-handoff-float, .sel-handoff-dock, .pop, .menu, .conv-findbar, .hist-prev-top';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function summarizeQuoteExcerpt(text: string, maxChars = 34): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  if (singleLine.length <= maxChars) return `“${singleLine}”`;
  return `“${singleLine.slice(0, maxChars - 1).trimEnd()}…”`;
}

/**
 * Builds a structured quote/annotation DraftMaterial from a selected passage in
 * Conversation, History Preview, or Companion.
 */
export function buildQuoteSnippetMaterial(opts: {
  surface: ThreadSelectionSurface;
  quote: ThreadSelectionQuote;
  note?: string | null | undefined;
  agentId?: string | null | undefined;
  agentTitle?: string | null | undefined;
  fallbackName?: string | undefined;
}): Extract<DraftMaterial, { kind: "snippet" }> {
  const rawText = opts.quote.text.replace(/\r\n?/g, "\n").trim();
  const content = rawText.slice(0, MAX_STORED_SNIPPET_CHARS);
  const trimmedNote = opts.note?.trim() || undefined;
  const excerptName = summarizeQuoteExcerpt(content) || opts.fallbackName || "Quote";

  return {
    id: newId("snip"),
    kind: "snippet",
    name: excerptName,
    content,
    sourceKind: opts.surface,
    ...(opts.agentId ? { sourceAgentId: opts.agentId } : {}),
    ...(opts.agentTitle ? { sourceAgentTitle: opts.agentTitle } : {}),
    ...(opts.quote.turnId ? { sourceTurnId: opts.quote.turnId } : {}),
    ...(opts.quote.turnIndex != null && opts.quote.turnIndex > 0 ? { sourceTurnIndex: opts.quote.turnIndex } : {}),
    ...(opts.quote.role ? { sourceRole: opts.quote.role } : {}),
    ...(opts.quote.messageId ? { sourceMessageId: opts.quote.messageId } : {}),
    ...(trimmedNote ? { note: trimmedNote } : {}),
    lineCount: content ? content.split("\n").length : 0,
    pasteMode: "text",
  };
}

/**
 * Attaches a quote snippet chip to a Composer target key with deduplication,
 * in-place annotation updates, and chip arrival pulse feedback.
 */
export function attachQuoteToTarget(
  api: ShellApi,
  targetKey: string,
  material: Extract<DraftMaterial, { kind: "snippet" }>,
): { materialId: string; duplicate: boolean; updatedNote: boolean } {
  const existing = api.ui.getState().draftMaterials[targetKey] ?? [];
  const dup = existing.find(
    (m): m is Extract<DraftMaterial, { kind: "snippet" }> =>
      m.kind === "snippet" &&
      !m.sourcePath &&
      m.sourceKind === material.sourceKind &&
      m.sourceTurnId === material.sourceTurnId &&
      m.content === material.content,
  );
  const trimmedNote = material.note?.trim() || undefined;
  const updatedNote = Boolean(dup && trimmedNote);
  const finalId = dup ? dup.id : material.id;

  if (!dup) {
    api.ui.getState().set((s) => ({
      draftMaterials: {
        ...s.draftMaterials,
        [targetKey]: [...(s.draftMaterials[targetKey] ?? []), material],
      },
    }));
  } else if (trimmedNote) {
    api.ui.getState().set((s) => ({
      draftMaterials: {
        ...s.draftMaterials,
        [targetKey]: (s.draftMaterials[targetKey] ?? []).map((item) =>
          item.id === dup.id && item.kind === "snippet" ? { ...item, note: trimmedNote } : item,
        ),
      },
    }));
  }

  pulseDraftMaterial(targetKey, finalId);
  triggerHaptic(api.platform, api.ui, "light");
  return { materialId: finalId, duplicate: Boolean(dup), updatedNote };
}

function elementOfNode(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function resolveQuoteProvenance(
  range: Range,
  surface: ThreadSelectionSurface,
  resolveTurnIndex?: (turnId: string) => number | null,
): Omit<ThreadSelectionQuote, "text"> {
  const startEl = elementOfNode(range.startContainer) ?? elementOfNode(range.commonAncestorContainer);
  if (!startEl) return {};

  if (surface === "conversation") {
    const msgEl = startEl.closest<HTMLElement>("[data-msg-turn-id]");
    const turnId = msgEl?.dataset.msgTurnId ?? null;
    const rawRole = msgEl?.dataset.msgRole;
    const role: "user" | "assistant" | null =
      rawRole === "user" ? "user" : rawRole === "agent" || rawRole === "assistant" ? "assistant" : null;
    const turnIndex = turnId && resolveTurnIndex ? resolveTurnIndex(turnId) : null;
    return {
      turnId,
      turnIndex,
      role,
      messageId: msgEl?.dataset.msgEntryId ?? null,
    };
  }

  if (surface === "history") {
    const turnEl = startEl.closest<HTMLElement>("[data-hist-turn]");
    const itemEl = startEl.closest<HTMLElement>("[data-hist-item]");
    const turnId = turnEl?.dataset.histTurnId ?? null;
    const rawIdx = turnEl?.dataset.histTurn;
    const parsedIdx = rawIdx ? Number.parseInt(rawIdx, 10) : Number.NaN;
    const role: "user" | "assistant" | null = itemEl?.classList.contains("is-user")
      ? "user"
      : itemEl?.classList.contains("is-assistant")
        ? "assistant"
        : null;
    return {
      turnId,
      turnIndex: Number.isFinite(parsedIdx) && parsedIdx > 0 ? parsedIdx : null,
      role,
      messageId: itemEl?.dataset.histItem ?? null,
    };
  }

  const msgEl = startEl.closest<HTMLElement>("[data-companion-msg-id]");
  const rawRole = msgEl?.dataset.companionRole;
  const role: "user" | "companion" | null = rawRole === "user" ? "user" : rawRole === "companion" ? "companion" : null;
  return {
    role,
    messageId: msgEl?.dataset.companionMsgId ?? null,
  };
}

export function ThreadSelectionBar({
  containerRef,
  scrollRef,
  surface,
  onAddToChat,
  onAskInFork,
  resolveTurnIndex,
  resolveForkStrategyBadge,
  disabled = false,
}: {
  /** Positioned container inside which the desktop floating pill clamps cleanly. */
  containerRef: RefObject<HTMLElement | null>;
  /** Scrollable message region inside which selections are tracked. */
  scrollRef: RefObject<HTMLElement | null>;
  surface: ThreadSelectionSurface;
  onAddToChat: (quote: ThreadSelectionQuote, note?: string) => void;
  onAskInFork?: ((quote: ThreadSelectionQuote, question: string) => Promise<void>) | undefined;
  resolveTurnIndex?: ((turnId: string) => number | null) | undefined;
  resolveForkStrategyBadge?: ((quote: ThreadSelectionQuote) => string | null) | undefined;
  disabled?: boolean | undefined;
}) {
  const api = useShell();
  const t = useT();
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const isTouchDock =
    tier === "mobile" || env.input.primaryPointer === "coarse" || env.input.keyboardMode === "virtual";

  const [active, setActive] = useState<{
    quote: ThreadSelectionQuote;
    rect: SelectionAnchorRect | null;
  } | null>(null);
  const [cardMode, setCardMode] = useState<"none" | "annotate" | "fork">("none");
  const cardOpen = cardMode !== "none";
  const [inputText, setInputText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);

  const cardModeRef = useRef(cardMode);
  cardModeRef.current = cardMode;
  const hasSelection = active !== null;
  const inputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSelectionState = useCallback((collapseDom = false) => {
    setCardMode("none");
    setInputText("");
    setSubmitting(false);
    setActive(null);
    if (collapseDom && typeof window !== "undefined") {
      window.getSelection()?.removeAllRanges();
    }
  }, []);

  const syncSelection = useCallback(() => {
    if (disabled) {
      setActive((prev) => (prev === null ? prev : null));
      return;
    }
    // Keep the active quote frozen while the user is typing in Annotate or Ask-in-fork.
    if (cardModeRef.current !== "none") return;

    const scroller = scrollRef.current;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (!scroller || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setActive((prev) => (prev === null ? prev : null));
      return;
    }
    if (!scroller.contains(sel.anchorNode) || !scroller.contains(sel.focusNode)) {
      setActive((prev) => (prev === null ? prev : null));
      return;
    }

    const anchorEl = elementOfNode(sel.anchorNode);
    const focusEl = elementOfNode(sel.focusNode);
    if (anchorEl?.closest(EXCLUDED_SELECTION_SELECTOR) || focusEl?.closest(EXCLUDED_SELECTION_SELECTOR)) {
      setActive((prev) => (prev === null ? prev : null));
      return;
    }

    const range = sel.getRangeAt(0);
    const rawClean = extractCleanTextFromRange(range).replace(/\r\n?/g, "\n").trim();
    if (rawClean.length < 2) {
      setActive((prev) => (prev === null ? prev : null));
      return;
    }

    const rect = range.getBoundingClientRect();
    const hasRect = rect.width > 0 || rect.height > 0;
    const provenance = resolveQuoteProvenance(range, surface, resolveTurnIndex);
    setActive({
      quote: {
        text: rawClean.slice(0, MAX_STORED_SNIPPET_CHARS),
        ...provenance,
      },
      rect: hasRect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
    });
  }, [disabled, resolveTurnIndex, scrollRef, surface]);

  // Listen to pointer-up, key-up, selectionchange, and scroll inside the message region.
  useEffect(() => {
    if (disabled || typeof document === "undefined") {
      setActive(null);
      setCardMode("none");
      return;
    }
    const scroller = scrollRef.current;
    let selTimer: ReturnType<typeof setTimeout> | null = null;
    let rafId: number | null = null;

    const scheduleImmediate = () => {
      if (cardModeRef.current !== "none") return;
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncSelection();
      });
    };

    const onSelectionChange = () => {
      if (cardModeRef.current !== "none") return;
      if (selTimer) clearTimeout(selTimer);
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setActive((prev) => (prev === null ? prev : null));
        return;
      }
      selTimer = setTimeout(() => {
        selTimer = null;
        syncSelection();
      }, 90);
    };

    scroller?.addEventListener("mouseup", scheduleImmediate);
    scroller?.addEventListener("keyup", scheduleImmediate);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      scroller?.removeEventListener("mouseup", scheduleImmediate);
      scroller?.removeEventListener("keyup", scheduleImmediate);
      document.removeEventListener("selectionchange", onSelectionChange);
      if (selTimer) clearTimeout(selTimer);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [disabled, scrollRef, syncSelection]);

  // Reading the browser selection can flush layout. Only reposition an
  // existing toolbar, never poll selection on a streaming scroll.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (disabled || !hasSelection || cardOpen || !scroller) return;
    const onScroll = () => {
      if (cardModeRef.current !== "none") return;
      const sel = window.getSelection();
      const container = containerRef.current;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !container) {
        setActive((prev) => (prev === null ? prev : null));
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const box = container.getBoundingClientRect();
      if (rect.bottom < box.top || rect.top > box.bottom) {
        setActive((prev) => (prev === null ? prev : null));
      } else if (rect.width > 0 || rect.height > 0) {
        setActive((prev) =>
          prev
            ? {
                ...prev,
                rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
              }
            : null,
        );
      }
    };

    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [cardOpen, containerRef, disabled, hasSelection, scrollRef]);

  // Dismiss on outside pointerdown or Escape.
  useEffect(() => {
    if (!active) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".sel-handoff-float, .sel-handoff-dock, .pop, .menu")) return;
      if (cardModeRef.current !== "none" || !scrollRef.current?.contains(target)) {
        clearSelectionState(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        clearSelectionState(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, clearSelectionState, scrollRef]);

  useEffect(() => {
    if (cardMode === "none") return;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [cardMode]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(() => {
    if (!active) return;
    void writeClipboardText(active.quote.text).then((ok) => {
      if (ok) {
        triggerHaptic(api.platform, api.ui, "light");
        setCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
        api.overlays.toast(t("msg.copied"), { kind: "ok", ms: 1600 });
      } else {
        api.overlays.toast(t("common.copyFailed"), { kind: "err" });
      }
    });
  }, [active, api.overlays, api.platform, api.ui, t]);

  const handleCardSubmit = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (!active || submitting) return;
      if (cardMode === "annotate") {
        const trimmed = inputText.trim();
        onAddToChat(active.quote, trimmed || undefined);
        clearSelectionState(true);
        return;
      }
      if (cardMode === "fork" && onAskInFork) {
        setSubmitting(true);
        try {
          await onAskInFork(active.quote, inputText.trim());
          clearSelectionState(true);
        } finally {
          setSubmitting(false);
        }
      }
    },
    [active, cardMode, clearSelectionState, inputText, onAddToChat, onAskInFork, submitting],
  );

  const floatingStyle = useMemo<CSSProperties | undefined>(() => {
    if (isTouchDock || !active?.rect) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;
    const box = container.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return undefined;

    const pad = 8;
    const availW = Math.max(0, box.width - pad * 2);
    const estW = Math.min(cardOpen ? 430 : onAskInFork ? 310 : 204, availW);
    const estH = cardOpen ? 96 : 36;

    const rawCenterX = (active.rect.left + active.rect.right) / 2 - box.left;
    const minCenter = estW / 2 + pad;
    const maxCenter = box.width - estW / 2 - pad;
    const clampedX = minCenter >= maxCenter ? box.width / 2 : clamp(rawCenterX, minCenter, maxCenter);

    const spaceAbove = active.rect.top - box.top;
    const preferBelow = spaceAbove < estH + 14;
    const rawTop = preferBelow ? active.rect.bottom - box.top + 8 : active.rect.top - box.top - estH - 8;
    const clampedTop = clamp(rawTop, pad, Math.max(pad, box.height - estH - pad));

    return {
      left: `${Math.round(clampedX)}px`,
      top: `${Math.round(clampedTop)}px`,
    };
  }, [active?.rect, cardOpen, containerRef, isTouchDock, onAskInFork]);

  if (!active || disabled) return null;

  const isForkMode = cardMode === "fork";
  const quoteExcerpt = summarizeQuoteExcerpt(active.quote.text, 44);
  const turnBadge = active.quote.turnIndex != null && active.quote.turnIndex > 0 ? `#T${active.quote.turnIndex}` : null;
  const forkBadge = isForkMode && resolveForkStrategyBadge ? resolveForkStrategyBadge(active.quote) : null;
  const surfaceCls = isTouchDock || !floatingStyle ? "sel-handoff-dock" : "sel-handoff-float";

  return (
    <div
      className={`${surfaceCls}${cardOpen ? " is-asking" : ""}`}
      style={floatingStyle}
      role="toolbar"
      aria-label={t("sel.barLabel")}
      onMouseDown={(e) => {
        if (!cardOpen) e.preventDefault();
      }}
    >
      {cardOpen ? (
        <form className="sel-ask-card" onSubmit={(e) => void handleCardSubmit(e)}>
          <div className="sel-ask-head">
            <span className="sel-ask-source">
              <Icon name={isForkMode ? "fork" : inputText.trim() ? "annotate" : "quote"} cls="xs sel-ask-mode-ic" />
              <span className="sel-quote-excerpt ell">{quoteExcerpt}</span>
              {turnBadge ? <span className="sel-handoff-loc num">{turnBadge}</span> : null}
            </span>
            {forkBadge ? <span className="sel-fork-badge">{forkBadge}</span> : null}
            <button
              type="button"
              className="ibtn xs"
              aria-label={t("common.close")}
              onClick={() => clearSelectionState(false)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
          <div className="sel-ask-row">
            <input
              ref={inputRef}
              className="sel-ask-input"
              value={inputText}
              disabled={submitting}
              placeholder={isForkMode ? t("sel.askInForkPlaceholder") : t("sel.annotatePlaceholder")}
              aria-label={isForkMode ? t("sel.askInForkPlaceholder") : t("sel.annotatePlaceholder")}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  clearSelectionState(false);
                }
              }}
            />
            <button type="submit" className="btn xs primary sel-ask-submit" disabled={submitting}>
              {submitting ? (
                <span className="spin" />
              ) : (
                <Icon name={isForkMode ? "fork" : inputText.trim() ? "annotate" : "quote"} cls="xs" />
              )}
              <span>
                {isForkMode
                  ? inputText.trim()
                    ? t("sel.askInForkSubmit")
                    : t("sel.askInForkOpen")
                  : inputText.trim()
                    ? t("sel.annotateSave")
                    : t("sel.addToChat")}
              </span>
            </button>
          </div>
        </form>
      ) : (
        <div className="sel-handoff-pill">
          <button
            type="button"
            className="sel-handoff-main is-standalone"
            aria-label={t("sel.addToChat")}
            onClick={(e) => {
              if (e.altKey) {
                onAddToChat(active.quote);
                clearSelectionState(true);
                return;
              }
              setCardMode("annotate");
            }}
          >
            <span className="sel-handoff-ic" aria-hidden="true">
              <Icon name="quote" cls="xs" />
            </span>
            <span className="sel-handoff-label ell">{t("sel.addToChat")}</span>
          </button>

          <span className="sel-handoff-sep" aria-hidden="true" />

          {onAskInFork ? (
            <button
              type="button"
              className="sel-handoff-act"
              aria-label={t("sel.askInFork")}
              data-tip={isTouchDock ? undefined : t("sel.askInFork")}
              onClick={() => setCardMode("fork")}
            >
              <Icon name="fork" cls="xs" />
              <span className="sel-handoff-act-lbl">{t("sel.askInFork")}</span>
            </button>
          ) : null}

          <button
            type="button"
            className="sel-handoff-act is-icon"
            data-copied={copied ? "true" : undefined}
            aria-label={t("common.copy")}
            data-tip={isTouchDock ? undefined : t("common.copy")}
            onClick={handleCopy}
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
