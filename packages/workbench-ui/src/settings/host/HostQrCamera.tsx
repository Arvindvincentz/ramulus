import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { WorkbenchDeviceAdapter } from "../../platform.ts";
import { canUseBrowserCameraQrScanner, decodeQrFromVideoFrame } from "../../ui/qr-decode.ts";

type CameraError = "denied" | "nativeDenied" | "failed";
type CameraState = "native" | "opening" | MediaStream | CameraError | null;

// Request permission directly in the tap handler. The prompt can outlive the
// step, be cancelled in the UI or resolve after another scan has started.
export function useHostQrCamera({
  enabled,
  onScan,
  nativeScan,
  onUnavailable,
}: {
  enabled: boolean;
  onScan: (value: string) => void;
  nativeScan?: WorkbenchDeviceAdapter["scanQrCode"];
  onUnavailable?: () => void;
}) {
  const [state, setState] = useState<CameraState>(null);
  const request = useRef<AbortController | null>(null);
  const available = useRef(false);

  const stop = useCallback((error: CameraError | null = null) => {
    request.current?.abort();
    request.current = null;
    setState(error);
  }, []);

  useLayoutEffect(() => {
    if (!enabled) {
      stop();
      return;
    }
    available.current = true;
    const close = () => stop();
    window.addEventListener("pagehide", close);
    return () => {
      available.current = false;
      window.removeEventListener("pagehide", close);
      request.current?.abort();
      request.current = null;
    };
  }, [enabled, stop]);

  const start = useCallback(async () => {
    if (!available.current || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    if (nativeScan) {
      setState("native");
      let value: string | null = null;
      try {
        value = await nativeScan();
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException || error instanceof Error) {
          if (error.name === "AbortError") return stop();
          if (error.name === "NotAllowedError") return stop("nativeDenied");
        }
        // A missing native implementation can still use the browser scanner.
      }
      if (controller.signal.aborted) return;
      if (value?.trim()) {
        stop();
        onScan(value);
        return;
      }
    }
    if (!canUseBrowserCameraQrScanner()) {
      stop(onUnavailable ? null : "failed");
      onUnavailable?.();
      return;
    }
    setState("opening");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      const release = () => {
        for (const track of stream.getTracks()) track.stop();
      };
      if (controller.signal.aborted) return release();
      controller.signal.addEventListener("abort", release, { once: true });
      setState(stream);
    } catch (err) {
      if (controller.signal.aborted) return;
      stop(err instanceof DOMException && err.name === "NotAllowedError" ? "denied" : "failed");
    }
  }, [nativeScan, onScan, onUnavailable, stop]);

  return { state: state === "native" ? null : state, scanning: state === "native", start, stop, onScan };
}

type HostQrCamera = ReturnType<typeof useHostQrCamera>;

