// Collapsible, edge-draggable Mobile Floating Gesture Dock & Thumb-Zone Control Deck:
// - Resting frosted pill snaps to left/right edge and can be dragged vertically/horizontally so it never blocks remote UI
// - Expanded frosted bottom sheet morphs cleanly in AND out (persistent DOM with inert + spring/expo transitions)
// - Top grab handle supports live finger-follow swipe-down-to-collapse
// - Keeps keyboard and camera controls within thumb reach and expands remote shortcuts on demand
import type { ComputerModifierKey, ComputerSessionState, ComputerTouchMode } from "@ramulus/core";
import { type CSSProperties, type PointerEvent as RPointerEvent, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type RemoteOsKind, resolveRemoteOsKind } from "./host-helpers.ts";

export type StickyModifierState = "off" | "latched" | "locked";
export type StickyModifiersMap = Record<ComputerModifierKey, StickyModifierState>;

export const DEFAULT_STICKY_MODIFIERS: StickyModifiersMap = {
  meta: "off",
  ctrl: "off",
  alt: "off",
  shift: "off",
};

interface ModifierGlyphItem {
  key: ComputerModifierKey;
  glyph: string;
  label: string;
}

interface QuickKeyItem {
  id: string;
  label: string;
  key: string;
  mods?: ComputerModifierKey[];
  hotkey?: string[];
}

function getModifierGlyphs(os: RemoteOsKind): readonly ModifierGlyphItem[] {
  if (os === "windows") {
    return [
      { key: "ctrl", glyph: "Ctrl", label: "Control" },
      { key: "alt", glyph: "Alt", label: "Alt" },
      { key: "meta", glyph: "Win", label: "Windows" },
      { key: "shift", glyph: "⇧", label: "Shift" },
    ];
  }
  if (os === "linux") {
    return [
      { key: "ctrl", glyph: "Ctrl", label: "Control" },
      { key: "alt", glyph: "Alt", label: "Alt" },
      { key: "meta", glyph: "Super", label: "Super" },
      { key: "shift", glyph: "⇧", label: "Shift" },
    ];
  }
  return [
    { key: "meta", glyph: "⌘", label: "Command" },
    { key: "ctrl", glyph: "⌃", label: "Control" },
    { key: "alt", glyph: "⌥", label: "Option" },
    { key: "shift", glyph: "⇧", label: "Shift" },
  ];
}

function getQuickKeys(os: RemoteOsKind): readonly QuickKeyItem[] {
  const baseStart: QuickKeyItem[] = [
    { id: "esc", label: "Esc", key: "Escape" },
    { id: "tab", label: "Tab", key: "Tab" },
    { id: "enter", label: "↩", key: "Enter" },
    { id: "bs", label: "⌫", key: "Backspace" },
  ];
  const editShortcuts: QuickKeyItem[] =
    os === "macos"
      ? [
          { id: "copy", label: "⌘C", key: "c", mods: ["meta"], hotkey: ["Meta", "c"] },
          { id: "paste", label: "⌘V", key: "v", mods: ["meta"], hotkey: ["Meta", "v"] },
          { id: "undo", label: "⌘Z", key: "z", mods: ["meta"], hotkey: ["Meta", "z"] },
          { id: "redo", label: "⌘⇧Z", key: "z", mods: ["meta", "shift"], hotkey: ["Meta", "Shift", "z"] },
        ]
      : os === "windows"
        ? [
            { id: "copy", label: "Ctrl+C", key: "c", mods: ["ctrl"], hotkey: ["Control", "c"] },
            { id: "paste", label: "Ctrl+V", key: "v", mods: ["ctrl"], hotkey: ["Control", "v"] },
            { id: "undo", label: "Ctrl+Z", key: "z", mods: ["ctrl"], hotkey: ["Control", "z"] },
            { id: "redo", label: "Ctrl+Y", key: "y", mods: ["ctrl"], hotkey: ["Control", "y"] },
          ]
        : [
            { id: "copy", label: "Ctrl+C", key: "c", mods: ["ctrl"], hotkey: ["Control", "c"] },
            { id: "paste", label: "Ctrl+V", key: "v", mods: ["ctrl"], hotkey: ["Control", "v"] },
            { id: "undo", label: "Ctrl+Z", key: "z", mods: ["ctrl"], hotkey: ["Control", "z"] },
            { id: "redo", label: "Ctrl+⇧Z", key: "z", mods: ["ctrl", "shift"], hotkey: ["Control", "Shift", "z"] },
          ];
  const navKeys: QuickKeyItem[] = [
    { id: "left", label: "←", key: "ArrowLeft" },
    { id: "up", label: "↑", key: "ArrowUp" },
    { id: "down", label: "↓", key: "ArrowDown" },
    { id: "right", label: "→", key: "ArrowRight" },
  ];
  return [...baseStart, ...editShortcuts, ...navKeys];
}

