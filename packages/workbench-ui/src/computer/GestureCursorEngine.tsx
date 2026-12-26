// Unified Desktop Direct + Mobile/Touchpad Multi-Touch Gesture-Cursor Engine with 120Hz Agent Pose Interpolation,
// hit_test native cursor morphing cached by elementRect, Precision Loupe, Target Magnetism, and Keyboard-Aware Pan.
import type {
  ComputerControlEnvelope,
  ComputerInputAction,
  ComputerModifierKey,
  ComputerPointerButton,
  ComputerSettings,
  ComputerTouchMode,
  CursorPoseAction,
  CursorPoseBinary,
  SystemCursorShapeName,
} from "@ramulus/core";
import { agentCursorIdleMs } from "@ramulus/core";
import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useT } from "../i18n.tsx";
import type { WorkbenchHaptics } from "../platform.ts";
import { useCssZoom } from "../shell/context.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import { UiContext } from "../state/ui-store.ts";
import { AgentCursorBadge, CursorArrow } from "../ui/AgentCursor.tsx";
import { boundViewerPan, MAX_VIEWER_ZOOM, stepViewerZoom, type ZoomStep } from "../ui/viewer-zoom.ts";
import {
  applyPointerBallistics,
  applyTargetMagnetism,
  computeEdgeAutoPan,
  stepInertialVelocity,
} from "./ballistics.ts";
import type { ComputerScaleMode } from "./ComputerCanvas.tsx";
import { CursorPredictor, shouldEnableCursorPrediction } from "./cursor-prediction.ts";
import { resolveRemoteOsKind } from "./host-helpers.ts";
import { computerFramePoint, computerFrameRect } from "./viewport-geometry.ts";

export interface CursorHitResult {
  shape: SystemCursorShapeName;
  role: string;
  elementRect: { nx: number; ny: number; nw: number; nh: number } | null;
  interactive: boolean;
}

export interface AgentPoseState {
  actorId: string;
  actorKind: "agent" | "human";
  actorIndex?: number | undefined;
  nx: number;
  ny: number;
  rotationRad: number;
  action: CursorPoseAction;
  label?: string | undefined;
  clicking?: boolean | undefined;
  idle?: boolean | undefined;
  lastUpdatedAt?: number | undefined;
}

export interface GestureCursorHandle {
  /** Updates the target pose for 120Hz display-refresh interpolation. */
  pushPose(pose: CursorPoseBinary | Extract<ComputerControlEnvelope, { type: "cursor.pose" }>): void;
  /** Clears all rendered Agent cursors (e.g. on session switch or Emergency Stop). */
  clearAgentCursors(): void;
  /** Updates cached hit_test result for native cursor morphing & target magnetism. */
  pushHitResult(result: CursorHitResult): void;
  /** Focuses the hidden IME / virtual keyboard input. */
  focusKeyboard(): void;
  /** Resets zoom & pan back to 1:1. */
  resetZoom(): void;
  stepZoom(direction: ZoomStep): void;
  panView(dx: number, dy: number, done: boolean): void;
  /** Triggers a synthetic right click at the current cursor position. */
  triggerRightClick(): void;
  /** Current normalized cursor coordinate and latest hit_test result (for annotation context). */
  getCursorContext(): { nx: number; ny: number; hit: CursorHitResult | null };
  /** Request or exit Pointer Lock on the desktop surface. */
  setPointerLock(locked: boolean): void;
  locateCursor(): void;
}

export interface GestureCursorEngineProps {
  interactive: boolean;
  geometryEpoch: number;
  touchMode: ComputerTouchMode;
  scaleMode?: ComputerScaleMode;
  sharedViewport?: boolean;
  approvalTarget?: { nx: number; ny: number; nw: number; nh: number } | null;
  mobileSettings: ComputerSettings["mobile"];
  cursorSettings: ComputerSettings["cursor"];
  shortcutsToRemote: boolean;
  onPaste?: (event: React.ClipboardEvent<HTMLDivElement>) => void;
  modifierMap?: "smart" | "raw";
  remoteOs?: string | null | undefined;
  stickyModifiers: ComputerModifierKey[];
  dragLocked: boolean;
  showMicroHint: boolean;
  touchInput?: boolean;
  zoom: number;
  panX: number;
  panY: number;
  haptics?: WorkbenchHaptics | undefined;
  frameWidth: number;
  frameHeight: number;
  onZoomPanChange(zoom: number, panX: number, panY: number, immediate?: boolean): void;
  onSendAction(action: ComputerInputAction): void;
  onHitTest(nx: number, ny: number): void;
  onEmergencyStop(): void;
  onDismissHint(): void;
  onCycleTouchMode(): void;
  onToggleDock(expanded?: boolean): void;
  onThreeFingerSwipeX?(dir: -1 | 1): void;
  onConsumeLatchedModifiers(): void;
  onCaptureSnapshot?: () => Promise<{ dataUrl: string; width: number; height: number } | null>;
  /** Fires on active user input (throttled) so immersive HUD can auto-tuck cleanly. */
  onUserActivity?: () => void;
  /** Optional zero-friction takeover when clicking/typing on an idle observing session. */
  onAutoTakeOver?: () => void;
  /** Reports Pointer Lock changes back to the HUD. */
  onPointerLockChange?: (locked: boolean) => void;
  /** Enable real-time pointer_down -> pointer_move -> pointer_up dragging (remote hosts & Pointer Lock). */
  livePointerDrag?: boolean;
  /** Phone Smart Focus-Follow Zoom gently zooms in to follow active Agent cursor until user pans/pinches manually. */
  smartFocusZoom?: boolean;
  /** True when controlling a non-local remote Host (activates 0-ms local cursor prediction). */
  isRemoteHost?: boolean | undefined;
  /** Current measured network RTT in ms (also activates 0-ms cursor prediction when >= 35 ms). */
  rttMs?: number | null | undefined;
}

type PointerViewport = Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">;

interface ActivePointer {
  x: number;
  y: number;
  startX: number;
  startY: number;
  lastT: number;
  viewport: PointerViewport;
}

type CursorPoint = { nx: number; ny: number };

interface TouchPair {
  mode: ComputerTouchMode;
  startX: number;
  startY: number;
  distance: number;
  x: number;
  y: number;
  zoom: number;
  panX: number;
  panY: number;
  intent: "pending" | "scroll" | "pinch" | "pan";
  axis: "x" | "y";
  velocity: number;
  lastAt: number;
  dirty: boolean;
}

const TOUCH_SLOP = 7;
const TOUCH_SCROLL_STEP = 14;
const NATIVE_WHEEL_STEP = 80;

interface RippleVisual {
  id: number;
  nx: number;
  ny: number;
  kind: "left" | "double" | "right";
  predicted?: boolean | undefined;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function boundPan(offset: number, frameSize: number, viewportSize: number, zoom: number): number {
  if (viewportSize <= 0) return 0;
  return boundViewerPan(offset, frameSize / viewportSize, 1, zoom);
}

function mouseButtonToComputer(button: number): ComputerPointerButton {
  if (button === 2) return "right";
  if (button === 1) return "middle";
  return "left";
}

const SMART_SHORTCUT_KEYS = new Set(["a", "c", "f", "k", "l", "n", "o", "p", "r", "s", "t", "v", "w", "x", "y", "z"]);

function detectLocalOsKind(): "macos" | "windows" | "linux" {
  if (typeof navigator === "undefined") return "macos";
  const plat = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  if (plat.includes("mac") || plat.includes("iphone") || plat.includes("ipad")) return "macos";
  if (plat.includes("win")) return "windows";
  return "linux";
}

function detectRemoteOsKind(remoteOs?: string | null): "macos" | "windows" | "linux" {
  return resolveRemoteOsKind(remoteOs);
}

function extractModifiers(
  e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; key?: string },
  sticky: readonly ComputerModifierKey[],
  smartSwap = false,
): ComputerModifierKey[] | undefined {
  const set = new Set<ComputerModifierKey>(sticky);
  let meta = e.metaKey;
  let ctrl = e.ctrlKey;
  if (smartSwap && e.key && SMART_SHORTCUT_KEYS.has(e.key.toLowerCase()) && meta !== ctrl) {
    const tmp = meta;
    meta = ctrl;
    ctrl = tmp;
  }
  if (meta) set.add("meta");
  if (ctrl) set.add("ctrl");
  if (e.altKey) set.add("alt");
  if (e.shiftKey) set.add("shift");
  return set.size ? [...set] : undefined;
}

export type VectorCursorVariant = "macos" | "agent";

/** Hotspot offset in CSS pixels for each 22×22 macOS-proportioned cursor glyph. */
export function cursorHotspotOffset(shape: SystemCursorShapeName): { x: number; y: number } {
  switch (shape) {
    case "pointer":
      return { x: 6.9, y: 2.0 };
    case "text":
    case "vertical-text":
    case "grab":
    case "grabbing":
    case "crosshair":
    case "ns-resize":
    case "ew-resize":
    case "nesw-resize":
    case "nwse-resize":
    case "col-resize":
    case "row-resize":
    case "all-scroll":
    case "not-allowed":
      return { x: 11, y: 11 };
    default:
      // Tip at (4, 2) inside 24×24 viewBox rendered at 22×22 -> (3.67px, 1.83px).
      return { x: 3.7, y: 1.8 };
  }
}

/**
 * Pixel-accurate macOS cursor SVG glyph shared by human control cursor (`variant="macos"`,
 * authentic black core + 1px white rim + soft shadow at ~18.5px native height) and 120Hz
 * Agent cursor (`variant="agent"`, identical macOS stemmed arrow silhouette tinted with the
 * Agent's accent color so humans and Agents are effortlessly distinguishable).
 */
