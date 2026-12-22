// Lightweight global MediaPreview provider & context hook for video, audio, and PDF overlays.
// Defers `MediaPreviewOverlayModal.tsx`, `MediaPreview.tsx`, `PdfPreview.tsx`, and `preview.css`
// until a user actually opens a media preview modal (0 KB cold-boot overhead).
import type { FilePlayback, HostClient } from "@ramulus/client";
import type { AttachmentRef } from "@ramulus/core";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WorkbenchPlatform } from "../../platform.ts";
import { saveClientFile } from "../../platform-io.ts";
import { useWindowTrafficLights } from "../../shell/window-actions.ts";
import { MediaPreview, PdfPreview } from "../preview/lazy-previews.ts";

export type GlobalMediaPreviewKind = "video" | "audio" | "pdf";

export function classifyMediaAttachmentKind(att: AttachmentRef): GlobalMediaPreviewKind | null {
  const mime = att.mime.toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf" || /\.pdf$/i.test(att.name)) return "pdf";
  return null;
}

export function buildAttachmentMediaPreviewRequest(
  attachment: AttachmentRef,
  client: HostClient,
  opts?: {
    platform?: WorkbenchPlatform | undefined;
    revealPath?: string | null;
    onOpenFile?: ((path: string) => void) | undefined;
    onDownloadError?: ((err: unknown) => void) | undefined;
  },
): MediaPreviewRequest | null {
  const kind = classifyMediaAttachmentKind(attachment);
  if (!kind) return null;
  const readAttachmentRange = client.readAttachmentRange;
  const readPdfRange =
    kind === "pdf" && typeof readAttachmentRange === "function"
      ? (range: { start: number; end: number }, signal: AbortSignal) =>
          readAttachmentRange(attachment.id, range, signal)
      : undefined;
  return {
    id: `att:${attachment.id}`,
    kind,
    title: attachment.name,
    mime: attachment.mime,
    size: attachment.size,
    sourcePath: attachment.sourcePath ?? null,
    revealPath: opts?.revealPath,
    readPdfRange,
    loadOriginalUrl: client.createAttachmentStreamTicket
      ? async () => (await client.createAttachmentStreamTicket?.(attachment.id, { download: true }))?.url ?? null
      : undefined,
    loadOriginalBlob: client.readAttachment
      ? async () => (await client.readAttachment?.(attachment.id, { variant: "full" })) ?? null
      : undefined,
    load: async (signal: AbortSignal): Promise<LoadedMediaPreviewSource> => {
      if (typeof client.createAttachmentStreamTicket === "function") {
        const ticket = await client.createAttachmentStreamTicket(attachment.id, signal);
        if (ticket?.url) {
          return { kind: "stream", url: ticket.url, size: ticket.size, mime: ticket.mime };
        }
      }
      if (
        kind === "pdf" &&
        typeof client.readAttachmentRange === "function" &&
        (attachment.size > 0 || typeof client.probeAttachment === "function")
      ) {
        let totalSize = attachment.size;
        let acceptRanges = totalSize > 0;
        if (typeof client.probeAttachment === "function") {
          const probed = await client.probeAttachment(attachment.id, signal).catch(() => null);
          if (probed) {
            totalSize = probed.size;
            acceptRanges = probed.acceptRanges;
          }
        }
        if (totalSize > 0 && acceptRanges) {
          return { kind: "range", size: totalSize, mime: attachment.mime || "application/pdf" };
        }
      }
      if (!client.readAttachment) {
        throw new Error("attachment_read_unavailable");
      }
      const blob = await client.readAttachment(attachment.id, { variant: "full", signal });
      return { kind: "blob", blob, mime: attachment.mime };
    },
    ...(attachment.sourcePath && opts?.onOpenFile
      ? { onOpenFile: () => opts.onOpenFile?.(attachment.sourcePath as string) }
      : {}),
    ...(kind === "pdf" && client.readAttachment
      ? {
          onDownload: () => {
            void client
              .readAttachment?.(attachment.id, { variant: "full" })
              .then((blob) =>
                saveClientFile(
                  { filename: attachment.name, blob, ...(attachment.mime ? { mimeType: attachment.mime } : {}) },
                  opts?.platform,
                ),
              )
              .catch((err: unknown) => opts?.onDownloadError?.(err));
          },
        }
      : {}),
  };
}

export type LoadedMediaPreviewSource =
  | { kind: "stream"; url: string; size?: number | null | undefined; mime?: string | null | undefined }
  | { kind: "playback"; playback: FilePlayback; size: number; mime: string }
  | { kind: "range"; size: number; mime?: string | null | undefined }
  | { kind: "blob"; blob: Blob; mime?: string | null | undefined };

export type VideoPlaybackState = Pick<HTMLVideoElement, "currentTime" | "playbackRate" | "loop" | "muted" | "volume">;

