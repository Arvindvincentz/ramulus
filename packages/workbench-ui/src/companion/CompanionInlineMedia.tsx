import { type CompanionArtifact, parseRamulusUri } from "@ramulus/core";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell, useTabHidden } from "../shell/context.ts";
import { observeMotionVisibility } from "../ui/motion-visibility.ts";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { PreviewStatus } from "../workbench/preview/Controls.tsx";
import { MediaPreview } from "../workbench/preview/lazy-previews.ts";
import { useImageLightbox } from "../workbench/rich/ImageLightbox.tsx";
import { isSaveDataEnabled } from "../workbench/rich/image-policy.ts";
import { MermaidDiagram, MermaidPlaceholder } from "../workbench/rich/MermaidDiagram.tsx";
import { classifyCompanionArtifactPreview } from "./CompanionArtifactPreviewModal.tsx";

// Companion files have an immutable full Blob endpoint, but no video poster or
// stream ticket. Leave larger transfers to an explicit play gesture.
const AUTO_VIDEO_BYTES = 5 * 1024 * 1024;
const MAX_DIAGRAM_BYTES = 50_000;
export function inlineKind(artifact: CompanionArtifact) {
  const kind = classifyCompanionArtifactPreview(artifact);
  if (kind === "image" || kind === "video") return kind;
  if (
    artifact.sizeBytes <= MAX_DIAGRAM_BYTES &&
    (/\.(?:mmd|mermaid)$/i.test(artifact.name) || /^(?:text|application)\/(?:x-)?mermaid(?:;|$)/i.test(artifact.mime))
  )
    return "mermaid";
  return null;
}

export function mediaTarget(href: string, companionId: string) {
  const ref = parseRamulusUri(href);
  if (ref && (ref.kind !== "artifact" || (ref.companionId && ref.companionId !== companionId))) return;
  if (!ref && /^(?:[a-z][\w+.-]*:|\/)/i.test(href)) return;
  const target = ref?.target ?? href;
  return target.replace(/^(?:\.\/)?(?:artifacts\/)?/, "").toLowerCase();
}

/** Mounted history can be much longer than the visible portion of a chat.
 * Start once on entry, then retain the player and its position during scrolling. */
export function useInlineMedia(kind: ReturnType<typeof inlineKind>, artifact: CompanionArtifact, companionId: string) {
  const { host, ui } = useShell();
  const hidden = useTabHidden();
  const [requested, request] = useState(false);
  const [seen, setSeen] = useState(false);
  const observe = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || seen || hidden) return;
      const cleanup = observeMotionVisibility(node, (visible) => {
        if (visible) setSeen(true);
      });
      if (!cleanup) setSeen(true);
      return cleanup;
    },
    [seen, hidden],
  );
  const defer =
    kind === "video" &&
    (!artifact.sizeBytes ||
      artifact.sizeBytes > AUTO_VIDEO_BYTES ||
      isSaveDataEnabled() ||
      ui.getState().prefs.lowBandwidthMode === "on" ||
      (host.routeKindForResource?.(companionId) ?? host.client.getRouteKind?.()) === "relay");
  const enabled = requested || (seen && !defer);
  useEffect(() => {
    if (!enabled) return;
    if (kind === "video") void MediaPreview.preload();
    if (kind === "mermaid") void MermaidDiagram.preload();
  }, [enabled, kind]);
  return { observe, enabled, requested, onPlay: defer && !requested ? () => request(true) : undefined };
}

export function MediaPending({ video = false }: { video?: boolean }) {
  const show = useDelayedPending(true);
  if (video && show) return <PreviewStatus skeletonKind="video" />;
  return <span className={show ? "companion-media-pending skel" : "companion-media-pending"} aria-busy="true" />;
}

export function InlinePreview({
  artifact,
  kind,
  url,
  blob,
  error,
  retry,
  onPlay,
  requested,
}: {
  artifact: CompanionArtifact;
  kind: "video" | "mermaid";
  url: string | null;
  blob: Blob | undefined;
  error: string | null;
  retry: () => void;
  onPlay: (() => void) | undefined;
  requested: boolean;
}) {
  const t = useT();
  const lightbox = useImageLightbox();
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    if (kind !== "mermaid" || !blob) return;
    let active = true;
    void blob.text().then(
      (code) => {
        if (active) setSource(code.trim());
      },
      () => {
        if (active) setSource("");
      },
    );
    return () => {
      active = false;
    };
  }, [kind, blob]);
  if (error || (kind === "mermaid" && source === ""))
    return (
      <div className="companion-media-error" role="status">
        <span>{t("file.unreadable")}</span>
        <button
          type="button"
          className="btn sm"
          title={error ?? undefined}
          onClick={() => {
            setSource(null);
            retry();
          }}
        >
          <Icon name="reload" cls="sm" /> {t("media.retry")}
        </button>
      </div>
    );
  if (kind === "mermaid")
    return source ? (
      <MermaidDiagram
        code={source}
        onOpenLightbox={
          lightbox ? (blob, name) => lightbox.open([{ id: artifact.artifactId, blob, name }], 0) : undefined
        }
      />
    ) : (
      <MermaidPlaceholder />
    );
  if (onPlay)
    return (
      <button className="btn" type="button" onClick={onPlay} aria-label={`${t("preview.play")} ${artifact.name}`}>
        <Icon name="play" cls="sm" />
        {t("preview.play")}
      </button>
    );
  if (!url) return <MediaPending video />;
  return (
    <Suspense fallback={<MediaPending video />}>
      <MediaPreview
        kind="video"
        streamUrl={url}
        streamSize={artifact.sizeBytes}
        name={artifact.name}
        mime={artifact.mime}
        autoPlay={requested}
        compact
        retry={retry}
      />
    </Suspense>
  );
}