export interface FloatingGestureDockProps {
  expanded: boolean;
  side: "left" | "right";
  offsetY?: number;
  sessionState: ComputerSessionState;
  touchMode: ComputerTouchMode;
  stickyModifiers: StickyModifiersMap;
  canResetView?: boolean;
  quiet?: boolean;
  recording?: boolean;
  showEmergencyStop?: boolean;
  /** Remote Host OS platform used to render the remote keyboard shortcuts. */
  remoteOs?: string | null | undefined;
  onToggleExpand(): void;
  onReposition?(nextSide: "left" | "right", nextOffsetY: number): void;
  onOpenActions(anchor: HTMLElement): void;
  onToggleKeyboard(): void;
  onCycleTouchMode?(): void;
  onResetZoom(): void;
  onEmergencyStop(): void;
  onStickyModifiersChange(next: StickyModifiersMap): void;
  onSendKey(key: string, extraMods?: ComputerModifierKey[], hotkey?: string[]): void;
}

export function activeStickyModifierList(map: StickyModifiersMap): ComputerModifierKey[] {
  return (Object.keys(map) as ComputerModifierKey[]).filter((k) => map[k] !== "off");
}

export function consumeLatchedModifiers(map: StickyModifiersMap): StickyModifiersMap {
  let changed = false;
  const next = { ...map };
  for (const k of Object.keys(next) as ComputerModifierKey[]) {
    if (next[k] === "latched") {
      next[k] = "off";
      changed = true;
    }
  }
  return changed ? next : map;
}

function clampOffsetY(y: number): number {
  return Math.max(-220, Math.min(0, Math.round(y)));
}