export interface MediaPreviewRequest {
  id: string;
  kind: GlobalMediaPreviewKind;
  title: string;
  subtitle?: string | null | undefined;
  mime?: string | null | undefined;
  size?: number | null | undefined;
  sourcePath?: string | null | undefined;
  /** Verified local workspace source. Attachments reveal their source but save the attached snapshot. */
  localPath?: string | null | undefined;
  revealPath?: string | null | undefined;
  fileName?: string | undefined;
  /** Pre-resolved direct stream URL (HTTP Range 206) or Blob. */
  streamUrl?: string | null | undefined;
  blob?: Blob | null | undefined;
  /** Async loader returning stream ticket, range metadata, or Blob (supports retry + AbortSignal). */
  load?: ((signal: AbortSignal) => Promise<LoadedMediaPreviewSource>) | undefined;
  /** Optional Range reader for PDF streaming over Relay. */
  readPdfRange?:
    | ((
        range: { start: number; end: number },
        signal: AbortSignal,
      ) => Promise<{ bytes: Uint8Array; totalSize: number }>)
    | undefined;
  openDownload?: (() => Promise<{ size: number; body: ReadableStream<Uint8Array> }>) | undefined;
  loadOriginalUrl?: (() => Promise<string | null>) | undefined;
  loadOriginalBlob?: (() => Promise<Blob | null>) | undefined;
  /** Optional playback handoff options for video/audio. */
  initialTime?: number | undefined;
  initialRate?: number | undefined;
  initialMuted?: boolean | undefined;
  initialVolume?: number | undefined;
  onPlaybackReturn?: ((state: VideoPlaybackState) => void) | undefined;
  startFullscreen?: boolean | undefined;
  autoPlay?: boolean | undefined;
  loop?: boolean | undefined;
  posterUrl?: string | undefined;
  hasAudioHint?: boolean | null | undefined;
  /** Optional action to open the underlying file in a Workbench tab. */
  onOpenFile?: (() => void) | undefined;
  /** Optional custom download override when the caller supplies range-only PDF data. */
  onDownload?: (() => void) | undefined;
}

export interface MediaPreviewContextValue {
  open: (request: MediaPreviewRequest) => void;
  close: () => void;
}

const MediaPreviewContext = createContext<MediaPreviewContextValue | null>(null);

export function useMediaPreview(): MediaPreviewContextValue | null {
  return useContext(MediaPreviewContext);
}

type ModalComponent = typeof import("./MediaPreviewOverlayModal.tsx").MediaPreviewOverlayModal;
let loadedModal: ModalComponent | null = null;
let modalPromise: Promise<ModalComponent> | null = null;

/** Preloads the global MediaPreview modal chunk on demand (or in test setup). */
export function preloadMediaPreviewModal(): Promise<ModalComponent> {
  if (loadedModal) return Promise.resolve(loadedModal);
  if (!modalPromise) {
    modalPromise = import("./MediaPreviewOverlayModal.tsx")
      .then((m) => {
        loadedModal = m.MediaPreviewOverlayModal;
        return m.MediaPreviewOverlayModal;
      })
      .catch((err) => {
        modalPromise = null;
        throw err;
      });
  }
  return modalPromise;
}

export function MediaPreviewProvider({
  children,
  platform,
}: {
  children: ReactNode;
  platform?:
    | (Pick<WorkbenchPlatform, "window" | "device"> & Partial<Pick<WorkbenchPlatform, "haptics" | "browser">>)
    | undefined;
}) {
  const nextSessionIdRef = useRef(1);
  const [ModalImpl, setModalImpl] = useState<ModalComponent | null>(() => loadedModal);
  const [state, setState] = useState<{
    sessionId: number;
    request: MediaPreviewRequest;
  } | null>(null);

  useEffect(() => {
    if (!state || ModalImpl) return;
    let active = true;
    void preloadMediaPreviewModal()
      .then((comp) => {
        if (active) setModalImpl(() => comp);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [ModalImpl, state]);

  const open = useCallback((request: MediaPreviewRequest) => {
    // Resolve the same renderer used by FileView in parallel with the modal.
    void (request.kind === "pdf" ? PdfPreview : MediaPreview).preload().catch(() => {});
    void preloadMediaPreviewModal().catch(() => {});
    const sessionId = nextSessionIdRef.current++;
    setState({ sessionId, request });
  }, []);

  const close = useCallback(() => setState(null), []);
  const activeSessionId = state?.sessionId ?? null;
  const closeActiveSession = useCallback(() => {
    if (activeSessionId === null) return;
    setState((prev) => (prev?.sessionId === activeSessionId ? null : prev));
  }, [activeSessionId]);

  const ctxValue = useMemo(() => ({ open, close }), [open, close]);
  const hasTrafficLights = useWindowTrafficLights(platform?.window);

  return (
    <MediaPreviewContext.Provider value={ctxValue}>
      {children}
      {state && ModalImpl && typeof document !== "undefined"
        ? createPortal(
            <ModalImpl
              key={state.sessionId}
              request={state.request}
              hasTrafficLights={hasTrafficLights}
              platform={platform}
              onClose={closeActiveSession}
            />,
            document.body,
          )
        : null}
    </MediaPreviewContext.Provider>
  );
}