export function VectorCursorSvg({
  shape,
  color = "var(--brand-accent)",
  variant = "macos",
}: {
  shape: SystemCursorShapeName;
  color?: string;
  variant?: VectorCursorVariant;
}) {
  const coreFill = variant === "agent" ? color : "#000000";
  const rimStroke = "#ffffff";

  if (shape === "text" || shape === "vertical-text") {
    const vertical = shape === "vertical-text";
    return (
      <svg
        className="comp-cursor-svg is-macos"
        viewBox="0 0 24 24"
        width={22}
        height={22}
        style={vertical ? { transform: "rotate(90deg)" } : undefined}
        aria-hidden="true"
      >
        <path
          d="M8.6 4.4c1.3 0 2.6.5 3.4 1.3.8-.8 2.1-1.3 3.4-1.3M12 5.7v12.6M8.6 19.6c1.3 0 2.6-.5 3.4-1.3.8.8 2.1 1.3 3.4 1.3"
          fill="none"
          stroke={rimStroke}
          strokeWidth="3.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M8.6 4.4c1.3 0 2.6.5 3.4 1.3.8-.8 2.1-1.3 3.4-1.3M12 5.7v12.6M8.6 19.6c1.3 0 2.6-.5 3.4-1.3.8.8 2.1 1.3 3.4 1.3"
          fill="none"
          stroke={coreFill}
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (shape === "pointer") {
    const handOutline = variant === "agent" ? color : "#111111";
    return (
      <svg className="comp-cursor-svg is-macos" viewBox="0 0 24 24" width={22} height={22} aria-hidden="true">
        <path
          d="M8.2 11.4V3.9a1.45 1.45 0 0 1 2.9 0v5.1c.4-.4 1-.6 1.6-.5.8.1 1.3.7 1.4 1.4.4-.3 1-.5 1.6-.4.8.1 1.3.7 1.4 1.4.4-.2.9-.3 1.4-.2.8.2 1.3.9 1.3 1.7v2.7c0 3.5-2.2 6.1-5.6 6.1h-1.8c-2 0-3.7-1-4.7-2.7l-2.3-3.9a1.35 1.35 0 0 1 2.2-1.5l.6.8z"
          fill="#ffffff"
          stroke={handOutline}
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M11.1 9.4v2.6M14.1 10.1v2.2M16.9 11.1v1.8"
          stroke={handOutline}
          strokeWidth="1.15"
          strokeLinecap="round"
          fill="none"
        />
      </svg>
    );
  }
  if (shape === "grab" || shape === "grabbing") {
    const handOutline = variant === "agent" ? color : "#111111";
    if (shape === "grabbing") {
      return (
        <svg className="comp-cursor-svg is-macos" viewBox="0 0 24 24" width={22} height={22} aria-hidden="true">
          <path
            d="M7.6 10.3a1.4 1.4 0 0 1 2.7-.3 1.45 1.45 0 0 1 2.8-.2 1.45 1.45 0 0 1 2.7.2 1.35 1.35 0 0 1 2.4.9v3.1c0 3.1-2.1 5.4-5.2 5.4h-1.6c-2.2 0-3.8-1.2-4.7-3.1l-1.1-2.5a1.35 1.35 0 0 1 2-1.6z"
            fill="#ffffff"
            stroke={handOutline}
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M10.3 10.4v2.6M13.1 10.2v2.8M15.8 10.6v2.4"
            stroke={handOutline}
            strokeWidth="1.15"
            strokeLinecap="round"
            fill="none"
          />
        </svg>
      );
    }
    return (
      <svg className="comp-cursor-svg is-macos" viewBox="0 0 24 24" width={22} height={22} aria-hidden="true">
        <path
          d="M8.5 11.5V6.6a1.25 1.25 0 0 1 2.5 0v3.6V5.5a1.25 1.25 0 0 1 2.5 0v4.7V6.3a1.25 1.25 0 0 1 2.5 0v4.5V8.4a1.2 1.2 0 0 1 2.4 0v5.7c0 3.3-2.1 5.6-5.4 5.6h-1.4c-2.1 0-3.7-1.1-4.7-2.9l-1.8-3.3a1.3 1.3 0 0 1 2.2-1.4l1.2 1.4z"
          fill="#ffffff"
          stroke={handOutline}
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (
    shape === "ns-resize" ||
    shape === "ew-resize" ||
    shape === "col-resize" ||
    shape === "row-resize" ||
    shape === "nwse-resize" ||
    shape === "nesw-resize"
  ) {
    const angle =
      shape === "ew-resize" || shape === "col-resize"
        ? 90
        : shape === "nwse-resize"
          ? -45
          : shape === "nesw-resize"
            ? 45
            : 0;
    return (
      <svg
        className="comp-cursor-svg is-macos"
        viewBox="0 0 24 24"
        width={22}
        height={22}
        style={angle ? { transform: `rotate(${angle}deg)` } : undefined}
        aria-hidden="true"
      >
        <path
          d="M12 3.2 8.4 7.3h2.3v9.4H8.4l3.6 4.1 3.6-4.1h-2.3V7.3h2.3z"
          fill={coreFill}
          stroke={rimStroke}
          strokeWidth="2.1"
          strokeLinejoin="round"
          paintOrder="stroke fill"
        />
      </svg>
    );
  }
  if (shape === "crosshair") {
    return (
      <svg className="comp-cursor-svg is-macos" viewBox="0 0 24 24" width={22} height={22} aria-hidden="true">
        <path d="M12 3.5v17M3.5 12h17" stroke={rimStroke} strokeWidth="3.2" strokeLinecap="square" fill="none" />
        <path d="M12 3.5v17M3.5 12h17" stroke={coreFill} strokeWidth="1.4" strokeLinecap="square" fill="none" />
      </svg>
    );
  }
  if (shape === "not-allowed") {
    return (
      <svg className="comp-cursor-svg is-macos" viewBox="0 0 24 24" width={22} height={22} aria-hidden="true">
        <circle cx="12" cy="12" r="7.5" fill="#ffffff" stroke="#d93025" strokeWidth="2.2" />
        <path d="M6.9 6.9 17.1 17.1" stroke="#d93025" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }
  return <CursorArrow color={coreFill} />;
}

const MULTI_AGENT_PALETTE = ["var(--comp-agent-accent, #2f6b55)", "#2563eb", "#d97706", "#7c3aed", "#db2777"] as const;
/** Subtle dynamic tilt ceiling (~4.5 deg) when `cursor.rotate` is opted into; rests cleanly at 0 deg. */
const MAX_AGENT_TILT_RAD = 0.08;
const AGENT_TILT_SETTLE_MS = 120;

function systemCursorToCss(shape: SystemCursorShapeName): string {
  switch (shape) {
    case "unknown":
      return "default";
    default:
      return shape;
  }
}

export const GestureCursorEngine = forwardRef<GestureCursorHandle, GestureCursorEngineProps>(
  function GestureCursorEngine(
    {
      interactive,
      geometryEpoch,
      touchMode,
      scaleMode = "fit",
      mobileSettings,
      cursorSettings,
      shortcutsToRemote,
      onPaste,
      sharedViewport = false,
      approvalTarget,
      modifierMap = "smart",
      remoteOs,
      stickyModifiers,
      dragLocked,
      showMicroHint,
      touchInput = false,
      zoom,
      panX,
      panY,
      haptics,
      frameWidth,
      frameHeight,
      onZoomPanChange,
      onSendAction,
      onHitTest,
      onEmergencyStop,
      onDismissHint,
      onCycleTouchMode,
      onToggleDock,
      onThreeFingerSwipeX,
      onConsumeLatchedModifiers,
      onCaptureSnapshot,
      onUserActivity,
      onAutoTakeOver,
      onPointerLockChange,
      livePointerDrag = false,
      smartFocusZoom = false,
      isRemoteHost = false,
      rttMs = null,
    },
    ref,
  ) {
    const t = useT();
    const cssZoom = useCssZoom();
    const surfaceRef = useRef<HTMLDivElement>(null);
    const imeInputRef = useRef<HTMLInputElement>(null);
    const [surfaceSize, setSurfaceSize] = useState({ w: 0, h: 0 });
    const cursorPosRef = useRef({ nx: 0.5, ny: 0.5 });
    const localCursorRef = useRef<HTMLDivElement>(null);
    const predCursorRef = useRef<HTMLDivElement>(null);
    const cursorPredictorRef = useRef<CursorPredictor>(new CursorPredictor());
    const showLocalVectorCursorRef = useRef(false);
    // A fine-pointer desktop session should use the system cursor as the only
    // local pointer. Touch and pointer-lock sessions still opt into the vector
    // cursor below, while remote pose prediction stays out of the native path.
    const nativeDesktopCursorRef = useRef(
      !touchInput && typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: fine)").matches),
    );
    const isRemoteHostRef = useRef(isRemoteHost);
    isRemoteHostRef.current = isRemoteHost;
    const rttMsRef = useRef(rttMs);
    rttMsRef.current = rttMs;
    const setLocalCursor = useCallback((position: { nx: number; ny: number }) => {
      cursorPosRef.current = position;
      const cursor = localCursorRef.current;
      if (cursor) {
        cursor.style.left = `${position.nx * 100}%`;
        cursor.style.top = `${position.ny * 100}%`;
      }
    }, []);
    const [cursorLocateCount, setCursorLocateCount] = useState(0);

    const [cursorShape, setCursorShape] = useState<SystemCursorShapeName>("default");
    const [lastPointerKind, setLastPointerKind] = useState<"mouse" | "touch" | null>(null);
    const [pointerLocked, setPointerLocked] = useState(false);
    const [dragPreview, setDragPreview] = useState<{
      fromNx: number;
      fromNy: number;
      toNx: number;
      toNy: number;
    } | null>(null);
    const [magnetRect, setMagnetRect] = useState<CursorHitResult["elementRect"]>(null);
    const [touchHalo, setTouchHalo] = useState<{ x: number; y: number } | null>(null);
    const [ripples, setRipples] = useState<RippleVisual[]>([]);
    const [isDragging, setIsDragging] = useState(false);
    const [pinchPill, setPinchPill] = useState<number | null>(null);
    const [loupe, setLoupe] = useState<{
      nx: number;
      ny: number;
      screenX: number;
      screenY: number;
      imgUrl?: string;
    } | null>(null);

    // 120Hz Agent cursor state (supports concurrent multi-agent cursors + idle fade)
    const [agentCursors, setAgentCursors] = useState<AgentPoseState[]>([]);
    const agentNodesRef = useRef(new Map<string, HTMLDivElement>());
    const agentTargetsRef = useRef<Map<string, AgentPoseState>>(new Map());
    const agentDisplaysRef = useRef<Map<string, AgentPoseState>>(new Map());
    const actorDirectoryRef = useRef<Map<number, { actorId: string; label: string | undefined; seq: number }>>(
      new Map(),
    );
    const agentClickTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
    const agentTiltTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
    const agentIdleTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const lastHitResultRef = useRef<CursorHitResult | null>(null);
    const uiStore = useContext(UiContext);
    const lastHitAtRef = useRef(0);

    // Multi-touch gesture tracking
    const pointersRef = useRef<Map<number, ActivePointer>>(new Map());
    const maxFingersRef = useRef(0);
    const gestureStartAtRef = useRef(0);
    const gestureMovedRef = useRef(false);
    const lastTapRef = useRef<{ at: number; nx: number; ny: number } | null>(null);
    const touchDragRef = useRef<CursorPoint | null>(null);
    const lockedDragRef = useRef<CursorPoint | null>(null);
    const touchPairRef = useRef<TouchPair | null>(null);
    const touchScrollRef = useRef<{
      point: CursorPoint;
      axis: "x" | "y";
      distance: number;
      velocity: number;
    } | null>(null);
    const touchHoldConsumedRef = useRef(false);
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pinchPillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
    const mountedRef = useRef(true);
    const escTimesRef = useRef<number[]>([]);
    const composingRef = useRef(false);
    const lastActivityEmitRef = useRef(0);
    const pressedKeysRef = useRef<Map<string, { key: string; code?: string }>>(new Map());
    const lastDesktopClickRef = useRef<{
      at: number;
      clientX: number;
      clientY: number;
      button: ComputerPointerButton;
      count: number;
    } | null>(null);
    const localMac = detectLocalOsKind() === "macos";
    const remoteMac = detectRemoteOsKind(remoteOs) === "macos";
    const smartSwap = modifierMap === "smart" && localMac !== remoteMac;

    const onSendActionRef = useRef(onSendAction);
    onSendActionRef.current = onSendAction;
    const interactiveRef = useRef(interactive);
    interactiveRef.current = interactive;

    const releasePressedKeys = useCallback(() => {
      if (pressedKeysRef.current.size === 0) return;
      const held = [...pressedKeysRef.current.values()];
      pressedKeysRef.current.clear();
      for (const entry of held) {
        onSendActionRef.current({
          kind: "key_up",
          key: entry.key,
          ...(entry.code ? { code: entry.code } : {}),
        });
      }
    }, []);

    const releaseActiveLivePress = useCallback(() => {
      const press = desktopPressRef.current;
      if (!press) return;
      desktopPressRef.current = null;
      setDragPreview(null);
      surfaceRef.current?.removeAttribute("data-desktop-pressed");
      if (press.liveDispatched && interactiveRef.current) {
        onSendActionRef.current({
          kind: "pointer_up",
          nx: press.lastNx,
          ny: press.lastNy,
          button: press.button,
          clickCount: press.clickCount,
          geometryEpoch: press.geometryEpoch,
          ...(press.modifiers ? { modifiers: press.modifiers } : {}),
        });
      }
    }, []);

    const notifyActivity = useCallback(() => {
      if (!onUserActivity) return;
      const now = performance.now();
      if (now - lastActivityEmitRef.current < 400) return;
      lastActivityEmitRef.current = now;
      onUserActivity();
    }, [onUserActivity]);

    useEffect(() => {
      if (typeof document === "undefined") return;
      const onLockChange = () => {
        const surface = surfaceRef.current;
        const locked = !!surface && document.pointerLockElement === surface;
        surface?.removeAttribute("data-desktop-cursor");
        setPointerLocked(locked);
        nativeDesktopCursorRef.current = !locked && !touchInput;
        onPointerLockChange?.(locked);
      };
      document.addEventListener("pointerlockchange", onLockChange);
      return () => document.removeEventListener("pointerlockchange", onLockChange);
    }, [onPointerLockChange, touchInput]);

    useEffect(() => {
      nativeDesktopCursorRef.current =
        !touchInput && !pointerLocked && Boolean(window.matchMedia?.("(pointer: fine)").matches);
    }, [pointerLocked, touchInput]);

    // Demand-driven rAF coalesced desktop pointer_move + edge auto-pan + inertial scroll + Agent cursor lerp
    const pendingDesktopMoveRef = useRef<{
      nx: number;
      ny: number;
      mods?: ComputerModifierKey[] | undefined;
      readyAt?: number;
    } | null>(null);
    const desktopPressRef = useRef<{
      id: number;
      button: ComputerPointerButton;
      clickCount: 1 | 2 | 3;
      clickX: number;
      clickY: number;
      clientX: number;
      clientY: number;
      nx: number;
      ny: number;
      lastNx: number;
      lastNy: number;
      geometryEpoch: number;
      viewport: PointerViewport;
      modifiers: ComputerModifierKey[] | undefined;
      moved: boolean;
      liveDispatched: boolean;
      predictedRippleSpawned?: boolean | undefined;
    } | null>(null);
    const pendingTakeOverClickRef = useRef<{
      nx: number;
      ny: number;
      button: ComputerPointerButton;
      modifiers?: ComputerModifierKey[] | undefined;
      expiresAt: number;
    } | null>(null);
    const rafIdRef = useRef<number | null>(null);
    const lastRafTsRef = useRef(0);
    const tickBodyRef = useRef<(now: number) => boolean>(() => false);
    const zoomRef = useRef(zoom);
    const autoZoomedRef = useRef(false);
    const panRef = useRef({ x: panX, y: panY });
    useLayoutEffect(() => {
      zoomRef.current = zoom;
      panRef.current = { x: panX, y: panY };
    }, [zoom, panX, panY]);
    const updateCamera = useCallback(
      (nextZoom: number, x: number, y: number, automatic = false) => {
        autoZoomedRef.current = automatic;
        zoomRef.current = nextZoom;
        panRef.current = { x, y };
        onZoomPanChange(nextZoom, x, y);
      },
      [onZoomPanChange],
    );
    useLayoutEffect(() => {
      if (autoZoomedRef.current && (!touchInput || !smartFocusZoom || !mobileSettings.followAgentCamera)) {
        updateCamera(1, 0, 0);
      }
    }, [mobileSettings.followAgentCamera, smartFocusZoom, touchInput, updateCamera]);
    const keyboardPanRestoreRef = useRef<{ zoom: number; panX: number; panY: number } | null>(null);

    const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
      const id = setTimeout(() => {
        timersRef.current.delete(id);
        if (!mountedRef.current) return;
        fn();
      }, ms);
      timersRef.current.add(id);
      return id;
    }, []);

    const ensureLoopRunning = useCallback(() => {
      if (!mountedRef.current || rafIdRef.current !== null) return;
      lastRafTsRef.current = performance.now();
      const step = (now: number) => {
        rafIdRef.current = null;
        if (!mountedRef.current) return;
        const needsMore = tickBodyRef.current(now);
        if (needsMore && mountedRef.current) {
          rafIdRef.current = requestAnimationFrame(step);
        }
      };
      rafIdRef.current = requestAnimationFrame(step);
    }, []);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (interactiveRef.current) {
          releasePressedKeys();
          releaseActiveLivePress();
        } else {
          pressedKeysRef.current.clear();
        }
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        if (holdTimerRef.current !== null) {
          clearTimeout(holdTimerRef.current);
          holdTimerRef.current = null;
        }
        if (pinchPillTimerRef.current !== null) {
          clearTimeout(pinchPillTimerRef.current);
          pinchPillTimerRef.current = null;
        }
        for (const id of timersRef.current) clearTimeout(id);
        timersRef.current.clear();
        for (const id of agentClickTimersRef.current.values()) clearTimeout(id);
        agentClickTimersRef.current.clear();
        for (const id of agentTiltTimersRef.current.values()) clearTimeout(id);
        agentTiltTimersRef.current.clear();
        for (const timer of agentIdleTimersRef.current.values()) clearTimeout(timer);
        agentIdleTimersRef.current.clear();
      };
    }, [releaseActiveLivePress, releasePressedKeys]);

    const triggerHaptic = useCallback(
      (tier: "light" | "medium" | "heavy") => {
        if (mobileSettings.haptics === "off") return;
        const effective =
          mobileSettings.haptics === "light" && tier === "heavy"
            ? "medium"
            : mobileSettings.haptics === "light"
              ? "light"
              : tier;
        if (haptics) {
          haptics.impact(effective);
        } else if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(effective === "light" ? 8 : effective === "medium" ? 16 : 26);
        }
      },
      [haptics, mobileSettings.haptics],
    );

    const spawnRipple = useCallback(
      (nx: number, ny: number, kind: RippleVisual["kind"], predicted = false) => {
        if (!predicted && !mobileSettings.clickRipple) return;
        const id = Date.now() + Math.random();
        setRipples((prev) => [...prev.slice(-5), { id, nx, ny, kind, ...(predicted ? { predicted: true } : {}) }]);
        scheduleTimeout(
          () => {
            setRipples((prev) => prev.filter((r) => r.id !== id));
          },
          predicted ? 280 : 420,
        );
      },
      [mobileSettings.clickRipple, scheduleTimeout],
    );

    const syncPredictedCursorDom = useCallback((nowMs: number): boolean => {
      const sample = cursorPredictorRef.current.sample({
        nowMs,
        interactive: interactiveRef.current,
        isRemoteHost: isRemoteHostRef.current,
        rttMs: rttMsRef.current,
        suppressForLocalVectorCursor: showLocalVectorCursorRef.current || nativeDesktopCursorRef.current,
      });
      const node = predCursorRef.current;
      if (node) {
        if (sample.visible) {
          node.style.left = `${sample.nx * 100}%`;
          node.style.top = `${sample.ny * 100}%`;
          node.style.opacity = String(sample.opacity);
          node.dataset.active = "true";
          node.dataset.pressed = sample.pressed ? "true" : "false";
        } else {
          node.style.opacity = "0";
          node.dataset.active = "false";
          node.dataset.pressed = "false";
        }
      }
      return sample.visible;
    }, []);

    const maybeQueryHitTest = useCallback(
      (nx: number, ny: number) => {
        const cached = lastHitResultRef.current;
        if (
          cached?.elementRect &&
          nx >= cached.elementRect.nx &&
          nx <= cached.elementRect.nx + cached.elementRect.nw &&
          ny >= cached.elementRect.ny &&
          ny <= cached.elementRect.ny + cached.elementRect.nh
        ) {
          return;
        }
        const now = performance.now();
        if (now - lastHitAtRef.current < 45) return;
        lastHitAtRef.current = now;
        onHitTest(nx, ny);
      },
      [onHitTest],
    );

    const sendDrag = useCallback(
      (start: CursorPoint, end: CursorPoint) => {
        if (start.nx === end.nx && start.ny === end.ny) return;
        pendingDesktopMoveRef.current = null;
        onSendAction({
          kind: "drag",
          fromNx: start.nx,
          fromNy: start.ny,
          toNx: end.nx,
          toNy: end.ny,
          button: "left",
          geometryEpoch,
        });
        onConsumeLatchedModifiers();
      },
      [geometryEpoch, onSendAction, onConsumeLatchedModifiers],
    );

    const handleLockedDragClick = useCallback(
      (point: CursorPoint) => {
        if (!dragLocked) return false;
        const drag = lockedDragRef.current;
        lastTapRef.current = null;
        if (drag) {
          lockedDragRef.current = null;
          setIsDragging(false);
          sendDrag(drag, point);
        } else {
          pendingDesktopMoveRef.current = null;
          lockedDragRef.current = point;
          setIsDragging(true);
        }
        return true;
      },
      [dragLocked, sendDrag],
    );

    const retireCursor = useCallback((actorId: string) => {
      for (const timers of [agentIdleTimersRef.current, agentClickTimersRef.current, agentTiltTimersRef.current]) {
        clearTimeout(timers.get(actorId));
        timers.delete(actorId);
      }
      agentTargetsRef.current.delete(actorId);
      if (agentDisplaysRef.current.delete(actorId)) setAgentCursors([...agentDisplaysRef.current.values()]);
    }, []);

    const idleMs = agentCursorIdleMs(cursorSettings.idle);
    const scheduleIdle = useCallback(
      (actorId: string) => {
        if (agentIdleTimersRef.current.has(actorId)) return;
        const check = () => {
          agentIdleTimersRef.current.delete(actorId);
          const target = agentTargetsRef.current.get(actorId);
          if (!target || !mountedRef.current) return;
          const age = Date.now() - (target.lastUpdatedAt ?? 0);
          if (idleMs && age >= idleMs) return retireCursor(actorId);
          const fadeAt = idleMs ? idleMs * 0.75 : 30_000;
          const idle = age >= fadeAt;
          const display = agentDisplaysRef.current.get(actorId);
          if (display && idle !== display.idle) {
            agentDisplaysRef.current.set(actorId, { ...display, idle });
            setAgentCursors([...agentDisplaysRef.current.values()]);
          }
          if (!idle || idleMs) {
            agentIdleTimersRef.current.set(actorId, setTimeout(check, (idle ? idleMs : fadeAt) - age));
          }
        };
        check();
      },
      [idleMs, retireCursor],
    );

    useEffect(() => {
      for (const timer of agentIdleTimersRef.current.values()) clearTimeout(timer);
      agentIdleTimersRef.current.clear();
      for (const actorId of agentTargetsRef.current.keys()) scheduleIdle(actorId);
    }, [scheduleIdle]);

    const moveView = useCallback(
      (next: number, dx: number, dy: number, immediate: boolean) => {
        const { w, h } = surfaceSize;
        const frame = computerFrameRect(
          w,
          h,
          frameWidth,
          frameHeight,
          scaleMode,
          (window.devicePixelRatio || 1) * cssZoom,
        );
        const ratio = next / zoomRef.current;
        const x = next === 1 ? 0 : boundPan(panRef.current.x * ratio + dx, frame?.width ?? w, w, next);
        const y = next === 1 ? 0 : boundPan(panRef.current.y * ratio + dy, frame?.height ?? h, h, next);
        autoZoomedRef.current = false;
        zoomRef.current = next;
        panRef.current = { x, y };
        onZoomPanChange(next, x, y, immediate);
      },
      [cssZoom, frameHeight, frameWidth, onZoomPanChange, scaleMode, surfaceSize],
    );

    useImperativeHandle(
      ref,
      () => ({
        pushPose(pose) {
          let actorId: string;
          let label: string | undefined;
          let actorIndex: number | undefined;
          if ("actorId" in pose) {
            if (pose.actorKind !== "agent") {
              cursorPredictorRef.current.recordRemotePose(pose.nx, pose.ny, performance.now());
              if (syncPredictedCursorDom(performance.now())) ensureLoopRunning();
              return;
            }
            actorId = pose.actorId;
            if (pose.dismissed) {
              retireCursor(actorId);
              if (pose.actorIndex && actorDirectoryRef.current.get(pose.actorIndex)?.actorId === actorId) {
                actorDirectoryRef.current.delete(pose.actorIndex);
              }
              return;
            }
            label = pose.label;
            actorIndex = pose.actorIndex;
            if (typeof actorIndex === "number" && actorIndex >= 1) {
              const prevDir = actorDirectoryRef.current.get(actorIndex);
              if (prevDir && prevDir.actorId !== actorId) retireCursor(prevDir.actorId);
              actorDirectoryRef.current.set(actorIndex, {
                actorId,
                label: label ?? (prevDir?.actorId === actorId ? prevDir.label : undefined),
                seq: pose.seq,
              });
            }
          } else {
            // actorIndex === 0 is authoritative human remote pose: reconcile local prediction, never render as Agent.
            if (pose.actorIndex === 0) {
              cursorPredictorRef.current.recordRemotePose(pose.nx, pose.ny, performance.now());
              if (syncPredictedCursorDom(performance.now())) ensureLoopRunning();
              return;
            }
            actorIndex = pose.actorIndex;
            const dir = actorDirectoryRef.current.get(pose.actorIndex);
            if (!dir || dir.seq === pose.seq) return;
            dir.seq = pose.seq;
            actorId = dir.actorId;
            label = dir.label;
          }

          const prevTarget = agentTargetsRef.current.get(actorId);
          const prevDisplay = agentDisplaysRef.current.get(actorId);
          const resolvedLabel = label ?? prevTarget?.label ?? prevDisplay?.label;
          const ageMs = "ageMs" in pose ? (pose.ageMs ?? 0) : 0;
          const isClick = pose.action === "click" && ageMs < 180;
          const allowTilt = pose.action === "move" || pose.action === "drag";
          const clampedRot =
            allowTilt && Number.isFinite(pose.rotationRad)
              ? clamp(pose.rotationRad, -MAX_AGENT_TILT_RAD, MAX_AGENT_TILT_RAD)
              : 0;
          const next: AgentPoseState = {
            actorId,
            actorKind: "agent",
            ...(actorIndex !== undefined ? { actorIndex } : {}),
            nx: clamp(pose.nx, 0, 1),
            ny: clamp(pose.ny, 0, 1),
            rotationRad: clampedRot,
            action: pose.action,
            label: resolvedLabel,
            clicking: isClick ? true : prevDisplay?.clicking,
            idle: false,
            lastUpdatedAt: Date.now() - ageMs,
          };
          agentTargetsRef.current.set(actorId, next);

          // Settle optional dynamic tilt back to exact 0° (matching macOS human cursor) as soon as movement pauses.
          const prevTiltTimer = agentTiltTimersRef.current.get(actorId);
          if (prevTiltTimer) {
            clearTimeout(prevTiltTimer);
            agentTiltTimersRef.current.delete(actorId);
          }
          if (clampedRot !== 0) {
            const tiltTimer = setTimeout(() => {
              agentTiltTimersRef.current.delete(actorId);
              if (!mountedRef.current) return;
              const curTarget = agentTargetsRef.current.get(actorId);
              if (curTarget && curTarget.rotationRad !== 0) {
                agentTargetsRef.current.set(actorId, { ...curTarget, rotationRad: 0 });
                ensureLoopRunning();
              }
            }, AGENT_TILT_SETTLE_MS);
            agentTiltTimersRef.current.set(actorId, tiltTimer);
          }

          // Tactile click squish + click ripple when Agent clicks
          if (isClick) {
            spawnRipple(next.nx, next.ny, "left");
            const prevClickTimer = agentClickTimersRef.current.get(actorId);
            if (prevClickTimer) clearTimeout(prevClickTimer);
            const timer = setTimeout(() => {
              agentClickTimersRef.current.delete(actorId);
              if (!mountedRef.current) return;
              const curTarget = agentTargetsRef.current.get(actorId);
              if (curTarget) agentTargetsRef.current.set(actorId, { ...curTarget, clicking: false });
              const curDisp = agentDisplaysRef.current.get(actorId);
              if (curDisp) {
                agentDisplaysRef.current.set(actorId, { ...curDisp, clicking: false });
                setAgentCursors([...agentDisplaysRef.current.values()]);
              }
            }, 180);
            agentClickTimersRef.current.set(actorId, timer);
          }

          if (!prevDisplay) {
            const initial: AgentPoseState = {
              ...next,
              rotationRad: cursorSettings.rotate ? next.rotationRad : 0,
            };
            agentDisplaysRef.current.set(actorId, initial);
            setAgentCursors([...agentDisplaysRef.current.values()]);
          } else {
            // Wake immediately from idle or update click/label state before interpolation ticks.
            if (prevDisplay.idle || isClick || prevDisplay.label !== resolvedLabel) {
              agentDisplaysRef.current.set(actorId, {
                ...prevDisplay,
                label: resolvedLabel,
                action: next.action,
                clicking: next.clicking,
                idle: false,
              });
              setAgentCursors([...agentDisplaysRef.current.values()]);
            }
            ensureLoopRunning();
          }
          scheduleIdle(actorId);

          // Follow Agent Camera on mobile: Smart Focus-Follow Zoom gently eases into 1.85x when observing an active Agent
          if (mobileSettings.followAgentCamera && !interactive && touchInput && smartFocusZoom) {
            if (zoomRef.current > 1.05) {
              if (!autoZoomedRef.current) return;
              const targetPanX = clamp((0.5 - next.nx) * (zoomRef.current - 1) * 0.5, -0.45, 0.45);
              const targetPanY = clamp((0.5 - next.ny) * (zoomRef.current - 1) * 0.5, -0.45, 0.45);
              updateCamera(zoomRef.current, targetPanX, targetPanY, true);
            } else if (next.actorKind === "agent") {
              const autoZoom = 1.85;
              const targetPanX = clamp((0.5 - next.nx) * (autoZoom - 1) * 0.5, -0.45, 0.45);
              const targetPanY = clamp((0.5 - next.ny) * (autoZoom - 1) * 0.5, -0.45, 0.45);
              updateCamera(autoZoom, targetPanX, targetPanY, true);
            }
          }
        },
        clearAgentCursors() {
          for (const id of agentClickTimersRef.current.values()) clearTimeout(id);
          agentClickTimersRef.current.clear();
          for (const id of agentTiltTimersRef.current.values()) clearTimeout(id);
          agentTiltTimersRef.current.clear();
          for (const timer of agentIdleTimersRef.current.values()) clearTimeout(timer);
          agentIdleTimersRef.current.clear();
          agentTargetsRef.current.clear();
          agentDisplaysRef.current.clear();
          actorDirectoryRef.current.clear();
          setAgentCursors([]);
        },
        pushHitResult(result) {
          lastHitResultRef.current = result;
          setCursorShape(result.shape);
          setMagnetRect(result.interactive ? result.elementRect : null);
        },
        focusKeyboard() {
          imeInputRef.current?.focus({ preventScroll: true });
        },
        resetZoom() {
          updateCamera(1, 0, 0);
        },
        stepZoom(direction) {
          moveView(stepViewerZoom(zoomRef.current, direction), 0, 0, true);
        },
        panView(dx, dy, done) {
          moveView(zoomRef.current, dx, dy, done);
        },
        triggerRightClick() {
          touchScrollRef.current = null;
          const pos = cursorPosRef.current;
          spawnRipple(pos.nx, pos.ny, "right");
          triggerHaptic("medium");
          onSendAction({
            kind: "click",
            nx: pos.nx,
            ny: pos.ny,
            button: "right",
            clickCount: 1,
            geometryEpoch,
            ...(stickyModifiers.length ? { modifiers: stickyModifiers } : {}),
          });
          onConsumeLatchedModifiers();
        },
        getCursorContext() {
          return {
            nx: cursorPosRef.current.nx,
            ny: cursorPosRef.current.ny,
            hit: lastHitResultRef.current,
          };
        },
        setPointerLock(locked) {
          if (typeof document === "undefined") return;
          try {
            if (locked) {
              const surface = surfaceRef.current;
              imeInputRef.current?.focus({ preventScroll: true });
              void Promise.resolve(surface?.requestPointerLock?.()).catch(() => {});
            } else if (document.pointerLockElement === surfaceRef.current) {
              document.exitPointerLock?.();
            }
          } catch {
            // Pointer Lock unavailable in this runtime
          }
        },
        locateCursor() {
          surfaceRef.current?.removeAttribute("data-desktop-cursor");
          pendingDesktopMoveRef.current = null;
          setLocalCursor({ nx: 0.5, ny: 0.5 });
          updateCamera(zoomRef.current, 0, 0);
          setCursorLocateCount((count) => count + 1);
        },
      }),
      [
        cursorSettings.rotate,
        moveView,
        retireCursor,
        scheduleIdle,
        ensureLoopRunning,
        geometryEpoch,
        interactive,
        mobileSettings.followAgentCamera,
        onConsumeLatchedModifiers,
        onSendAction,
        updateCamera,
        setLocalCursor,
        smartFocusZoom,
        spawnRipple,
        stickyModifiers,
        syncPredictedCursorDom,
        touchInput,
        triggerHaptic,
      ],
    );

    // Keyboard-Aware Pan via visualViewport resize
    useEffect(() => {
      if (!mobileSettings.keyboardAwarePan || typeof window === "undefined" || !window.visualViewport) return;
      const vv = window.visualViewport;
      const onResize = () => {
        const kbHeight = Math.max(0, window.innerHeight - vv.height);
        if (kbHeight > 120) {
          if (!keyboardPanRestoreRef.current) {
            keyboardPanRestoreRef.current = { zoom: zoomRef.current, panX: panRef.current.x, panY: panRef.current.y };
          }
          const c = cursorPosRef.current;
          const nextZoom = Math.max(zoomRef.current, 1.35);
          const nextPanX = clamp((0.5 - c.nx) * 0.45, -0.4, 0.4);
          const nextPanY = clamp((0.35 - c.ny) * 0.55, -0.45, 0.45);
          updateCamera(nextZoom, nextPanX, nextPanY);
        } else if (keyboardPanRestoreRef.current) {
          const prev = keyboardPanRestoreRef.current;
          keyboardPanRestoreRef.current = null;
          updateCamera(prev.zoom, prev.panX, prev.panY);
        }
      };
      vv.addEventListener("resize", onResize);
      return () => vv.removeEventListener("resize", onResize);
    }, [mobileSettings.keyboardAwarePan, updateCamera]);

    const sampleTouchPair = (now: number) => {
      const pair = touchPairRef.current;
      if (!pair?.dirty || pointersRef.current.size !== 2) return;
      pair.dirty = false;
      const [first, second] = pointersRef.current.values();
      if (!first || !second) return;
      const x = (first.x + second.x) / 2;
      const y = (first.y + second.y) / 2;
      const distance = Math.hypot(first.x - second.x, first.y - second.y);
      if (pair.intent === "pending") {
        const travel = Math.hypot(x - pair.startX, y - pair.startY);
        const spread = Math.abs(distance - pair.distance);
        if (pair.distance >= 12 && spread >= TOUCH_SLOP && spread > travel * 1.25) {
          pair.intent = "pinch";
        } else if (travel >= TOUCH_SLOP) {
          pair.intent = pair.mode === "pan_zoom" ? "pan" : "scroll";
          pair.axis = Math.abs(x - pair.startX) > Math.abs(y - pair.startY) ? "x" : "y";
        } else return;
      }
      gestureMovedRef.current = true;

      if (pair.intent === "scroll") {
        if (interactive) {
          touchScrollRef.current ??= {
            point: touchPairPoint(pair),
            axis: pair.axis,
            distance: 0,
            velocity: 0,
          };
          const scroll = touchScrollRef.current;
          const delta = pair.axis === "x" ? x - pair.x : y - pair.y;
          scroll.distance += delta;
          if (delta !== 0) {
            const velocity = (delta * 1000) / Math.max(8, now - pair.lastAt);
            pair.velocity = clamp(velocity, -1800, 1800);
            pair.lastAt = now;
          }
        }
      } else {
        const box = surfaceRef.current?.getBoundingClientRect();
        if (!box?.width || !box.height) return;
        const nextZoom =
          pair.intent === "pinch" ? clamp((pair.zoom * distance) / pair.distance, 1, MAX_VIEWER_ZOOM) : pair.zoom;
        const scale = nextZoom / pair.zoom;
        const anchorX = (pair.startX - box.left) / box.width - 0.5;
        const anchorY = (pair.startY - box.top) / box.height - 0.5;
        const dx = (x - pair.startX) / box.width;
        const dy = (y - pair.startY) / box.height;
        const nextPanX =
          nextZoom === 1
            ? 0
            : boundPan(
                anchorX + dx - (anchorX - pair.panX) * scale,
                fittedVideoRect?.width ?? surfaceSize.w,
                surfaceSize.w,
                nextZoom,
              );
        const nextPanY =
          nextZoom === 1
            ? 0
            : boundPan(
                anchorY + dy - (anchorY - pair.panY) * scale,
                fittedVideoRect?.height ?? surfaceSize.h,
                surfaceSize.h,
                nextZoom,
              );
        if (pair.intent === "pinch") setPinchPill(Math.round(nextZoom * 100));
        updateCamera(nextZoom, nextPanX, nextPanY);
      }
      pair.x = x;
      pair.y = y;
    };

    const flushTouchScroll = (dtMs: number) => {
      const scroll = touchScrollRef.current;
      if (!interactive || !scroll) return false;
      if (scroll.velocity !== 0) {
        scroll.velocity = stepInertialVelocity(scroll.velocity, 0, dtMs).vx;
        scroll.distance += (scroll.velocity * dtMs) / 1000;
      }
      // Native wheel delivery rounds all nonzero pixel deltas to at least one notch.
      const steps = clamp(Math.trunc(scroll.distance / TOUCH_SCROLL_STEP), -4, 4);
      if (steps !== 0) {
        scroll.distance -= steps * TOUCH_SCROLL_STEP;
        const delta = steps * NATIVE_WHEEL_STEP * (mobileSettings.naturalScroll ? 1 : -1);
        onSendAction({
          kind: "wheel",
          nx: scroll.point.nx,
          ny: scroll.point.ny,
          dx: scroll.axis === "x" ? delta : 0,
          dy: scroll.axis === "y" ? delta : 0,
          geometryEpoch,
          smooth: true,
        });
      }
      return scroll.velocity !== 0 || Math.abs(scroll.distance) >= TOUCH_SCROLL_STEP;
    };

    // Demand-driven rAF step for coalesced pointer moves, Agent cursor interpolation, touch gestures, and edge pan.
    // Never runs when idle; stops automatically once velocity and spring error settle below epsilon.
    tickBodyRef.current = (now: number): boolean => {
      const dtMs = Math.min(50, Math.max(1, now - lastRafTsRef.current));
      lastRafTsRef.current = now;
      let needsMore = false;

      // 1. Flush coalesced desktop pointer_move
      const move = pendingDesktopMoveRef.current;
      if (move && now >= (move.readyAt ?? 0)) {
        pendingDesktopMoveRef.current = null;
        if (interactive)
          onSendAction({
            kind: "pointer_move",
            nx: move.nx,
            ny: move.ny,
            geometryEpoch,
            ...(move.mods ? { modifiers: move.mods } : {}),
          });
        maybeQueryHitTest(move.nx, move.ny);
      }

      // 2. Smooth Agent cursor interpolation (120Hz) for all active Agents until settled
      if (agentTargetsRef.current.size > 0) {
        const speedFactor =
          cursorSettings.motionStyle === "snappy"
            ? 0.42
            : cursorSettings.motionStyle === "soft_spring"
              ? 0.22
              : cursorSettings.motionStyle === "quiet"
                ? 0.55
                : 0.3;
        const alpha = 1 - (1 - speedFactor) ** (dtMs / 8.33);
        let metadataChanged = false;
        for (const [actorId, target] of agentTargetsRef.current.entries()) {
          const cur = agentDisplaysRef.current.get(actorId) ?? target;
          const targetRot = cursorSettings.rotate ? target.rotationRad : 0;
          const nextNx = cur.nx + (target.nx - cur.nx) * alpha;
          const nextNy = cur.ny + (target.ny - cur.ny) * alpha;
          const nextRot = cursorSettings.rotate ? cur.rotationRad + (targetRot - cur.rotationRad) * alpha : 0;
          const distErr = Math.hypot(target.nx - nextNx, target.ny - nextNy);
          const rotErr = Math.abs(targetRot - nextRot);
          const settled = distErr <= 0.0004 && rotErr <= 0.002;
          const next: AgentPoseState = {
            ...target,
            nx: settled ? target.nx : nextNx,
            ny: settled ? target.ny : nextNy,
            rotationRad: settled ? targetRot : nextRot,
            clicking: cur.clicking ?? target.clicking,
            idle: cur.idle ?? target.idle,
          };
          agentDisplaysRef.current.set(actorId, next);
          if (
            cur.action !== next.action ||
            cur.label !== next.label ||
            cur.nx > 0.5 !== next.nx > 0.5 ||
            cur.ny > 0.5 !== next.ny > 0.5
          )
            metadataChanged = true;
          const node = agentNodesRef.current.get(actorId);
          if (node) {
            node.style.left = `${next.nx * 100}%`;
            node.style.top = `${next.ny * 100}%`;
            node.style.setProperty("--comp-agent-rotation", `${next.rotationRad}rad`);
          }
          needsMore ||= !settled;
        }
        if (metadataChanged) {
          setAgentCursors([...agentDisplaysRef.current.values()]);
        }
      }

      sampleTouchPair(now);
      if (flushTouchScroll(dtMs)) needsMore = true;

      // Keep the drop under the contact while edge panning changes the camera.
      const contact = pointersRef.current.values().next().value;
      const directDrag =
        touchMode === "direct" && gestureMovedRef.current && Boolean(touchDragRef.current || lockedDragRef.current);
      if (
        contact &&
        interactive &&
        mobileSettings.edgePanning &&
        pointersRef.current.size === 1 &&
        maxFingersRef.current === 1 &&
        (directDrag || touchMode === "touchpad") &&
        zoomRef.current > 1.15
      ) {
        const c = cursorPosRef.current;
        const video = fitVideo(surfaceSize.w, surfaceSize.h);
        const direct = directDrag ? toNorm(contact.x, contact.y) : null;
        if (video && (!directDrag || direct?.inViewport)) {
          const x = direct
            ? direct.viewX / surfaceSize.w
            : 0.5 + ((c.nx - 0.5) * video.width * zoomRef.current) / surfaceSize.w + panRef.current.x;
          const y = direct
            ? direct.viewY / surfaceSize.h
            : 0.5 + ((c.ny - 0.5) * video.height * zoomRef.current) / surfaceSize.h + panRef.current.y;
          const { panDx, panDy } = computeEdgeAutoPan(clamp(x, 0, 1), clamp(y, 0, 1), zoomRef.current, dtMs);
          const nextPan = {
            x: boundPan(panRef.current.x - panDx, video.width, surfaceSize.w, zoomRef.current),
            y: boundPan(panRef.current.y - panDy, video.height, surfaceSize.h, zoomRef.current),
          };
          if (nextPan.x !== panRef.current.x || nextPan.y !== panRef.current.y) {
            panRef.current = nextPan;
            if (directDrag) {
              const point = toNorm(contact.x, contact.y);
              if (point) setLocalCursor({ nx: point.nx, ny: point.ny });
            }
            updateCamera(zoomRef.current, nextPan.x, nextPan.y);
            needsMore = true;
          }
        }
      }

      // 2.5 Reconcile & fade zero-latency local cursor prediction on remote/high-RTT sessions
      if (syncPredictedCursorDom(now)) needsMore = true;

      return needsMore || pendingDesktopMoveRef.current !== null;
    };

    // biome-ignore lint/correctness/useExhaustiveDependencies: restart interpolation loop when cursor rotation setting toggles
    useEffect(() => {
      if (agentTargetsRef.current.size > 0) ensureLoopRunning();
    }, [cursorSettings.rotate, ensureLoopRunning]);

    useEffect(() => {
      const el = surfaceRef.current;
      if (!el) return;
      let pendingResize = false;
      const update = () => {
        if (isShellResizing()) {
          pendingResize = true;
          return;
        }
        pendingResize = false;
        const r = el.getBoundingClientRect();
        const w = r.width / cssZoom;
        const h = r.height / cssZoom;
        if (w > 0 && h > 0) {
          setSurfaceSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
        }
      };
      update();
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(update);
      ro.observe(el);
      const stopShellResize = subscribeShellResizing((resizing) => {
        if (!resizing && pendingResize) update();
      });
      return () => {
        ro.disconnect();
        stopShellResize();
      };
    }, [cssZoom]);

    // Replay a click that triggered zero-friction auto-takeover as soon as interactive authority arrives.
    useEffect(() => {
      if (!interactive) {
        if (!onAutoTakeOver) pendingTakeOverClickRef.current = null;
        return;
      }
      const pending = pendingTakeOverClickRef.current;
      if (!pending) return;
      pendingTakeOverClickRef.current = null;
      if (performance.now() > pending.expiresAt) return;
      onSendAction({
        kind: "click",
        nx: pending.nx,
        ny: pending.ny,
        button: pending.button,
        clickCount: 1,
        geometryEpoch,
        ...(pending.modifiers ? { modifiers: pending.modifiers } : {}),
      });
    }, [geometryEpoch, interactive, onAutoTakeOver, onSendAction]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: viewport, target and authority changes invalidate gestures
    useLayoutEffect(() => {
      releaseActiveLivePress();
      pendingDesktopMoveRef.current = null;
      pointersRef.current.clear();
      touchDragRef.current = null;
      lockedDragRef.current = null;
      touchPairRef.current = null;
      touchScrollRef.current = null;
      lastTapRef.current = null;
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      setIsDragging(false);
      setDragPreview(null);
      setTouchHalo(null);
      setPinchPill(null);
      setLoupe(null);
      surfaceRef.current?.removeAttribute("data-desktop-pressed");
      if (!interactive) {
        pressedKeysRef.current.clear();
        lastDesktopClickRef.current = null;
        surfaceRef.current?.removeAttribute("data-desktop-cursor");
        if (document.pointerLockElement === surfaceRef.current) document.exitPointerLock?.();
        setCursorShape("default");
      }
      lastHitResultRef.current = null;
      setMagnetRect(null);
    }, [
      geometryEpoch,
      interactive,
      touchMode,
      frameWidth,
      frameHeight,
      scaleMode,
      cssZoom,
      releaseActiveLivePress,
      surfaceSize.w,
      surfaceSize.h,
    ]);

    useLayoutEffect(() => {
      if (!pointerLocked) {
        releaseActiveLivePress();
      }
    }, [pointerLocked, releaseActiveLivePress]);

    useEffect(() => {
      if (!dragLocked && lockedDragRef.current) {
        lockedDragRef.current = null;
        setIsDragging(false);
      }
    }, [dragLocked]);

    const fitVideo = (width: number, height: number) =>
      computerFrameRect(width, height, frameWidth, frameHeight, scaleMode, (window.devicePixelRatio || 1) * cssZoom);
    const fittedVideoRect = fitVideo(surfaceSize.w, surfaceSize.h);

    const toNorm = (clientX: number, clientY: number) => {
      const rect = surfaceRef.current?.getBoundingClientRect();
      if (!rect) return null;
      const width = rect.width / cssZoom;
      const height = rect.height / cssZoom;
      const fitted = fitVideo(width, height);
      if (!fitted) return null;
      const viewX = (clientX - rect.left) / cssZoom;
      const viewY = (clientY - rect.top) / cssZoom;
      const inViewport = viewX >= 0 && viewX <= width && viewY >= 0 && viewY <= height;
      const point = computerFramePoint(
        clamp(viewX, 0, width),
        clamp(viewY, 0, height),
        width,
        height,
        fitted,
        zoomRef.current,
        panRef.current.x,
        panRef.current.y,
      );
      return { ...point, inside: point.inside && inViewport, viewX, viewY, inViewport };
    };

    const canDropAt = (e: React.PointerEvent<HTMLDivElement>, viewport: PointerViewport) => {
      const el = e.currentTarget;
      const rect = el.getBoundingClientRect();
      // Verify current geometry at release, even before ResizeObserver runs.
      if (
        Math.abs(rect.width - viewport.width) > 0.5 ||
        Math.abs(rect.height - viewport.height) > 0.5 ||
        Math.abs(rect.left - viewport.left) > 0.5 ||
        Math.abs(rect.top - viewport.top) > 0.5
      )
        return false;
      if (pointerLocked && e.pointerType !== "touch") return true;
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
        return false;
      const hit = el.ownerDocument.elementFromPoint?.(e.clientX, e.clientY);
      return !hit || el.contains(hit);
    };

    const pointerPoint = (e: { clientX: number; clientY: number }) =>
      pointerLocked ? { ...cursorPosRef.current, inside: true } : toNorm(e.clientX, e.clientY);

    const touchPairPoint = (pair: TouchPair) =>
      (pair.mode === "direct" ? toNorm(pair.startX, pair.startY) : null) ?? cursorPosRef.current;

    const updateDesktopCursor = (point: ReturnType<typeof pointerPoint>) => {
      const surface = surfaceRef.current;
      if (!interactive || !surface || !point?.inside || !("viewX" in point)) {
        surface?.removeAttribute("data-desktop-cursor");
        return;
      }
      cursorPosRef.current = { nx: point.nx, ny: point.ny };
      if (!surface.hasAttribute("data-desktop-cursor")) surface.setAttribute("data-desktop-cursor", "");
    };

    const trackpadPoint = (
      dx: number,
      dy: number,
      dtMs: number,
      box: { width: number; height: number },
      dragging: boolean,
    ): CursorPoint => {
      const movement = applyPointerBallistics(dx, dy, dtMs, {
        sensitivity: mobileSettings.sensitivity,
        enabled: mobileSettings.ballistics,
      });
      const cur = cursorPosRef.current;
      const scale = cssZoom * zoomRef.current;
      const width = Math.max(1, fittedVideoRect ? fittedVideoRect.width * scale : box.width);
      const height = Math.max(1, fittedVideoRect ? fittedVideoRect.height * scale : box.height);
      const nx = clamp(cur.nx + movement.dx / width, 0, 1);
      const ny = clamp(cur.ny + movement.dy / height, 0, 1);
      return !dragging && mobileSettings.targetMagnetism && lastHitResultRef.current?.interactive
        ? applyTargetMagnetism(
            nx,
            ny,
            lastHitResultRef.current.elementRect,
            box.width,
            box.height,
            movement.velocityPtPerSec,
          )
        : { nx, ny };
    };

    const clearHoldTimer = () => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      setLoupe(null);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
      const shortcuts = uiStore?.getState().prefs.shortcuts;
      // Universal Emergency Stop shortcuts: configurable computer-emergency-stop (default ⇧⌘.) or 3x Esc within 900ms
      if (resolveShortcutEvent(e, shortcuts, { scopes: ["computer"] }) === "computer-emergency-stop") {
        e.preventDefault();
        e.stopPropagation();
        onEmergencyStop();
        return;
      }
      if (e.key === "Escape") {
        if (document.pointerLockElement === e.currentTarget) {
          e.preventDefault();
          e.stopPropagation();
          document.exitPointerLock?.();
          return;
        }
        const now = Date.now();
        const recent = [...escTimesRef.current.filter((ts) => now - ts < 900), now];
        escTimesRef.current = recent;
        if (recent.length >= 3) {
          escTimesRef.current = [];
          e.preventDefault();
          e.stopPropagation();
          onEmergencyStop();
          return;
        }
      }

      if (!interactive) {
        if (onAutoTakeOver && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
          onAutoTakeOver();
        }
        return;
      }
      if (e.nativeEvent.isComposing || e.key === "Process" || e.key === "Dead" || composingRef.current) return;

      // Shortcut escape hatch: honor user-customized Ramulus global & tab shortcuts when shortcutsToRemote is false
      if (!shortcutsToRemote && resolveShortcutEvent(e, shortcuts, { scopes: ["global", "tabs"] })) {
        return;
      }

      if (onPaste && e.key.toLowerCase() === "v" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        e.stopPropagation();
        return;
      }

      notifyActivity();
      e.preventDefault();
      e.stopPropagation();
      // Command shortcuts send the mapped Control flag on the key itself.
      // A bare Meta press on Windows would open Start when the user releases it.
      if (smartSwap && localMac && e.key === "Meta") return;
      const keyId = e.code || e.key;
      pressedKeysRef.current.set(keyId, { key: e.key, ...(e.code ? { code: e.code } : {}) });
      const mods = extractModifiers(e, stickyModifiers, smartSwap);
      onSendAction({
        kind: "key_down",
        key: e.key,
        ...(e.code ? { code: e.code } : {}),
        ...(e.repeat ? { repeat: true } : {}),
        ...(mods ? { modifiers: mods } : {}),
      });
      if (stickyModifiers.length > 0) onConsumeLatchedModifiers();
    };

    const handleKeyUp = (e: React.KeyboardEvent<HTMLElement>) => {
      if (!interactive || e.nativeEvent.isComposing || composingRef.current) return;
      const keyId = e.code || e.key;
      const pressed = pressedKeysRef.current.get(keyId);
      if (!pressed) return;
      pressedKeysRef.current.delete(keyId);
      e.preventDefault();
      const mods = extractModifiers(e, stickyModifiers, smartSwap);
      onSendAction({
        kind: "key_up",
        ...pressed,
        ...(mods ? { modifiers: mods } : {}),
      });
    };

    // Release any held remote keys/buttons when window loses focus or tab goes hidden so modifiers never stick down.
    useEffect(() => {
      const releaseAll = () => {
        if (!interactiveRef.current) {
          pressedKeysRef.current.clear();
          return;
        }
        releasePressedKeys();
        releaseActiveLivePress();
      };
      const onVisibility = () => {
        if (document.hidden) releaseAll();
      };
      window.addEventListener("blur", releaseAll);
      document.addEventListener("visibilitychange", onVisibility);
      return () => {
        window.removeEventListener("blur", releaseAll);
        document.removeEventListener("visibilitychange", onVisibility);
      };
    }, [releaseActiveLivePress, releasePressedKeys]);

    const handleTouchPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      updateDesktopCursor(null);
      onDismissHint();
      notifyActivity();
      setLastPointerKind("touch");
      const effectiveMode = touchMode;
      const point = effectiveMode === "direct" ? toNorm(e.clientX, e.clientY) : null;
      if (effectiveMode === "direct" && !point?.inside && pointersRef.current.size === 0) return;
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore synthetic or already-ended pointer IDs.
      }
      const now = performance.now();
      const ptr: ActivePointer = {
        x: e.clientX,
        y: e.clientY,
        startX: e.clientX,
        startY: e.clientY,
        lastT: now,
        viewport: e.currentTarget.getBoundingClientRect(),
      };
      pointersRef.current.set(e.pointerId, ptr);
      const count = pointersRef.current.size;
      if (count === 1) {
        gestureStartAtRef.current = now;
        gestureMovedRef.current = false;
        maxFingersRef.current = 1;
        touchScrollRef.current = null;
        touchHoldConsumedRef.current = false;
        touchDragRef.current = interactive && !dragLocked && point ? point : null;
        if (pinchPillTimerRef.current !== null) {
          clearTimeout(pinchPillTimerRef.current);
          pinchPillTimerRef.current = null;
        }
        setPinchPill(null);
      } else {
        const startingPair = count === 2 && maxFingersRef.current === 1;
        touchPairRef.current = null;
        touchScrollRef.current = null;
        touchDragRef.current = null;
        lastTapRef.current = null;
        pendingDesktopMoveRef.current = null;
        setIsDragging(lockedDragRef.current !== null);
        maxFingersRef.current = Math.max(maxFingersRef.current, count);
        clearHoldTimer();
        if (startingPair) {
          const first = pointersRef.current.values().next().value;
          if (first) {
            const x = (first.x + ptr.x) / 2;
            const y = (first.y + ptr.y) / 2;
            touchPairRef.current = {
              mode: effectiveMode,
              startX: x,
              startY: y,
              x,
              y,
              distance: Math.hypot(first.x - ptr.x, first.y - ptr.y),
              zoom: zoomRef.current,
              panX: panRef.current.x,
              panY: panRef.current.y,
              intent: "pending",
              axis: "y",
              velocity: 0,
              lastAt: now,
              dirty: false,
            };
          }
        }
      }

      if (mobileSettings.touchHalo) {
        const r = e.currentTarget.getBoundingClientRect();
        setTouchHalo({ x: (e.clientX - r.left) / cssZoom, y: (e.clientY - r.top) / cssZoom });
      }

      if (count === 1) {
        if (point) setLocalCursor({ nx: point.nx, ny: point.ny });
        if (effectiveMode === "pan_zoom") return;

        // Check Tap-and-Hold-Drag (second touch quickly after first tap)
        const prevTap = lastTapRef.current;
        if (interactive && !dragLocked && effectiveMode === "touchpad" && prevTap && now - prevTap.at < 260) {
          touchDragRef.current = cursorPosRef.current;
          lastTapRef.current = null;
          pendingDesktopMoveRef.current = null;
          setIsDragging(true);
          triggerHaptic("light");
          return;
        }

        // Arm 400ms stationary hold (Precision Loupe or Right-Click)
        holdTimerRef.current = setTimeout(async () => {
          holdTimerRef.current = null;
          if (!mountedRef.current || pointersRef.current.size !== 1 || gestureMovedRef.current) return;
          if (mobileSettings.longPressAction === "right_click") {
            if (!interactive) return;
            touchHoldConsumedRef.current = true;
            touchDragRef.current = null;
            lastTapRef.current = null;
            const c = cursorPosRef.current;
            spawnRipple(c.nx, c.ny, "right");
            triggerHaptic("medium");
            onSendAction({
              kind: "click",
              nx: c.nx,
              ny: c.ny,
              button: "right",
              clickCount: 1,
              geometryEpoch,
            });
          } else {
            const snap = await onCaptureSnapshot?.();
            if (!mountedRef.current || pointersRef.current.get(e.pointerId) !== ptr || gestureMovedRef.current) return;
            const r = surfaceRef.current?.getBoundingClientRect();
            const cur = cursorPosRef.current;
            triggerHaptic("light");
            setLoupe({
              nx: cur.nx,
              ny: cur.ny,
              screenX: r ? (ptr.x - r.left) / cssZoom : 120,
              screenY: r ? (ptr.y - r.top) / cssZoom : 120,
              ...(snap ? { imgUrl: snap.dataUrl } : {}),
            });
          }
        }, 400);
      }
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      onDismissHint();
      if (e.pointerType !== "touch") {
        setLastPointerKind("mouse");
        nativeDesktopCursorRef.current = !pointerLocked;
        const point = pointerPoint(e);
        updateDesktopCursor(point);
        if (!point?.inside || e.button < 0 || e.button > 2 || desktopPressRef.current) return;
        notifyActivity();
        e.preventDefault();
        (interactive ? imeInputRef.current : surfaceRef.current)?.focus({ preventScroll: true });
        if (!interactive) {
          if (onAutoTakeOver) {
            const btn = mouseButtonToComputer(e.button);
            pendingTakeOverClickRef.current = {
              nx: point.nx,
              ny: point.ny,
              button: btn,
              modifiers: extractModifiers(e, stickyModifiers),
              expiresAt: performance.now() + 2500,
            };
            spawnRipple(point.nx, point.ny, btn === "right" ? "right" : "left");
            onAutoTakeOver();
          }
          return;
        }
        pendingDesktopMoveRef.current = null;
        const button = mouseButtonToComputer(e.button);
        const modifiers = extractModifiers(e, stickyModifiers);
        const useLiveDrag = livePointerDrag || pointerLocked;
        const lockedScale = cssZoom * zoomRef.current;
        const clickX = pointerLocked ? point.nx * (fittedVideoRect?.width ?? 1) * lockedScale : e.clientX;
        const clickY = pointerLocked ? point.ny * (fittedVideoRect?.height ?? 1) * lockedScale : e.clientY;
        const previousClick = lastDesktopClickRef.current;
        let clickCount: 1 | 2 | 3 = 1;
        if (
          button === "left" &&
          previousClick?.button === button &&
          performance.now() - previousClick.at <= 360 &&
          Math.hypot(clickX - previousClick.clientX, clickY - previousClick.clientY) <= 6
        ) {
          clickCount = previousClick.count === 1 ? 2 : 3;
        }
        lastDesktopClickRef.current = null;
        const nowMs = performance.now();
        const predictActive = shouldEnableCursorPrediction({
          interactive: true,
          isRemoteHost: isRemoteHostRef.current,
          rttMs: rttMsRef.current,
          suppressForLocalVectorCursor: showLocalVectorCursorRef.current || nativeDesktopCursorRef.current,
        });
        let predictedRippleSpawned = false;
        if (predictActive) {
          cursorPredictorRef.current.setPressed(true, nowMs);
          const ripple = cursorPredictorRef.current.recordClick(point.nx, point.ny, button, clickCount, nowMs);
          syncPredictedCursorDom(nowMs);
          spawnRipple(ripple.nx, ripple.ny, ripple.kind, true);
          predictedRippleSpawned = true;
          ensureLoopRunning();
        }
        surfaceRef.current?.setAttribute("data-desktop-pressed", "");
        desktopPressRef.current = {
          id: e.pointerId,
          button,
          clickCount,
          clickX,
          clickY,
          clientX: e.clientX,
          clientY: e.clientY,
          nx: point.nx,
          ny: point.ny,
          lastNx: point.nx,
          lastNy: point.ny,
          geometryEpoch,
          viewport: e.currentTarget.getBoundingClientRect(),
          modifiers,
          moved: false,
          liveDispatched: useLiveDrag,
          predictedRippleSpawned,
        };
        if (useLiveDrag) {
          onSendAction({
            kind: "pointer_down",
            nx: point.nx,
            ny: point.ny,
            button,
            clickCount,
            geometryEpoch,
            ...(modifiers ? { modifiers } : {}),
          });
        }
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // Synthetic events may have no live pointer.
        }
        return;
      }
      nativeDesktopCursorRef.current = false;
      handleTouchPointerDown(e);
    };

    const handleTouchPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const ptr = pointersRef.current.get(e.pointerId);
      if (!ptr) return;
      notifyActivity();
      const effectiveMode = touchMode;
      const now = performance.now();
      const dtMs = Math.max(1, now - ptr.lastT);
      const rawDx = e.clientX - ptr.x;
      const rawDy = e.clientY - ptr.y;
      ptr.x = e.clientX;
      ptr.y = e.clientY;
      ptr.lastT = now;

      const totalMove = Math.hypot(e.clientX - ptr.startX, e.clientY - ptr.startY);
      if (totalMove > TOUCH_SLOP) {
        gestureMovedRef.current = true;
        if (!loupe) clearHoldTimer();
      }

      if (maxFingersRef.current > 1) {
        if (pointersRef.current.size === 2 && touchPairRef.current) {
          touchPairRef.current.dirty = true;
          ensureLoopRunning();
        }
        return;
      }

      if (mobileSettings.touchHalo) {
        const r = e.currentTarget.getBoundingClientRect();
        setTouchHalo({ x: (e.clientX - r.left) / cssZoom, y: (e.clientY - r.top) / cssZoom });
      }

      const box = e.currentTarget.getBoundingClientRect();
      const w = Math.max(1, box.width);
      const h = Math.max(1, box.height);

      if (effectiveMode === "pan_zoom") {
        updateCamera(
          zoomRef.current,
          boundPan(
            panRef.current.x + rawDx / w,
            fittedVideoRect?.width ?? surfaceSize.w,
            surfaceSize.w,
            zoomRef.current,
          ),
          boundPan(
            panRef.current.y + rawDy / h,
            fittedVideoRect?.height ?? surfaceSize.h,
            surfaceSize.h,
            zoomRef.current,
          ),
        );
        return;
      }

      const dragging = lockedDragRef.current !== null || (touchDragRef.current !== null && gestureMovedRef.current);
      let point: CursorPoint;
      if (effectiveMode === "direct") {
        const direct = toNorm(e.clientX, e.clientY);
        if (!direct || (!direct.inside && !dragging)) return;
        point = { nx: direct.nx, ny: direct.ny };
      } else {
        point = trackpadPoint(rawDx, rawDy, dtMs, box, dragging);
      }

      const { nx: nextNx, ny: nextNy } = point;
      setLocalCursor(point);
      if (dragging && !isDragging) setIsDragging(true);
      if (loupe) {
        setLoupe((prev) =>
          prev
            ? {
                ...prev,
                nx: nextNx,
                ny: nextNy,
                screenX: (e.clientX - box.left) / cssZoom,
                screenY: (e.clientY - box.top) / cssZoom,
              }
            : null,
        );
      }
      if (!dragging) maybeQueryHitTest(nextNx, nextNy);
      if (mobileSettings.edgePanning && zoomRef.current > 1.15) {
        ensureLoopRunning();
      }
      if (interactive && effectiveMode === "touchpad" && !touchDragRef.current && !lockedDragRef.current) {
        pendingDesktopMoveRef.current = {
          nx: nextNx,
          ny: nextNy,
          mods: stickyModifiers.length ? stickyModifiers : undefined,
        };
        ensureLoopRunning();
      }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") {
        setLastPointerKind("mouse");
        nativeDesktopCursorRef.current = !pointerLocked;
        const press = desktopPressRef.current;
        let point = pointerPoint(e);
        if (pointerLocked && fittedVideoRect) {
          const current = cursorPosRef.current;
          const scale = zoomRef.current * cssZoom;
          point = {
            nx: clamp(current.nx + e.movementX / (fittedVideoRect.width * scale), 0, 1),
            ny: clamp(current.ny + e.movementY / (fittedVideoRect.height * scale), 0, 1),
            inside: true,
          };
          setLocalCursor(point);
        }
        updateDesktopCursor(point);
        if (!point || (!point.inside && !press)) return;
        if (press?.id === e.pointerId) {
          press.lastNx = point.nx;
          press.lastNy = point.ny;
          if (interactive && point.inside) {
            const nowMs = performance.now();
            cursorPredictorRef.current.updateLocalPointer(point.nx, point.ny, nowMs);
            if (syncPredictedCursorDom(nowMs)) ensureLoopRunning();
          }
          press.moved ||= pointerLocked
            ? Math.hypot(point.nx - press.nx, point.ny - press.ny) * (fittedVideoRect?.width ?? 0) > 5
            : Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > 5;
          if (press.liveDispatched && interactive) {
            pendingDesktopMoveRef.current = {
              nx: point.nx,
              ny: point.ny,
              mods: press.modifiers,
            };
            ensureLoopRunning();
          } else if (press.moved && press.button === "left") {
            setDragPreview({ fromNx: press.nx, fromNy: press.ny, toNx: point.nx, toNy: point.ny });
          }
          return;
        }
        if (!interactive) return;
        notifyActivity();
        if (point.inside) {
          const nowMs = performance.now();
          cursorPredictorRef.current.updateLocalPointer(point.nx, point.ny, nowMs);
          syncPredictedCursorDom(nowMs);
        }
        maybeQueryHitTest(point.nx, point.ny);
        pendingDesktopMoveRef.current = {
          nx: point.nx,
          ny: point.ny,
          mods: extractModifiers(e, stickyModifiers),
        };
        ensureLoopRunning();
        return;
      }
      nativeDesktopCursorRef.current = false;
      handleTouchPointerMove(e);
    };

    const handleTouchPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      const effectiveMode = touchMode;
      const ptr = pointersRef.current.get(e.pointerId);
      if (!ptr) return;
      const now = performance.now();
      const pair = touchPairRef.current;
      if (pair && pointersRef.current.size === 2) {
        if (ptr.x !== e.clientX || ptr.y !== e.clientY) {
          ptr.x = e.clientX;
          ptr.y = e.clientY;
          pair.dirty = true;
        }
        sampleTouchPair(now);
        ensureLoopRunning();
      }
      pointersRef.current.delete(e.pointerId);
      clearHoldTimer();
      if (pointersRef.current.size > 0) return;

      setTouchHalo(null);
      touchPairRef.current = null;
      if (pair?.intent === "pinch") {
        if (pinchPillTimerRef.current !== null) clearTimeout(pinchPillTimerRef.current);
        pinchPillTimerRef.current = setTimeout(() => {
          pinchPillTimerRef.current = null;
          if (mountedRef.current) setPinchPill(null);
        }, 650);
      }

      const duration = now - gestureStartAtRef.current;
      const maxFingers = maxFingersRef.current;
      const totalDx = e.clientX - ptr.startX;
      const totalDy = e.clientY - ptr.startY;
      const totalDist = Math.hypot(totalDx, totalDy);
      const drag = touchDragRef.current;
      touchDragRef.current = null;
      setIsDragging(lockedDragRef.current !== null);
      if (touchHoldConsumedRef.current) return;

      if (loupe && maxFingers === 1) {
        if (!interactive || !canDropAt(e, ptr.viewport)) return;
        const { nx, ny } = cursorPosRef.current;
        lastTapRef.current = null;
        pendingDesktopMoveRef.current = null;
        spawnRipple(nx, ny, "left");
        triggerHaptic("light");
        onSendAction({
          kind: "click",
          nx,
          ny,
          button: "left",
          clickCount: 1,
          geometryEpoch,
          ...(stickyModifiers.length ? { modifiers: stickyModifiers } : {}),
        });
        onConsumeLatchedModifiers();
        return;
      }

      if (drag && interactive && (gestureMovedRef.current || totalDist > TOUCH_SLOP)) {
        lastTapRef.current = null;
        if (!canDropAt(e, ptr.viewport)) return;
        const end =
          effectiveMode === "direct"
            ? toNorm(e.clientX, e.clientY)
            : trackpadPoint(e.clientX - ptr.x, e.clientY - ptr.y, Math.max(1, now - ptr.lastT), ptr.viewport, true);
        if (end) {
          setLocalCursor({ nx: end.nx, ny: end.ny });
          sendDrag(drag, end);
        }
        return;
      }

      if (effectiveMode === "pan_zoom" && maxFingers < 3) return;

      // 3-finger gestures
      if (maxFingers === 3) {
        if (!gestureMovedRef.current && duration < 350) {
          if (mobileSettings.threeFingerTap === "keyboard") {
            imeInputRef.current?.focus({ preventScroll: true });
          } else if (mobileSettings.threeFingerTap === "toggle_mode") {
            onCycleTouchMode();
          } else if (interactive) {
            const c = cursorPosRef.current;
            onSendAction({ kind: "click", nx: c.nx, ny: c.ny, button: "middle", clickCount: 1, geometryEpoch });
          }
          triggerHaptic("medium");
        } else if (Math.abs(totalDy) > 48 && Math.abs(totalDy) > Math.abs(totalDx) * 1.2) {
          onToggleDock(totalDy < 0);
          triggerHaptic("light");
        } else if (Math.abs(totalDx) > 52 && Math.abs(totalDx) > Math.abs(totalDy) * 1.2) {
          if (mobileSettings.threeFingerSwipeX !== "none") {
            onThreeFingerSwipeX?.(totalDx > 0 ? 1 : -1);
            triggerHaptic("light");
          }
        }
        return;
      }

      // 2-finger gestures
      if (maxFingers === 2) {
        if (!gestureMovedRef.current && totalDist <= TOUCH_SLOP && duration < 320) {
          const c = pair ? touchPairPoint(pair) : cursorPosRef.current;
          spawnRipple(c.nx, c.ny, "right");
          triggerHaptic("medium");
          if (interactive) {
            onSendAction({ kind: "click", nx: c.nx, ny: c.ny, button: "right", clickCount: 1, geometryEpoch });
            onConsumeLatchedModifiers();
          }
        } else if (
          pair?.intent === "scroll" &&
          touchScrollRef.current &&
          mobileSettings.inertialScroll &&
          now - pair.lastAt < 75
        ) {
          touchScrollRef.current.velocity = pair.velocity * 0.45;
          ensureLoopRunning();
        }
        return;
      }

      // 1-finger tap / double-tap
      if (maxFingers === 1 && !gestureMovedRef.current && totalDist <= TOUCH_SLOP && duration < 320) {
        if (!canDropAt(e, ptr.viewport)) return;
        const targetPos = effectiveMode === "direct" ? toNorm(e.clientX, e.clientY) : cursorPosRef.current;
        if (!targetPos || ("inside" in targetPos && !targetPos.inside)) return;
        if (effectiveMode === "direct") setLocalCursor(targetPos);
        if (!interactive) {
          if (onAutoTakeOver) {
            pendingTakeOverClickRef.current = {
              nx: targetPos.nx,
              ny: targetPos.ny,
              button: "left",
              modifiers: stickyModifiers.length ? stickyModifiers : undefined,
              expiresAt: performance.now() + 2500,
            };
            spawnRipple(targetPos.nx, targetPos.ny, "left");
            triggerHaptic("light");
            onAutoTakeOver();
          }
          return;
        }
        if (handleLockedDragClick(targetPos)) {
          triggerHaptic("light");
          return;
        }
        const prev = lastTapRef.current;
        const isDouble =
          !!prev &&
          now - prev.at < 300 &&
          Math.hypot(
            (prev.nx - targetPos.nx) * (fittedVideoRect?.width ?? 0),
            (prev.ny - targetPos.ny) * (fittedVideoRect?.height ?? 0),
          ) <= 12;
        lastTapRef.current = isDouble ? null : { at: now, nx: targetPos.nx, ny: targetPos.ny };
        spawnRipple(targetPos.nx, targetPos.ny, isDouble ? "double" : "left");
        triggerHaptic("light");
        if (isDouble) scheduleTimeout(() => triggerHaptic("light"), 55);

        pendingDesktopMoveRef.current = null;
        onSendAction({
          kind: "click",
          nx: targetPos.nx,
          ny: targetPos.ny,
          button: "left",
          clickCount: isDouble ? 2 : 1,
          geometryEpoch,
          ...(stickyModifiers.length ? { modifiers: stickyModifiers } : {}),
        });
        onConsumeLatchedModifiers();
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") {
        const press = desktopPressRef.current;
        if (press?.id !== e.pointerId || mouseButtonToComputer(e.button) !== press.button) return;
        desktopPressRef.current = null;
        cursorPredictorRef.current.setPressed(false, performance.now());
        if (syncPredictedCursorDom(performance.now())) ensureLoopRunning();
        setDragPreview(null);
        surfaceRef.current?.removeAttribute("data-desktop-pressed");
        const point = pointerPoint(e);
        const moved =
          press.moved || (!pointerLocked && Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > 5);
        if (
          !moved &&
          interactive &&
          press.geometryEpoch === geometryEpoch &&
          press.button === "left" &&
          point?.inside
        ) {
          lastDesktopClickRef.current = {
            at: performance.now(),
            clientX: press.clickX,
            clientY: press.clickY,
            button: press.button,
            count: press.clickCount,
          };
        }
        if (press.liveDispatched) {
          pendingDesktopMoveRef.current = null;
          const endNx = point?.nx ?? press.lastNx;
          const endNy = point?.ny ?? press.lastNy;
          if (!moved && !press.predictedRippleSpawned) {
            spawnRipple(
              press.nx,
              press.ny,
              press.button === "right" ? "right" : press.clickCount > 1 ? "double" : "left",
            );
          }
          if (interactive) {
            onSendAction({
              kind: "pointer_up",
              nx: endNx,
              ny: endNy,
              button: press.button,
              clickCount: press.clickCount,
              geometryEpoch: press.geometryEpoch,
              ...(press.modifiers ? { modifiers: press.modifiers } : {}),
            });
          }
          if (stickyModifiers.length > 0) onConsumeLatchedModifiers();
          return;
        }
        if (!interactive || press.geometryEpoch !== geometryEpoch || !canDropAt(e, press.viewport)) return;
        updateDesktopCursor(point);
        if (!point) return;
        if (moved && press.button === "left") {
          lastDesktopClickRef.current = null;
          sendDrag(press, point);
          return;
        } else if (!moved && point.inside) {
          const { clickCount } = press;
          if (!press.predictedRippleSpawned) {
            spawnRipple(press.nx, press.ny, press.button === "right" ? "right" : clickCount >= 2 ? "double" : "left");
          }
          onSendAction({
            kind: "click",
            nx: press.nx,
            ny: press.ny,
            button: press.button,
            clickCount,
            geometryEpoch,
            ...(press.modifiers ? { modifiers: press.modifiers } : {}),
          });
        }
        if (stickyModifiers.length > 0) onConsumeLatchedModifiers();
        return;
      }
      handleTouchPointerUp(e);
    };

    const handleTouchPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!pointersRef.current.delete(e.pointerId)) return;
      touchHoldConsumedRef.current = true;
      clearHoldTimer();
      touchDragRef.current = null;
      lockedDragRef.current = null;
      touchPairRef.current = null;
      touchScrollRef.current = null;
      pendingDesktopMoveRef.current = null;
      lastTapRef.current = null;
      setIsDragging(false);
      setTouchHalo(null);
      setPinchPill(null);
    };

    // CRITICAL: pointercancel (OS gesture, palm rejection, scroll handoff) must abort silently
    // and NEVER commit a synthetic click, right-click, 3-finger gesture, or inertial scroll.
    const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") {
        const press = desktopPressRef.current;
        if (press?.id === e.pointerId) {
          desktopPressRef.current = null;
          if (press.liveDispatched && interactive) {
            onSendAction({
              kind: "pointer_up",
              nx: press.lastNx,
              ny: press.lastNy,
              button: press.button,
              clickCount: press.clickCount,
              geometryEpoch: press.geometryEpoch,
              ...(press.modifiers ? { modifiers: press.modifiers } : {}),
            });
          }
        }
        setDragPreview(null);
        surfaceRef.current?.removeAttribute("data-desktop-pressed");
        pendingDesktopMoveRef.current = null;
        return;
      }
      handleTouchPointerCancel(e);
    };

    const swipeLocked =
      touchMode === "pan_zoom" ||
      touchMode === "direct" ||
      (mobileSettings.leftEdgeGuard && (interactive || touchMode === "touchpad"));

    const resolveAgentColor = (actorId: string): string =>
      cursorSettings.colorMode === "multi_agent"
        ? (MULTI_AGENT_PALETTE[
            Math.abs(actorId.split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0)) % MULTI_AGENT_PALETTE.length
          ] ?? "var(--comp-agent-accent, #2f6b55)")
        : "var(--comp-agent-accent, #2f6b55)";

    const usingTouch = lastPointerKind === "touch" || (lastPointerKind === null && touchInput);
    const showLocalVectorCursor =
      pointerLocked ||
      (usingTouch && (touchMode === "touchpad" || (interactive && (touchMode === "direct" || isDragging))));
    showLocalVectorCursorRef.current = showLocalVectorCursor;
    const localCursorShape: SystemCursorShapeName = isDragging ? "grabbing" : cursorShape;
    const localCursorHotspot = cursorHotspotOffset(localCursorShape);
    const nativeDesktopCursor = showLocalVectorCursor
      ? "none"
      : interactive
        ? systemCursorToCss(dragPreview ? "grabbing" : cursorShape)
        : onAutoTakeOver
          ? "pointer"
          : "default";

    const wheelHandlerRef = useRef<(e: WheelEvent) => void>(() => {});
    wheelHandlerRef.current = (e: WheelEvent) => {
      if (!interactive) return;
      const point = pointerPoint(e);
      if (!point?.inside) return;
      e.preventDefault();
      notifyActivity();
      const surfaceEl = surfaceRef.current;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? (surfaceEl?.clientHeight ?? 600) : 1;
      const modifiers = extractModifiers(e, stickyModifiers);
      onSendAction({
        kind: "wheel",
        nx: point.nx,
        ny: point.ny,
        dx: e.deltaX * unit,
        dy: e.deltaY * unit,
        geometryEpoch,
        smooth: true,
        ...(modifiers ? { modifiers } : {}),
      });
      if (stickyModifiers.length > 0) onConsumeLatchedModifiers();
    };

    // Attach a non-passive wheel listener so preventDefault() blocks outer scroll cleanly without Chromium passive warnings.
    useEffect(() => {
      const el = surfaceRef.current;
      if (!el) return;
      const listener = (e: WheelEvent) => wheelHandlerRef.current(e);
      el.addEventListener("wheel", listener, { passive: false });
      return () => el.removeEventListener("wheel", listener);
    }, []);

    return (
      <div
        ref={surfaceRef}
        className={`comp-gesture-surface${interactive ? " is-interactive" : ""}`}
        style={{ cursor: nativeDesktopCursor }}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: interactive remote desktop capture surface requires focus for keyboard forwarding
        tabIndex={0}
        role="application"
        aria-label={t("computer.title")}
        data-computer-swipe-lock={swipeLocked ? "true" : undefined}
        data-touch-mode={touchMode}
        data-cursor-shape={cursorShape}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onPaste={onPaste}
        onBlur={(e) => {
          if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
          if (interactiveRef.current) {
            releasePressedKeys();
            releaseActiveLivePress();
          } else {
            pressedKeysRef.current.clear();
          }
        }}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerLeave={(e) => {
          if (e.pointerType === "touch" || pointerLocked) return;
          updateDesktopCursor(null);
          pendingDesktopMoveRef.current = null;
          cursorPredictorRef.current.reset();
          syncPredictedCursorDom(performance.now());
        }}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
      >
        {/* Hidden IME / Mobile soft keyboard bridge */}
        <input
          ref={imeInputRef}
          type="text"
          className="comp-ime-bridge"
          aria-label={t("computer.imeInput")}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const value = e.currentTarget.value;
            e.currentTarget.value = "";
            if (interactive && value) {
              onSendAction({ kind: "text", text: value });
            }
          }}
          onInput={(e) => {
            if (composingRef.current) return;
            const value = e.currentTarget.value;
            e.currentTarget.value = "";
            if (interactive && value) {
              onSendAction({ kind: "text", text: value });
            }
          }}
        />

        <div
          className="comp-viewport-transform"
          style={
            !sharedViewport && (zoom !== 1 || panX !== 0 || panY !== 0)
              ? { transform: `translate3d(${panX * 100}%, ${panY * 100}%, 0) scale(${zoom})` }
              : undefined
          }
          aria-hidden="true"
        >
          <div className="comp-video-overlay" style={fittedVideoRect ?? { inset: 0 }}>
            {approvalTarget && fittedVideoRect ? (
              <div
                className="comp-approval-highlight"
                style={{
                  left: `${approvalTarget.nx * 100}%`,
                  top: `${approvalTarget.ny * 100}%`,
                  width: `${approvalTarget.nw * 100}%`,
                  height: `${approvalTarget.nh * 100}%`,
                }}
              />
            ) : null}
            {/* Same-host deferred drag trajectory preview */}
            {dragPreview ? (
              <svg className="comp-drag-preview" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <line
                  x1={dragPreview.fromNx * 100}
                  y1={dragPreview.fromNy * 100}
                  x2={dragPreview.toNx * 100}
                  y2={dragPreview.toNy * 100}
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            ) : null}

            {/* Target Magnetism Highlight Halo */}
            {magnetRect && !isDragging ? (
              <div
                className="comp-magnet-halo"
                style={{
                  left: `${magnetRect.nx * 100}%`,
                  top: `${magnetRect.ny * 100}%`,
                  width: `${magnetRect.nw * 100}%`,
                  height: `${magnetRect.nh * 100}%`,
                }}
                aria-hidden="true"
              />
            ) : null}

            {/* Click Ripples (including 0-ms predicted remote clicks) */}
            {ripples.map((r) => (
              <div
                key={r.id}
                className={`comp-ripple is-${r.kind}${r.predicted ? " is-predicted" : ""}`}
                style={{ left: `${r.nx * 100}%`, top: `${r.ny * 100}%` }}
                aria-hidden="true"
              />
            ))}

            {/* Zero-latency local cursor prediction reticle on remote / high-RTT paths */}
            <div
              ref={predCursorRef}
              className="comp-pred-cursor"
              data-active="false"
              data-pressed="false"
              style={{ opacity: 0 }}
              aria-hidden="true"
            >
              <span className="comp-pred-cursor-ring" />
              <span className="comp-pred-cursor-dot" />
            </div>

            {/* Vector cursor strictly for Touchpad / Touch Direct / Pointer Lock (never collides with native desktop cursor) */}
            {showLocalVectorCursor ? (
              <div
                ref={localCursorRef}
                className={`comp-local-cursor${isDragging ? " is-dragging" : ""}`}
                style={{
                  left: `${cursorPosRef.current.nx * 100}%`,
                  top: `${cursorPosRef.current.ny * 100}%`,
                  transform: `translate(-${localCursorHotspot.x}px, -${localCursorHotspot.y}px)`,
                }}
                aria-hidden="true"
              >
                {isDragging ? (
                  <span
                    className="comp-cursor-press"
                    style={{ left: localCursorHotspot.x, top: localCursorHotspot.y }}
                  />
                ) : null}
                {cursorLocateCount > 0 ? (
                  <span
                    className="comp-cursor-locate"
                    key={cursorLocateCount}
                    style={{ left: localCursorHotspot.x, top: localCursorHotspot.y }}
                  />
                ) : null}
                <span
                  className="comp-local-cursor-glyph"
                  style={{ transformOrigin: `${localCursorHotspot.x}px ${localCursorHotspot.y}px` }}
                >
                  <VectorCursorSvg shape={localCursorShape} variant="macos" />
                </span>
                {isDragging ? <span className="comp-drag-pill">{t("computer.gesture.dragging")}</span> : null}
              </div>
            ) : null}

            {/* 120Hz Vector Agent Cursors (macOS stemmed arrow silhouette with theme/multi-agent tint & level pill badge) */}
            {agentCursors.map((ac) => {
              const displayed = agentDisplaysRef.current.get(ac.actorId) ?? ac;
              const shape: SystemCursorShapeName =
                ac.action === "type" ? "text" : ac.action === "drag" ? "grabbing" : "default";
              const hot = cursorHotspotOffset(shape);
              const color = resolveAgentColor(ac.actorId);
              return (
                <div
                  key={ac.actorId}
                  ref={(node) => {
                    if (node) agentNodesRef.current.set(ac.actorId, node);
                    else agentNodesRef.current.delete(ac.actorId);
                  }}
                  className={`comp-agent-cursor${cursorSettings.float ? " has-float" : ""}${cursorSettings.halo ? " has-halo" : ""}${ac.clicking ? " is-clicking" : ""}${ac.idle ? " is-idle" : ""}`}
                  data-action={ac.action}
                  data-actor-id={ac.actorId}
                  style={{
                    left: `${displayed.nx * 100}%`,
                    top: `${displayed.ny * 100}%`,
                    ["--comp-agent-rotation" as string]: cursorSettings.rotate ? `${displayed.rotationRad}rad` : "0rad",
                    transform: `translate(-${hot.x}px, -${hot.y}px)`,
                  }}
                  aria-hidden="true"
                >
                  {cursorSettings.halo ? (
                    <span
                      className="comp-agent-halo"
                      style={{
                        left: `${hot.x}px`,
                        top: `${hot.y}px`,
                        ["--comp-agent-halo-color" as string]: color,
                      }}
                    />
                  ) : null}
                  <span
                    className="comp-agent-arrow"
                    style={{
                      transformOrigin: `${hot.x}px ${hot.y}px`,
                    }}
                  >
                    <VectorCursorSvg shape={shape} color={color} variant="agent" />
                  </span>
                  <AgentCursorBadge
                    mode={cursorSettings.badge}
                    label={ac.label}
                    action={ac.action}
                    nx={displayed.nx}
                    ny={displayed.ny}
                    color={color}
                  />
                </div>
              );
            })}
          </div>
        </div>

        {/* Touch Contact Halo (tracks finger in outer stage coordinates) */}
        {touchHalo ? (
          <div className="comp-touch-halo" style={{ left: touchHalo.x, top: touchHalo.y }} aria-hidden="true" />
        ) : null}

        {/* Precision Circular Loupe (2.5x, -64px vertical offset) */}
        {loupe ? (
          <div
            className="comp-loupe"
            style={{
              left: clamp(loupe.screenX, 56, Math.max(56, surfaceSize.w - 56)),
              top: clamp(loupe.screenY - 68, 56, Math.max(56, surfaceSize.h - 56)),
              ...(loupe.imgUrl
                ? {
                    backgroundImage: `url(${loupe.imgUrl})`,
                    backgroundSize: `${(fittedVideoRect?.width ?? surfaceSize.w) * zoomRef.current * 2.5}px ${(fittedVideoRect?.height ?? surfaceSize.h) * zoomRef.current * 2.5}px`,
                    backgroundPosition: `${56 - loupe.nx * (fittedVideoRect?.width ?? surfaceSize.w) * zoomRef.current * 2.5}px ${56 - loupe.ny * (fittedVideoRect?.height ?? surfaceSize.h) * zoomRef.current * 2.5}px`,
                  }
                : {}),
            }}
            aria-hidden="true"
          >
            <span className="comp-loupe-crosshair" />
          </div>
        ) : null}

        {/* Pinch Zoom Pill */}
        {pinchPill !== null ? (
          <div className="comp-pinch-pill num" role="status">
            {pinchPill}%
          </div>
        ) : null}

        {/* 3s Dismissible Micro-Hint */}
        {showMicroHint ? (
          <div className="comp-micro-hint" role="status">
            <span>
              {t(
                `computer.gesture.hint${touchMode === "touchpad" ? "Touchpad" : touchMode === "direct" ? "Direct" : "PanZoom"}`,
              )}
            </span>
          </div>
        ) : null}
      </div>
    );
  },
);
