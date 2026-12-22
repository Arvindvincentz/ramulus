// Context-aware Keyboard Shortcuts Cheatsheet overlay (`⌘/`).
// Displays active pane/surface shortcuts at the top, followed by cleanly grouped global bindings.
// This dialog can open before the lazy Settings surface loads its styles.
import "../styles/settings.css";
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n.tsx";
import { ExecMark, Icon, Kbd } from "../icons.tsx";
import {
  effectiveChords,
  resolveShortcutEvent,
  SHORTCUT_GROUPS,
  SHORTCUT_SCOPE_LABEL,
  SHORTCUTS,
  type ShortcutDef,
  type ShortcutScope,
  shortcutLabel,
} from "../state/shortcuts.ts";
import { useUi } from "../state/ui-store.ts";
import { rubberBandOffset } from "../ui/BottomSheet.tsx";
import { useFormTier, useShell } from "./context.ts";
import { triggerHaptic } from "./environment.ts";

function activePaneScope(dest: string, tabKey: string | null): ShortcutScope | null {
  if (dest === "companion") return "conversation";
  if (dest === "computer") return "computer";
  if (!tabKey) return null;
  if (tabKey.startsWith("browser:")) return "browser";
  if (tabKey.startsWith("term:")) return "terminal";
  if (tabKey.startsWith("file:")) return "editor";
  if (tabKey.startsWith("computer:")) return "computer";
  if (tabKey.startsWith("agent:") || tabKey.startsWith("new:")) return "conversation";
  return null;
}

