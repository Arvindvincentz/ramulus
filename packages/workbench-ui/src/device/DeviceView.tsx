// Interactive ADB Device Mirror & Control Surface for both the Right Inspector Rail
// and standalone Workbench Stage tabs.
import "./device.css";
import { type FormEvent, type PointerEvent as ReactPointerEvent, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { ShellContext } from "../shell/context.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import {
  type AdbDeviceAction,
  type AdbDeviceInfo,
  ANDROID_KEYCODE,
  type DeviceApiOptions,
  fetchDeviceFrameBlob,
  formatDeviceLabel,
  listAdbDevices,
  openDeviceH264Stream,
  sanitizeFilenameSegment,
  sendDeviceAction,
} from "./device-api.ts";
import { isWebCodecsH264Supported, playH264Stream } from "./h264-player.ts";

export interface DeviceViewProps {
  mode: "rail" | "stage";
  /** Initial device serial or `"auto"` to pick the first online device. */
  initialSerial?: string | null;
  /** Called when closing the inline rail view back to Sessions. */
  onClose?: (() => void) | undefined;
  /** Called when popping the rail view out into a main Workbench stage tab. */
  onPopOut?: ((serial: string) => void) | undefined;
  /** Whether the surrounding tab/panel is currently hidden (pauses frame polling). */
  hidden?: boolean;
  /** Optional API override for isolated unit tests. */
  apiOptions?: DeviceApiOptions;
}

type OpenPopover = "none" | "picker" | "brightness" | "text" | "more";

const SWIPE_THRESHOLD_PX = 8;
const FRAME_POLL_DELAY_MS = 120;
const FRAME_ERROR_RETRY_MS = 900;