export function FloatingGestureDock(p: FloatingGestureDockProps) {
  const t = useT();
  const [recentTapAt, setRecentTapAt] = useState<Record<ComputerModifierKey, number>>({
    meta: 0,
    ctrl: 0,
    alt: 0,
    shift: 0,
  });
  const tapAtRef = useRef(recentTapAt);
  tapAtRef.current = recentTapAt;

  // Resting pill drag-to-reposition + left/right edge snap
  const pillDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    baseOffsetY: number;
    moved: boolean;
  } | null>(null);
  const pillDraggedRef = useRef(false);
  const [pillDrag, setPillDrag] = useState<{ dx: number; dy: number } | null>(null);

  // Expanded sheet swipe-down-to-collapse handle
  const sheetDragRef = useRef<{ pointerId: number; startY: number; moved: boolean } | null>(null);
  const grabDraggedRef = useRef(false);
  const [sheetDragY, setSheetDragY] = useState<number>(0);

  const remoteOsKind = resolveRemoteOsKind(p.remoteOs);
  const modifierGlyphs = getModifierGlyphs(remoteOsKind);
  const quickKeys = getQuickKeys(remoteOsKind);

  const dotTone =
    p.sessionState === "human_control"
      ? "accent"
      : p.sessionState === "agent_acting"
        ? "run"
        : p.sessionState === "handoff_waiting"
          ? "att"
          : p.sessionState === "stopped"
            ? "err"
            : "muted";

  const modeIcon = p.touchMode === "touchpad" ? "cursor" : p.touchMode === "direct" ? "hand" : "search";
  const [keysExpanded, setKeysExpanded] = useState(false);

  const handleModifierTap = (mod: ComputerModifierKey) => {
    const now = Date.now();
    const cur = p.stickyModifiers[mod];
    const prevTap = tapAtRef.current[mod] ?? 0;
    let nextState: StickyModifierState;
    if (cur === "off") {
      nextState = "latched";
    } else if (cur === "latched") {
      nextState = now - prevTap < 420 ? "locked" : "off";
    } else {
      nextState = "off";
    }
    setRecentTapAt((prev) => ({ ...prev, [mod]: now }));
    p.onStickyModifiersChange({ ...p.stickyModifiers, [mod]: nextState });
  };

  // Resting pill pointer drag & tap handler
  const onPillPointerDown = (e: RPointerEvent<HTMLButtonElement>) => {
    pillDraggedRef.current = false;
    if (!p.onReposition) return;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic pointer ids
    }
    pillDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      baseOffsetY: p.offsetY ?? 0,
      moved: false,
    };
  };

  const onPillPointerMove = (e: RPointerEvent<HTMLButtonElement>) => {
    const drag = pillDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 8) {
      drag.moved = true;
    }
    if (drag.moved) {
      setPillDrag({ dx, dy });
    }
  };

  const finishPillPointer = (e: RPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const drag = pillDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    pillDragRef.current = null;
    if (drag.moved) pillDraggedRef.current = true;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore
    }
    if (!cancelled && drag.moved && p.onReposition) {
      const parent = e.currentTarget.closest(".comp-stage-frame");
      const rect = parent?.getBoundingClientRect();
      const nextSide: "left" | "right" = rect ? (e.clientX < rect.left + rect.width / 2 ? "left" : "right") : p.side;
      const nextOffsetY = clampOffsetY(drag.baseOffsetY + (e.clientY - drag.startY));
      setPillDrag(null);
      p.onReposition(nextSide, nextOffsetY);
      return;
    }
    setPillDrag(null);
  };

  const onPillClick = () => {
    // Use synchronous ref (not React state, which is already cleared on pointerup before click fires)
    if (pillDraggedRef.current) {
      pillDraggedRef.current = false;
      return;
    }
    p.onToggleExpand();
  };

  // Expanded sheet grab-handle swipe-down handler
  const onGrabPointerDown = (e: RPointerEvent<HTMLButtonElement>) => {
    grabDraggedRef.current = false;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic pointer ids
    }
    sheetDragRef.current = { pointerId: e.pointerId, startY: e.clientY, moved: false };
    setSheetDragY(0);
  };

  const onGrabPointerMove = (e: RPointerEvent<HTMLButtonElement>) => {
    const drag = sheetDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const rawDy = e.clientY - drag.startY;
    if (!drag.moved && Math.abs(rawDy) > 6) drag.moved = true;
    // Rubber-band gently if pulled upward, follow finger 1:1 downward
    const visualDy = rawDy < 0 ? rawDy * 0.22 : Math.min(180, rawDy);
    setSheetDragY(visualDy);
  };

  const finishGrabPointer = (e: RPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const drag = sheetDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    sheetDragRef.current = null;
    if (drag.moved) grabDraggedRef.current = true;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore
    }
    const rawDy = e.clientY - drag.startY;
    setSheetDragY(0);
    if (!cancelled && rawDy >= 34) {
      p.onToggleExpand();
    }
  };

  const restingOffsetY = clampOffsetY(p.offsetY ?? 0);
  const pillStyle: CSSProperties = pillDrag
    ? {
        transform: `translate3d(${pillDrag.dx}px, ${restingOffsetY + pillDrag.dy}px, 0) scale(1.06)`,
      }
    : {
        transform: `translate3d(0, ${restingOffsetY}px, 0)`,
      };

  const sheetStyle: CSSProperties | undefined =
    sheetDragY !== 0
      ? {
          transform: `translate3d(0, ${sheetDragY}px, 0)`,
          transition: "none",
        }
      : undefined;

  return (
    <div className={`comp-fdock-root is-${p.side}${p.expanded ? " is-expanded" : ""}`} data-computer-swipe-lock="true">
      {/* Edge-anchored draggable resting pill (morphs out cleanly when sheet expands) */}
      <div
        className={`comp-fdock-anchor is-${p.side}${pillDrag ? " is-dragging" : ""}`}
        data-hidden={p.expanded ? "true" : "false"}
        data-quiet={p.quiet && !p.expanded && !pillDrag ? "true" : "false"}
        aria-hidden={p.expanded}
        inert={p.expanded ? true : undefined}
        style={pillStyle}
      >
        <button
          type="button"
          className="comp-fdock-pill"
          aria-expanded={p.expanded}
          aria-label={t(p.expanded ? "computer.gesture.dockCollapse" : "computer.gesture.dockExpand")}
          data-tip={t("computer.hud.dragToDock")}
          onPointerDown={onPillPointerDown}
          onPointerMove={onPillPointerMove}
          onPointerUp={(e) => finishPillPointer(e, false)}
          onPointerCancel={(e) => finishPillPointer(e, true)}
          onClick={onPillClick}
        >
          <span className={`comp-status-dot is-${dotTone}`} aria-hidden="true" />
          <Icon name={modeIcon} />
          {p.recording ? <span className="comp-rec-pulse" aria-hidden="true" /> : null}
          <Icon name="down" cls="sm comp-chevron-up comp-fdock-chev" />
        </button>
      </div>

      {/* Persistent frosted bottom control deck — glides smoothly IN and OUT (no abrupt unmount!) */}
      <div
        className="comp-fdock-sheet-wrap"
        data-open={p.expanded ? "true" : "false"}
        aria-hidden={!p.expanded}
        inert={!p.expanded ? true : undefined}
      >
        <div
          className="comp-fdock-panel"
          role="toolbar"
          aria-label={t("computer.gesture.dockExpand")}
          style={sheetStyle}
        >
          {/* Swipe-down grab bar */}
          <button
            type="button"
            className="comp-fdock-grab"
            aria-label={t("computer.hud.swipeToCollapse")}
            onPointerDown={onGrabPointerDown}
            onPointerMove={onGrabPointerMove}
            onPointerUp={(e) => finishGrabPointer(e, false)}
            onPointerCancel={(e) => finishGrabPointer(e, true)}
            onClick={() => {
              if (grabDraggedRef.current) {
                grabDraggedRef.current = false;
                return;
              }
              p.onToggleExpand();
            }}
          >
            <span className="comp-fdock-grab-bar" aria-hidden="true" />
          </button>

          <div className="comp-fdock-actions">
            {p.onCycleTouchMode ? (
              <button
                type="button"
                className="comp-fdock-btn is-mode"
                aria-label={t("computer.gesture.touchMode")}
                data-tip={t("computer.gesture.touchMode")}
                onClick={p.onCycleTouchMode}
              >
                <Icon name={modeIcon} cls="sm" />
                <span>{t(`computer.gesture.mode.${p.touchMode}`)}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="comp-fdock-btn"
              aria-label={t("avatar.shortcuts")}
              aria-expanded={keysExpanded}
              data-tip={t("avatar.shortcuts")}
              onClick={() => setKeysExpanded((open) => !open)}
            >
              <span>{t("computer.gesture.keys")}</span>
              <Icon name="chev" cls="xs comp-fdock-key-chevron" />
            </button>
            <div className="comp-fdock-secondary">
              <button
                type="button"
                className="comp-fdock-icon"
                aria-label={t("computer.gesture.keyboard")}
                data-tip={t("computer.gesture.keyboard")}
                onClick={p.onToggleKeyboard}
              >
                <Icon name="keyboard" cls="sm" />
              </button>
              {p.canResetView ? (
                <button
                  type="button"
                  className="comp-fdock-icon is-reset"
                  aria-label={t("computer.gesture.resetZoom")}
                  data-tip={t("computer.gesture.resetZoom")}
                  onClick={p.onResetZoom}
                >
                  <Icon name="reset" cls="sm" />
                </button>
              ) : null}
              <button
                type="button"
                className="comp-fdock-icon"
                aria-haspopup="menu"
                aria-label={t("common.more")}
                data-tip={t("common.more")}
                onClick={(e) => p.onOpenActions(e.currentTarget)}
              >
                <Icon name="more" cls="sm" />
              </button>
              {p.showEmergencyStop ? (
                <button
                  type="button"
                  className="comp-fdock-icon is-danger"
                  aria-label={t("computer.mode.emergencyStop")}
                  data-tip={t("computer.mode.emergencyStop")}
                  onClick={p.onEmergencyStop}
                >
                  <Icon name="stop" cls="sm" />
                </button>
              ) : null}
            </div>
          </div>
          {keysExpanded ? (
            <div className="comp-fdock-keys">
              <div className="comp-fdock-mods">
                {modifierGlyphs.map((m) => {
                  const st = p.stickyModifiers[m.key];
                  const stateLabel =
                    st === "locked"
                      ? t("computer.gesture.stickyLocked")
                      : st === "latched"
                        ? t("computer.gesture.stickyLatched")
                        : "";
                  return (
                    <button
                      key={m.key}
                      type="button"
                      className={`comp-mod-key is-${st}`}
                      aria-pressed={st !== "off"}
                      aria-label={`${t("computer.gesture.stickyMod", { key: m.label })}${stateLabel ? ` (${stateLabel})` : ""}`}
                      onClick={() => handleModifierTap(m.key)}
                    >
                      <span>{m.glyph}</span>
                      {st === "locked" ? <i className="comp-mod-lock-dot" aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
              <div className="comp-fdock-keystrip">
                {quickKeys.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="comp-key-chip"
                    onClick={() => p.onSendKey(item.key, item.mods, item.hotkey)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
