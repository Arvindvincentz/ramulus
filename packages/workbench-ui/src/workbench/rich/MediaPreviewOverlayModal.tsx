// Lazy-loaded global Tier-4 frosted glass modal for video, audio, and PDF previews.
// Shared across GenUI media cards, Thread attachments, and any Workbench surface via `useMediaPreview()`.
import "../preview/preview.css";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { WorkbenchPlatform } from "../../platform.ts";
import { saveClientFile } from "../../platform-io.ts";
import { ShellContext } from "../../shell/context.ts";
import { popSystemChromeOverride, pushSystemChromeOverride } from "../../theme-transition.ts";
import { recoverableLazy } from "../../ui/lazy-chunk.tsx";
import { type MenuItem, useOptionalOverlays } from "../../ui/overlays.tsx";
import { PreviewStatus } from "../preview/Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "../preview/header-slot.tsx";
import { readRamulusVisualSnapshot } from "./genui-kit.ts";
import { formatImageBytes } from "./image-format.ts";
import type { LoadedMediaPreviewSource, MediaPreviewRequest } from "./MediaPreviewOverlay.tsx";

const MediaPreview = recoverableLazy(() => import("../preview/MediaPreview.tsx"));
const PdfPreview = recoverableLazy(() => import("../preview/PdfPreview.tsx"));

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
    if (closing) return;
    if (prefersReducedMotion()) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, CLOSE_ANIMATION_MS);
  }, [closing, onClose]);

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

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt triggers manual reload retries
  useEffect(() => {
    if (immediateSource) {
      setLoaded(immediateSource);
      setError(null);
      return;
    }
    if (!request.load) {
      setLoaded(null);
      setError(t("preview.mediaError"));
      return;
    }
    const ac = new AbortController();
    let active = true;
    setLoaded(null);
    setError(null);

    void request
      .load(ac.signal)
      .then((res) => {
        if (!active || ac.signal.aborted) return;
        setLoaded(res);
      })
      .catch((err: unknown) => {
        if (!active || ac.signal.aborted) return;
        setError(formatUserError(err, t));
      });

    return () => {
      active = false;
      ac.abort();
    };
  }, [attempt, immediateSource, request, t]);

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
      if (e.defaultPrevented || overlays?.hasOverlay() || document.fullscreenElement) return;
      e.preventDefault();
      requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [overlays, requestClose]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const handleDownload = useCallback(() => {
    if (request.onDownload) {
      request.onDownload();
      return;
    }
    if (!loaded) return;
    const filename =
      request.title || (request.kind === "audio" ? "audio" : request.kind === "pdf" ? "document.pdf" : "video.mp4");
    if (loaded.kind === "blob") {
      const mimeType = loaded.mime ?? request.mime ?? loaded.blob.type;
      void saveClientFile({ filename, blob: loaded.blob, ...(mimeType ? { mimeType } : {}) }, effectivePlatform);
      return;
    }
    if (loaded.kind === "stream") {
      const mimeType = loaded.mime ?? request.mime;
      void saveClientFile({ filename, url: loaded.url, ...(mimeType ? { mimeType } : {}) }, effectivePlatform);
    }
  }, [effectivePlatform, loaded, request]);

  const kind = request.kind;
  const iconName = kind === "video" ? "film" : kind === "audio" ? "volume" : "file";
  const resolvedSize =
    loaded?.kind === "blob"
      ? loaded.blob.size
      : loaded?.kind === "stream"
        ? (loaded.size ?? request.size ?? null)
        : loaded?.kind === "range"
          ? loaded.size
          : (request.size ?? null);
  const subtitleParts: string[] = [];
  if (request.subtitle?.trim()) subtitleParts.push(request.subtitle.trim());
  if (typeof resolvedSize === "number" && resolvedSize > 0) subtitleParts.push(formatImageBytes(resolvedSize));
  const subtitleText = subtitleParts.join(" · ");

  const canDownload = Boolean(request.onDownload || (loaded && (loaded.kind === "blob" || loaded.kind === "stream")));
  const showMore = headerHost.hasMenuItems || canDownload;

  const openMoreMenu = () => {
    if (!moreRef.current || !overlays) return;
    const viewerItems = headerHost.getMenuItems();
    const items: MenuItem[] = [
      ...viewerItems,
      ...(viewerItems.length > 0 && canDownload ? [{ sep: true as const }] : []),
      ...(canDownload
        ? [
            {
              label: t("preview.download"),
              icon: "download" as const,
              run: handleDownload,
            },
          ]
        : []),
    ];
    if (items.length > 0) overlays.menu(moreRef.current, items, { align: "end" });
  };

  return (
    <PreviewHeaderProvider value={headerHost.contextValue}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses media preview modal */}
      <div
        className={`att-preview-backdrop${closing ? " is-closing" : ""}`}
        data-media-preview-modal="true"
        data-traffic-lights={hasTrafficLights ? "true" : undefined}
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) requestClose();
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
            <span className="att-preview-ic" aria-hidden="true">
              <Icon name={iconName} cls="sm" />
            </span>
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
            {request.onOpenFile ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  onClose();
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

          <div className="att-preview-body">
            {error ? (
              <PreviewStatus error={error} retry={retry} />
            ) : !loaded ? (
              <PreviewStatus skeletonKind={kind} />
            ) : (
              <Suspense fallback={<PreviewStatus skeletonKind={kind} />}>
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
                  ) : (
                    <PdfPreview
                      file={loaded.blob}
                      name={request.title}
                      retry={retry}
                      onDownload={handleDownload}
                      keyboardActive
                    />
                  )
                ) : loaded.kind === "stream" ? (
                  <MediaPreview
                    streamUrl={loaded.url}
                    streamSize={loaded.size ?? request.size ?? undefined}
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
                ) : loaded.kind === "blob" ? (
                  <MediaPreview
                    blob={loaded.blob}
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
