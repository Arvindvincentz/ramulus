// Shared high-performance Computer Desktop Stage powering both:
// - The dedicated top-level `Computer` destination (`surface="destination"`)
// - Workbench split-pane `computer:<sessionId>` tabs (`surface="workbench"`)
// Reuses <ComputerCanvas>, <GestureCursorEngine>, <FloatingGestureDock>, <ComputerAnnotationDock>,
// <ComputerHudBar> and <ComputerCoPilotDrawer>.
import "./computer.css";
import type { ComputerStreamConnection, HostSourceSummary } from "@ramulus/client";
import {
  type ComputerAuditEvent,
  type ComputerDisplayWindow,
  type ComputerInputAction,
  type ComputerInputLease,
  type ComputerModifierKey,
  type ComputerQualityPreset,
  type ComputerSession,
  type ComputerTarget,
  type ComputerTouchMode,
  DEFAULT_COMPUTER_SETTINGS,
} from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { classifyUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText, readClientText } from "../platform-io.ts";
import { useCssZoom, useShell, useTabHidden, useViewport } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { useKeyboardValue } from "../shell/keyboard.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { formatRouteLabel, formatRttMs } from "../workbench/HostChip.tsx";
import { browserKey, computerKey } from "../workbench/keys.ts";
import { usePageHidden } from "../workbench/use-now.ts";
import { useVoiceDictation } from "../workbench/use-voice-dictation.ts";
import { VoiceDictationBar, VoiceDictationButton } from "../workbench/VoiceDictationBar.tsx";
import { ComputerAnnotationDock } from "./ComputerAnnotationDock.tsx";
import { ComputerCanvas, type ComputerCanvasHandle, type ComputerStreamTelemetry } from "./ComputerCanvas.tsx";
import { ComputerCoPilotDrawer } from "./ComputerCoPilotDrawer.tsx";
import { ComputerHudBar } from "./ComputerHudBar.tsx";
import { openComputerWizard } from "./ComputerWizard.tsx";
import { type ComputerAudioPlayer, createComputerAudioPlayer } from "./computer-audio.ts";
import {
  activeStickyModifierList,
  consumeLatchedModifiers,
  DEFAULT_STICKY_MODIFIERS,
  FloatingGestureDock,
  type StickyModifiersMap,
} from "./FloatingGestureDock.tsx";
import { watchComputerFrames } from "./frame-recovery.ts";
import { type CursorHitResult, GestureCursorEngine, type GestureCursorHandle } from "./GestureCursorEngine.tsx";
import {
  clampVirtualDisplaySize,
  clearSessionThumbnail,
  getComputerClientForHost,
  getHostSourceForSession,
  hostCanControlComputer,
  hostCanViewComputer,
  recordSessionThumbnail,
  resolveRemoteOsKind,
} from "./host-helpers.ts";
import { prepareVideoTrack } from "./prepare-video-track.ts";
import { computerFramePoint, computerFrameRect } from "./viewport-geometry.ts";

const EMPTY_SOURCES: readonly HostSourceSummary[] = [];
const QUALITY_PRESETS: readonly ComputerQualityPreset[] = ["auto", "sharp", "smooth", "saver"];
const TOUCH_MODES: readonly ComputerTouchMode[] = ["direct", "touchpad", "pan_zoom"];

function isViewerDenied(error: unknown) {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  return error.status === 401 || error.status === 403 || error.status === 404;
}
const DISPLAY_RESOLUTIONS = [
  { id: "match_pane", labelKey: "computer.res.match_pane" as const, w: 0, h: 0 },
  { id: "1440x900", labelKey: "computer.res.1440x900" as const, w: 1440, h: 900 },
  { id: "1920x1080", labelKey: "computer.res.1920x1080" as const, w: 1920, h: 1080 },
  { id: "2560x1440", labelKey: "computer.res.2560x1440" as const, w: 2560, h: 1440 },
] as const;

// Shared latest live telemetry registry so Settings L3 Advanced Drawer can inspect active stream telemetry cleanly.
const telemetryListeners = new Set<(t: ComputerStreamTelemetry | null) => void>();
let latestTelemetry: ComputerStreamTelemetry | null = null;
function publishLatestTelemetry(next: ComputerStreamTelemetry | null): void {
  latestTelemetry = next;
  for (const listener of telemetryListeners) listener(next);
}
export function getLatestComputerTelemetry(): ComputerStreamTelemetry | null {
  return latestTelemetry;
}
export function subscribeComputerTelemetry(cb: (t: ComputerStreamTelemetry | null) => void): () => void {
  telemetryListeners.add(cb);
  return () => telemetryListeners.delete(cb);
}

export interface ComputerStageViewProps {
  sessionId: string;
  surface: "destination" | "workbench";
  hidden?: boolean;
  paneId?: string;
  onSessionReplaced?(next: ComputerSession): void;
  onSwitchHost?(hostKey: string): void;
  onOpenInDestination?(sessionId: string): void;
  onBackToDeck?(): void;
}