export function ShortcutCheatsheet() {
  const api = useShell();
  const t = useT();
  const mobileTier = useFormTier() === "mobile";
  const shortcuts = useUi((s) => s.prefs.shortcuts);
  const dest = useUi((s) => s.dest);
  const tabKey = api.activeKey();
  const ctxScope = activePaneScope(dest, tabKey);
  const veilRef = useRef<HTMLDivElement>(null);
  const dlgRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startY: number; lastY: number; lastTime: number; vy: number } | null>(
    null,
  );

  const close = useCallback(() => api.ui.getState().set(() => ({ cheatsheet: false })), [api.ui]);

  const resetDrag = () => {
    dragRef.current = null;
    if (dlgRef.current) {
      dlgRef.current.style.removeProperty("transform");
      dlgRef.current.style.removeProperty("transition");
    }
    if (veilRef.current) {
      veilRef.current.style.removeProperty("opacity");
      veilRef.current.style.removeProperty("transition");
    }
  };

  const onDragStart = (e: ReactPointerEvent<HTMLElement>) => {
    if (!mobileTier) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as Element | null)?.closest("button, a, input, select, textarea")) return;
    dragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: e.timeStamp || performance.now(),
      vy: 0,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture
    }
  };

  const onDragMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const now = e.timeStamp || performance.now();
    const dt = Math.max(1, now - d.lastTime);
    const instantV = (e.clientY - d.lastY) / dt;
    d.vy = d.vy * 0.35 + instantV * 0.65;
    d.lastY = e.clientY;
    d.lastTime = now;
    const rawDy = e.clientY - d.startY;
    const effDy = rawDy >= 0 ? rawDy : -rubberBandOffset(-rawDy) * 0.4;
    if (dlgRef.current) {
      dlgRef.current.style.transition = "none";
      dlgRef.current.style.transform = `translate3d(0, ${Math.round(effDy * 10) / 10}px, 0)`;
    }
    if (veilRef.current && rawDy > 0) {
      const h = Math.max(240, dlgRef.current?.offsetHeight || 420);
      veilRef.current.style.transition = "none";
      veilRef.current.style.opacity = Math.max(0.15, 1 - rawDy / h).toFixed(3);
    }
  };

  const onDragEnd = (e: ReactPointerEvent<HTMLElement>, cancelled = false) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dy = e.clientY - d.startY;
    const vy = d.vy;
    resetDrag();
    if (!cancelled && (dy > 100 || (vy > 0.55 && dy > 28))) {
      triggerHaptic(api.platform, api.ui, "light");
      close();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (
        e.key === "Escape" ||
        resolveShortcutEvent(e, shortcuts) === "shortcuts-cheatsheet" ||
        (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey)
      ) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close, shortcuts]);

  const contextItems = useMemo(() => {
    if (!ctxScope) return [];
    return SHORTCUTS.filter((def) => def.scope === ctxScope && effectiveChords(def.id, shortcuts).length > 0);
  }, [ctxScope, shortcuts]);

  const groups = useMemo(() => {
    return SHORTCUT_GROUPS.filter((g) => g.id !== "pane")
      .map((group) => ({
        ...group,
        title: t(group.label),
        items: SHORTCUTS.filter(
          (def) =>
            (def.id !== "new-window" || api.platform.desktop?.windows) &&
            def.group === group.id &&
            def.scope !== ctxScope &&
            effectiveChords(def.id, shortcuts).length > 0,
        ),
      }))
      .filter((g) => g.items.length > 0);
  }, [ctxScope, shortcuts, t, api.platform.desktop?.windows]);

  const renderRow = (def: ShortcutDef) => {
    const chords = effectiveChords(def.id, shortcuts).slice(0, 2);
    return (
      <div key={def.id} className="cs-row">
        <span className="cs-label">
          {def.executor ? <ExecMark executor={def.executor} /> : null}
          {shortcutLabel(def, t)}
        </span>
        <span className="cs-keys">
          {chords.map((chord, idx) => (
            <span key={chord} className="cs-chord-item">
              {idx > 0 ? (
                <span className="cs-or" aria-hidden="true">
                  /
                </span>
              ) : null}
              <Kbd k={chord} size="sm" />
            </span>
          ))}
        </span>
      </div>
    );
  };

  const modal = (
    <div
      ref={veilRef}
      className={`veil centered cs-veil${mobileTier ? " is-mobile-dlg" : ""}`}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={dlgRef}
        className={`dlg cs-dlg${mobileTier ? " is-mobile-sheet" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={t("keys.cheatsheet.title")}
      >
        {mobileTier ? (
          <div
            className="dlg-grab-zone"
            onPointerDown={onDragStart}
            onPointerMove={onDragMove}
            onPointerUp={(e) => onDragEnd(e, false)}
            onPointerCancel={(e) => onDragEnd(e, true)}
          >
            <div className="pop-grab" aria-hidden="true" />
          </div>
        ) : null}
        <div
          className="cs-head"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={(e) => onDragEnd(e, false)}
          onPointerCancel={(e) => onDragEnd(e, true)}
        >
          <div className="cs-title">
            <span className="cs-ic" aria-hidden="true">
              <Icon name="keyboard" cls="sm" />
            </span>
            <h2>{t("keys.cheatsheet.title")}</h2>
          </div>
          <div className="cs-head-acts">
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => {
                close();
                api.openSettings("keys");
              }}
            >
              <Icon name="sliders" cls="xs" />
              <span>{t("keys.cheatsheet.customize")}</span>
            </button>
            <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={close}>
              <Icon name="x" cls="sm" />
            </button>
          </div>
        </div>

        <div className="cs-body">
          {contextItems.length > 0 && ctxScope ? (
            <section className="cs-ctx">
              <div className="cs-sec-head">
                <span className="cs-ctx-badge">{t(SHORTCUT_SCOPE_LABEL[ctxScope])}</span>
                <span>{t("keys.cheatsheet.context")}</span>
              </div>
              <div className="cs-ctx-grid">{contextItems.map(renderRow)}</div>
            </section>
          ) : null}

          <div className="cs-grid">
            {groups.map((group) => (
              <section key={group.id} className="cs-sec">
                <h3 className="cs-sec-head">{group.title}</h3>
                <div className="cs-list">{group.items.map(renderRow)}</div>
              </section>
            ))}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