export function DeviceView({
  mode,
  initialSerial = "auto",
  onClose,
  onPopOut,
  hidden = false,
  apiOptions,
}: DeviceViewProps) {
  const t = useT();
  const host = useOptionalHostStore();
  const shell = useContext(ShellContext);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const frameUrlRef = useRef<string | null>(null);
  const dragRef = useRef<{ x: number; y: number; t: number; pointerId: number } | null>(null);

  const fetchRaw = apiOptions?.fetchRaw ?? host?.client?.fetchRaw;
  const effectiveApiOpts = useMemo<DeviceApiOptions>(
    () => ({
      baseUrl: apiOptions?.baseUrl ?? host?.client?.baseUrl ?? null,
      ...(apiOptions?.fetchFn ? { fetchFn: apiOptions.fetchFn } : {}),
      ...(fetchRaw ? { fetchRaw } : {}),
      ...(apiOptions?.getHeaders ? { getHeaders: apiOptions.getHeaders } : {}),
    }),
    [apiOptions?.baseUrl, apiOptions?.fetchFn, apiOptions?.getHeaders, fetchRaw, host?.client?.baseUrl],
  );

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adbAvailable, setAdbAvailable] = useState(true);
  const [devices, setDevices] = useState<AdbDeviceInfo[]>([]);
  const [selectedSerial, setSelectedSerial] = useState<string | null>(
    initialSerial && initialSerial !== "auto" ? initialSerial : null,
  );
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [frameStale, setFrameStale] = useState(false);
  const [frameTick, setFrameTick] = useState(0);
  const [popover, setPopover] = useState<OpenPopover>("none");
  const [brightness, setBrightness] = useState(128);
  const [textDraft, setTextDraft] = useState("");
  const [useH264, setUseH264] = useState(() => isWebCodecsH264Supported() && !apiOptions?.fetchFn);
  const [h264Ready, setH264Ready] = useState(false);
  const h264ReadyRef = useRef(false);
  const [mediaSize, setMediaSize] = useState<{ w: number; h: number } | null>(null);
  const [wrapSize, setWrapSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const activeDevice = useMemo(() => {
    if (!devices.length) return null;
    if (selectedSerial) {
      const match = devices.find((d) => d.serial === selectedSerial);
      if (match) return match;
    }
    return devices.find((d) => d.state === "device") ?? devices[0] ?? null;
  }, [devices, selectedSerial]);

  useEffect(() => {
    if (activeDevice && typeof activeDevice.brightness === "number") {
      setBrightness(Math.max(0, Math.min(255, Math.round(activeDevice.brightness))));
    }
  }, [activeDevice?.serial, activeDevice?.brightness]);

  const notify = useCallback(
    (msg: string, kind: "ok" | "err" = "ok") => {
      shell?.overlays.toast(msg, { kind });
    },
    [shell],
  );

  const loadDevices = useCallback(
    async (isManual = false, signal?: AbortSignal) => {
      if (isManual) setRefreshing(true);
      else setLoading((prev) => (devices.length === 0 ? true : prev));
      try {
        const res = await listAdbDevices(effectiveApiOpts, signal);
        if (signal?.aborted) return;
        setAdbAvailable(res.adbAvailable);
        setDevices(res.devices);
        setError(null);
        setSelectedSerial((prev) => {
          if (prev && res.devices.some((d) => d.serial === prev)) return prev;
          const online = res.devices.find((d) => d.state === "device") ?? res.devices[0];
          return online?.serial ?? null;
        });
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [devices.length, effectiveApiOpts],
  );

  // Initial load of device list
  useEffect(() => {
    const ac = new AbortController();
    void loadDevices(false, ac.signal);
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveApiOpts.baseUrl, effectiveApiOpts.fetchFn]);

  // Revoke any object URL on unmount
  useEffect(() => {
    return () => {
      if (frameUrlRef.current) {
        URL.revokeObjectURL(frameUrlRef.current);
        frameUrlRef.current = null;
      }
    };
  }, []);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (popover === "none") return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPopover("none");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopover("none");
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popover]);

  // Live H.264 WebCodecs stream (ultra-low latency) with seamless fallback to PNG polling
  const deviceOnline = Boolean(activeDevice && activeDevice.state === "device");
  const activeSerial = activeDevice?.serial ?? null;
  const h264Active = Boolean(useH264 && isWebCodecsH264Supported() && !apiOptions?.fetchFn);

  // Measure the available screen wrapper so the phone bezel fits 100% inside at any size (zero zoom/crop)
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setWrapSize({ w: rect.width, h: rect.height });
      }
    };
    update();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [activeSerial, deviceOnline, loading, error, adbAvailable]);

  useEffect(() => {
    h264ReadyRef.current = false;
    setH264Ready(false);
    setMediaSize(null);
  }, [activeSerial]);

  useEffect(() => {
    if (hidden || !deviceOnline || !activeSerial || !h264Active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ac = new AbortController();

    // Immediately grab one crisp PNG frame so static screens display right away
    // (Android `screenrecord` waits until the screen changes before emitting its first IDR frame).
    if (!h264ReadyRef.current) {
      void fetchDeviceFrameBlob(activeSerial, effectiveApiOpts, ac.signal)
        .then((blob) => {
          if (cancelled || ac.signal.aborted || h264ReadyRef.current) return;
          const nextUrl = URL.createObjectURL(blob);
          const prevUrl = frameUrlRef.current;
          frameUrlRef.current = nextUrl;
          setFrameUrl(nextUrl);
          setFrameStale(false);
          if (prevUrl) URL.revokeObjectURL(prevUrl);
        })
        .catch(() => {
          // H.264 stream will populate once the screen updates.
        });
    }

    const start = async () => {
      while (!cancelled && !ac.signal.aborted) {
        if (typeof document !== "undefined" && document.hidden) {
          await new Promise<void>((r) => {
            timer = setTimeout(r, FRAME_ERROR_RETRY_MS);
          });
          continue;
        }
        try {
          const stream = await openDeviceH264Stream(
            activeSerial,
            effectiveApiOpts,
            ac.signal,
            mode === "stage" ? 1440 : 1280,
          );
          if (cancelled || ac.signal.aborted) return;
          let fellBack = false;
          await playH264Stream(stream, {
            canvas,
            signal: ac.signal,
            onFrameSize: (w, h) => setMediaSize({ w, h }),
            onFirstFrame: () => {
              h264ReadyRef.current = true;
              setH264Ready(true);
              setFrameStale(false);
            },
            onFallback: () => {
              fellBack = true;
              if (!cancelled && !ac.signal.aborted) {
                h264ReadyRef.current = false;
                setUseH264(false);
                setH264Ready(false);
              }
            },
          });
          if (fellBack || cancelled || ac.signal.aborted) return;
        } catch {
          if (cancelled || ac.signal.aborted) return;
          setFrameStale(true);
          if (!h264ReadyRef.current) {
            setUseH264(false);
            return;
          }
          await new Promise<void>((r) => {
            timer = setTimeout(r, 400);
          });
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      ac.abort();
      if (timer) clearTimeout(timer);
    };
  }, [activeSerial, deviceOnline, effectiveApiOpts, frameTick, h264Active, hidden, mode]);

  // Sequential PNG frame polling fallback (used when WebCodecs H.264 is unavailable or in tests)
  useEffect(() => {
    if (hidden || !deviceOnline || !activeSerial || h264Active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ac = new AbortController();

    const pump = async () => {
      if (cancelled || ac.signal.aborted) return;
      if (typeof document !== "undefined" && document.hidden) {
        timer = setTimeout(() => void pump(), FRAME_ERROR_RETRY_MS);
        return;
      }
      try {
        const blob = await fetchDeviceFrameBlob(activeSerial, effectiveApiOpts, ac.signal);
        if (cancelled || ac.signal.aborted) return;
        const nextUrl = URL.createObjectURL(blob);
        const prevUrl = frameUrlRef.current;
        frameUrlRef.current = nextUrl;
        setFrameUrl(nextUrl);
        setFrameStale(false);
        if (prevUrl) URL.revokeObjectURL(prevUrl);
        timer = setTimeout(() => void pump(), FRAME_POLL_DELAY_MS);
      } catch {
        if (cancelled || ac.signal.aborted) return;
        setFrameStale(true);
        timer = setTimeout(() => void pump(), FRAME_ERROR_RETRY_MS);
      }
    };

    void pump();
    return () => {
      cancelled = true;
      ac.abort();
      if (timer) clearTimeout(timer);
    };
  }, [activeSerial, deviceOnline, effectiveApiOpts, frameTick, h264Active, hidden]);

  const performAction = useCallback(
    async (action: AdbDeviceAction) => {
      if (!activeSerial) return;
      try {
        const res = await sendDeviceAction(activeSerial, action, effectiveApiOpts);
        if (!res.ok) {
          notify(t("device.actionFailed", { error: res.error }), "err");
          return;
        }
        if (res.device) {
          setDevices((prev) => prev.map((d) => (d.serial === res.device?.serial ? res.device : d)));
          if (action.type === "rotate") {
            setMediaSize(null);
            setFrameTick((n) => n + 1);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        notify(t("device.actionFailed", { error: msg }), "err");
      }
    },
    [activeSerial, effectiveApiOpts, notify, t],
  );

  const normalizePoint = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = canvasRef.current ?? imgRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return { x, y };
  }, []);

  const handleScreenPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 || !deviceOnline) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      dragRef.current = { x: e.clientX, y: e.clientY, t: Date.now(), pointerId: e.pointerId };
    },
    [deviceOnline],
  );

  const handleScreenPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const start = dragRef.current;
      dragRef.current = null;
      if (!start || start.pointerId !== e.pointerId || !deviceOnline) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      const dist = Math.hypot(dx, dy);
      if (dist < SWIPE_THRESHOLD_PX) {
        const pt = normalizePoint(e.clientX, e.clientY);
        if (pt) void performAction({ type: "tap", x: pt.x, y: pt.y });
      } else {
        const p1 = normalizePoint(start.x, start.y);
        const p2 = normalizePoint(e.clientX, e.clientY);
        if (p1 && p2) {
          const durationMs = Math.max(120, Math.min(1200, Date.now() - start.t));
          void performAction({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, durationMs });
        }
      }
    },
    [deviceOnline, normalizePoint, performAction],
  );

  const handleScreenPointerCancel = useCallback(() => {
    dragRef.current = null;
  }, []);

  const handleSendText = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      if (!textDraft.trim()) return;
      const value = textDraft;
      setTextDraft("");
      void performAction({ type: "text", text: value });
    },
    [performAction, textDraft],
  );

  const handleScreenshot = useCallback(async () => {
    if (!activeDevice) return;
    try {
      const blob = await fetchDeviceFrameBlob(activeDevice.serial, effectiveApiOpts);
      const name = sanitizeFilenameSegment(formatDeviceLabel(activeDevice));
      const file = new File([blob], `device-${name}-${Date.now()}.png`, { type: "image/png" });

      // Copy PNG to clipboard (best-effort) so Ctrl+V works anywhere too.
      if (typeof navigator !== "undefined" && navigator.clipboard?.write && typeof ClipboardItem === "function") {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).catch(() => {});
      }

      // Attach the screenshot directly to the active visible chatbar (`.composer`).
      const composers = Array.from(document.querySelectorAll<HTMLElement>(".composer:not(.disabled)"));
      const targetComposer =
        composers.find((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }) ?? null;

      if (targetComposer && typeof DataTransfer === "function") {
        const dt = new DataTransfer();
        dt.items.add(file);
        targetComposer.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      }

      notify(t("device.screenshotSaved"), "ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      notify(t("device.actionFailed", { error: msg }), "err");
    }
  }, [activeDevice, effectiveApiOpts, notify, t]);

  const togglePopover = (target: OpenPopover) => {
    setPopover((prev) => (prev === target ? "none" : target));
  };

  const deviceLabel = activeDevice ? formatDeviceLabel(activeDevice) : t("tab.device");
  const isRail = mode === "rail";

  const renderContent = () => {
    if (loading && devices.length === 0) {
      return (
        <div className="dev-empty-wrap">
          <div className="dev-screen-skeleton" role="status">
            <Icon name="phone" cls="sm" />
            <span>{t("device.loading")}</span>
          </div>
        </div>
      );
    }

    if (error && devices.length === 0) {
      return (
        <div className="dev-empty-wrap">
          <EmptyState
            surface={isRail ? "rail" : "stage"}
            scene="error"
            tone="attention"
            title={t("device.errorTitle")}
            body={error}
            actions={
              <button type="button" className="btn sm" onClick={() => void loadDevices(true)}>
                <Icon name="reload" cls="xs" />
                {t("device.refresh")}
              </button>
            }
          />
        </div>
      );
    }

    if (!adbAvailable) {
      return (
        <div className="dev-empty-wrap">
          <EmptyState
            surface={isRail ? "rail" : "stage"}
            scene="files"
            title={t("device.noAdbTitle")}
            body={t("device.noAdbBody")}
            actions={
              <button type="button" className="btn sm" onClick={() => void loadDevices(true)}>
                <Icon name="reload" cls="xs" />
                {t("device.refresh")}
              </button>
            }
          />
        </div>
      );
    }

    if (!activeDevice) {
      return (
        <div className="dev-empty-wrap">
          <EmptyState
            surface={isRail ? "rail" : "stage"}
            scene="files"
            title={t("device.emptyTitle")}
            body={t("device.emptyBody")}
            actions={
              <button type="button" className="btn sm" onClick={() => void loadDevices(true)}>
                <Icon name="reload" cls="xs" />
                {t("device.refresh")}
              </button>
            }
          />
        </div>
      );
    }

    if (!deviceOnline) {
      return (
        <div className="dev-empty-wrap">
          <EmptyState
            surface={isRail ? "rail" : "stage"}
            scene="error"
            tone="attention"
            title={t("device.offlineTitle", { state: activeDevice.state })}
            body={t("device.offlineBody")}
            actions={
              <button type="button" className="btn sm" onClick={() => void loadDevices(true)}>
                <Icon name="reload" cls="xs" />
                {t("device.refresh")}
              </button>
            }
          />
        </div>
      );
    }

    const bezelPad = mode === "rail" ? 8 : 12;
    const aspectW = mediaSize?.w ?? activeDevice.width ?? 1080;
    const aspectH = mediaSize?.h ?? activeDevice.height ?? 2400;
    const aspect = aspectW > 0 && aspectH > 0 ? aspectW / aspectH : 9 / 19.5;
    let frameStyle: { width: string; height: string } | undefined;
    if (wrapSize.w > bezelPad && wrapSize.h > bezelPad) {
      const availW = wrapSize.w - bezelPad;
      const availH = wrapSize.h - bezelPad;
      let innerW = availW;
      let innerH = innerW / aspect;
      if (innerH > availH) {
        innerH = availH;
        innerW = innerH * aspect;
      }
      frameStyle = {
        width: `${Math.max(120, Math.floor(innerW + bezelPad))}px`,
        height: `${Math.max(160, Math.floor(innerH + bezelPad))}px`,
      };
    }

    const showLiveMedia = h264Active ? h264Ready || Boolean(frameUrl) : Boolean(frameUrl);

    return (
      <div className="dev-body">
        <div ref={wrapRef} className="dev-screen-wrap">
          <div className="dev-screen-frame" style={frameStyle}>
            {(!h264Active || !h264Ready) && frameUrl ? (
              <img
                ref={imgRef}
                className="dev-screen-img"
                src={frameUrl}
                alt={t("device.screenAlt", { model: deviceLabel })}
                draggable={false}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth;
                  const nh = e.currentTarget.naturalHeight;
                  if (nw > 0 && nh > 0) setMediaSize({ w: nw, h: nh });
                }}
                onPointerDown={handleScreenPointerDown}
                onPointerUp={handleScreenPointerUp}
                onPointerCancel={handleScreenPointerCancel}
              />
            ) : null}
            {h264Active ? (
              <canvas
                ref={canvasRef}
                className="dev-screen-img"
                role="img"
                aria-label={t("device.screenAlt", { model: deviceLabel })}
                style={h264Ready ? undefined : { opacity: 0, position: "absolute", inset: 0, pointerEvents: "none" }}
                onPointerDown={handleScreenPointerDown}
                onPointerUp={handleScreenPointerUp}
                onPointerCancel={handleScreenPointerCancel}
              />
            ) : null}
            {!showLiveMedia ? (
              <div className="dev-screen-skeleton" role="status">
                <Icon name="phone" cls="sm" />
                <span>{t("device.loading")}</span>
              </div>
            ) : null}
            {frameStale && showLiveMedia ? (
              <div className="dev-status-pill" role="status">
                <span className="dev-status-dot" aria-hidden="true" />
                <span>{t("device.reconnecting")}</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="dev-rail-wrap">
          <nav className="dev-ctrl-rail" aria-label={t("tab.device")}>
            <button
              type="button"
              className="dev-ctrl-btn"
              data-tip={t("device.home")}
              aria-label={t("device.home")}
              onClick={() => void performAction({ type: "key", keycode: ANDROID_KEYCODE.HOME })}
            >
              <Icon name="home" cls="sm" />
            </button>
            <button
              type="button"
              className="dev-ctrl-btn"
              data-tip={t("device.backBtn")}
              aria-label={t("device.backBtn")}
              onClick={() => void performAction({ type: "key", keycode: ANDROID_KEYCODE.BACK })}
            >
              <Icon name="back" cls="sm" />
            </button>
            <button
              type="button"
              className="dev-ctrl-btn"
              data-tip={t("device.recents")}
              aria-label={t("device.recents")}
              onClick={() => void performAction({ type: "key", keycode: ANDROID_KEYCODE.RECENTS })}
            >
              <Icon name="square" cls="sm" />
            </button>
            <div className="dev-ctrl-sep" aria-hidden="true" />
            <button
              type="button"
              className="dev-ctrl-btn"
              data-tip={t("device.rotate")}
              aria-label={t("device.rotate")}
              onClick={() => void performAction({ type: "rotate" })}
            >
              <Icon name="rotate" cls="sm" />
            </button>
            <button
              type="button"
              className={`dev-ctrl-btn${popover === "brightness" ? " is-active" : ""}`}
              data-tip={t("device.brightness")}
              aria-label={t("device.brightness")}
              aria-expanded={popover === "brightness"}
              onClick={() => togglePopover("brightness")}
            >
              <Icon name="sun" cls="sm" />
            </button>
            <button
              type="button"
              className={`dev-ctrl-btn${popover === "text" ? " is-active" : ""}`}
              data-tip={t("device.text")}
              aria-label={t("device.text")}
              aria-expanded={popover === "text"}
              onClick={() => togglePopover("text")}
            >
              <Icon name="keyboard" cls="sm" />
            </button>
            <button
              type="button"
              className="dev-ctrl-btn"
              data-tip={t("device.screenshot")}
              aria-label={t("device.screenshot")}
              onClick={() => void handleScreenshot()}
            >
              <Icon name="camera" cls="sm" />
            </button>
            <button
              type="button"
              className={`dev-ctrl-btn${popover === "more" ? " is-active" : ""}`}
              data-tip={t("device.more")}
              aria-label={t("device.more")}
              aria-expanded={popover === "more"}
              onClick={() => togglePopover("more")}
            >
              <Icon name="more" cls="sm" />
            </button>
          </nav>

          {popover === "brightness" ? (
            <div className="dev-popover" role="dialog" aria-label={t("device.brightness")}>
              <div className="dev-pop-title">
                <span>{t("device.brightness")}</span>
                <span className="mono">{Math.round((brightness / 255) * 100)}%</span>
              </div>
              <input
                type="range"
                className="dev-slider"
                min={0}
                max={255}
                value={brightness}
                aria-label={t("device.brightness")}
                onChange={(e) => setBrightness(Number(e.currentTarget.value))}
                onPointerUp={() => void performAction({ type: "brightness", value: brightness })}
                onKeyUp={() => void performAction({ type: "brightness", value: brightness })}
              />
            </div>
          ) : null}

          {popover === "text" ? (
            <div className="dev-popover" role="dialog" aria-label={t("device.text")}>
              <form className="dev-text-form" onSubmit={handleSendText}>
                <input
                  type="text"
                  className="dev-text-input"
                  value={textDraft}
                  placeholder={t("device.textPlaceholder")}
                  aria-label={t("device.text")}
                  autoFocus
                  onChange={(e) => setTextDraft(e.currentTarget.value)}
                />
                <div className="dev-text-acts">
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => void performAction({ type: "key", keycode: ANDROID_KEYCODE.BACKSPACE })}
                  >
                    {t("device.backspace")}
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => void performAction({ type: "key", keycode: ANDROID_KEYCODE.ENTER })}
                  >
                    {t("device.enter")}
                  </button>
                  <button type="submit" className="btn xs primary is-send" disabled={!textDraft.trim()}>
                    {t("device.send")}
                  </button>
                </div>
              </form>
            </div>
          ) : null}

          {popover === "more" ? (
            <div className="dev-popover is-more" role="menu" aria-label={t("device.more")}>
              <button
                type="button"
                role="menuitem"
                className="dev-pop-item"
                onClick={() => {
                  setPopover("none");
                  void performAction({ type: "key", keycode: ANDROID_KEYCODE.WAKE });
                }}
              >
                <Icon name="unlock" cls="xs" />
                <span>{t("device.wake")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="dev-pop-item"
                onClick={() => {
                  setPopover("none");
                  void performAction({ type: "key", keycode: ANDROID_KEYCODE.POWER });
                }}
              >
                <Icon name="lock" cls="xs" />
                <span>{t("device.power")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="dev-pop-item"
                onClick={() => {
                  setPopover("none");
                  void performAction({ type: "key", keycode: ANDROID_KEYCODE.VOL_UP });
                }}
              >
                <Icon name="volume" cls="xs" />
                <span>{t("device.volUp")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="dev-pop-item"
                onClick={() => {
                  setPopover("none");
                  void performAction({ type: "key", keycode: ANDROID_KEYCODE.VOL_DOWN });
                }}
              >
                <Icon name="mute" cls="xs" />
                <span>{t("device.volDown")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="dev-pop-item"
                onClick={() => {
                  setPopover("none");
                  setFrameTick((n) => n + 1);
                }}
              >
                <Icon name="reload" cls="xs" />
                <span>{t("device.refreshFrame")}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div ref={rootRef} className={`dev-view${isRail ? " is-rail" : " is-stage"}`}>
      <header className="dev-head">
        {isRail && onClose ? (
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("device.back")}
            aria-label={t("device.back")}
            onClick={onClose}
          >
            <Icon name="left" cls="sm" />
          </button>
        ) : null}

        <div className="dev-picker-wrap">
          <button
            type="button"
            className="dev-picker-btn"
            aria-label={t("device.selectDevice")}
            aria-haspopup="listbox"
            aria-expanded={popover === "picker"}
            disabled={devices.length === 0}
            onClick={() => togglePopover("picker")}
          >
            <span className="dev-picker-ic" aria-hidden="true">
              <Icon name="phone" cls="xs" />
            </span>
            <span className="dev-picker-label">{deviceLabel}</span>
            {activeDevice ? (
              <span
                className={`dev-picker-dot${deviceOnline ? " is-online" : " is-warn"}`}
                aria-hidden="true"
              />
            ) : null}
            {devices.length > 1 ? <Icon name="chev" cls="xs dev-picker-chev" /> : null}
          </button>

          {popover === "picker" && devices.length > 0 ? (
            <div className="dev-popover is-picker" role="listbox" aria-label={t("device.selectDevice")}>
              {devices.map((dev) => {
                const selected = dev.serial === activeDevice?.serial;
                const online = dev.state === "device";
                return (
                  <button
                    key={dev.serial}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`dev-pop-item${selected ? " is-selected" : ""}`}
                    onClick={() => {
                      setSelectedSerial(dev.serial);
                      setFrameUrl((prev) => {
                        if (prev) URL.revokeObjectURL(prev);
                        frameUrlRef.current = null;
                        return null;
                      });
                      setPopover("none");
                    }}
                  >
                    <span
                      className={`dev-picker-dot${online ? " is-online" : " is-warn"}`}
                      aria-hidden="true"
                    />
                    <span className="dev-pop-item-copy">
                      <span className="dev-pop-item-title">{formatDeviceLabel(dev)}</span>
                      <span className="dev-pop-item-sub">{dev.serial}</span>
                    </span>
                    {selected ? <Icon name="check" cls="xs" /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="dev-head-acts">
          <button
            type="button"
            className={`ibtn sm dev-refresh-btn${refreshing ? " is-spinning" : ""}`}
            data-tip={t("device.refresh")}
            aria-label={t("device.refresh")}
            disabled={refreshing}
            onClick={() => void loadDevices(true)}
          >
            <Icon name="reload" cls="xs" />
          </button>
          {isRail && onPopOut ? (
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("device.popOut")}
              aria-label={t("device.popOut")}
              onClick={() => onPopOut(activeDevice?.serial ?? "auto")}
            >
              <Icon name="externalLink" cls="xs" />
            </button>
          ) : null}
        </div>
      </header>

      {renderContent()}
    </div>
  );
}