export function HostQrCameraViewfinder({ camera: { state, start, stop, onScan } }: { camera: HostQrCamera }) {
  const t = useT();
  const boxRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [preview, setPreview] = useState<"starting" | "playing" | "blocked">("starting");
  const resume = useRef<(() => void) | null>(null);
  const scanned = useEffectEvent(onScan);
  const stream = typeof state === "object" ? state : null;

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const footer = box.closest(".host-pair-flow")?.querySelector<HTMLElement>(":scope > .wiz-f");
    const reveal = () => {
      // scrollIntoView cannot see the wizard's sticky actions over the video.
      const inset = footer && getComputedStyle(footer).position === "sticky" ? footer.offsetHeight : 0;
      box.style.scrollMarginBlockEnd = `${inset + 8}px`;
      box.scrollIntoView({ block: "nearest" });
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(box);
    if (footer) observer.observe(footer);
    return () => observer.disconnect();
  }, []);

  // Bind only after React has committed the video element. A single animation
  // frame after getUserMedia can run before that commit, or while iOS is hidden.
  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!video || !stream) return;
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState === "ended") return stop("failed");

    const listeners = new AbortController();
    const { signal } = listeners;
    const options = { signal };
    let timeout: number | undefined;
    let nextFrame: number | undefined;
    let decoding = false;
    let attempt = 0;
    const visible = () => !signal.aborted && !document.hidden;
    const hasFrame = () =>
      visible() &&
      track.readyState === "live" &&
      !track.muted &&
      !video.paused &&
      video.readyState >= 2 &&
      video.videoWidth > 0 &&
      video.videoHeight > 0;
    const fail = () => stop("failed");
    const decode = async () => {
      nextFrame = undefined;
      if (!hasFrame()) return;
      decoding = true;
      const value = await decodeQrFromVideoFrame(video);
      decoding = false;
      if (!hasFrame()) return;
      if (value) {
        stop();
        scanned(value);
      } else {
        nextFrame = window.setTimeout(decode, 280);
      }
    };
    const checkFrame = () => {
      if (!hasFrame()) return;
      window.clearTimeout(timeout);
      setPreview("playing");
      if (!decoding && nextFrame === undefined) nextFrame = window.setTimeout(decode, 0);
    };
    const waitForFrame = () => {
      window.clearTimeout(timeout);
      setPreview("starting");
      if (visible()) timeout = window.setTimeout(fail, 8000);
    };
    const blocked = () => {
      if (!visible()) return;
      if (hasFrame()) return checkFrame();
      window.clearTimeout(timeout);
      setPreview("blocked");
    };
    const play = () => {
      const current = ++attempt;
      waitForFrame();
      if (!visible()) return;
      void video.play().then(checkFrame, () => {
        if (attempt === current) blocked();
      });
    };

    resume.current = play;
    video.addEventListener("playing", checkFrame, options);
    video.addEventListener("loadeddata", checkFrame, options);
    video.addEventListener("waiting", waitForFrame, options);
    video.addEventListener("pause", blocked, options);
    video.addEventListener("error", fail, options);
    track.addEventListener("ended", fail, options);
    track.addEventListener("mute", waitForFrame, options);
    track.addEventListener("unmute", play, options);
    document.addEventListener("visibilitychange", play, options);
    window.addEventListener(
      "focus",
      () => {
        if (visible() && video.paused) play();
      },
      options,
    );
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    play();
    return () => {
      listeners.abort();
      resume.current = null;
      window.clearTimeout(timeout);
      window.clearTimeout(nextFrame);
      video.srcObject = null;
    };
  }, [stream, stop]);

  const error = state === "denied" || state === "nativeDenied" || state === "failed";
  return (
    <section ref={boxRef} className="host-cam-box" aria-label={t("host.pair.cameraScanTitle")}>
      <div className="host-cam-head">
        <span className="host-cam-title">
          <Icon name="camera" cls="xs" />
          <b>{t("host.pair.cameraScanTitle")}</b>
        </span>
        <button type="button" className="btn sm ghost" onClick={() => stop()}>
          <Icon name="x" cls="xs" />
          <span>{t("common.cancel")}</span>
        </button>
      </div>
      {error ? (
        <div className="host-cam-foot">
          <span role="alert" className="help">
            {t(
              state === "nativeDenied"
                ? "media.cameraDenied"
                : state === "denied"
                  ? "host.pair.cameraDenied"
                  : "host.pair.cameraFailed",
            )}
          </span>
          <button type="button" className="btn sm" onClick={() => void start()}>
            {t("common.retry")}
          </button>
        </div>
      ) : (
        <div className="host-cam-stage">
          <video ref={videoRef} className="host-cam-video" playsInline muted autoPlay />
          {stream && preview === "playing" ? (
            <div className="host-cam-overlay" aria-hidden="true">
              <div className="host-cam-reticle">
                <span className="host-cam-corner is-tl" />
                <span className="host-cam-corner is-tr" />
                <span className="host-cam-corner is-br" />
                <span className="host-cam-corner is-bl" />
                <span className="host-cam-beam" />
              </div>
            </div>
          ) : (
            <div className="host-cam-status">
              {stream && preview === "blocked" ? (
                <button type="button" className="btn primary" onClick={() => resume.current?.()}>
                  {t("host.pair.cameraResume")}
                </button>
              ) : (
                <span role="status">
                  <span className="spin" aria-hidden="true" />
                  {t("host.pair.cameraStarting")}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {!error && <span className="help">{t("host.pair.cameraScanHint")}</span>}
    </section>
  );
}