export function ComputerStageView({
  sessionId,
  surface,
  hidden = false,
  paneId,
  onSessionReplaced,
  onSwitchHost,
  onOpenInDestination,
  onBackToDeck,
}: ComputerStageViewProps) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const viewport = useViewport();
  const tabHidden = useTabHidden();
  const pageHidden = usePageHidden();
  const isHidden = hidden || tabHidden;
  const storeSession = useHostTree((s) => s.computerSessions?.find((sess) => sess.id === sessionId) ?? null);
  const allSources = useHostTree((s) => s.hostSources ?? EMPTY_SOURCES);
  const rootConnection = useHostTree((s) => s.connection);
  const settings = useHostTree((s) => s.computerSettings ?? DEFAULT_COMPUTER_SETTINGS);
  const localPrefs = useUi((s) => s.computerPrefs);

  const [fetchedSession, setFetchedSession] = useState<ComputerSession | null>(null);
  const session = storeSession ?? (fetchedSession?.id === sessionId ? fetchedSession : null);

  const hostSource = useMemo(() => {
    void allSources;
    return getHostSourceForSession(api.host, session, sessionId);
  }, [allSources, api.host, session, sessionId]);

  const computer = useMemo(() => getComputerClientForHost(api.host, hostSource?.key), [api.host, hostSource?.key]);
  const hostConnection = hostSource ? hostSource.connection : rootConnection;
  const targetId = session?.targetId;
  const viewKey = JSON.stringify([hostSource?.key, sessionId, targetId]);
  const [terminalView, setTerminalView] = useState<string | null>(null);
  const denied = hostConnection === "unauthorized" || !hostCanViewComputer(hostSource) || hostSource?.enabled === false;
  const canView = !denied && terminalView !== viewKey;
  const canControl = canView && hostCanControlComputer(hostSource);

  const [lease, setLease] = useState<ComputerInputLease | null>(null);
  const quality = session?.qualityPreset ?? settings.streaming.qualityPreset;
  // Prefer direct Binary WS + hardware WebCodecs over pure-JS Node WebRTC on direct LAN/Tailscale
  // routes whenever WebCodecs is available (eliminates werift RTP packetization jitter and CPU load).
  const preferDirectFrames = typeof VideoDecoder !== "undefined" && quality !== "saver";
  const geometryEpoch = session?.target.geometryEpoch ?? 0;
  const [transport, setTransport] = useState<string>(session?.transport ?? "none");
  const [relayLite, setRelayLite] = useState(false);
  const [mediaMode, setMediaMode] = useState<"direct" | "turn">("direct");
  const [directState, setDirectState] = useState<"connecting" | "connected" | "fallback" | "off">("off");
  const [recording, setRecording] = useState<boolean>(Boolean(session?.recordingPath));
  const [annotating, setAnnotating] = useState<{ dataUrl: string; width: number; height: number } | null>(null);
  const [stickyModifiers, setStickyModifiers] = useState<StickyModifiersMap>(DEFAULT_STICKY_MODIFIERS);
  const [dragLocked, setDragLocked] = useState(false);
  const [zoomPan, setZoomPan] = useState({ zoom: 1, panX: 0, panY: 0 });
  const cameraTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewportBoxRef = useRef<HTMLDivElement>(null);
  const updateZoomPan = useCallback((zoom: number, panX: number, panY: number) => {
    const style = viewportBoxRef.current?.style;
    const transform =
      zoom === 1 && panX === 0 && panY === 0 ? "" : `translate3d(${panX * 100}%, ${panY * 100}%, 0) scale(${zoom})`;
    if (style?.getPropertyValue("--comp-camera-transform") !== transform) {
      style?.setProperty("--comp-camera-transform", transform);
    }
    if (cameraTimer.current !== null) clearTimeout(cameraTimer.current);
    const commit = () => {
      cameraTimer.current = null;
      setZoomPan((previous) =>
        previous.zoom === zoom && previous.panX === panX && previous.panY === panY ? previous : { zoom, panX, panY },
      );
    };
    // Keep the canvas and its overlays on the same compositor transform during a gesture.
    if (transform) cameraTimer.current = setTimeout(commit, 100);
    else commit();
  }, []);
  useEffect(
    () => () => {
      if (cameraTimer.current !== null) clearTimeout(cameraTimer.current);
    },
    [],
  );
  const [frameSize, setFrameSize] = useState({ w: 0, h: 0 });
  const [showHint, setShowHint] = useState(!localPrefs.hintSeen);
  const [emergencyReceipt, setEmergencyReceipt] = useState<string | null>(null);
  const [busyControl, setBusyControl] = useState(false);
  const [busyHandoff, setBusyHandoff] = useState(false);
  const [busyRecord, setBusyRecord] = useState(false);
  const [busyResize, setBusyResize] = useState(false);
  const resizeInFlight = useRef(false);
  const [streamStatus, setStreamStatus] = useState<"connecting" | "preview" | "live" | "reconnecting" | "error">(
    "connecting",
  );
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [preferVideoTrack, setPreferVideoTrack] = useState(typeof VideoDecoder === "undefined");
  const [liveFps, setLiveFps] = useState<number>(0);
  const [liveRttMs, setLiveRttMs] = useState<number | null>(null);
  const [liveTelemetry, setLiveTelemetry] = useState<ComputerStreamTelemetry | null>(null);
  const [diagHudOpen, setDiagHudOpen] = useState(false);
  const [remotePlatform, setRemotePlatform] = useState<string | null>(null);
  const [hostTargets, setHostTargets] = useState<ComputerTarget[]>([]);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [coPilotOpen, setCoPilotOpen] = useState(false);
  const [hudAutoTucked, setHudAutoTucked] = useState(false);
  const [handoffHud, setHandoffHud] = useState<{
    handoffId: string;
    mode: "expanded" | "collapsed";
  } | null>(null);
  const [vdWindows, setVdWindows] = useState<ComputerDisplayWindow[]>([]);
  const [dragOverFiles, setDragOverFiles] = useState(false);
  const [imePillOpen, setImePillOpen] = useState(false);
  const [imeDraft, setImeDraft] = useState("");
  const imeComposingRef = useRef(false);
  const imePillInputRef = useRef<HTMLInputElement>(null);
  const fileUploadInputRef = useRef<HTMLInputElement>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditEvents, setAuditEvents] = useState<ComputerAuditEvent[]>([]);
  const [busyApproval, setBusyApproval] = useState(false);
  const [hasFinePointer, setHasFinePointer] = useState<boolean>(
    () => typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: fine)").matches),
  );
  const audioPlayerRef = useRef<ComputerAudioPlayer | null>(null);
  const lastThumbPublishRef = useRef(0);
  const firstFrameAtRef = useRef<number | null>(null);
  const lastTelemetrySendRef = useRef(0);
  const lastReportedDroppedRef = useRef(0);
  const liveRttMsRef = useRef<number | null>(null);
  liveRttMsRef.current = liveRttMs;
  const targetBoundsRef = useRef(session?.target.bounds ?? null);
  targetBoundsRef.current = session?.target.bounds ?? null;
  const lastAutoResizeRef = useRef<{ width: number; height: number } | null>(null);
  const prevSessionIdRef = useRef(sessionId);

  const frameRecovery = useRef<ReturnType<typeof watchComputerFrames> | null>(null);
  const canvasRef = useRef<ComputerCanvasHandle>(null);
  const gestureRef = useRef<GestureCursorHandle>(null);
  const streamRef = useRef<ComputerStreamConnection | null>(null);
  const seqRef = useRef(0);
  const hitReqRef = useRef(0);
  const inputErrorAtRef = useRef(-Infinity);
  const playbackReadyRef = useRef(false);
  const stopStreamRef = useRef<(() => void) | null>(null);
  const activeViewRef = useRef(viewKey);
  const lastFpsPublishRef = useRef(0);
  const autoTuckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingHitRef = useRef<{
    id: number;
    timer: ReturnType<typeof setTimeout>;
    resolve(hit: CursorHitResult | null): void;
  } | null>(null);
  const stageBoxRef = useRef<HTMLDivElement>(null);
  const leaseRef = useRef<ComputerInputLease | null>(null);
  const confirmedLeaseId = useRef<string | null>(null);
  leaseRef.current = lease;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const computerRef = useRef(computer);
  computerRef.current = computer;
  const tRef = useRef(t);
  tRef.current = t;
  const takingControlRef = useRef(false);

  // Device & orientation layout detection + dynamic pointer: fine check for iPad Magic Keyboard/Trackpad
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(pointer: fine)");
    const onChange = () => setHasFinePointer(mq.matches);
    setHasFinePointer(mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  const isPhoneLandscape =
    viewport.w > viewport.h &&
    viewport.h <= 520 &&
    (env.formFactor === "phone" || env.input.primaryPointer === "coarse");
  const useTouchHud = env.formFactor === "phone" || env.os === "ios" || isPhoneLandscape;
  // On tablets with a fine pointer attached (e.g. iPad Magic Keyboard + Trackpad), hide duplicate FloatingGestureDock
  const tabletHasHardwarePointer = env.formFactor === "tablet" && hasFinePointer && env.input.lastInput !== "touch";
  const enableTouchInput =
    !tabletHasHardwarePointer &&
    (env.input.primaryPointer === "coarse" || env.formFactor !== "desktop" || env.input.lastInput === "touch");
  const cssZoom = useCssZoom();
  const keyboardPhase = useKeyboardValue(env.keyboardAware && !isHidden, cssZoom, (kb) => kb.phase);
  const touchMode: ComputerTouchMode = localPrefs.touchMode ?? settings.mobile.defaultMode;
  const { scaleMode } = localPrefs;
  const targetBounds = session?.target.bounds;
  const pictureFitsTarget =
    !targetBounds ||
    (frameSize.w > 0 &&
      frameSize.h > 0 &&
      Math.abs(frameSize.w * targetBounds.height - frameSize.h * targetBounds.width) <=
        Math.max(frameSize.w, frameSize.h, targetBounds.width, targetBounds.height) * 4);
  const streamActive =
    canView && !isHidden && !pageHidden && hostConnection === "live" && !!session && session.state !== "closed";
  const livePicture = streamActive && streamStatus === "live" && pictureFitsTarget;
  const interactive = Boolean(lease) && canControl && livePicture && session?.state !== "stopped";
  const retainedPicture = frameSize.w > 0 && frameSize.h > 0;
  const recovering =
    hostConnection !== "live" ||
    streamStatus === "reconnecting" ||
    streamStatus === "error" ||
    (streamStatus === "connecting" && retainedPicture);
  const stopped = Boolean(emergencyReceipt || session?.state === "stopped");
  const activeHandoffId =
    !stopped && session?.handoff?.status === "human_taking_over" ? session.handoff.handoffId : null;
  const handoffHudMode = handoffHud?.handoffId === activeHandoffId ? handoffHud.mode : "compact";
  const hudCollapsed = activeHandoffId
    ? handoffHudMode !== "expanded"
    : useTouchHud
      ? Boolean(localPrefs.topHudCollapsed)
      : Boolean(localPrefs.hudCollapsed) || hudAutoTucked;
  const immersive = Boolean(localPrefs.immersive) || isPhoneLandscape;

  const setHudCollapsed = useCallback(
    (next: boolean) => {
      if (activeHandoffId) {
        setHandoffHud({ handoffId: activeHandoffId, mode: next ? "collapsed" : "expanded" });
        return;
      }
      if (!useTouchHud) setHudAutoTucked(false);
      api.ui.getState().set((s) => ({
        computerPrefs: { ...s.computerPrefs, [useTouchHud ? "topHudCollapsed" : "hudCollapsed"]: next },
      }));
    },
    [activeHandoffId, api.ui, useTouchHud],
  );

  const toggleImmersive = useCallback(() => {
    const next = !api.ui.getState().computerPrefs.immersive;
    api.ui.getState().set((s) => ({
      computerPrefs: { ...s.computerPrefs, immersive: next },
    }));
    if (!next) setHudAutoTucked(false);
    // Engage keyboard lock when entering desktop fullscreen immersion with remote shortcuts enabled
    if (typeof navigator !== "undefined" && "keyboard" in navigator) {
      const kb = (navigator as Navigator & { keyboard?: { lock?: () => Promise<void>; unlock?: () => void } }).keyboard;
      if (next && api.ui.getState().computerPrefs.shortcutsToRemote) {
        void kb?.lock?.().catch(() => {});
        if (!useTouchHud) {
          api.overlays.toast(t("computer.keys.capturedHint"));
        }
      } else {
        kb?.unlock?.();
      }
    }
  }, [api.overlays, api.ui, t, useTouchHud]);

  // Release keyboard lock whenever leaving immersion, losing interactive/shortcut capture, switching tabs, or unmounting
  useEffect(() => {
    const kb =
      typeof navigator !== "undefined" && "keyboard" in navigator
        ? (navigator as Navigator & { keyboard?: { unlock?: () => void } }).keyboard
        : undefined;
    if (!immersive || !localPrefs.shortcutsToRemote || !interactive || isHidden || pageHidden) {
      kb?.unlock?.();
    }
    return () => {
      kb?.unlock?.();
    };
  }, [immersive, localPrefs.shortcutsToRemote, interactive, isHidden, pageHidden]);

  // Screen Wake Lock while actively viewing a live remote session (prevents phone/tablet dimming)
  useEffect(() => {
    if (
      isHidden ||
      pageHidden ||
      hostConnection !== "live" ||
      typeof navigator === "undefined" ||
      !("wakeLock" in navigator)
    )
      return;
    let sentinel: { release?: () => Promise<void> } | null = null;
    let disposed = false;
    const wl = (
      navigator as Navigator & { wakeLock?: { request?: (t: "screen") => Promise<{ release: () => Promise<void> }> } }
    ).wakeLock;
    void wl
      ?.request?.("screen")
      .then((s) => {
        if (disposed) void s.release().catch(() => {});
        else sentinel = s;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      void sentinel?.release?.().catch(() => {});
    };
  }, [hostConnection, isHidden, pageHidden]);

  // Normal transport interruptions keep the last frame. An access or target
  // change must tear down recovery and clear every copy before another paint.
  const clearPresentation = useCallback(() => {
    playbackReadyRef.current = false;
    stopStreamRef.current?.();
    canvasRef.current?.clearFrame?.();
    audioPlayerRef.current?.setEnabled(false);
    clearSessionThumbnail(sessionId);
    lastThumbPublishRef.current = 0;
    firstFrameAtRef.current = null;
    setAnnotating(null);
    setFrameSize({ w: 0, h: 0 });
    setLiveFps(0);
    setLiveRttMs(null);
    setLiveTelemetry(null);
    setImePillOpen(false);
    setImeDraft("");
    setDragLocked(false);
    setStickyModifiers(DEFAULT_STICKY_MODIFIERS);
  }, [sessionId]);

  const endView = useCallback(
    (error?: unknown) => {
      if (activeViewRef.current !== viewKey) return;
      clearPresentation();
      setTerminalView(viewKey);
      setLease(null);
      if (error) {
        setStreamStatus("error");
        setStreamError(classifyUserError(error, tRef.current).message);
      }
    },
    [clearPresentation, viewKey],
  );

  const sessionClosed = session?.state === "closed";
  useLayoutEffect(() => {
    const changed = activeViewRef.current !== viewKey;
    activeViewRef.current = viewKey;
    if (changed || sessionClosed || denied) {
      if (prevSessionIdRef.current !== sessionId) clearSessionThumbnail(prevSessionIdRef.current);
      clearPresentation();
      setLease(null);
      setTerminalView(null);
      setStreamStatus(denied ? "error" : "connecting");
      setStreamError(denied ? tRef.current("err.forbidden") : null);
    }
  }, [clearPresentation, denied, sessionClosed, sessionId, viewKey]);

  // Reset per-session ephemeral UI state if the viewer instance switches sessionId in place.
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    updateZoomPan(1, 0, 0);
    setFrameSize({ w: 0, h: 0 });
    setStreamError(null);
    setEmergencyReceipt(null);
    setAuditOpen(false);
    setAuditEvents([]);
    setImePillOpen(false);
    setImeDraft("");
    setLease(null);
    confirmedLeaseId.current = null;
    firstFrameAtRef.current = null;
    lastThumbPublishRef.current = 0;
    lastReportedDroppedRef.current = 0;
    lastAutoResizeRef.current = null;
  }, [sessionId, updateZoomPan]);

  // Dismiss 3s micro-hint automatically
  useEffect(() => {
    if (!showHint) return;
    const timer = setTimeout(() => {
      setShowHint(false);
      api.ui.getState().set((s) => ({ computerPrefs: { ...s.computerPrefs, hintSeen: true } }));
    }, 3000);
    return () => clearTimeout(timer);
  }, [api.ui, showHint]);

  const dismissHint = useCallback(() => {
    if (!showHint) return;
    setShowHint(false);
    api.ui.getState().set((s) => ({ computerPrefs: { ...s.computerPrefs, hintSeen: true } }));
  }, [api.ui, showHint]);

  // Auto-tuck Desktop/Tablet HUD into Whisper Pill after 2.8s of active remote input in immersive mode
  const handleUserActivity = useCallback(() => {
    if (
      activeHandoffId ||
      useTouchHud ||
      !immersive ||
      !localPrefs.autoHideHud ||
      localPrefs.hudCollapsed ||
      hudAutoTucked
    )
      return;
    if (autoTuckTimerRef.current !== null) clearTimeout(autoTuckTimerRef.current);
    autoTuckTimerRef.current = setTimeout(() => {
      autoTuckTimerRef.current = null;
      setHudAutoTucked(true);
    }, 2800);
  }, [activeHandoffId, hudAutoTucked, immersive, localPrefs.autoHideHud, localPrefs.hudCollapsed, useTouchHud]);

  useEffect(() => {
    if (activeHandoffId) return;
    return () => {
      if (autoTuckTimerRef.current !== null) {
        clearTimeout(autoTuckTimerRef.current);
        autoTuckTimerRef.current = null;
      }
    };
  }, [activeHandoffId]);

  // Keep local mirrors aligned when storeSession arrives/updates via SSE
  const storeRecordingPath = storeSession ? (storeSession.recordingPath ?? null) : undefined;
  useEffect(() => {
    if (storeRecordingPath === undefined) return;
    setRecording(Boolean(storeRecordingPath));
  }, [storeRecordingPath]);

  // Fetch session details when the Host event has not arrived or the viewer retries.
  // biome-ignore lint/correctness/useExhaustiveDependencies: manual retry must also retry fetching the session
  useEffect(() => {
    if (hostConnection !== "live" || !canView || storeSession) return;
    const ac = new AbortController();
    let alive = true;
    void computer
      .getSession(sessionId, ac.signal)
      .then((s) => {
        if (!alive || ac.signal.aborted) return;
        setFetchedSession(s);
        setRecording(Boolean(s.recordingPath));
      })
      .catch((error) => {
        if (!alive || ac.signal.aborted) return;
        if (isViewerDenied(error)) {
          endView(error);
          return;
        }
        setStreamStatus("error");
        setStreamError(classifyUserError(error, tRef.current).message);
      });
    return () => {
      alive = false;
      ac.abort();
    };
  }, [canView, computer, endView, hostConnection, sessionId, storeSession, streamEpoch]);

  // Query owning Host OS + target list (for OS-accurate shortcuts & instant Display/Window switcher)
  useEffect(() => {
    if (isHidden || hostConnection !== "live") return;
    const ac = new AbortController();
    let alive = true;
    if (typeof computer.status === "function") {
      void computer
        .status(ac.signal)
        .then((st) => {
          if (!alive || ac.signal.aborted) return;
          if (typeof st?.platform === "string" && st.platform) {
            setRemotePlatform(st.platform);
          }
        })
        .catch(() => {});
    }
    if (typeof computer.listTargets === "function") {
      void computer
        .listTargets({ signal: ac.signal })
        .then((list) => {
          if (!alive || ac.signal.aborted) return;
          setHostTargets(list);
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
      ac.abort();
    };
  }, [isHidden, computer, hostConnection]);

  // Use the same Host projection for display geometry and backing scale.
  const activeVdId = session?.target.kind === "virtual_display" ? (session.target.displayId ?? null) : null;
  const vdScale = session?.target.pixelScale ?? settings.isolation.virtualDisplayScale ?? 2;
  const refreshVdMeta = useCallback(() => {
    if (activeVdId == null || hostConnection !== "live") return;
    if (computer.displays.windows) {
      void computer.displays
        .windows(activeVdId)
        .then((list) => setVdWindows(list))
        .catch(() => {});
    }
  }, [activeVdId, computer.displays, hostConnection]);

  useEffect(() => {
    if (isHidden || activeVdId == null || hostConnection !== "live") {
      setVdWindows([]);
      return;
    }
    refreshVdMeta();
  }, [activeVdId, hostConnection, isHidden, refreshVdMeta]);

  // Manage Web Audio low-latency player lifetime & mute state (suspend cleanly while hidden/backgrounded)
  useEffect(() => {
    const player = createComputerAudioPlayer();
    audioPlayerRef.current = player;
    return () => {
      player.dispose();
      if (audioPlayerRef.current === player) audioPlayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (activeViewRef.current !== viewKey) return;
    audioPlayerRef.current?.setEnabled(Boolean(localPrefs.audioEnabled) && streamActive);
  }, [localPrefs.audioEnabled, streamActive, viewKey]);

  // Release active human control lease, clear timers, and unlock keyboard on unmount
  useEffect(() => {
    return () => {
      const activeLease = leaseRef.current;
      if (activeLease) {
        leaseRef.current = null;
        void computerRef.current.releaseControl(sessionIdRef.current, activeLease.id).catch(() => {});
      }
      if (typeof navigator !== "undefined" && "keyboard" in navigator) {
        const kb = (navigator as Navigator & { keyboard?: { unlock?: () => void } }).keyboard;
        kb?.unlock?.();
      }
      publishLatestTelemetry(null);
    };
  }, []);

  // Keep active human control lease alive while user actively views & holds control (Host TTL = 60s, renew every 25s)
  const activeLeaseId = lease?.id ?? null;
  useEffect(() => {
    if (!activeLeaseId || isHidden || pageHidden || !computer.renewLease) return;
    let active = true;
    const timer = setInterval(() => {
      void computer
        .renewLease?.(sessionId, activeLeaseId)
        .then((renewed) => {
          if (active && leaseRef.current?.id === activeLeaseId) setLease(renewed);
        })
        .catch((err) => {
          if (!active || leaseRef.current?.id !== activeLeaseId) return;
          const status =
            typeof err === "object" && err !== null && "status" in err ? (err as { status?: unknown }).status : null;
          const code =
            typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : null;
          if (status === 404 || status === 409 || code === "lease_inactive" || code === "not_found") {
            setLease(null);
          }
        });
    }, 25_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [activeLeaseId, computer, isHidden, pageHidden, sessionId]);

  // A projection can describe another browser or device's lease. Only the
  // authenticated holder can renew it and use this viewer to send input.
  const projectedLeaseId = session?.controller.kind === "human" ? session.controller.leaseId : null;
  useEffect(() => {
    if (!canControl || !streamActive || !projectedLeaseId || !computer.renewLease || leaseRef.current) return;
    const ac = new AbortController();
    void computer
      .renewLease(sessionId, projectedLeaseId, ac.signal)
      .then((granted) => {
        if (ac.signal.aborted || leaseRef.current) return;
        confirmedLeaseId.current = granted.id;
        setLease(granted);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [canControl, computer, projectedLeaseId, sessionId, streamActive]);

  // Reconcile explicit takeovers with the Host's revocation events.
  useEffect(() => {
    if (!session) return;
    const activeLease = leaseRef.current;
    if (!activeLease) return;
    if (session.controller.leaseId === activeLease.id) {
      confirmedLeaseId.current = activeLease.id;
      return;
    }
    if (session.state === "closed") {
      setLease(null);
      void computer.releaseControl(sessionId, activeLease.id).catch(() => {});
      return;
    }
    if (
      session.state === "stopped" ||
      session.state === "handoff_waiting" ||
      confirmedLeaseId.current === activeLease.id
    ) {
      setLease(null);
    }
  }, [computer, session, sessionId]);

  // Background tabs keep their last painted frame without changing the Host's shared capture rate.
  // biome-ignore lint/correctness/useExhaustiveDependencies: streamEpoch forces manual stream reconnection
  useEffect(() => {
    setLiveRttMs(null);
    if (!streamActive) return;
    canvasRef.current?.mergeTelemetry({ rttMs: null });
    let active = true;
    playbackReadyRef.current = false;
    lastReportedDroppedRef.current = 0;
    firstFrameAtRef.current = null;
    setStreamStatus("connecting");
    setStreamError(null);
    const recovery = watchComputerFrames({
      requestKeyframe: () => {
        const media = streamRef.current;
        if (media?.transport === "webrtc" || (media?.transport && typeof VideoDecoder !== "undefined")) {
          void media.requestIdr("reconnect").catch(() => {});
        }
      },
      showPreview: async (signal) => {
        const frame = await computer.inspect(sessionId, { screenshot: "jpeg", maxElements: 1, maxDepth: 1 }, signal);
        signal.throwIfAborted();
        if (frame.targetId !== targetId) {
          endView(new Error(tRef.current("computer.noFrame")));
          return;
        }
        if (
          !frame.screenshotBase64 ||
          !["image/jpeg", "image/png", "image/webp"].includes(frame.screenshotMime ?? "")
        ) {
          throw new Error(tRef.current("computer.noFrame"));
        }
        const dataUrl = `data:${frame.screenshotMime};base64,${frame.screenshotBase64}`;
        const drawn = await canvasRef.current?.showPreview(dataUrl, signal);
        signal.throwIfAborted();
        if (!drawn) throw new Error(tRef.current("computer.noFrame"));
        playbackReadyRef.current = false;
        setStreamStatus("preview");
        setStreamError(null);
      },
      onError: (error) => {
        if (!active) return false;
        if (isViewerDenied(error)) {
          endView(error);
          return false;
        }
        const cause = classifyUserError(error, tRef.current);
        playbackReadyRef.current = false;
        setStreamStatus("error");
        setStreamError(cause.message);
        return cause.retryable;
      },
    });
    frameRecovery.current = recovery;
    recovery.wait();
    const pausePlayback = () => {
      playbackReadyRef.current = false;
      canvasRef.current?.setMediaTrack(null);
      recovery.wait();
      setLiveFps(0);
    };
    setRelayLite(false);
    setDirectState("off");
    const conn = computer.connectStream(
      sessionId,
      {
        onFrame: (frame) => {
          if (!active) return;
          canvasRef.current?.pushFrame(frame.meta, frame.payload);
        },
        onAudio: (audioFrame) => {
          if (!active) return;
          audioPlayerRef.current?.pushFrame(audioFrame);
        },
        onDirectState: (state, mode) => {
          if (!active) return;
          setDirectState(state);
          setMediaMode(mode);
          if (state === "fallback")
            api.overlays.toast(tRef.current(mode === "turn" ? "computer.turn.fallback" : "computer.direct.fallback"));
        },
        onTrack: (track, stream) => {
          if (!active) return;
          if (track.kind === "audio") {
            audioPlayerRef.current?.setMediaStreamTrack(track, stream);
          } else {
            canvasRef.current?.setMediaTrack(track, stream);
          }
        },
        onPose: (pose) => {
          if (!active) return;
          gestureRef.current?.pushPose(pose);
        },
        onTransportChange: (next) => {
          if (!active) return;
          pausePlayback();
          setStreamStatus((status) => (status === "preview" || status === "connecting" ? status : "reconnecting"));
          setStreamError(null);
          setTransport(next);
          if (next !== "relay_abr") setRelayLite(false);
        },
        onRelayLite: (info) => {
          if (!active) return;
          setRelayLite(info.active);
        },
        onStats: (stats) => {
          if (!active) return;
          if (stats.transport) setTransport(stats.transport);
          canvasRef.current?.mergeTelemetry({
            bitrateBps: stats.bitrateBps,
            droppedFrames: stats.droppedFrames,
            idlePaused: stats.idlePaused,
            pipeline: stats.pipeline,
          });
        },
        onRttChange: (rttMs) => {
          if (!active) return;
          setLiveRttMs(rttMs);
          canvasRef.current?.mergeTelemetry({ rttMs });
        },
        onTerminalError: (error) => {
          if (!active) return;
          active = false;
          endView(error);
        },
        onError: (err) => {
          if (!active) return;
          pausePlayback();
          setStreamStatus("error");
          setStreamError(err.message || tRef.current("computer.streamError"));
        },
        onClose: (reason) => {
          if (!active || reason === "closed") return;
          pausePlayback();
          setStreamStatus("reconnecting");
          setStreamError(reason && reason !== "reconnecting" ? reason : null);
        },
        onControl: (envMsg) => {
          if (envMsg.type === "cursor.hit_result") {
            const pending = pendingHitRef.current;
            if (!active || pending?.id !== envMsg.reqId) return;
            clearTimeout(pending.timer);
            pendingHitRef.current = null;
            const hit: CursorHitResult = {
              shape: envMsg.shape,
              role: envMsg.role,
              elementRect: envMsg.elementRect,
              interactive: envMsg.interactive,
            };
            pending.resolve(hit);
          } else if (envMsg.type === "emergency_stop") {
            if (!active) return;
            setLease(null);
            setEmergencyReceipt(envMsg.reason || tRef.current("computer.emergencyStopped"));
          }
        },
      },
      {
        prepareVideoTrack,
        transportLock: settings.advanced.transportLock,
        preferDirectFrames,
        preferVideoTrack,
        getPlaybackFpsLimit: () => canvasRef.current?.getPlaybackFpsLimit(),
      },
    );
    const canvas = canvasRef.current;
    const stop = () => {
      if (stopStreamRef.current !== stop) return;
      stopStreamRef.current = null;
      active = false;
      playbackReadyRef.current = false;
      if (pendingHitRef.current) {
        clearTimeout(pendingHitRef.current.timer);
        pendingHitRef.current.resolve(null);
        pendingHitRef.current = null;
      }
      recovery.dispose();
      frameRecovery.current = null;
      streamRef.current = null;
      canvas?.setMediaTrack(null);
      audioPlayerRef.current?.setMediaStreamTrack(null);
      conn.close();
      if (!isHidden) publishLatestTelemetry(null);
    };
    streamRef.current = conn;
    stopStreamRef.current = stop;
    if (!active) stop();
    return stop;
  }, [
    api.overlays,
    computer,
    endView,
    isHidden,
    preferDirectFrames,
    preferVideoTrack,
    sessionId,
    settings.advanced.transportLock,
    streamActive,
    streamEpoch,
    targetId,
  ]);

  useEffect(() => {
    if (
      !interactive ||
      streamStatus !== "live" ||
      transport !== "local_ws" ||
      !settings.streaming.losslessRefreshEnabled ||
      zoomPan.zoom <= 1
    ) {
      return;
    }
    // Ask for the visible source pixels once the user finishes zooming or panning.
    const timer = setTimeout(() => {
      const viewport = viewportBoxRef.current?.getBoundingClientRect();
      if (!viewport || isShellResizing()) return;
      const width = viewport.width / cssZoom;
      const height = viewport.height / cssZoom;
      const frame = computerFrameRect(
        width,
        height,
        frameSize.w,
        frameSize.h,
        scaleMode,
        window.devicePixelRatio * cssZoom,
      );
      if (!frame) return;
      const { zoom, panX, panY } = zoomPan;
      const start = computerFramePoint(0, 0, width, height, frame, zoom, panX, panY);
      const end = computerFramePoint(width, height, width, height, frame, zoom, panX, panY);
      const nw = end.nx - start.nx;
      const nh = end.ny - start.ny;
      if (nw > 0 && nh > 0 && nw * nh < 0.9) {
        void streamRef.current?.reconfigure({ roi: { nx: start.nx, ny: start.ny, nw, nh } }).catch(() => {});
      }
    }, 240);
    return () => clearTimeout(timer);
  }, [
    cssZoom,
    frameSize,
    interactive,
    scaleMode,
    settings.streaming.losslessRefreshEnabled,
    streamStatus,
    transport,
    zoomPan,
  ]);

  // Only the current controller's viewport drives a virtual display's resolution.
  // Reads current bounds from a ref + deduplicates requested dimensions so OS quantization never loops.
  useEffect(() => {
    if (
      isHidden ||
      keyboardPhase !== "closed" ||
      !localPrefs.autoMatchViewport ||
      !interactive ||
      session?.target.kind !== "virtual_display" ||
      session.target.displayId == null
    ) {
      return;
    }
    const boxEl = viewportBoxRef.current;
    if (!boxEl || typeof ResizeObserver === "undefined") return;
    const displayId = session.target.displayId;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pendingAfterResize = false;
    const schedule = () => {
      if (isShellResizing()) {
        pendingAfterResize = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      pendingAfterResize = false;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (isShellResizing()) {
          pendingAfterResize = true;
          return;
        }
        const rect = boxEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || resizeInFlight.current) return;
        const desired = clampVirtualDisplaySize(rect.width, rect.height);
        const curBounds = targetBoundsRef.current;
        const curW = Math.round(curBounds?.width ?? 0);
        const curH = Math.round(curBounds?.height ?? 0);
        if (Math.abs(desired.width - curW) < 24 && Math.abs(desired.height - curH) < 24) {
          lastAutoResizeRef.current = null;
          return;
        }
        if (
          lastAutoResizeRef.current &&
          lastAutoResizeRef.current.width === desired.width &&
          lastAutoResizeRef.current.height === desired.height
        ) {
          return;
        }
        lastAutoResizeRef.current = desired;
        resizeInFlight.current = true;
        void computer.displays
          .resize(displayId, desired)
          .catch(() => {
            lastAutoResizeRef.current = null;
          })
          .finally(() => {
            resizeInFlight.current = false;
          });
      }, 420);
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(boxEl);
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingAfterResize) {
        pendingAfterResize = false;
        schedule();
      }
    });
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
      stopShellResize();
    };
  }, [
    interactive,
    isHidden,
    computer,
    keyboardPhase,
    localPrefs.autoMatchViewport,
    session?.target.displayId,
    session?.target.kind,
  ]);

  // Clear emergency receipt when resuming or taking over
  useEffect(() => {
    if (session?.state === "human_control" || session?.state === "agent_acting") {
      setEmergencyReceipt(null);
    }
  }, [session?.state]);

  const targetKind = session?.target.kind;
  const sendAction = useCallback(
    (action: ComputerInputAction) => {
      const conn = streamRef.current;
      if (!lease || !conn || !interactive || !playbackReadyRef.current || resizeInFlight.current) return;
      if (action.kind === "pointer_move" && targetKind === "window") return;
      void conn
        .sendControl({
          type: "input",
          seq: ++seqRef.current,
          leaseId: lease.id,
          ...(pointerLocked ? { preserveHostPointer: false } : {}),
          action,
        })
        .catch((error) => {
          if (conn !== streamRef.current || lease.id !== leaseRef.current?.id) return;
          const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
          if (code === "input_unknown" || code === "lease_inactive") setLease(null);
          if (code === "stale_epoch" || code === "stale_geometry_epoch") {
            playbackReadyRef.current = false;
            canvasRef.current?.setMediaTrack(null);
            setStreamStatus("reconnecting");
            frameRecovery.current?.wait();
            void conn.requestIdr("reconnect").catch(() => {});
          }
          if (action.kind === "pointer_move" || performance.now() - inputErrorAtRef.current < 1500) return;
          inputErrorAtRef.current = performance.now();
          api.overlays.toast(classifyUserError(error, tRef.current).message, { kind: "err" });
        });
    },
    [api.overlays, interactive, lease, pointerLocked, targetKind],
  );

  const queryHitTest = useCallback(
    (nx: number, ny: number, forCursor = false): Promise<CursorHitResult | null> => {
      const conn = streamRef.current;
      if (!conn || !playbackReadyRef.current || (forCursor && pendingHitRef.current)) return Promise.resolve(null);
      if (pendingHitRef.current) {
        clearTimeout(pendingHitRef.current.timer);
        pendingHitRef.current.resolve(null);
      }
      const id = ++hitReqRef.current;
      const rtt = conn.rttMs ?? 80;
      return new Promise((resolve) => {
        const clear = () => {
          if (pendingHitRef.current?.id !== id) return;
          clearTimeout(pendingHitRef.current.timer);
          pendingHitRef.current = null;
          resolve(null);
        };
        pendingHitRef.current = {
          id,
          timer: setTimeout(clear, Math.max(250, rtt * 2 + 120)),
          resolve(hit) {
            if (forCursor && hit) gestureRef.current?.pushHitResult(hit);
            resolve(hit);
          },
        };
        void conn.sendControl({ type: "cursor.hit_test", reqId: id, nx, ny, geometryEpoch }).catch(clear);
      });
    },
    [geometryEpoch],
  );

  const handleObserve = useCallback(async () => {
    if (busyControl || !lease) return;
    setBusyControl(true);
    try {
      await computer.releaseControl(sessionId, lease.id);
      setLease(null);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyControl(false);
    }
  }, [api.overlays, busyControl, computer, lease, sessionId]);

  const handleTakeOver = useCallback(async () => {
    if (
      busyControl ||
      takingControlRef.current ||
      leaseRef.current ||
      !canControl ||
      !livePicture ||
      !playbackReadyRef.current
    )
      return;
    takingControlRef.current = true;
    setBusyControl(true);
    try {
      const granted = await computer.takeControl(sessionId);
      if (activeViewRef.current !== viewKey || !streamRef.current || !playbackReadyRef.current) {
        void computer.releaseControl(sessionId, granted.id).catch(() => {});
        return;
      }
      setLease(granted);
      setEmergencyReceipt(null);
      triggerHaptic(api.platform, api.ui, "light");
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      takingControlRef.current = false;
      setBusyControl(false);
    }
  }, [api.overlays, api.platform, api.ui, busyControl, canControl, computer, livePicture, sessionId, viewKey]);

  // Zero-friction auto-takeover when clicking/typing on an idle observing session
  const handleAutoTakeOver = useCallback(() => {
    if (
      !playbackReadyRef.current ||
      !localPrefs.autoTakeOver ||
      !canControl ||
      leaseRef.current ||
      emergencyReceipt ||
      session?.state !== "observing"
    ) {
      return;
    }
    void handleTakeOver();
  }, [canControl, emergencyReceipt, handleTakeOver, localPrefs.autoTakeOver, session?.state]);

  const handleToggleCursorGuard = useCallback(() => {
    if (!canControl) return;
    const next = {
      ...settings,
      isolation: {
        ...settings.isolation,
        cursorGuard: !settings.isolation.cursorGuard,
      },
    };
    void computer
      .updateSettings(next)
      .then(() => {
        api.overlays.toast(
          t(next.isolation.cursorGuard ? "computer.isolation.guardOn" : "computer.isolation.guardOff"),
          { kind: "ok" },
        );
      })
      .catch((err) => api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" }));
  }, [api.overlays, canControl, computer, settings, t]);

  const handleRescueCursor = useCallback(() => {
    if (!computer.rescueCursor) return;
    void computer
      .rescueCursor()
      .then(({ rescued }) => {
        api.overlays.toast(t(rescued ? "computer.isolation.cursorRescued" : "computer.isolation.cursorAlreadySafe"), {
          kind: "ok",
        });
      })
      .catch((err) => api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" }));
  }, [api.overlays, computer, t]);

  const handleEmergencyStop = useCallback(async () => {
    setLease(null);
    setEmergencyReceipt(t("computer.emergencyStopped"));
    gestureRef.current?.clearAgentCursors();
    try {
      await computer.emergencyStop(sessionId, "operator_emergency_stop");
      api.overlays.toast(t("computer.emergencyStopped"), { kind: "err" });
    } catch (error) {
      api.overlays.toast(classifyUserError(error, t).message, { kind: "err" });
    }
  }, [api.overlays, computer, sessionId, t]);

  const handleQualityChange = useCallback(
    (qualityPreset: ComputerQualityPreset) => {
      if (!canControl || qualityPreset === quality) return;
      void streamRef.current
        ?.reconfigure({ qualityPreset })
        .then(() => {
          setFetchedSession((current) => (current?.id === sessionId ? { ...current, qualityPreset } : current));
        })
        .catch((err) => api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" }));
    },
    [api.overlays, canControl, quality, sessionId],
  );

  const handleSwitchResolution = async (resId: string) => {
    if (
      resizeInFlight.current ||
      !canControl ||
      session?.target.kind !== "virtual_display" ||
      session.target.displayId == null
    ) {
      return;
    }
    const box = viewportBoxRef.current?.getBoundingClientRect() ?? stageBoxRef.current?.getBoundingClientRect();
    const spec = DISPLAY_RESOLUTIONS.find((r) => r.id === resId);
    if (!spec) return;
    const dims =
      spec.w > 0 ? { width: spec.w, height: spec.h } : clampVirtualDisplaySize(box?.width || 1440, box?.height || 900);
    setBusyResize(true);
    resizeInFlight.current = true;
    try {
      await computer.displays.resize(session.target.displayId, dims);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      resizeInFlight.current = false;
      setBusyResize(false);
    }
  };

  const handleResumeStopped = useCallback(async () => {
    if (busyControl || !canControl) return;
    setBusyControl(true);
    try {
      if (computer.resumeSession) {
        const resumed = await computer.resumeSession(sessionId);
        setFetchedSession(resumed);
      }
      setEmergencyReceipt(null);
      triggerHaptic(api.platform, api.ui, "light");
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyControl(false);
    }
  }, [api.overlays, api.platform, api.ui, busyControl, canControl, computer, sessionId]);

  const handleCloseSession = useCallback(async () => {
    if (busyControl) return;
    setBusyControl(true);
    try {
      await computer.closeSession(sessionId);
      endView();
      setEmergencyReceipt(null);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyControl(false);
    }
  }, [api.overlays, busyControl, computer, endView, sessionId]);

  const handleSwitchTarget = async (target: ComputerTarget) => {
    if (!canControl || target.id === session?.targetId) return;
    const prevSession = session;
    try {
      const next = await computer.openSession(target.id, {
        ...(hostSource?.key ? { hostKey: hostSource.key } : {}),
        workspaceId: prevSession?.workspaceId ?? null,
      });
      if (onSessionReplaced) onSessionReplaced(next);
      else api.replaceKey(computerKey(sessionId), computerKey(next.id));
      if (prevSession && prevSession.ownerKind !== "agent" && !prevSession.agentId) {
        void computer.closeSession(prevSession.id).catch(() => {});
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const handleCreateVirtualDisplay = async () => {
    if (!canControl) return;
    const box = viewportBoxRef.current?.getBoundingClientRect() ?? stageBoxRef.current?.getBoundingClientRect();
    const dims = clampVirtualDisplaySize(box?.width || 1440, box?.height || 900);
    const prevSession = session;
    try {
      const next = await computer.openSession("virtual:new", {
        ...(hostSource?.key ? { hostKey: hostSource.key } : {}),
        workspaceId: prevSession?.workspaceId ?? null,
        createVirtualDisplay: {
          width: dims.width,
          height: dims.height,
          name: "Ramulus Virtual Display",
        },
      });
      if (onSessionReplaced) onSessionReplaced(next);
      else api.replaceKey(computerKey(sessionId), computerKey(next.id));
      if (prevSession && prevSession.ownerKind !== "agent" && !prevSession.agentId) {
        void computer.closeSession(prevSession.id).catch(() => {});
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const handleOpenAnnotate = async () => {
    const snap = await canvasRef.current?.captureSnapshot();
    if (snap && activeViewRef.current === viewKey && streamRef.current) setAnnotating(snap);
  };

  const handleToggleRecord = async () => {
    if (busyRecord || !canControl) return;
    setBusyRecord(true);
    try {
      if (recording) {
        await computer.recordStop(sessionId);
        setRecording(false);
      } else {
        await computer.recordStart(sessionId);
        setRecording(true);
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyRecord(false);
    }
  };

  const handlePullClipboard = useCallback(async () => {
    if (!canControl || !computer.readClipboard) return;
    try {
      const res = await computer.readClipboard(sessionId);
      if (res.concealed) {
        api.overlays.toast(t("computer.clip.concealed"));
        return;
      }
      if (
        res.imageBase64 &&
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof ClipboardItem !== "undefined"
      ) {
        try {
          const bin = atob(res.imageBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const blob = new Blob([bytes], { type: res.imageMime || "image/png" });
          await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
          api.overlays.toast(t("computer.clip.pulledImage"), { kind: "ok" });
          return;
        } catch {
          // Fall back to text if image clipboard write is denied
        }
      }
      if (!res.text) {
        api.overlays.toast(t("computer.clip.empty"));
        return;
      }
      const ok = await copyClientText(res.text, api.platform);
      if (ok) api.overlays.toast(t("computer.clip.pulled"), { kind: "ok" });
      else api.overlays.toast(t("computer.clip.empty"), { kind: "err" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  }, [api.overlays, api.platform, canControl, computer, sessionId, t]);

  const handlePushClipboard = useCallback(async () => {
    if (!canControl || !computer.writeClipboard) return;
    try {
      // Check for image clipboard items first when the browser grants clipboard.read()
      if (typeof navigator !== "undefined" && navigator.clipboard?.read) {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imgType = item.types.find((ty) => ty === "image/png" || ty === "image/jpeg");
            if (imgType) {
              const blob = await item.getType(imgType);
              const dataUrl = await new Promise<string>((resolve, reject) => {
                const fr = new FileReader();
                fr.onload = () => resolve(String(fr.result || ""));
                fr.onerror = () => reject(fr.error);
                fr.readAsDataURL(blob);
              });
              const imageBase64 = dataUrl.split(",")[1];
              if (imageBase64) {
                await computer.writeClipboard(sessionId, { imageBase64 });
                api.overlays.toast(t("computer.clip.pushedImage"), { kind: "ok" });
                return;
              }
            }
          }
        } catch {
          // Fall through to plain text read
        }
      }
      const text = await readClientText(api.platform);
      if (!text) {
        api.overlays.toast(t("computer.clip.empty"));
        return;
      }
      await computer.writeClipboard(sessionId, text);
      api.overlays.toast(t("computer.clip.pushed"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  }, [api.overlays, api.platform, canControl, computer, sessionId, t]);

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      if (!canControl || !computer.uploadFile) return;
      const list = [...files].slice(0, 8);
      for (const file of list) {
        if (file.size > 20 * 1024 * 1024) {
          api.overlays.toast(t("computer.files.tooLarge", { name: file.name }), { kind: "err" });
          continue;
        }
        try {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result || ""));
            fr.onerror = () => reject(fr.error);
            fr.readAsDataURL(file);
          });
          const dataBase64 = dataUrl.split(",")[1] ?? "";
          const rec = await computer.uploadFile(sessionId, {
            name: file.name,
            dataBase64,
            mime: file.type || "application/octet-stream",
            copyToClipboard: true,
          });
          api.overlays.toast(t("computer.files.uploaded", { name: rec.name }), { kind: "ok" });
        } catch (err) {
          api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
        }
      }
    },
    [api.overlays, canControl, computer, sessionId, t],
  );

  const handleToggleAudio = useCallback(() => {
    audioPlayerRef.current?.unlock();
    const next = !api.ui.getState().computerPrefs.audioEnabled;
    api.ui.getState().set((s) => ({ computerPrefs: { ...s.computerPrefs, audioEnabled: next } }));
    audioPlayerRef.current?.setEnabled(next);
    void streamRef.current?.reconfigure({ audioEnabled: next }).catch(() => {});
  }, [api.ui]);

  const handleToggleVdScale = useCallback(async () => {
    if (activeVdId == null || !canControl || resizeInFlight.current) return;
    const nextScale = vdScale >= 2 ? 1 : 2;
    const w = Math.round(session?.target.bounds.width || 1440);
    const h = Math.round(session?.target.bounds.height || 900);
    setBusyResize(true);
    resizeInFlight.current = true;
    try {
      const updated = await computer.displays.resize(activeVdId, { width: w, height: h, scale: nextScale });
      api.overlays.toast(t(updated.scale >= 2 ? "computer.scale.hidpiOn" : "computer.scale.hidpiOff"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      resizeInFlight.current = false;
      setBusyResize(false);
    }
  }, [
    activeVdId,
    api.overlays,
    canControl,
    computer.displays,
    session?.target.bounds.height,
    session?.target.bounds.width,
    t,
    vdScale,
  ]);

  const handleLaunchOnDisplay = useCallback(() => {
    const launch = computer.displays.launch;
    if (activeVdId == null || !launch) return;
    formDialog(api.overlays, {
      title: t("computer.vd.launchApp"),
      sub: t("computer.vd.launchAppHint"),
      ok: t("computer.vd.launchAction"),
      fields: [
        { id: "app", label: t("computer.vd.appField"), placeholder: "Safari / Visual Studio Code / Notes", value: "" },
        { id: "url", label: t("computer.vd.urlField"), placeholder: "https://…", value: "" },
      ],
      submit: async (v) => {
        const app = (v.app ?? "").trim();
        const url = (v.url ?? "").trim();
        if (!app && !url) return { field: "app", message: t("computer.vd.launchRequired") };
        try {
          const res = await launch(activeVdId, {
            ...(app ? { app } : {}),
            ...(url ? { url } : {}),
          });
          api.overlays.toast(t("computer.vd.launched", { name: res.launched }), { kind: "ok" });
          setTimeout(refreshVdMeta, 900);
          return null;
        } catch (err) {
          return { field: "app", message: err instanceof Error ? err.message : String(err) };
        }
      },
    });
  }, [activeVdId, api.overlays, computer.displays, refreshVdMeta, t]);

  const handleMoveWindowHere = useCallback(
    async (win: { pid: number; windowId: number }) => {
      if (activeVdId == null || !computer.displays.moveWindow) return;
      try {
        await computer.displays.moveWindow(activeVdId, win);
        api.overlays.toast(t("computer.vd.windowMoved"), { kind: "ok" });
        refreshVdMeta();
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [activeVdId, api.overlays, computer.displays, refreshVdMeta, t],
  );

  const handleReturnWindowToPrimary = useCallback(
    async (win: ComputerDisplayWindow) => {
      if (!computer.displays.moveWindow) return;
      const primary = hostTargets.find((x) => x.kind === "display" && x.displayId != null);
      if (!primary?.displayId) return;
      try {
        await computer.displays.moveWindow(primary.displayId, { pid: win.pid, windowId: win.windowId });
        api.overlays.toast(t("computer.vd.windowReturned"), { kind: "ok" });
        refreshVdMeta();
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [api.overlays, computer.displays, hostTargets, refreshVdMeta, t],
  );

  const handleToggleCurtain = useCallback(async () => {
    const displayId = session?.target.displayId;
    if (displayId == null || !canControl || !computer.displays.setCurtain) return;
    const next = !session?.curtainActive;
    try {
      const res = await computer.displays.setCurtain(displayId, next);
      setFetchedSession((cur) => (cur?.id === sessionId ? { ...cur, curtainActive: res.active } : cur));
      api.overlays.toast(t(res.active ? "computer.curtain.enabledToast" : "computer.curtain.disabledToast"), {
        kind: "ok",
      });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  }, [api.overlays, canControl, computer.displays, session?.curtainActive, session?.target.displayId, sessionId, t]);

  const handleAttachBrowser = useCallback(async () => {
    if (!canControl || !computer.attachBrowser) return;
    try {
      const res = await computer.attachBrowser(sessionId, null);
      api.overlays.toast(t("computer.browser.attachedToast", { url: res.url || res.browserSessionId }), { kind: "ok" });
      api.openTab(browserKey(res.browserSessionId), { dest: "workbench", beside: true });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  }, [api, canControl, computer, sessionId, t]);

  const handleOpenAudit = useCallback(async () => {
    setAuditOpen((open) => !open);
    if (!computer.listAudit) return;
    try {
      const list = await computer.listAudit(sessionId, { limit: 60 });
      setAuditEvents(list);
    } catch {
      // Keep previous list on transient error
    }
  }, [computer, sessionId]);

  const handleRespondApproval = useCallback(
    async (decision: "approve" | "deny" | "takeover") => {
      const approval = session?.pendingApproval;
      if (!approval || busyApproval || !computer.respondApproval) return;
      setBusyApproval(true);
      try {
        const updated = await computer.respondApproval(sessionId, { approvalId: approval.approvalId, decision });
        setFetchedSession(updated);
        if (decision === "takeover") {
          void handleTakeOver();
        }
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      } finally {
        setBusyApproval(false);
      }
    },
    [api.overlays, busyApproval, computer, handleTakeOver, session?.pendingApproval, sessionId],
  );

  // Special-key sender that auto-acquires control when observing instead of silently dropping the key
  const handleSendSpecialKey = useCallback(
    async (keys: string[]) => {
      if (!canControl) return;
      if (!leaseRef.current) {
        await handleTakeOver();
      }
      if (leaseRef.current) {
        sendAction({ kind: "hotkey", keys });
      }
    },
    [canControl, handleTakeOver, sendAction],
  );

  // Floating IME + Voice Dictation controller for Mobile / Touch & IME composition preview
  const voice = useVoiceDictation({
    targetKey: `computer:${sessionId}`,
    workspaceId: session?.workspaceId ?? undefined,
    hostKey: hostSource?.key,
    disabled: !canControl || isHidden || Boolean(emergencyReceipt || session?.state === "stopped"),
    onCommitText: (committed) => {
      const clean = committed.trim();
      if (!clean) return;
      if (!leaseRef.current && canControl) {
        handleAutoTakeOver();
      }
      sendAction({ kind: "text", text: clean });
    },
  });

  const openFloatingIme = useCallback(() => {
    if (!leaseRef.current && canControl) {
      handleAutoTakeOver();
    }
    setImePillOpen((v) => !v);
    requestAnimationFrame(() => imePillInputRef.current?.focus());
  }, [canControl, handleAutoTakeOver]);

  const handleRetryStream = () => {
    setTerminalView(null);
    const prevErr = streamError;
    setStreamError(null);
    setStreamStatus("connecting");
    if (hostSource && api.host.directory) {
      void api.host.directory.recheck(hostSource.key, { reason: "manual" }).catch(() => {});
    }
    const isLocalHost = !hostSource || hostSource.local;
    const looksLikeDaemonDown = Boolean(prevErr && /daemon|not connected|disconnect/i.test(prevErr));
    if (looksLikeDaemonDown && isLocalHost && typeof api.platform.refreshComputerRuntime === "function") {
      void api.platform
        .refreshComputerRuntime()
        .catch(() => false)
        .finally(() => {
          void computer.reconnect?.().catch(() => {});
          setStreamEpoch((n) => n + 1);
        });
      return;
    }
    if (looksLikeDaemonDown && typeof computer.reconnect === "function") {
      void computer
        .reconnect()
        .catch(() => null)
        .finally(() => {
          setStreamEpoch((n) => n + 1);
        });
      return;
    }
    setStreamEpoch((n) => n + 1);
  };

  const handleReprobeRoute = () => {
    if (hostSource && api.host.directory) {
      api.overlays.toast(t("computer.network.reprobing"));
      void api.host.directory.recheck(hostSource.key, { reason: "manual" }).catch(() => {});
    }
    setStreamEpoch((n) => n + 1);
  };

  const setTouchMode = useCallback(
    (mode: ComputerTouchMode) =>
      api.ui.getState().set((s) => ({ computerPrefs: { ...s.computerPrefs, touchMode: mode } })),
    [api.ui],
  );

  const handleCycleTouchMode = useCallback(() => {
    setTouchMode(TOUCH_MODES[(TOUCH_MODES.indexOf(touchMode) + 1) % TOUCH_MODES.length] ?? "direct");
  }, [setTouchMode, touchMode]);

  const handleSendDockKey = useCallback(
    (key: string, extraMods?: ComputerModifierKey[], hotkey?: string[]) => {
      const stickyList = activeStickyModifierList(stickyModifiers);
      const mergedMods = [...new Set([...(extraMods ?? []), ...stickyList])];
      if (hotkey && stickyList.length === 0) {
        sendAction({ kind: "hotkey", keys: hotkey });
      } else {
        sendAction({
          kind: "key_press",
          key,
          ...(mergedMods.length ? { modifiers: mergedMods } : {}),
        });
      }
      setStickyModifiers((prev) => consumeLatchedModifiers(prev));
    },
    [sendAction, stickyModifiers],
  );

  const handleViewerPaste = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const isWinOrLinux = resolveRemoteOsKind(remotePlatform) !== "macos";
      const pasteRemote = () => sendAction({ kind: "hotkey", keys: [isWinOrLinux ? "Control" : "Meta", "v"] });
      const items = e.clipboardData?.items;
      if (items && computer.writeClipboard) {
        for (const item of items) {
          if (item.type.startsWith("image/")) {
            const file = item.getAsFile();
            if (file) {
              const fr = new FileReader();
              fr.onload = () => {
                const b64 = String(fr.result || "").split(",")[1];
                if (!b64) return;
                void computer
                  .writeClipboard?.(sessionId, { imageBase64: b64 })
                  .then(pasteRemote)
                  .catch(() => {});
              };
              fr.readAsDataURL(file);
              return;
            }
          }
        }
      }
      const text = e.clipboardData?.getData("text/plain");
      if (!text) {
        pasteRemote();
        return;
      }
      if (computer.writeClipboard) {
        void computer
          .writeClipboard(sessionId, text)
          .then(pasteRemote)
          .catch(() => {
            sendAction({ kind: "text", text: text.slice(0, 1024) });
          });
      } else {
        sendAction({ kind: "text", text: text.slice(0, 1024) });
      }
    },
    [computer, remotePlatform, sendAction, sessionId],
  );

  // Opt-in automatic clipboard sync when the window regains focus
  useEffect(() => {
    if (!interactive || !localPrefs.autoSyncClipboard || isHidden || !computer.writeClipboard) return;
    const onFocus = () => {
      void readClientText(api.platform)
        .then((text) => {
          if (text) void computer.writeClipboard?.(sessionId, text).catch(() => {});
        })
        .catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [api.platform, computer, interactive, isHidden, localPrefs.autoSyncClipboard, sessionId]);

  const sessionState = emergencyReceipt ? "stopped" : lease ? "human_control" : (session?.state ?? "observing");
  const statusTone =
    sessionState === "human_control"
      ? "accent"
      : sessionState === "agent_acting"
        ? "run"
        : sessionState === "handoff_waiting"
          ? "att"
          : sessionState === "stopped"
            ? "err"
            : "muted";

  const qualityMenuItems = useMemo(
    () =>
      QUALITY_PRESETS.map((preset) => ({
        label: t(`computer.quality.${preset}`),
        checked: quality === preset,
        run: () => handleQualityChange(preset),
      })),
    [handleQualityChange, quality, t],
  );

  const openTargetPicker = useCallback(() => {
    openComputerWizard(api, {
      initialStep: "target",
      hostKey: hostSource?.key ?? null,
      workspaceId: session?.workspaceId ?? null,
      onOpened: (next) => {
        if (onSessionReplaced) onSessionReplaced(next);
        else api.replaceKey(computerKey(sessionId), computerKey(next.id));
      },
    });
  }, [api, hostSource?.key, onSessionReplaced, session?.workspaceId, sessionId]);

  const handleToggleControlQuick = useCallback(() => {
    if (busyControl || !canControl) return;
    if (lease) {
      void handleObserve();
    } else if (sessionState !== "stopped") {
      void handleTakeOver();
    }
  }, [busyControl, canControl, handleObserve, handleTakeOver, lease, sessionState]);

  const handleResumeHandoff = useCallback(() => {
    const handoffId = session?.handoff?.handoffId;
    if (!handoffId || busyHandoff || !canControl) return;
    setBusyHandoff(true);
    void computer
      .resumeHandoff(sessionId, { handoffId })
      .then(() => {
        setLease(null);
        api.overlays.toast(t("computer.card.handoffResolved"), { kind: "ok" });
      })
      .catch((err) => api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" }))
      .finally(() => setBusyHandoff(false));
  }, [api.overlays, busyHandoff, canControl, computer, session?.handoff?.handoffId, sessionId, t]);

  if (hostConnection !== "live" && !session) {
    return (
      <div className="stage-empty">
        <EmptyState
          surface="stage"
          scene="offline"
          title={t("computer.title")}
          body={t("computer.offline")}
          actions={
            <button type="button" className="btn sm primary" onClick={handleRetryStream}>
              {t("common.retry")}
            </button>
          }
        />
      </div>
    );
  }

  const hasBanner = stopped || session?.handoff?.status === "waiting";
  const handBackProps = {
    type: "button" as const,
    disabled: busyHandoff || !canControl,
    "aria-busy": busyHandoff || undefined,
    onClick: handleResumeHandoff,
  };
  const collapsedHandoffControls = activeHandoffId && (
    <>
      {handoffHudMode === "compact" ? (
        <div
          className="comp-handoff-strip"
          role="toolbar"
          aria-label={t("computer.state.human_control")}
          data-computer-swipe-lock="true"
        >
          <button
            {...handBackProps}
            className="comp-handoff-action comp-handoff-handback"
            aria-label={t("computer.card.handBack")}
            data-tip={t("computer.card.handBack")}
          >
            {busyHandoff ? (
              <span className="spin" />
            ) : (
              <>
                <span className="comp-status-dot is-accent" aria-hidden="true" />
                <Icon name="reply" cls="xs" />
              </>
            )}
          </button>
          <button
            type="button"
            className="comp-handoff-action"
            aria-label={t("computer.hud.expand")}
            data-tip={t("computer.hud.expand")}
            onClick={() => setHudCollapsed(false)}
          >
            <Icon name="more" cls="xs" />
          </button>
          <button
            type="button"
            className="comp-handoff-action"
            aria-label={t("computer.hud.collapse")}
            data-tip={t("computer.hud.collapse")}
            onClick={() => setHudCollapsed(true)}
          >
            <Icon name="up" cls="xs" />
          </button>
        </div>
      ) : null}
      {handoffHudMode === "collapsed" ? (
        <button
          type="button"
          className="comp-handoff-peek"
          aria-label={t("computer.hud.expand")}
          data-tip={t("computer.hud.expand")}
          data-computer-swipe-lock="true"
          onClick={() => setHandoffHud(null)}
        >
          <span className="comp-status-dot is-accent" aria-hidden="true" />
          <span className="comp-hud-peek-bar" aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
  const isRemoteHost = Boolean(hostSource && !hostSource.local);
  const mediaActions: { label: string; run: () => void }[] = [];
  const activeUpgrade = directState === "connecting" || directState === "connected";
  if (
    hostSource?.path === "relay" &&
    (transport === "relay_abr" || activeUpgrade) &&
    settings.advanced.transportLock !== "relay_abr" &&
    settings.advanced.transportLock !== "local_ws" &&
    typeof RTCPeerConnection !== "undefined"
  ) {
    for (const mode of ["direct", "turn"] as const) {
      if (
        activeUpgrade
          ? mode !== mediaMode
          : !(mode === "turn" ? settings.streaming.allowManagedTurn : settings.streaming.allowPublicDirect)
      )
        continue;
      const title = t(`computer.${mode}.try`);
      mediaActions.push({
        label: activeUpgrade ? t(`computer.${mode}.stop`) : title,
        run: () => {
          const conn = streamRef.current;
          if (!conn) return;
          const toggle = (allowed: boolean) =>
            mode === "turn" ? conn.setManagedTurn?.(allowed) : conn.setPublicDirect?.(allowed);
          if (activeUpgrade) return toggle(false);
          void api.overlays.confirm({ title, body: t(`computer.${mode}.confirm`), ok: title }).then((approved) => {
            if (approved && streamRef.current === conn) toggle(true);
          });
        },
      });
    }
  }
  const mediaLabel =
    directState === "connected"
      ? mediaMode === "turn"
        ? "TURN"
        : t("computer.route.direct")
      : directState === "connecting"
        ? t(`computer.${mediaMode}.pending`)
        : null;
  const routeLabel = hostSource?.path
    ? formatRouteLabel(t, hostSource.path)
    : !isRemoteHost || transport === "local_ws"
      ? t("computer.route.local")
      : transport === "webrtc"
        ? t("computer.route.direct")
        : transport === "relay_abr"
          ? t("host.path.relay")
          : null;
  const rttLabel = formatRttMs(liveRttMs);
  const fpsRounded = Math.round(liveFps);
  const canResetView = zoomPan.zoom !== 1 || zoomPan.panX !== 0 || zoomPan.panY !== 0;

  const openTouchActions = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      {
        label: t("computer.gesture.touchMode"),
        icon: "hand",
        r: t(`computer.gesture.mode.${touchMode}`),
        submenu: TOUCH_MODES.map((mode) => ({
          label: t(`computer.gesture.mode.${mode}`),
          checked: mode === touchMode,
          run: () => setTouchMode(mode),
        })),
      },
      {
        label: t("computer.gesture.rightClick"),
        icon: "target",
        disabled: !interactive,
        run: () => gestureRef.current?.triggerRightClick(),
      },
      {
        label: t("computer.gesture.dragLock"),
        icon: "lock",
        checked: dragLocked,
        disabled: !interactive && !dragLocked,
        run: () => setDragLocked((locked) => !locked),
      },
    ];
    items.push(...mediaActions);
    if (canResetView) {
      items.push({
        label: t("computer.gesture.resetZoom"),
        icon: "reset",
        run: () => gestureRef.current?.resetZoom(),
      });
    }
    if (session?.target.kind === "virtual_display" && canControl) {
      items.push(
        { sep: true },
        {
          label: t(settings.isolation.cursorGuard ? "computer.isolation.guardOn" : "computer.isolation.guardOff"),
          icon: "shield",
          checked: settings.isolation.cursorGuard,
          run: handleToggleCursorGuard,
        },
        ...(computer.rescueCursor
          ? [
              {
                label: t("computer.isolation.rescueCursor"),
                icon: "target" as const,
                run: handleRescueCursor,
              },
            ]
          : []),
      );
    }
    if (useTouchHud) {
      items.push(
        { sep: true },
        { label: t("computer.annotate"), icon: "pen", run: () => void handleOpenAnnotate() },
        {
          label: t("computer.clip.title"),
          icon: "copy",
          submenu: [
            {
              label: t("computer.clip.pull"),
              icon: "download",
              disabled: !canControl,
              run: () => void handlePullClipboard(),
            },
            {
              label: t("computer.clip.push"),
              icon: "copy",
              disabled: !canControl,
              run: () => void handlePushClipboard(),
            },
            { sep: true },
            {
              label: t("computer.clipboardSync"),
              checked: localPrefs.clipboardSync,
              run: () =>
                api.ui.getState().set((s) => ({
                  computerPrefs: { ...s.computerPrefs, clipboardSync: !s.computerPrefs.clipboardSync },
                })),
            },
          ],
        },
        {
          label: t("computer.settings.streaming.quality"),
          icon: "sliders",
          r: t(`computer.quality.${quality}`),
          submenu: qualityMenuItems,
        },
        {
          label: t(recording ? "computer.recordStop" : "computer.recordStart"),
          icon: recording ? "stop" : "film",
          disabled: busyRecord,
          run: () => void handleToggleRecord(),
        },
        {
          label: t("computer.copilot.title"),
          icon: "sparkles",
          checked: coPilotOpen,
          run: () => setCoPilotOpen((open) => !open),
        },
      );
      if (!isPhoneLandscape) {
        items.push({
          label: t(immersive ? "computer.hud.immersiveExit" : "computer.hud.immersiveEnter"),
          icon: immersive ? "fullscreenExit" : "fullscreen",
          run: toggleImmersive,
        });
      }
    }
    api.overlays.menu(anchor, items, { align: "center" });
  };

  return (
    <div
      className="comp-tab"
      data-surface={surface}
      data-session-state={sessionState}
      data-touch-layout={useTouchHud ? "true" : "false"}
      data-touch-input={enableTouchInput ? "true" : "false"}
      data-immersive={immersive ? "true" : "false"}
      data-dock-side={localPrefs.dockSide}
      ref={stageBoxRef}
    >
      <div className="comp-workspace-row">
        {/* Full-bleed viewer canvas (supports drag-and-drop file transfer onto remote Host) */}
        <div className="comp-stage-col">
          {/* biome-ignore lint/a11y/noStaticElementInteractions: stage container accepts drag-and-drop file transfers onto remote Host */}
          <div
            className="comp-stage-frame"
            data-state={sessionState}
            data-drop-active={dragOverFiles ? "true" : undefined}
            ref={viewportBoxRef}
            onDragOver={(e) => {
              if (!canControl || !computer.uploadFile) return;
              if (e.dataTransfer?.types?.includes("Files")) {
                e.preventDefault();
                if (!dragOverFiles) setDragOverFiles(true);
              }
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDragOverFiles(false);
            }}
            onDrop={(e) => {
              setDragOverFiles(false);
              if (!canControl || !computer.uploadFile || !e.dataTransfer?.files?.length) return;
              e.preventDefault();
              void handleUploadFiles(e.dataTransfer.files);
            }}
          >
            <input
              ref={fileUploadInputRef}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => {
                if (e.currentTarget.files?.length) {
                  void handleUploadFiles(e.currentTarget.files);
                  e.currentTarget.value = "";
                }
              }}
            />
            <ComputerCanvas
              key={viewKey}
              ref={canvasRef}
              onStreamFrame={() => {
                if (!streamActive || !frameRecovery.current) return;
                playbackReadyRef.current = true;
                if (frameRecovery.current.stop()) {
                  setStreamStatus("live");
                  setStreamError(null);
                }
                const now = Date.now();
                if (firstFrameAtRef.current === null) firstFrameAtRef.current = now;
                const dueFirstThumb = lastThumbPublishRef.current === 0 && now - firstFrameAtRef.current >= 1500;
                if (
                  !isHidden &&
                  (dueFirstThumb || (lastThumbPublishRef.current > 0 && now - lastThumbPublishRef.current >= 12_000))
                ) {
                  lastThumbPublishRef.current = now;
                  void canvasRef.current?.captureThumbnail(480).then((dataUrl) => {
                    if (dataUrl && activeViewRef.current === viewKey && streamRef.current)
                      recordSessionThumbnail(sessionId, dataUrl);
                  });
                }
              }}
              onDecoderUnavailable={() => {
                if (settings.advanced.transportLock === "auto" && typeof RTCPeerConnection !== "undefined") {
                  setPreferVideoTrack(true);
                }
                frameRecovery.current?.wait();
              }}
              scaleMode={localPrefs.scaleMode}
              sharedViewport
              zoom={zoomPan.zoom}
              onFrameSize={(w, h) => setFrameSize({ w, h })}
              onFramePresented={({ frameSeq, decodeMs }) => {
                streamRef.current?.markFramePresented?.(frameSeq, Math.round(decodeMs * 1000));
              }}
              onStats={(nextStats) => {
                const rtt = liveRttMsRef.current ?? nextStats.rttMs ?? null;
                const pipeline = nextStats.pipeline;
                const encodeMs = pipeline ? Number((pipeline.encodeLatencyUs / 1000).toFixed(1)) : 0;
                const captureMs =
                  pipeline && pipeline.captureFps > 0 ? Number((500 / Math.max(1, pipeline.captureFps)).toFixed(1)) : 0;
                const queueMs = Number(((nextStats.bufferFrames ?? 0) * 4).toFixed(1));
                const networkMs = rtt != null ? Number((rtt / 2).toFixed(1)) : 0;
                const decodeMs = Number(nextStats.decodeMs.toFixed(1));
                const presentMs =
                  nextStats.presentWaitMs !== undefined
                    ? Number(nextStats.presentWaitMs.toFixed(1))
                    : nextStats.fps > 0
                      ? Number(Math.min(16.7, 500 / Math.max(1, nextStats.fps)).toFixed(1))
                      : 0;
                const playbackLimit = canvasRef.current?.getPlaybackFpsLimit();
                const limiterReason: NonNullable<ComputerStreamTelemetry["limiterReason"]> = nextStats.idlePaused
                  ? "idle"
                  : relayLite
                    ? "quota"
                    : rtt != null && rtt >= 180
                      ? "bandwidth"
                      : decodeMs >= 16
                        ? "decoder"
                        : encodeMs >= 14
                          ? "encoder"
                          : playbackLimit !== undefined && nextStats.fps >= playbackLimit - 2
                            ? "display_hz"
                            : "none";
                const enriched: ComputerStreamTelemetry = {
                  ...nextStats,
                  rttMs: rtt,
                  transport:
                    transport === "webrtc"
                      ? mediaMode === "turn"
                        ? "webrtc_turn"
                        : directState === "connected"
                          ? "webrtc_p2p"
                          : "webrtc_lan"
                      : transport === "local_ws"
                        ? "direct_ws"
                        : relayLite
                          ? "relay_lite"
                          : transport,
                  stageMs: { captureMs, encodeMs, queueMs, networkMs, decodeMs, presentMs },
                  limiterReason,
                  bweKbps: nextStats.bitrateBps > 0 ? Math.round(nextStats.bitrateBps / 1000) : 0,
                };
                if (!isHidden) publishLatestTelemetry(enriched);
                const now = Date.now();
                if (now - lastFpsPublishRef.current >= 900) {
                  lastFpsPublishRef.current = now;
                  setLiveFps(Math.round(enriched.fps));
                  setLiveTelemetry(enriched);
                }
                if (now - lastTelemetrySendRef.current >= 1000) {
                  lastTelemetrySendRef.current = now;
                  const totalClientDrops = nextStats.clientDroppedFrames ?? 0;
                  const droppedDelta = Math.max(0, totalClientDrops - lastReportedDroppedRef.current);
                  lastReportedDroppedRef.current = totalClientDrops;
                  const rtt = liveRttMsRef.current;
                  streamRef.current?.sendTelemetry?.({
                    ...(rtt != null ? { rttMs: rtt } : {}),
                    decodeMs: Math.round(nextStats.decodeMs),
                    renderFps: Math.round(nextStats.fps),
                    ...(nextStats.bufferFrames !== undefined && { bufferFrames: nextStats.bufferFrames }),
                    droppedFrames: droppedDelta,
                  });
                }
              }}
              onRequestIdr={(reason) => void streamRef.current?.requestIdr(reason).catch(() => {})}
            />

            {dragOverFiles ? (
              <div className="comp-file-drop-veil" role="status">
                <div className="comp-file-drop-card">
                  <Icon name="importData" cls="md" />
                  <strong>{t("computer.files.dropTitle")}</strong>
                  <span>{t("computer.files.dropHint")}</span>
                </div>
              </div>
            ) : null}

            {session?.state !== "closed" && recovering ? (
              <div className="comp-reconnect-veil" data-retained={retainedPicture ? "true" : undefined}>
                <div className="comp-reconnect-message" data-computer-swipe-lock="true">
                  <div className="comp-reconnect-copy" role="status">
                    <strong>
                      {hostConnection !== "live"
                        ? t("computer.offline")
                        : streamStatus === "error"
                          ? t("computer.streamError")
                          : t("computer.reconnecting")}
                    </strong>
                    {retainedPicture || lease ? (
                      <span>
                        {[retainedPicture && t("computer.dest.lastFrame"), lease && t("computer.inputPaused")]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    ) : null}
                    {streamError ? <span>{streamError}</span> : null}
                  </div>
                  <div className="comp-reconnect-actions">
                    {useTouchHud && canControl && !stopped && sessionState !== "agent_acting" ? (
                      <button
                        type="button"
                        className="ibtn danger"
                        aria-label={t("computer.mode.emergencyStop")}
                        onClick={() => void handleEmergencyStop()}
                      >
                        <Icon name="stop" cls="xs" />
                      </button>
                    ) : null}
                    <button type="button" className="btn sm primary" onClick={handleRetryStream}>
                      {t("common.retry")}
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            <GestureCursorEngine
              key={`gesture:${viewKey}`}
              ref={gestureRef}
              interactive={interactive}
              geometryEpoch={geometryEpoch}
              touchMode={touchMode}
              scaleMode={localPrefs.scaleMode}
              sharedViewport
              approvalTarget={annotating ? null : (session?.pendingApproval?.targetRect ?? null)}
              mobileSettings={settings.mobile}
              cursorSettings={settings.cursor}
              shortcutsToRemote={localPrefs.shortcutsToRemote}
              {...(interactive && localPrefs.clipboardSync && !isHidden ? { onPaste: handleViewerPaste } : {})}
              modifierMap={localPrefs.modifierMap}
              remoteOs={remotePlatform}
              stickyModifiers={activeStickyModifierList(stickyModifiers)}
              dragLocked={dragLocked}
              showMicroHint={enableTouchInput && showHint}
              touchInput={enableTouchInput}
              zoom={zoomPan.zoom}
              panX={zoomPan.panX}
              panY={zoomPan.panY}
              haptics={api.platform.haptics}
              frameWidth={frameSize.w}
              frameHeight={frameSize.h}
              onZoomPanChange={updateZoomPan}
              onSendAction={sendAction}
              onHitTest={(nx, ny) => void queryHitTest(nx, ny, true)}
              onEmergencyStop={() => void handleEmergencyStop()}
              onDismissHint={dismissHint}
              onCycleTouchMode={handleCycleTouchMode}
              onToggleDock={(nextExpanded) =>
                api.ui.getState().set((s) => ({
                  computerPrefs: {
                    ...s.computerPrefs,
                    dockExpanded: nextExpanded ?? !s.computerPrefs.dockExpanded,
                  },
                }))
              }
              onThreeFingerSwipeX={(dir) => {
                if (settings.mobile.threeFingerSwipeX === "history") {
                  api.navigateHistory(dir);
                } else if (settings.mobile.threeFingerSwipeX === "tabs") {
                  api.focusAdjacentGroup(dir);
                }
              }}
              onConsumeLatchedModifiers={() => setStickyModifiers((prev) => consumeLatchedModifiers(prev))}
              onCaptureSnapshot={() => canvasRef.current?.captureSnapshot() ?? Promise.resolve(null)}
              onUserActivity={handleUserActivity}
              {...(livePicture &&
              localPrefs.autoTakeOver &&
              canControl &&
              sessionState === "observing" &&
              !emergencyReceipt
                ? { onAutoTakeOver: handleAutoTakeOver }
                : {})}
              onPointerLockChange={setPointerLocked}
              livePointerDrag={isRemoteHost || pointerLocked}
              isRemoteHost={isRemoteHost}
              rttMs={liveRttMs}
              smartFocusZoom={Boolean(settings.mobile.smartFocusZoom && localPrefs.smartFocusZoom)}
            />

            {/* In-Canvas High-Risk Action Confirmation Overlay */}
            {session?.pendingApproval && !annotating ? (
              <div className="comp-approval-layer" role="alertdialog" aria-label={t("computer.approval.title")}>
                <div className="comp-approval-bar" data-computer-swipe-lock="true">
                  <Icon name="shield" cls="sm" />
                  <div className="comp-approval-copy">
                    <strong>{t("computer.approval.title")}</strong>
                    <span>{session.pendingApproval.summary}</span>
                  </div>
                  <div className="comp-approval-acts">
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={busyApproval}
                      onClick={() => void handleRespondApproval("approve")}
                    >
                      {t("computer.approval.approveOnce")}
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={busyApproval}
                      onClick={() => void handleRespondApproval("takeover")}
                    >
                      {t("computer.mode.takeOver")}
                    </button>
                    <button
                      type="button"
                      className="btn xs danger"
                      disabled={busyApproval}
                      onClick={() => void handleRespondApproval("deny")}
                    >
                      {t("computer.approval.deny")}
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Whisper-quiet click/tap-to-control prompt while observing an idle live session */}
            {!interactive &&
            !annotating &&
            canControl &&
            localPrefs.autoTakeOver &&
            sessionState === "observing" &&
            streamStatus === "live" &&
            !emergencyReceipt &&
            !(enableTouchInput && localPrefs.dockExpanded) ? (
              <div className="comp-observe-hint" aria-hidden="true">
                <Icon name="cursor" cls="xs" />
                <span>{t(useTouchHud ? "computer.hud.tapToControl" : "computer.hud.clickToControl")}</span>
              </div>
            ) : null}

            {/* Unified Top Overlay Stack: HUD + Non-Overlapping Handoff/Emergency Banners */}
            {!annotating ? (
              <div
                className="comp-stage-top-stack"
                data-immersive={immersive ? "true" : "false"}
                data-touch={useTouchHud ? "true" : "false"}
              >
                {/* Desktop & Tablet: 3-State Draggable Dynamic Island Glass HUD */}
                {!useTouchHud ? (
                  <ComputerHudBar
                    api={api}
                    surface={surface}
                    session={session}
                    sessionState={sessionState}
                    statusTone={statusTone}
                    hostSource={hostSource}
                    allSources={allSources}
                    hostTargets={hostTargets}
                    canControl={canControl}
                    takeOverDisabled={!livePicture}
                    hasControl={Boolean(lease)}
                    remoteOs={remotePlatform}
                    transport={transport}
                    relayLite={relayLite}
                    quality={quality}
                    liveFps={liveFps}
                    effectiveRttMs={liveRttMs}
                    telemetry={liveTelemetry}
                    localPrefs={localPrefs}
                    collapsed={hudCollapsed}
                    handoff={
                      activeHandoffId
                        ? {
                            busy: busyHandoff,
                            onHandBack: handleResumeHandoff,
                            collapsedControls: collapsedHandoffControls,
                          }
                        : undefined
                    }
                    immersive={immersive}
                    pointerLocked={pointerLocked}
                    coPilotOpen={coPilotOpen}
                    recording={recording}
                    annotating={Boolean(annotating)}
                    busyControl={busyControl}
                    busyRecord={busyRecord}
                    busyResize={busyResize}
                    onCollapsedChange={setHudCollapsed}
                    onAnchorChange={(hudAnchor) =>
                      api.ui.getState().set((s) => ({ computerPrefs: { ...s.computerPrefs, hudAnchor } }))
                    }
                    onToggleControlQuick={handleToggleControlQuick}
                    onEmergencyStop={() => void handleEmergencyStop()}
                    onQualityChange={handleQualityChange}
                    onScaleModeChange={(scaleMode) =>
                      api.ui.getState().set((s) => ({ computerPrefs: { ...s.computerPrefs, scaleMode } }))
                    }
                    onToggleAutoMatchViewport={() =>
                      api.ui.getState().set((s) => ({
                        computerPrefs: { ...s.computerPrefs, autoMatchViewport: !s.computerPrefs.autoMatchViewport },
                      }))
                    }
                    onSwitchResolution={(resId) => void handleSwitchResolution(resId)}
                    onSwitchTarget={(target) => void handleSwitchTarget(target)}
                    onCreateVirtualDisplay={() => void handleCreateVirtualDisplay()}
                    onOpenTargetWizard={openTargetPicker}
                    {...(onSwitchHost ? { onSwitchHost } : {})}
                    onForceIdr={() => void streamRef.current?.requestIdr("seek").catch(() => {})}
                    onReprobeRoute={handleReprobeRoute}
                    onSendSpecialKey={(keys) => void handleSendSpecialKey(keys)}
                    onToggleShortcutsToRemote={() =>
                      api.ui.getState().set((s) => ({
                        computerPrefs: { ...s.computerPrefs, shortcutsToRemote: !s.computerPrefs.shortcutsToRemote },
                      }))
                    }
                    onToggleModifierMap={() =>
                      api.ui.getState().set((s) => ({
                        computerPrefs: {
                          ...s.computerPrefs,
                          modifierMap: s.computerPrefs.modifierMap === "smart" ? "raw" : "smart",
                        },
                      }))
                    }
                    onTogglePointerLock={() => gestureRef.current?.setPointerLock(!pointerLocked)}
                    onLocateCursor={() => gestureRef.current?.locateCursor()}
                    onToggleClipboardSync={() =>
                      api.ui.getState().set((s) => ({
                        computerPrefs: { ...s.computerPrefs, clipboardSync: !s.computerPrefs.clipboardSync },
                      }))
                    }
                    onToggleAutoSyncClipboard={() =>
                      api.ui.getState().set((s) => ({
                        computerPrefs: { ...s.computerPrefs, autoSyncClipboard: !s.computerPrefs.autoSyncClipboard },
                      }))
                    }
                    onPullClipboard={() => void handlePullClipboard()}
                    onPushClipboard={() => void handlePushClipboard()}
                    onUploadFile={computer.uploadFile ? () => fileUploadInputRef.current?.click() : undefined}
                    onOpenAudit={computer.listAudit ? () => void handleOpenAudit() : undefined}
                    onOpenAnnotate={() => void handleOpenAnnotate()}
                    onToggleRecord={() => void handleToggleRecord()}
                    onToggleCoPilot={() => setCoPilotOpen((o) => !o)}
                    onToggleImmersive={toggleImmersive}
                    onToggleAutoHideHud={() =>
                      api.ui.getState().set((s) => ({
                        computerPrefs: { ...s.computerPrefs, autoHideHud: !s.computerPrefs.autoHideHud },
                      }))
                    }
                    cursorGuardEnabled={settings.isolation.cursorGuard}
                    {...(canControl ? { onToggleCursorGuard: handleToggleCursorGuard } : {})}
                    {...(computer.rescueCursor ? { onRescueCursor: handleRescueCursor } : {})}
                    vdWindows={vdWindows}
                    vdScale={vdScale}
                    onToggleVdScale={activeVdId != null ? () => void handleToggleVdScale() : undefined}
                    onLaunchOnDisplay={
                      activeVdId != null && computer.displays.launch ? handleLaunchOnDisplay : undefined
                    }
                    onMoveWindowHere={
                      activeVdId != null && computer.displays.moveWindow
                        ? (w) => void handleMoveWindowHere(w)
                        : undefined
                    }
                    onReturnWindowToPrimary={
                      computer.displays.moveWindow ? (w) => void handleReturnWindowToPrimary(w) : undefined
                    }
                    curtainActive={Boolean(session?.curtainActive)}
                    onToggleCurtain={
                      session?.target.kind === "display" && computer.displays.setCurtain
                        ? () => void handleToggleCurtain()
                        : undefined
                    }
                    audioEnabled={Boolean(localPrefs.audioEnabled)}
                    mediaActions={mediaActions}
                    mediaLabel={mediaLabel}
                    onToggleAudio={handleToggleAudio}
                    attachedBrowserSessionId={session?.attachedBrowserSessionId ?? null}
                    onAttachBrowser={computer.attachBrowser ? () => void handleAttachBrowser() : undefined}
                    onOpenAttachedBrowser={(bsId) => api.openTab(browserKey(bsId), { dest: "workbench", beside: true })}
                    touchInput={enableTouchInput}
                    touchMode={touchMode}
                    onCycleTouchMode={handleCycleTouchMode}
                    {...(onOpenInDestination ? { onOpenInDestination: () => onOpenInDestination(sessionId) } : {})}
                    onSplitInWorkbench={() => api.openTab(computerKey(sessionId), { dest: "workbench", beside: true })}
                    {...(onBackToDeck ? { onBackToDeck } : {})}
                  />
                ) : null}

                {/* Phone: Minimal Floating Top Status Notch */}
                {useTouchHud ? (
                  <div
                    className="comp-mob-hud"
                    data-collapsed={hudCollapsed ? "true" : "false"}
                    data-immersive={immersive ? "true" : "false"}
                    data-computer-swipe-lock="true"
                  >
                    <div
                      className="comp-mob-pill"
                      data-handoff={activeHandoffId ? "true" : undefined}
                      aria-hidden={hudCollapsed}
                      inert={hudCollapsed ? true : undefined}
                    >
                      {isPhoneLandscape && onBackToDeck ? (
                        <button
                          type="button"
                          className="comp-mob-pill-icon"
                          aria-label={t("computer.dest.backToDeck")}
                          onClick={onBackToDeck}
                        >
                          <Icon name="back" cls="xs" />
                        </button>
                      ) : null}
                      {immersive && !isPhoneLandscape ? (
                        <button
                          type="button"
                          className="comp-mob-pill-icon"
                          aria-label={t("computer.hud.immersiveExit")}
                          onClick={toggleImmersive}
                        >
                          <Icon name="fullscreenExit" cls="xs" />
                        </button>
                      ) : null}

                      <button
                        type="button"
                        className={`comp-mob-pill-mode${sessionState === "human_control" ? " is-active" : ""}`}
                        disabled={
                          busyControl || !canControl || (!lease && (sessionState === "stopped" || !livePicture))
                        }
                        onClick={handleToggleControlQuick}
                      >
                        <span className={`comp-status-dot is-${statusTone}`} aria-hidden="true" />
                        <span className="ell">
                          {t(
                            sessionState === "stopped"
                              ? "computer.state.stopped"
                              : lease
                                ? interactive
                                  ? "computer.state.human_control"
                                  : "computer.inputPaused"
                                : "computer.mode.takeOver",
                          )}
                        </span>
                        {recording ? <span className="comp-rec-pulse" aria-hidden="true" /> : null}
                      </button>

                      <span className="comp-hud-notch-sep" aria-hidden="true" />

                      <button
                        type="button"
                        className="comp-mob-pill-target"
                        onClick={openTargetPicker}
                        aria-label={t("computer.targetSwitch")}
                      >
                        <span className="ell">
                          {isRemoteHost && hostSource?.name
                            ? `${hostSource.name} · ${session?.target.label ?? t("computer.target")}`
                            : (session?.target.label ?? t("computer.target"))}
                        </span>
                      </button>

                      {interactive ? (
                        <button
                          type="button"
                          className="comp-mob-pill-icon"
                          aria-label={t("computer.gesture.locateCursor")}
                          onClick={() => gestureRef.current?.locateCursor()}
                        >
                          <Icon name="target" cls="xs" />
                        </button>
                      ) : null}

                      {sessionState === "agent_acting" && canControl ? (
                        <button
                          type="button"
                          className="comp-mob-stop-pill"
                          aria-label={t("computer.mode.emergencyStop")}
                          onClick={() => void handleEmergencyStop()}
                        >
                          <Icon name="stop" cls="xs" />
                          <span>{t("computer.mode.emergencyStop")}</span>
                        </button>
                      ) : null}

                      {activeHandoffId ? (
                        <button
                          {...handBackProps}
                          className="comp-handoff-action"
                          aria-label={t("computer.card.handBack")}
                          data-tip={t("computer.card.handBack")}
                        >
                          {busyHandoff ? <span className="spin" /> : <Icon name="reply" cls="xs" />}
                        </button>
                      ) : null}

                      <button
                        type="button"
                        className="comp-mob-pill-icon"
                        aria-label={t("computer.hud.collapse")}
                        onClick={() => setHudCollapsed(true)}
                      >
                        <Icon name="up" cls="xs" />
                      </button>
                    </div>

                    {activeHandoffId ? (
                      collapsedHandoffControls
                    ) : (
                      <div
                        className="comp-mob-peek-wrap"
                        aria-hidden={!hudCollapsed}
                        inert={!hudCollapsed ? true : undefined}
                      >
                        <button
                          type="button"
                          className="comp-mob-peek"
                          aria-label={t("computer.hud.expand")}
                          onClick={() => setHudCollapsed(false)}
                        >
                          <span className={`comp-status-dot is-${statusTone}`} aria-hidden="true" />
                          <span className="comp-hud-peek-bar" aria-hidden="true" />
                          {recording ? <span className="comp-rec-pulse" aria-hidden="true" /> : null}
                        </button>
                        {sessionState === "agent_acting" && canControl ? (
                          <button
                            type="button"
                            className="comp-mob-stop-pill"
                            aria-label={t("computer.mode.emergencyStop")}
                            onClick={() => void handleEmergencyStop()}
                          >
                            <Icon name="stop" cls="xs" />
                            <span>{t("computer.mode.emergencyStop")}</span>
                          </button>
                        ) : null}
                      </div>
                    )}
                  </div>
                ) : null}

                {/* Floating Non-Shifting Handoff / Emergency Stop Banners (Stacked directly below HUD — never overlaps) */}
                {hasBanner ? (
                  <div className="comp-stage-banners" data-hud-compact={hudCollapsed ? "true" : "false"}>
                    {session?.handoff && session.handoff.status === "waiting" ? (
                      <div className="comp-banner is-handoff" role="status">
                        <Icon name="hand" cls="sm" />
                        <div className="comp-banner-copy">
                          <strong>{t("computer.card.handoffNeeded")}</strong>
                          <span>{session.handoff.reason}</span>
                        </div>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={busyControl || !canControl || !livePicture}
                          aria-busy={busyControl || undefined}
                          onClick={() => void handleTakeOver()}
                        >
                          {busyControl ? <span className="spin" /> : null}
                          {t("computer.card.takeOverResolve")}
                        </button>
                      </div>
                    ) : null}

                    {stopped ? (
                      <div className="comp-banner is-stopped" role="alert">
                        <Icon name="shield" cls="sm" />
                        <div className="comp-banner-copy">
                          <strong>{t("computer.state.stopped")}</strong>
                          <span>{emergencyReceipt || t("computer.emergencyStopped")}</span>
                        </div>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={busyControl || !canControl}
                          aria-busy={busyControl || undefined}
                          onClick={() => void handleResumeStopped()}
                        >
                          {busyControl ? <span className="spin" /> : null}
                          {t("sessions.resumeSession")}
                        </button>
                        <button
                          type="button"
                          className="btn sm danger"
                          disabled={busyControl}
                          onClick={() => void handleCloseSession()}
                        >
                          {t("sessions.endSession")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Interactive Quiet Floating Telemetry Pill + On-Stage Live Diagnostics HUD */}
            {!recovering && !annotating && !(enableTouchInput && localPrefs.dockExpanded) ? (
              <>
                {diagHudOpen && liveTelemetry ? (
                  <aside
                    className="comp-stage-diag-pop"
                    data-testid="computer-stage-diagnostics-pop"
                    data-computer-swipe-lock="true"
                    aria-label={t("computer.settings.advanced.telemetry")}
                  >
                    <div className="comp-telemetry-head">
                      <span>{t("computer.settings.advanced.telemetry")}</span>
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("common.close")}
                        onClick={() => setDiagHudOpen(false)}
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                    <div className="comp-diag-badges">
                      <span className="comp-diag-pill">
                        <small>{t("computer.diagnostics.transport")}</small>
                        <b>
                          {liveTelemetry.transport === "local_ws" || liveTelemetry.transport === "direct_ws"
                            ? t("computer.transport.localWs")
                            : liveTelemetry.transport === "relay_http" ||
                                liveTelemetry.transport === "relay_ws" ||
                                liveTelemetry.transport === "relay_abr"
                              ? t("computer.transport.relayAbr")
                              : liveTelemetry.transport === "webrtc_p2p"
                                ? "WebRTC P2P"
                                : liveTelemetry.transport === "webrtc_turn"
                                  ? "WebRTC TURN"
                                  : liveTelemetry.transport === "webrtc_lan"
                                    ? "WebRTC LAN"
                                    : (liveTelemetry.transport ?? "—")}
                        </b>
                      </span>
                      <span className="comp-diag-pill">
                        <small>{t("computer.diagnostics.render")}</small>
                        <b>
                          {liveTelemetry.renderMode
                            ? t(`computer.diagnostics.render.${liveTelemetry.renderMode}`)
                            : "—"}
                        </b>
                      </span>
                      <span className="comp-diag-pill">
                        <small>{t("computer.diagnostics.resolution")}</small>
                        <b className="num">
                          {liveTelemetry.width > 0 && liveTelemetry.height > 0
                            ? `${liveTelemetry.width} × ${liveTelemetry.height}`
                            : "—"}
                        </b>
                      </span>
                    </div>
                    <div className="comp-stage-diag-kpis num">
                      <div>
                        <small>FPS</small>
                        <b>{Math.round(liveTelemetry.fps)}</b>
                      </div>
                      <div>
                        <small>RTT</small>
                        <b>{liveTelemetry.rttMs != null ? `${Math.round(liveTelemetry.rttMs)} ms` : "—"}</b>
                      </div>
                      <div>
                        <small>{t("computer.telemetry.bitrate")}</small>
                        <b>{`${(liveTelemetry.bitrateBps / 1_000_000).toFixed(1)} Mbps`}</b>
                      </div>
                      <div>
                        <small>{t("computer.telemetry.codec")}</small>
                        <b>{liveTelemetry.codec}</b>
                      </div>
                    </div>
                    <div className="comp-diag-stages">
                      <div className="comp-diag-stages-head">
                        <span>{t("computer.diagnostics.stages")}</span>
                        <span className="comp-diag-limiter">
                          <small>{t("computer.diagnostics.limiter")}:</small>{" "}
                          <b>{t(`computer.diagnostics.limiter.${liveTelemetry.limiterReason ?? "none"}`)}</b>
                        </span>
                      </div>
                      {(
                        [
                          ["capture", liveTelemetry.stageMs?.captureMs ?? 0],
                          ["encode", liveTelemetry.stageMs?.encodeMs ?? 0],
                          ["queue", liveTelemetry.stageMs?.queueMs ?? 0],
                          ["network", liveTelemetry.stageMs?.networkMs ?? 0],
                          ["decode", liveTelemetry.stageMs?.decodeMs ?? liveTelemetry.decodeMs ?? 0],
                          ["present", liveTelemetry.stageMs?.presentMs ?? 0],
                        ] as const
                      ).map(([stageKey, ms]) => {
                        const pct = Math.min(100, Math.round((ms / 50) * 100));
                        return (
                          <div key={stageKey} className="comp-diag-row">
                            <span>{t(`computer.diagnostics.stage.${stageKey}`)}</span>
                            <div className="comp-diag-bar" aria-hidden="true">
                              <i style={{ width: `${pct}%` }} data-warn={ms >= 20 ? "true" : undefined} />
                            </div>
                            <span className="num">{`${ms.toFixed(1)} ms`}</span>
                          </div>
                        );
                      })}
                    </div>
                  </aside>
                ) : null}
                <button
                  type="button"
                  className="comp-stage-telemetry"
                  data-quiet={interactive && !diagHudOpen ? "true" : "false"}
                  data-open={diagHudOpen ? "true" : "false"}
                  data-computer-swipe-lock="true"
                  aria-expanded={diagHudOpen}
                  aria-label={t("computer.settings.advanced.telemetry")}
                  onClick={() => setDiagHudOpen((open) => !open)}
                >
                  <span className={`comp-status-dot is-${statusTone}`} aria-hidden="true" />
                  {streamStatus === "preview" ? (
                    <span>{t(lease ? "computer.inputPaused" : "computer.previewFrames")}</span>
                  ) : !useTouchHud ? (
                    <span>{t(`computer.state.${sessionState}`)}</span>
                  ) : null}
                  {isRemoteHost && hostSource?.name ? <span className="comp-tel-meta">{hostSource.name}</span> : null}
                  {routeLabel ? (
                    <span className="comp-tel-meta">{[routeLabel, mediaLabel].filter(Boolean).join(" · ")}</span>
                  ) : null}
                  {rttLabel ? <span className="comp-tel-meta mono">{rttLabel}</span> : null}
                  {fpsRounded > 0 ? (
                    <span className="comp-tel-meta num">{t("computer.fps", { fps: fpsRounded })}</span>
                  ) : null}
                </button>
              </>
            ) : null}

            {annotating ? (
              <ComputerAnnotationDock
                sessionId={sessionId}
                targetId={session?.targetId ?? null}
                geometryEpoch={geometryEpoch}
                paneId={paneId}
                targetLabel={session?.target.label ?? sessionId}
                workspaceId={session?.workspaceId ?? null}
                activeAgentId={session?.agentId ?? null}
                snapshot={annotating}
                onQueryHitTest={queryHitTest}
                onOpenCoPilot={() => setCoPilotOpen(true)}
                onClose={() => setAnnotating(null)}
              />
            ) : null}

            {/* Floating Voice Dictation Bar (shared Ramulus Voice engine) */}
            {voice.phase !== "idle" && !annotating ? (
              <div className="comp-voice-wrap" data-computer-swipe-lock="true">
                <VoiceDictationBar voice={voice} compact />
              </div>
            ) : null}

            {/* Tier-4 Visible Floating IME & Voice Input Pill (replaces blind off-screen IME bridge) */}
            {imePillOpen && !annotating ? (
              <form
                className="comp-ime-pill"
                data-computer-swipe-lock="true"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (imeDraft) {
                    sendAction({ kind: "text", text: imeDraft });
                    setImeDraft("");
                  } else {
                    sendAction({ kind: "key_press", key: "Enter" });
                  }
                }}
              >
                <VoiceDictationButton voice={voice} disabled={!canControl} />
                <input
                  ref={imePillInputRef}
                  type="text"
                  className="input comp-ime-pill-input"
                  placeholder={t("computer.ime.placeholder")}
                  value={imeDraft}
                  onCompositionStart={() => {
                    imeComposingRef.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    imeComposingRef.current = false;
                    const val = e.currentTarget.value;
                    if (val) {
                      sendAction({ kind: "text", text: val });
                      setImeDraft("");
                    }
                  }}
                  onChange={(e) => setImeDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (imeComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Backspace" && !imeDraft) {
                      e.preventDefault();
                      sendAction({ kind: "key_press", key: "Backspace" });
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setImePillOpen(false);
                    }
                  }}
                />
                <button type="submit" className="btn xs primary">
                  <Icon name="arrowUp" cls="xs" />
                  <span>{t("common.send")}</span>
                </button>
                <button
                  type="button"
                  className="ibtn sm"
                  aria-label={t("common.close")}
                  onClick={() => setImePillOpen(false)}
                >
                  <Icon name="x" cls="xs" />
                </button>
              </form>
            ) : null}

            {/* Recording & Action Audit Timeline Drawer */}
            {auditOpen && !annotating ? (
              <aside
                className="comp-audit-drawer"
                data-computer-swipe-lock="true"
                aria-label={t("computer.audit.title")}
              >
                <header className="comp-audit-head">
                  <Icon name="history" cls="xs" />
                  <strong>{t("computer.audit.title")}</strong>
                  <span className="grow" />
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("common.close")}
                    onClick={() => setAuditOpen(false)}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </header>
                <div className="comp-audit-list">
                  {auditEvents.length === 0 ? (
                    <p className="comp-audit-empty">{t("computer.audit.empty")}</p>
                  ) : (
                    auditEvents
                      .slice()
                      .reverse()
                      .map((ev) => (
                        <div key={ev.id} className="comp-audit-row">
                          <span
                            className={`comp-status-dot is-${ev.outcome === "ok" ? "accent" : ev.outcome === "handoff" ? "att" : "err"}`}
                          />
                          <span className="comp-audit-type ell">{ev.eventType}</span>
                          <span className="comp-audit-actor">{ev.actorKind}</span>
                          <span className="comp-audit-time num">
                            {new Date(ev.createdAt).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })}
                          </span>
                        </div>
                      ))
                  )}
                </div>
              </aside>
            ) : null}

            {/* Edge-draggable Floating Gesture Dock (Tablet touch without hardware pointer, Phone full-canvas & Phone landscape) */}
            {enableTouchInput && !annotating && !recovering ? (
              <FloatingGestureDock
                expanded={localPrefs.dockExpanded}
                side={localPrefs.dockSide}
                offsetY={localPrefs.dockOffsetY}
                sessionState={sessionState}
                touchMode={touchMode}
                stickyModifiers={stickyModifiers}
                canResetView={canResetView}
                quiet={interactive}
                recording={recording}
                showEmergencyStop={useTouchHud}
                {...(remotePlatform ? { remoteOs: remotePlatform } : {})}
                onToggleExpand={() =>
                  api.ui.getState().set((s) => ({
                    computerPrefs: { ...s.computerPrefs, dockExpanded: !s.computerPrefs.dockExpanded },
                  }))
                }
                onReposition={(nextSide, nextOffsetY) =>
                  api.ui.getState().set((s) => ({
                    computerPrefs: { ...s.computerPrefs, dockSide: nextSide, dockOffsetY: nextOffsetY },
                  }))
                }
                onOpenActions={openTouchActions}
                onCycleTouchMode={handleCycleTouchMode}
                onToggleKeyboard={openFloatingIme}
                onResetZoom={() => gestureRef.current?.resetZoom()}
                onEmergencyStop={() => void handleEmergencyStop()}
                onStickyModifiersChange={setStickyModifiers}
                onSendKey={handleSendDockKey}
              />
            ) : null}
          </div>
        </div>

        {/* Tier-3 Frosted Co-Pilot Agent Drawer (Side Sheet on Desktop/Tablet, Bottom Sheet on Phone) */}
        <ComputerCoPilotDrawer
          open={coPilotOpen}
          isPhone={useTouchHud}
          sessionId={sessionId}
          targetId={session?.targetId ?? null}
          targetLabel={session?.target.label ?? null}
          geometryEpoch={geometryEpoch}
          sessionAgentId={session?.agentId ?? null}
          sessionWorkspaceId={session?.workspaceId ?? null}
          hostSource={hostSource}
          onAnnotate={() => void handleOpenAnnotate()}
          onClose={() => setCoPilotOpen(false)}
        />
      </div>
    </div>
  );
}
