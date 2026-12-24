// Tier-4 frosted glass modal for rich in-app preview of ANY Companion artifact:
// Images, PDF, Video, Audio, Markdown (with Mermaid/KaTeX/TOC), HTML sandbox, Office (DOCX/XLSX/PPTX),
// CSV/TSV tables, JSON trees, and syntax-highlighted Source/Plain text.

import { fileRevealItems, resolveLocalWorkspaceFilePath } from "../model/file-reveal.ts";
import { RevealFileButton } from "../workbench/rich/FileActions.tsx";
import "../workbench/preview/preview.css";
import { type CompanionArtifact, companionFsWorkspaceId } from "@ramulus/core";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatUserError } from "../errors.ts";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import type { SaveClientFileMode } from "../platform.ts";
import { ShellContext } from "../shell/context.ts";
import { type MenuItem, useOverlays } from "../ui/overlays.tsx";
import { PreviewStatus } from "../workbench/preview/Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "../workbench/preview/header-slot.tsx";
import {
  CsvPreview,
  DocumentPreview,
  HtmlPreview,
  JsonPreview,
  MediaPreview,
  OfficePreview,
  PdfPreview,
  SourcePreview,
} from "../workbench/preview/lazy-previews.ts";
import { parseMarkdownDocument } from "../workbench/preview/markdown-doc.ts";
import { fullscreenElement } from "../workbench/preview/video-fullscreen.ts";
import { formatImageBytes } from "../workbench/rich/image-format.ts";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaFile,
  resolveDownloadFilename,
  saveMediaFile,
} from "../workbench/rich/media-actions.ts";

import { visibleArtifactBlob } from "./use-companion.ts";

export type CompanionArtifactPreviewKind =
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "markdown"
  | "html"
  | "docx"
  | "xlsx"
  | "pptx"
  | "csv"
  | "json"
  | "code"
  | "binary";

const CODE_EXTS = new Set([
  "txt",
  "log",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "yaml",
  "yml",
  "toml",
  "ini",
  "xml",
  "svg",
  "css",
  "scss",
  "less",
  "sql",
  "graphql",
  "env",
  "dockerfile",
  "makefile",
]);

function extOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx + 1).toLowerCase();
}

export function classifyCompanionArtifactPreview(
  artifact: Pick<CompanionArtifact, "name" | "mime">,
): CompanionArtifactPreviewKind {
  const mime = (artifact.mime || "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const ext = extOf(artifact.name);

  if (mime.startsWith("image/") && mime !== "image/svg+xml") return "image";
  if (["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp"].includes(ext)) return "image";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (mime.startsWith("video/") || ["mp4", "webm", "mov", "m4v"].includes(ext)) return "video";
  if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) return "audio";
  if (mime === "text/markdown" || ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  if (mime === "text/html" || ext === "html" || ext === "htm") return "html";
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || ext === "docx") {
    return "docx";
  }
  if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || ext === "xlsx") {
    return "xlsx";
  }
  if (mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation" || ext === "pptx") {
    return "pptx";
  }
  if (
    mime === "text/csv" ||
    mime === "application/csv" ||
    mime === "text/tab-separated-values" ||
    ext === "csv" ||
    ext === "tsv"
  ) {
    return "csv";
  }
  if (mime === "application/json" || ext === "json" || ext === "jsonl") return "json";
  if (mime === "image/svg+xml" || mime.startsWith("text/") || CODE_EXTS.has(ext)) return "code";
  return "binary";
}

export function companionArtifactIcon(kind: CompanionArtifactPreviewKind): IconName {
  switch (kind) {
    case "image":
      return "camera";
    case "video":
      return "film";
    case "audio":
      return "volume";
    case "pdf":
    case "docx":
    case "markdown":
      return "file";
    case "csv":
    case "xlsx":
      return "panels";
    case "html":
      return "globe";
    case "json":
    case "code":
      return "code";
    default:
      return "file";
  }
}

