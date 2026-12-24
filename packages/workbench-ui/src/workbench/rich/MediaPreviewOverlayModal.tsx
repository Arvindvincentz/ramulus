// Lazy-loaded global Tier-4 frosted glass modal for video, audio, and PDF previews.
// Shared across GenUI media cards, Thread attachments, and any Workbench surface via `useMediaPreview()`.
import "../preview/preview.css";
import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { SaveClientFileMode, WorkbenchPlatform } from "../../platform.ts";
import { ShellContext } from "../../shell/context.ts";
import { popSystemChromeOverride, pushSystemChromeOverride } from "../../theme-transition.ts";
import { type MenuItem, useOptionalOverlays } from "../../ui/overlays.tsx";
import { PreviewStatus } from "../preview/Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "../preview/header-slot.tsx";
import { MediaPreview, PdfPreview } from "../preview/lazy-previews.ts";
import { useVideoTransfer } from "../preview/VideoDownload.tsx";
import { fullscreenElement } from "../preview/video-fullscreen.ts";
import { FileActions } from "./FileActions.tsx";
import { readRamulusVisualSnapshot } from "./genui-kit.ts";
import { formatImageBytes } from "./image-format.ts";
import type { LoadedMediaPreviewSource, MediaPreviewRequest } from "./MediaPreviewOverlay.tsx";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaFile,
  resolveDownloadFilename,
  saveMediaFile,
} from "./media-actions.ts";
import { usePreviewBackdrop } from "./use-preview-backdrop.ts";
import { bindVideoPull, videoOriginTransform } from "./video-preview-motion.ts";