export interface CompanionArtifactPreviewModalProps {
  companionId: string;
  artifact: CompanionArtifact | null;
  onClose: () => void;
  onJumpToMessage?: ((messageId: string) => void) | undefined;
}

export function CompanionArtifactPreviewModal({
  companionId,
  artifact,
  onClose,
  onJumpToMessage,
}: CompanionArtifactPreviewModalProps) {
  const t = useT();
  const shell = useContext(ShellContext);
  const host = useHostStore();
  const overlays = useOverlays();
  const headerHost = usePreviewHeaderHost();
  const moreRef = useRef<HTMLButtonElement>(null);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [rangePdfSize, setRangePdfSize] = useState<number | null>(null);
  const [failedImgUrl, setFailedImgUrl] = useState<string | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activeLoadRef = useRef<{ abort: () => void } | null>(null);

  const kind = useMemo(() => (artifact ? classifyCompanionArtifactPreview(artifact) : null), [artifact]);
  const needsText = kind === "markdown" || kind === "html" || kind === "csv" || kind === "json" || kind === "code";

  const loadArtifact = useCallback(
    (refresh = false) => {
      activeLoadRef.current?.abort();
      activeLoadRef.current = null;
      if (!artifact || !kind) {
        setBlob(null);
        setBlobUrl(null);
        setRangePdfSize(null);
        setTextContent(null);
        setError(null);
        return;
      }
      const ac = new AbortController();
      let active = true;
      let createdUrl: string | null = null;
      setBlob(null);
      setBlobUrl(null);
      setRangePdfSize(null);
      setTextContent(null);
      setError(null);

      const cleanup = () => {
        active = false;
        ac.abort();
        if (createdUrl) {
          try {
            URL.revokeObjectURL(createdUrl);
          } catch {
            // ignore
          }
          createdUrl = null;
        }
      };
      activeLoadRef.current = { abort: cleanup };

      const isRelayRoute = (host.routeKindForResource?.(companionId) ?? host.client.getRouteKind?.()) === "relay";
      if (
        kind === "pdf" &&
        isRelayRoute &&
        artifact.sizeBytes > 0 &&
        typeof host.client.companion?.artifactRange === "function"
      ) {
        setRangePdfSize(artifact.sizeBytes);
        return;
      }

      const run = async () => {
        try {
          if (!host.client.companion) throw new Error("companion_client_unavailable");
          const cached = refresh ? undefined : visibleArtifactBlob(host, companionId, artifact.artifactId);
          const loaded =
            cached ??
            (await host.client.companion.artifact(companionId, artifact.artifactId, {
              variant: "full",
              signal: ac.signal,
            }));
          if (!active || ac.signal.aborted) return;
          setBlob(loaded);
          if (typeof URL.createObjectURL === "function") {
            createdUrl = URL.createObjectURL(loaded);
            setBlobUrl(createdUrl);
          }
          if (needsText) {
            const txt = await loaded.text();
            if (!active || ac.signal.aborted) return;
            setTextContent(txt);
          }
        } catch (err: unknown) {
          if (!active || ac.signal.aborted) return;
          setError(formatUserError(err, t));
        }
      };

      void run();
    },
    [artifact, host, kind, needsText, companionId, t],
  );

  useEffect(() => {
    loadArtifact();
    return () => {
      activeLoadRef.current?.abort();
      activeLoadRef.current = null;
    };
  }, [loadArtifact]);

  useEffect(() => {
    if (!artifact) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !overlays.hasOverlay()) {
        if (
          fullscreenElement(document)?.matches(".preview-video-shell") ||
          document.querySelector(".img-lightbox, [data-media-preview-modal=true], .genui-modal")
        )
          return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [artifact, onClose, overlays]);

  const parsedMd = useMemo(() => {
    if (kind !== "markdown" || textContent === null) return null;
    return parseMarkdownDocument(textContent);
  }, [kind, textContent]);

  const readPdfRange = useMemo(() => {
    const reader = host.client.companion?.artifactRange;
    if (!artifact || kind !== "pdf" || typeof reader !== "function") return undefined;
    return (range: { start: number; end: number }, signal: AbortSignal) =>
      reader(companionId, artifact.artifactId, range, signal);
  }, [artifact, host.client.companion?.artifactRange, kind, companionId]);

  const retry = () => loadArtifact(true);

  if (!artifact || !kind || typeof document === "undefined") return null;

  const wsId = companionFsWorkspaceId(companionId);
  const revealPath = resolveLocalWorkspaceFilePath(host, wsId, artifact.sourceRelPath);
  const path = artifact.sourceRelPath || artifact.name;
  const canDownload = Boolean(blob || blobUrl || rangePdfSize !== null || host.client.companion);
  const downloadFilename = resolveDownloadFilename({
    fileName: artifact.name,
    sourcePath: artifact.sourceRelPath,
    mime: artifact.mime,
    fallbackBase: "artifact",
  });
  const loadFullArtifactBlob = async (): Promise<Blob | null> => {
    if (blob) return blob;
    if (host.client.companion) {
      return host.client.companion.artifact(companionId, artifact.artifactId, { variant: "full" });
    }
    return null;
  };

  const handleDownload = (mode: SaveClientFileMode = "downloads") => {
    void saveMediaFile({
      filename: downloadFilename,
      mimeType: artifact.mime,
      mode,
      blob,
      loadBlob: loadFullArtifactBlob,
      url: !blob ? blobUrl : null,
      platform: shell?.platform,
      overlays,
      t,
    });
  };

  const handleCopyFile = () => {
    void copyMediaFile({
      filename: downloadFilename,
      mimeType: artifact.mime,
      blob,
      loadBlob: loadFullArtifactBlob,
      platform: shell?.platform,
      overlays,
      t,
    });
  };

  const canCopyFile = canCopyFileNatively(shell?.platform);
  const canSaveAs = canSaveAsNatively(shell?.platform);

  const openMoreMenu = () => {
    if (!moreRef.current) return;
    const extra = headerHost.getMenuItems();
    const extraActions: MenuItem[] =
      shell && artifact.sourceRelPath ? fileRevealItems(shell, wsId, artifact.sourceRelPath) : [];
    if (artifact.messageId && onJumpToMessage) {
      extraActions.push({
        label: t("companion.artifact.jumpMessage"),
        icon: "comment" as const,
        run: () => {
          onClose();
          onJumpToMessage(artifact.messageId);
        },
      });
    }
    if (canDownload) {
      if (canCopyFile) {
        extraActions.push({
          label: t("media.copyFile"),
          icon: "copy" as const,
          run: handleCopyFile,
        });
      }
      extraActions.push({
        label: t("media.downloadAttachment"),
        icon: "download" as const,
        run: () => handleDownload("downloads"),
      });
      if (canSaveAs) {
        extraActions.push({
          label: t("media.saveAs"),
          icon: "download" as const,
          run: () => handleDownload("save-as"),
        });
      }
    }
    const items: MenuItem[] = [
      ...extra,
      ...(extra.length > 0 && extraActions.length > 0 ? [{ sep: true as const }] : []),
      ...extraActions,
    ];
    if (items.length > 0) overlays.menu(moreRef.current, items, { align: "end" });
  };
  const showMore =
    headerHost.hasMenuItems ||
    Boolean(revealPath && shell?.platform.revealPath) ||
    Boolean(artifact.messageId && onJumpToMessage) ||
    canCopyFile ||
    canSaveAs;

  return createPortal(
    <PreviewHeaderProvider value={headerHost.contextValue}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses artifact preview modal */}
      <div
        className="att-preview-backdrop companion-art-modal-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          className={`att-preview-modal companion-art-modal is-${kind}`}
          role="dialog"
          aria-modal="true"
          aria-label={artifact.name}
        >
          <div className="att-preview-head">
            <span className="att-preview-ic" aria-hidden="true">
              <Icon name={companionArtifactIcon(kind)} cls="sm" />
            </span>
            <span
              className="att-preview-title ell"
              title={`${artifact.name} · ${formatImageBytes(artifact.sizeBytes)}`}
            >
              {artifact.name}
            </span>
            <span className="preview-tools-spacer" />
            <div className="fv-slot" ref={headerHost.slotRef} />
            {canDownload ? (
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("media.downloadAttachment")}
                data-tip={t("media.downloadAttachment")}
                onClick={(ev) => handleDownload(ev.altKey && canSaveAs ? "save-as" : "downloads")}
              >
                <Icon name="download" cls="sm" />
              </button>
            ) : null}
            <RevealFileButton t={t} platform={shell?.platform} path={revealPath} />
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
              onClick={onClose}
            >
              <Icon name="x" cls="sm" />
            </button>
          </div>

          <div className="att-preview-body companion-art-modal-body">
            {error ? (
              <PreviewStatus error={error} retry={retry} />
            ) : (!blob && rangePdfSize === null) || (needsText && textContent === null) ? (
              <PreviewStatus />
            ) : kind === "pdf" && rangePdfSize !== null && readPdfRange ? (
              <Suspense fallback={<PreviewStatus skeletonKind="pdf" />}>
                <PdfPreview
                  streamSize={rangePdfSize}
                  readRange={readPdfRange}
                  name={artifact.name}
                  retry={retry}
                  onDownload={() => handleDownload("downloads")}
                />
              </Suspense>
            ) : !blob ? (
              <PreviewStatus />
            ) : kind === "image" ? (
              blobUrl && failedImgUrl !== blobUrl ? (
                <div className="companion-art-modal-image">
                  <img src={blobUrl} alt={artifact.name} onError={() => setFailedImgUrl(blobUrl)} />
                </div>
              ) : (
                <PreviewStatus
                  error={t("media.fullLoadFailed")}
                  retry={() => {
                    setFailedImgUrl(null);
                    retry();
                  }}
                />
              )
            ) : kind === "binary" ? (
              <div className="companion-art-modal-binary">
                <span className="companion-art-modal-binary-ic" aria-hidden="true">
                  <Icon name="file" cls="lg" />
                </span>
                <b>{artifact.name}</b>
                <p className="companion-art-modal-binary-meta">
                  {artifact.mime} · {formatImageBytes(artifact.sizeBytes)}
                </p>
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={(ev) => handleDownload(ev.altKey && canSaveAs ? "save-as" : "downloads")}
                >
                  <Icon name="download" cls="xs" />
                  <span>{t("common.download")}</span>
                </button>
              </div>
            ) : (
              <Suspense fallback={<PreviewStatus />}>
                {kind === "pdf" ? (
                  <PdfPreview
                    file={blob}
                    name={artifact.name}
                    retry={retry}
                    onDownload={() => handleDownload("downloads")}
                  />
                ) : kind === "video" || kind === "audio" ? (
                  <MediaPreview
                    blob={blob}
                    mime={artifact.mime}
                    kind={kind}
                    name={artifact.name}
                    retry={retry}
                    compact
                  />
                ) : kind === "markdown" && parsedMd ? (
                  <DocumentPreview
                    html={parsedMd.html}
                    ws={wsId}
                    path={path}
                    frontmatter={parsedMd.frontmatter}
                    headings={parsedMd.headings}
                    words={parsedMd.words}
                    readingMinutes={parsedMd.readingMinutes}
                  />
                ) : kind === "html" && textContent !== null ? (
                  <HtmlPreview html={textContent} ws={wsId} path={path} />
                ) : kind === "docx" || kind === "xlsx" || kind === "pptx" ? (
                  <OfficePreview file={blob} kind={kind} ws={wsId} path={path} retry={retry} />
                ) : kind === "csv" && textContent !== null ? (
                  <CsvPreview text={textContent} path={path} />
                ) : kind === "json" && textContent !== null ? (
                  <JsonPreview text={textContent} />
                ) : textContent !== null ? (
                  <SourcePreview path={path} text={textContent} fileSize={artifact.sizeBytes} />
                ) : null}
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </PreviewHeaderProvider>,
    document.body,
  );
}