const CLOSE_ANIMATION_MS = 140;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function MediaPreviewOverlayModal({
  request,
  hasTrafficLights = false,
  platform,
  onClose,
}: {
  request: MediaPreviewRequest;
  hasTrafficLights?: boolean | undefined;
  platform?: Partial<WorkbenchPlatform> | undefined;
  onClose: () => void;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const ctxOverlays = useOptionalOverlays();
  const overlays = shell?.overlays ?? ctxOverlays;
  const effectivePlatform = (shell?.platform ?? platform) as WorkbenchPlatform | undefined;
  const headerHost = usePreviewHeaderHost();
  const moreRef = useRef<HTMLButtonElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [closing, setClosing] = useState(false);
  const expandedVideo = request.kind === "video";
  const bodyRef = useRef<HTMLDivElement>(null);

  const immediateSource = useMemo<LoadedMediaPreviewSource | null>(() => {
    if (request.streamUrl) {
      return {
        kind: "stream",
        url: request.streamUrl,
        ...(typeof request.size === "number" ? { size: request.size } : {}),
        ...(request.mime ? { mime: request.mime } : {}),
      };
    }
    if (request.blob) {
      return {
        kind: "blob",
        blob: request.blob,
        ...(request.mime ? { mime: request.mime } : {}),
      };
    }
    return null;
  }, [request.blob, request.mime, request.size, request.streamUrl]);

  const [loaded, setLoaded] = useState<LoadedMediaPreviewSource | null>(() => immediateSource);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const requestClose = useCallback(() => {
    if (closing || closeTimerRef.current !== null) return;
    const video = modalRef.current?.querySelector("video");
    if (request.onPlaybackReturn && video && video.readyState >= 1 && !video.error) {
      const { currentTime, playbackRate, loop, muted, volume } = video;
      if (!video.paused) video.pause();
      request.onPlaybackReturn({ currentTime, playbackRate, loop, muted, volume });
    }
    if (prefersReducedMotion()) {
      onClose();
      return;
    }
    let duration = CLOSE_ANIMATION_MS;
    const body = bodyRef.current;
    if (expandedVideo && body) {
      const target = videoOriginTransform(body, request.videoOrigin?.() ?? null);
      if (target) body.style.setProperty("--video-origin", target);
      duration = Number.parseFloat(getComputedStyle(body).getPropertyValue("--motion-sheet-exit")) || duration;
    }
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, duration);
  }, [closing, expandedVideo, onClose, request]);
  const backdrop = usePreviewBackdrop(requestClose);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!expandedVideo || !body) return;
    const rect = request.videoOrigin?.();
    if (rect && rect.width && rect.height) body.style.setProperty("--video-ratio", String(rect.width / rect.height));
    if (prefersReducedMotion()) return;
    const origin = videoOriginTransform(body, rect ?? null);
    if (origin) body.style.setProperty("--video-origin", origin);
    body.setAttribute("data-opening", "");
    // Resolve the source pose before transitioning to the centered picture.
    body.getBoundingClientRect();
    body.removeAttribute("data-opening");
    body.style.removeProperty("--video-origin");
  }, [expandedVideo, request.videoOrigin]);

  useEffect(() => {
    const veil = modalRef.current?.parentElement;
    if (expandedVideo && !closing && veil) return bindVideoPull(veil, requestClose);
  }, [expandedVideo, closing, requestClose]);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
    },
    [],
  );

  // Mobile system status bar alignment while modal is open.
  useEffect(() => {
    const id = `media-preview-${request.id}`;
    const snap = readRamulusVisualSnapshot();
    pushSystemChromeOverride({
      id,
      appearance: snap.appearance,
      statusBarColor: snap.tokens["--surface"] || (snap.appearance === "dark" ? "#242a26" : "#fcfcf9"),
    });
    return () => popSystemChromeOverride(id);
  }, [request.id]);

  // A new wrapper object or translated title doesn't change the media.
  // Retry still reads the latest loader for this request.
  const loadSource = useEffectEvent((signal: AbortSignal) => request.load?.(signal));
  const reportLoadError = useEffectEvent((err?: unknown) => {
    setError(err ? formatUserError(err, t) : t("preview.mediaError"));
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry and source identity govern the lifetime of a read
  useEffect(() => {
    if (immediateSource) {
      setLoaded(immediateSource);
      setError(null);
      return;
    }
    const ac = new AbortController();
    setLoaded(null);
    setError(null);
    const run = async () => {
      try {
        const source = await loadSource(ac.signal);
        if (ac.signal.aborted) return;
        if (source) setLoaded(source);
        else reportLoadError();
      } catch (err) {
        if (!ac.signal.aborted) reportLoadError(err);
      }
    };
    void run();
    return () => ac.abort();
  }, [attempt, immediateSource, request.id, request.kind]);

  // Pull keyboard focus out of any sandboxed iframe (e.g. GenUI) into the modal so Escape & playback shortcuts work immediately.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modalRef.current?.focus({ preventScroll: true });
    return () => {
      if (prev && prev.isConnected && prev.tagName !== "IFRAME") {
        try {
          prev.focus({ preventScroll: true });
        } catch {}
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented || overlays?.hasOverlay() || fullscreenElement(document)?.matches(".preview-video-shell"))
        return;
      e.preventDefault();
      requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [overlays, requestClose]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const transfer = useVideoTransfer(request.kind === "video" ? request.id : null);
  const original = useMemo(
    () => ({
      filename: resolveDownloadFilename({
        fileName: request.fileName ?? request.title,
        sourcePath: request.sourcePath,
        mime: loaded?.mime ?? request.mime,
        fallbackBase: request.kind,
      }),
      mimeType: loaded?.mime ?? request.mime,
      localPath: request.localPath,
      blob: loaded?.kind === "blob" ? loaded.blob : null,
      loadStreamUrl: request.loadOriginalUrl ?? (loaded?.kind === "stream" ? async () => loaded.url : undefined),
      loadBlob: request.loadOriginalBlob,
      openDownload: request.openDownload,
      transfer,
      platform: effectivePlatform,
      overlays: overlays ?? undefined,
      t,
    }),
    [request, loaded, effectivePlatform, overlays, t, transfer],
  );
  const hasOriginal = Boolean(
    original.localPath || original.blob || original.loadStreamUrl || original.loadBlob || original.openDownload,
  );
  const handleDownload = useCallback(
    (mode: SaveClientFileMode = "downloads") => {
      if (!hasOriginal) return request.onDownload?.();
      void saveMediaFile({
        ...original,
        mode,
        url: loaded?.kind === "stream" && !request.loadOriginalUrl ? loaded.url : null,
      });
    },
    [hasOriginal, request, original, loaded],
  );

  const kind = request.kind;
  const iconName = kind === "video" ? "film" : kind === "audio" ? "volume" : "file";
  const resolvedSize =
    loaded?.kind === "blob"
      ? loaded.blob.size
      : loaded?.kind === "stream"
        ? (loaded.size ?? request.size ?? null)
        : loaded?.kind === "range" || loaded?.kind === "playback"
          ? loaded.size
          : (request.size ?? null);
  const subtitleParts: string[] = [];
  if (request.subtitle?.trim()) subtitleParts.push(request.subtitle.trim());
  if (typeof resolvedSize === "number" && resolvedSize > 0) subtitleParts.push(formatImageBytes(resolvedSize));
  const subtitleText = subtitleParts.join(" · ");

  const canDownload = Boolean(request.onDownload || hasOriginal);
  const revealPath = request.revealPath ?? request.localPath;
  const canReveal = Boolean(revealPath && effectivePlatform?.revealPath);
  const showMore =
    canReveal ||
    headerHost.hasMenuItems ||
    (canDownload && (!hasOriginal || canCopyFileNatively(effectivePlatform) || canSaveAsNatively(effectivePlatform)));

  const openMoreMenu = () => {
    if (!moreRef.current || !overlays) return;
    const viewerItems = headerHost.getMenuItems();
    const items: MenuItem[] = [
      ...viewerItems,
      ...(viewerItems.length > 0 && (canDownload || canReveal) ? [{ sep: true as const }] : []),
    ];
    if (revealPath && effectivePlatform?.revealPath)
      items.push({
        label: t("ws.reveal"),
        icon: "revealFolder",
        run: () => effectivePlatform.revealPath?.(revealPath),
      });
    if (hasOriginal && canCopyFileNatively(effectivePlatform))
      items.push({ label: t("media.copyFile"), icon: "copy", run: () => void copyMediaFile(original) });
    if (canDownload)
      items.push({ label: t("preview.download"), icon: "download", run: () => handleDownload("downloads") });
    if (hasOriginal && canSaveAsNatively(effectivePlatform))
      items.push({ label: t("media.saveAs"), icon: "download", run: () => handleDownload("save-as") });
    if (items.length > 0) overlays.menu(moreRef.current, items, { align: "end" });
  };

  return (
    <PreviewHeaderProvider value={headerHost.contextValue}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses media preview modal */}
      <div
        className={`att-preview-backdrop${closing ? " is-closing" : ""}`}
        data-media-preview-modal="true"
        data-expanded-video={expandedVideo || undefined}
        data-traffic-lights={hasTrafficLights ? "true" : undefined}
        role="presentation"
        onPointerDownCapture={(e) => backdrop.press(e.button === 0 && e.target === e.currentTarget)}
        onPointerUpCapture={(e) => {
          if (e.target !== e.currentTarget) backdrop.press(false);
        }}
        onPointerCancelCapture={() => backdrop.press(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) backdrop.dismiss();
        }}
      >
        <div
          ref={modalRef}
          className={`att-preview-modal is-${kind}${closing ? " is-closing" : ""}`}
          role="dialog"
          aria-modal="true"
          aria-label={request.title}
          tabIndex={-1}
        >
          <div className="att-preview-head">
            {!expandedVideo && (
              <span className="att-preview-ic" aria-hidden="true">
                <Icon name={iconName} cls="sm" />
              </span>
            )}
            <div className="att-preview-title-group">
              <span
                className="att-preview-title ell"
                title={subtitleText ? `${request.title} · ${subtitleText}` : request.title}
              >
                {request.title}
              </span>
              {subtitleText ? <span className="att-preview-sub ell">{subtitleText}</span> : null}
            </div>
            <span className="preview-tools-spacer" />
            <div className="fv-slot" ref={headerHost.slotRef} />
            <FileActions source={original} revealPath={revealPath} canDownload={hasOriginal} />
            {request.onOpenFile ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  requestClose();
                  request.onOpenFile?.();
                }}
              >
                <Icon name="externalLink" cls="xs" />
                <span>{t("genui.kit.open")}</span>
              </button>
            ) : null}
            {showMore ? (
              <button
                ref={moreRef}
                type="button"
                className="ibtn sm"
                aria-label={t("common.more")}
                data-tip={t("common.more")}
                onClick={openMoreMenu}
              >
                <Icon name="more" cls="sm" />
              </button>
            ) : null}
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={requestClose}
            >
              <Icon name="x" cls="sm" />
            </button>
          </div>

          <div
            ref={bodyRef}
            className="att-preview-body"
            onLoadedMetadataCapture={(event) => {
              const video = event.target;
              if (expandedVideo && video instanceof HTMLVideoElement && video.videoWidth && video.videoHeight) {
                event.currentTarget.style.setProperty("--video-ratio", String(video.videoWidth / video.videoHeight));
              }
            }}
          >
            {error ? (
              <PreviewStatus error={error} retry={retry} />
            ) : !loaded ? (
              <PreviewStatus skeletonKind={kind} />
            ) : (
              <Suspense key={immediateSource ? attempt : undefined} fallback={<PreviewStatus skeletonKind={kind} />}>
                {kind === "pdf" ? (
                  loaded.kind === "stream" ? (
                    <PdfPreview
                      streamUrl={loaded.url}
                      streamSize={loaded.size ?? request.size ?? undefined}
                      readRange={request.readPdfRange}
                      name={request.title}
                      retry={retry}
                      onDownload={handleDownload}
                      keyboardActive
                    />
                  ) : loaded.kind === "range" ? (
                    <PdfPreview
                      streamSize={loaded.size}
                      readRange={request.readPdfRange}
                      name={request.title}
                      retry={retry}
                      onDownload={handleDownload}
                      keyboardActive
                    />
                  ) : loaded.kind === "blob" ? (
                    <PdfPreview
                      file={loaded.blob}
                      name={request.title}
                      retry={retry}
                      onDownload={handleDownload}
                      keyboardActive
                    />
                  ) : null
                ) : loaded.kind !== "range" ? (
                  <MediaPreview
                    blob={loaded.kind === "blob" ? loaded.blob : undefined}
                    streamUrl={loaded.kind === "stream" ? loaded.url : undefined}
                    streamSize={loaded.kind === "blob" ? loaded.blob.size : (loaded.size ?? request.size ?? undefined)}
                    playback={loaded.kind === "playback" ? loaded.playback : undefined}
                    transfer={transfer}
                    onDownload={canDownload ? handleDownload : undefined}
                    initialMuted={request.initialMuted}
                    initialVolume={request.initialVolume}
                    mime={loaded.mime ?? request.mime ?? undefined}
                    kind={kind}
                    name={request.title}
                    retry={retry}
                    compact
                    keyboardActive
                    initialTime={request.initialTime}
                    initialRate={request.initialRate}
                    autoPlay={request.autoPlay}
                    defaultLoop={request.loop}
                    posterUrl={request.posterUrl}
                    hasAudioHint={request.hasAudioHint}
                  />
                ) : null}
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </PreviewHeaderProvider>
  );
}
