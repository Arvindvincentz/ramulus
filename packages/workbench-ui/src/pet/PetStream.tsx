// Pet conversation stream (Ramulbot `MessageList` craft in Ramulus's design language):
// - Centered day dividers (`今天`, `昨天`, short dates)
// - Same-sender bubble grouping with softened inner corners
// - Airy borderless Pet bubbles & solid accent User bubbles (no boxed enterprise cards!)
// - Standalone Ramulbot-style artifact cards, compact choice pills, capped ref chips (+N expand)
// - Hover-revealed (tap-revealed on touch) timestamps & turn-trace links
// - Warm vertically centered empty state with interactive Pet avatar
import type { PetOutboxItem } from "@ramulus/client";
import {
  DEFAULT_PET_PERSONA,
  isSafeRamulusHref,
  type PetArtifact,
  type PetMessageRef,
  type PetPendingPermission,
  type PetPublicMessage,
  type PetStreamPhase,
  type PetSummary,
  type PetTurn,
  petFsWorkspaceId,
  shortenIdentifier,
  unscopeIdentifier,
} from "@ramulus/core";
import { resolvePetPalette } from "@ramulus/pet";
import { elementScroll, useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  memo,
  type PointerEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import { openExternalUrl, saveClientFile } from "../platform-io.ts";
import { useCssZoom, useShell, useTabHidden } from "../shell/context.ts";
import { isTouchContextMenu, triggerHaptic } from "../shell/environment.ts";
import { isComposerMorphing, isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { ActivityLabel } from "../ui/ActivityLabel.tsx";
import { ComposioConnectCards } from "../ui/ComposioConnectCard.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { trackMotionVisibility } from "../ui/motion-visibility.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { useImageLightbox } from "../workbench/rich/ImageLightbox.tsx";
import { copyImageBlobToClipboard } from "../workbench/rich/image-clipboard.ts";
import { stripMarkdownForSpeech } from "../workbench/rich-copy.ts";
import { hasRichUserMarkdown, UserMessageContent } from "../workbench/UserMessageContent.tsx";
import { useMessageTap } from "../workbench/use-message-tap.ts";
import { useNow } from "../workbench/use-now.ts";
import { formatShortDuration } from "./display-status.ts";
import { openPetMessageRef } from "./open-ref.ts";
import { classifyPetArtifactPreview, PetArtifactPreviewModal, petArtifactIcon } from "./PetArtifactPreviewModal.tsx";
import { PetAvatar } from "./PetAvatar.tsx";
import { usePetStatus } from "./PetList.tsx";
import { PetPermissionCard } from "./PetPermissionCard.tsx";
import {
  loadPetSavedScrollAnchor,
  type PetSavedScrollAnchor,
  savePetScrollAnchor,
  usePetBackdrop,
} from "./pet-backdrop.ts";
import { resolvePetBubbleTone } from "./pet-bubble-tone.ts";
import { buildPetFailureView, extractRawErrorFromNotice } from "./pet-failure.ts";
import { usePetComposerListening, usePetGaze, useTurnCelebrate } from "./pet-motion.ts";
import { buildQuoteExcerpt, type PetReplyQuote, parseQuotedMessage } from "./pet-reply-quote.ts";
import {
  toPetRef,
  usePatReaction,
  usePetActions,
  usePetArtifactUrl,
  usePetSummary,
  type usePetVoice,
} from "./use-pet.ts";

// Bounded row-height cache keyed by (hostId, petId, viewportBucket, rowKey)
const ROW_HEIGHT_CACHE = new Map<string, number>();
const MAX_HEIGHT_CACHE_ENTRIES = 2400;
const VISIBLE_REF_LIMIT = 3;
const GENUI_MARKER_RE = /(?:^|\n)[ \t]*(?:::genui\{|(?:`{3,}|~{3,})[ \t]*genui\b)/i;

function hasInlineGenui(text: string): boolean {
  return (
    Boolean(text) && (text.includes("::genui{") || text.toLowerCase().includes("genui")) && GENUI_MARKER_RE.test(text)
  );
}

function setCachedHeight(key: string, height: number): void {
  if (!Number.isFinite(height) || height <= 0) return;
  if (ROW_HEIGHT_CACHE.size >= MAX_HEIGHT_CACHE_ENTRIES && !ROW_HEIGHT_CACHE.has(key)) {
    const first = ROW_HEIGHT_CACHE.keys().next().value;
    if (first !== undefined) ROW_HEIGHT_CACHE.delete(first);
  }
  ROW_HEIGHT_CACHE.set(key, height);
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDayDivider(ts: number, locale: string, t: ReturnType<typeof useT>): string {
  const target = new Date(ts);
  const now = new Date();
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(target, now)) return t("pet.stream.today");
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(target, yesterday)) return t("pet.stream.yesterday");
  try {
    return target.toLocaleDateString(locale, {
      month: "short",
      day: "numeric",
      ...(target.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
    });
  } catch {
    return "";
  }
}

function formatShortTime(ts: number, locale?: string): string {
  try {
    return new Date(ts).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function formatBytes(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function refIcon(kind: PetMessageRef["kind"]): IconName {
  switch (kind) {
    case "matter":
      return "goal";
    case "delegation":
      return "child";
    case "agent":
      return "agent";
    case "file":
      return "file";
    case "diff":
      return "compare";
    case "coordination":
      return "tree";
    case "spec":
      return "spec";
  }
}

function refLabel(ref: PetMessageRef): string {
  switch (ref.kind) {
    case "matter":
    case "agent":
      return ref.title;
    case "file":
      return ref.path;
    case "diff":
      return ref.path ?? "diff";
    case "coordination":
      return `Graph · ${shortenIdentifier(unscopeIdentifier(ref.coordinationId), 12)}`;
    case "spec":
      return ref.relPath;
    case "delegation":
      return ref.targetPetName;
  }
}

function refIdentity(ref: PetMessageRef): string {
  switch (ref.kind) {
    case "matter":
      return `matter:${ref.matterId}`;
    case "agent":
      return `agent:${ref.hostId}:${ref.agentId}`;
    case "file":
      return `file:${ref.workspaceId ?? ""}:${ref.path}:${ref.line ?? ""}`;
    case "diff":
      return `diff:${ref.workspaceId}:${ref.path ?? ""}`;
    case "coordination":
      return `coordination:${ref.coordinationId}`;
    case "spec":
      return `spec:${ref.sourceId}:${ref.changeId ?? ""}:${ref.relPath}`;
    case "delegation":
      return `delegation:${ref.delegationId}`;
  }
}

function withOccurrenceKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ item: T; key: string }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const occ = (seen.get(base) ?? 0) + 1;
    seen.set(base, occ);
    return { item, key: `${base}#${occ}` };
  });
}

function PetArtifactCard({
  petId,
  artifact,
  onOpenImage,
  onPreviewArtifact,
}: {
  petId: string;
  artifact: PetArtifact;
  onOpenImage: (url: string, label: string) => void;
  onPreviewArtifact: (artifact: PetArtifact) => void;
}) {
  const api = useShell();
  const t = useT();
  const previewKind = classifyPetArtifactPreview(artifact);
  const isImage = previewKind === "image";
  const { url, loading, error, retry } = usePetArtifactUrl(petId, artifact.artifactId, {
    variant: "full",
    enabled: isImage && Boolean(artifact.artifactId),
  });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const sizeLabel = formatBytes(artifact.sizeBytes);
  const safeLqip =
    artifact.lqip && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(artifact.lqip)
      ? artifact.lqip
      : null;
  const imgBroken = Boolean(error) || (url !== null && failedUrl === url);

  if (isImage) {
    const handleImageContextMenu = (e: ReactMouseEvent<HTMLButtonElement>) => {
      if (!url || imgBroken) return;
      e.preventDefault();
      e.stopPropagation();
      const anchor = e.currentTarget;
      const items: MenuItem[] = [
        {
          label: t("media.lightbox.copy"),
          icon: "copy",
          run: () => {
            const blobPromise = fetch(url).then((res) => {
              if (!res.ok) throw new Error("Failed to read image");
              return res.blob();
            });
            void copyImageBlobToClipboard(blobPromise, api.platform)
              .then(() => api.overlays.toast(t("media.lightbox.copied"), { kind: "ok" }))
              .catch(() => api.overlays.toast(t("media.lightbox.copyFail"), { kind: "err" }));
          },
        },
        {
          label: t("media.lightbox.download"),
          icon: "download",
          run: () => {
            void saveClientFile(
              {
                filename: artifact.name,
                url,
                ...(artifact.mime ? { mimeType: artifact.mime } : {}),
              },
              api.platform,
            );
          },
        },
        { sep: true },
        {
          label: t("media.previewAttachment"),
          icon: "read",
          run: () => onOpenImage(url, artifact.name),
        },
      ];
      api.overlays.menu(anchor, items, { point: { x: e.clientX, y: e.clientY } });
    };
    return (
      <div className="pet-artifact-media">
        {url && !imgBroken ? (
          <button
            type="button"
            className="pet-artifact-thumb-btn"
            aria-label={artifact.name}
            onClick={() => onOpenImage(url, artifact.name)}
            onContextMenu={handleImageContextMenu}
          >
            <img
              src={url}
              alt={artifact.name}
              className="pet-artifact-thumb"
              loading="eager"
              onError={() => setFailedUrl(url)}
              style={safeLqip ? { backgroundImage: `url("${safeLqip}")`, backgroundSize: "cover" } : undefined}
            />
          </button>
        ) : imgBroken || !loading ? (
          <button
            type="button"
            className="pet-artifact-thumb-btn is-placeholder"
            aria-label={`${t("media.retry")}: ${artifact.name}`}
            title={error ?? t("media.fullLoadFailed")}
            onClick={() => {
              setFailedUrl(null);
              retry();
            }}
          >
            <Icon name="reload" cls="sm" />
          </button>
        ) : (
          <div
            className="pet-artifact-thumb-btn is-placeholder"
            aria-busy="true"
            style={safeLqip ? { backgroundImage: `url("${safeLqip}")`, backgroundSize: "cover" } : undefined}
          />
        )}
        <span className="pet-artifact-caption">
          <Icon name="camera" cls="xs" />
          <span className="ell">{artifact.name}</span>
          {sizeLabel ? <span className="pet-artifact-size num">{sizeLabel}</span> : null}
        </span>
      </div>
    );
  }

  return (
    <div className="pet-artifact-file" data-kind={previewKind}>
      <button
        type="button"
        className="pet-artifact-file-main"
        aria-label={`${t("pet.artifact.preview")}: ${artifact.name}`}
        onClick={() => onPreviewArtifact(artifact)}
      >
        <span className="pet-artifact-file-ic" data-kind={previewKind} aria-hidden="true">
          <Icon name={petArtifactIcon(previewKind)} cls="sm" />
        </span>
        <span className="pet-artifact-file-copy">
          <b className="ell">{artifact.name}</b>
          <span className="pet-artifact-file-sub">
            {previewKind !== "binary" ? <span>{t(`pet.artifact.kind.${previewKind}`)}</span> : null}
            {previewKind !== "binary" && sizeLabel ? <span aria-hidden="true">·</span> : null}
            {sizeLabel ? <span className="num">{sizeLabel}</span> : null}
          </span>
        </span>
      </button>
      {artifact.artifactId && api.host.client.pet ? (
        <button
          type="button"
          className="ibtn sm pet-artifact-dl"
          aria-label={`${t("common.download")} ${artifact.name}`}
          data-tip={t("common.download")}
          disabled={downloading}
          onClick={(e) => {
            e.stopPropagation();
            if (!artifact.artifactId || !api.host.client.pet || downloading) return;
            setDownloading(true);
            void api.host.client.pet
              .artifact(petId, artifact.artifactId, { variant: "full" })
              .then((blob) =>
                saveClientFile(
                  {
                    filename: artifact.name,
                    blob,
                    ...(artifact.mime ? { mimeType: artifact.mime } : {}),
                  },
                  api.platform,
                ),
              )
              .catch(() => {
                api.overlays.toast(t("error.generic"), { kind: "err" });
              })
              .finally(() => {
                setDownloading(false);
              });
          }}
        >
          <Icon name="download" cls="xs" />
        </button>
      ) : null}
    </div>
  );
}

function PetFailureSystemCard({
  msg,
  turn,
  originMsg,
  locale,
  onRetry,
  onCheck,
  onEditPrompt,
  onOpenProviders,
  onOpenSettings,
  onInspectTurn,
}: {
  msg: PetPublicMessage;
  turn: PetTurn | null;
  originMsg: PetPublicMessage | null;
  locale: string;
  onRetry?: ((turnId: string) => Promise<unknown>) | undefined;
  onCheck?: ((turnId: string) => Promise<unknown>) | undefined;
  onEditPrompt?: ((text: string) => void) | undefined;
  onOpenProviders?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onInspectTurn?: ((turnId: string) => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const [busy, setBusy] = useState<"retry" | "check" | null>(null);

  const parsedNotice = extractRawErrorFromNotice(msg.text);
  const view = buildPetFailureView({
    turn,
    errorText: parsedNotice.rawError ?? msg.text,
    status: turn?.status ?? (parsedNotice.isMissingReply ? "failed" : null),
    publicDelivery: turn?.publicDelivery ?? msg.execSummary?.publicDelivery ?? null,
  });

  const retryAt = view.retryAt;
  const [retryActive, setRetryActive] = useState(() => Boolean(retryAt && retryAt > Date.now()));
  const nowMs = useNow(retryActive, 1000);
  const retryWaitSec = retryAt && retryAt > nowMs ? Math.max(1, Math.ceil((retryAt - nowMs) / 1000)) : 0;

  useEffect(() => {
    setRetryActive(Boolean(retryAt && retryAt > nowMs));
  }, [retryAt, nowMs]);

  const turnId = turn?.turnId ?? msg.turnId;
  const promptToEdit = originMsg?.text ?? turn?.inputPreview ?? "";

  const handleRetry = async () => {
    if (!turnId || !onRetry || busy) return;
    setBusy("retry");
    try {
      await onRetry(turnId);
    } finally {
      setBusy(null);
    }
  };

  const handleCheck = async () => {
    if (!turnId || !onCheck || busy) return;
    setBusy("check");
    try {
      await onCheck(turnId);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="pet-failure-card" data-tone={view.tone} role="status">
      <div className="pet-failure-head">
        <span className="pet-failure-ic" data-tone={view.tone} aria-hidden="true">
          <Icon name={view.tone === "error" ? "shield" : "info"} cls="sm" />
        </span>
        <div className="pet-failure-copy">
          <div className="pet-failure-title-row">
            <b>{t(view.titleKey as Parameters<typeof t>[0])}</b>
            <span className="pet-msg-time">{formatShortTime(msg.createdAt, locale)}</span>
          </div>
          <p className="pet-failure-body">{t(view.bodyKey as Parameters<typeof t>[0])}</p>
        </div>
      </div>

      {view.rawDetail && view.rawDetail !== "Turn ended without a public reply." ? (
        <div className="pet-failure-detail">
          <Disclosure summary={t("pet.failure.technicalDetail")} variant="pill">
            <div className="pet-failure-detail-head">
              <span className="pet-failure-detail-lbl">{t("pet.failure.technicalDetail")}</span>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  if (!view.rawDetail) return;
                  void writeClipboardText(view.rawDetail).then((ok) => {
                    if (ok) api.overlays.toast(t("msg.copied"));
                  });
                }}
              >
                <Icon name="copy" cls="xs" />
                <span>{t("error.copyDetails")}</span>
              </button>
            </div>
            <pre className="pet-failure-raw mono">{view.rawDetail}</pre>
          </Disclosure>
        </div>
      ) : null}

      <div className="pet-failure-acts">
        {view.canCheck && turnId && onCheck ? (
          <button type="button" className="btn xs primary" disabled={busy !== null} onClick={() => void handleCheck()}>
            {busy === "check" ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            <span>{t("pet.failure.checkStatus")}</span>
          </button>
        ) : null}
        {view.canRetry && turnId && onRetry ? (
          <button
            type="button"
            className={`btn xs num${view.canCheck ? "" : " primary"}`}
            disabled={busy !== null || retryWaitSec > 0}
            onClick={() => void handleRetry()}
          >
            {busy === "retry" ? (
              <span className="spin" />
            ) : (
              <Icon name={retryWaitSec > 0 ? "clock" : "reload"} cls="xs" />
            )}
            <span>{retryWaitSec > 0 ? t("pet.failure.retryIn", { s: retryWaitSec }) : t("common.retry")}</span>
          </button>
        ) : null}
        {promptToEdit && onEditPrompt ? (
          <button
            type="button"
            className="btn xs"
            onClick={() => onEditPrompt(parseQuotedMessage(promptToEdit).body || promptToEdit)}
          >
            <Icon name="edit" cls="xs" />
            <span>{t("pet.failure.editResend")}</span>
          </button>
        ) : null}
        {view.canOpenProviders && onOpenProviders ? (
          <button type="button" className="btn xs" onClick={onOpenProviders}>
            <Icon name="key" cls="xs" />
            <span>{t("pet.failure.openProviders")}</span>
          </button>
        ) : null}
        {view.canOpenSettings && onOpenSettings ? (
          <button type="button" className="btn xs" onClick={onOpenSettings}>
            <Icon name="gear" cls="xs" />
            <span>{t("pet.view.settings")}</span>
          </button>
        ) : null}
        {turnId && onInspectTurn ? (
          <button type="button" className="btn xs ghost" onClick={() => onInspectTurn(turnId)}>
            <span>{t("pet.turn.detail")}</span>
            <Icon name="chev" cls="xs" />
          </button>
        ) : null}
      </div>
    </section>
  );
}

function PetLivePhaseCard({
  pet,
  phase,
  live,
  onPeekRun,
  onCancelTurn,
}: {
  pet: PetSummary;
  phase: PetStreamPhase;
  live: boolean;
  onPeekRun: () => void;
  onCancelTurn?: ((turnId?: string) => Promise<unknown>) | undefined;
}) {
  const t = useT();
  const nowMs = useNow(true, 1000);
  const elapsedSec = Math.max(0, Math.floor((nowMs - phase.startedAt) / 1000));

  const plan = phase.plan ?? [];
  const doneSteps = plan.filter((s) => s.status === "completed").length;
  const elapsedLabel = formatShortDuration(elapsedSec * 1000);
  const working = live && phase.phase !== "queued" && phase.phase !== "waiting";
  const phaseTone = phase.phase === "waiting" ? "attention" : working ? "working" : "idle";

  return (
    <div ref={working ? trackMotionVisibility : undefined} className="pet-phase-row" role="status">
      <span className="pet-msg-av-slot" aria-hidden="true">
        <span className="pet-msg-av-ring is-live" data-tone={phaseTone}>
          <PetAvatar
            petId={pet.petId}
            appearance={pet.appearance}
            state={
              phase.phase === "waiting"
                ? "waiting"
                : !working
                  ? "idle"
                  : phase.phase === "thinking" || phase.phase === "reading_memory"
                    ? "thinking"
                    : "running"
            }
            size={26}
          />
        </span>
      </span>
      <div className="pet-phase-stack">
        <div className="pet-phase-bar" data-tone={phaseTone}>
          <button type="button" className="pet-phase-left is-btn" onClick={onPeekRun}>
            <span className="pet-phase-dot" data-tone={phaseTone} aria-hidden="true" />
            <span className="pet-phase-copy">
              <span className="pet-phase-text">
                <ActivityLabel active={working}>
                  {t(`pet.phase.${phase.phase}` as Parameters<typeof t>[0])}
                </ActivityLabel>
              </span>
              {phase.toolTitle ? <span className="pet-phase-tool ell">{phase.toolTitle}</span> : null}
            </span>
            {elapsedLabel ? <span className="pet-phase-clock num">{elapsedLabel}</span> : null}
            <Icon name="chev" cls="xs" />
          </button>
          {onCancelTurn ? (
            <button type="button" className="btn xs ghost" onClick={() => void onCancelTurn(phase.turnId)}>
              <Icon name="stop" cls="xs" />
              <span>{t("pet.turn.cancel")}</span>
            </button>
          ) : null}
        </div>
        {plan.length > 0 ? (
          <div className="pet-phase-plan">
            <Disclosure summary={`${t("pet.phase.planProgress")} (${doneSteps}/${plan.length})`} variant="pill">
              <ul className="pet-plan-list">
                {withOccurrenceKeys(plan, (step) => step.label).map(({ item: step, key }) => (
                  <li key={key} className="pet-plan-step" data-status={step.status}>
                    <span className="pet-plan-dot" aria-hidden="true">
                      {step.status === "completed" ? (
                        <Icon name="check" cls="xs" />
                      ) : step.status === "in_progress" ? (
                        <span className="spin" />
                      ) : (
                        <span className="pet-plan-bullet" />
                      )}
                    </span>
                    <span className="ell">{step.label}</span>
                  </li>
                ))}
              </ul>
            </Disclosure>
          </div>
        ) : null}
      </div>
    </div>
  );
}

type VirtualStreamItem =
  | { kind: "date"; key: string; at: number }
  | {
      kind: "message";
      key: string;
      message: PetPublicMessage;
      groupPrev: boolean;
      groupNext: boolean;
      isTrailingUser: boolean;
    };

/**
 * Retires superseded interim `progress` updates once a turn's final reply arrives, keeping the
 * main chat stream clean without folded milestone accordions. While a turn is still in flight
 * (no final reply yet), only its latest progress update stays visible.
 */
export function filterVisibleStreamMessages(messages: readonly PetPublicMessage[]): PetPublicMessage[] {
  const settledTurnIds = new Set<string>();
  const latestProgressByTurn = new Map<string, string>();
  let latestFinalSeq = -1;

  for (const msg of messages) {
    if (msg.role === "pet" && msg.intent === "progress") {
      if (msg.turnId) latestProgressByTurn.set(msg.turnId, msg.messageId);
      continue;
    }
    if (msg.role === "pet") {
      if (msg.turnId) settledTurnIds.add(msg.turnId);
      if (msg.seq > latestFinalSeq) latestFinalSeq = msg.seq;
    } else if (msg.role === "system" && msg.turnId) {
      settledTurnIds.add(msg.turnId);
    }
  }

  const out: PetPublicMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "pet" && msg.intent === "progress") {
      if (msg.turnId) {
        if (settledTurnIds.has(msg.turnId)) continue;
        if (latestProgressByTurn.get(msg.turnId) !== msg.messageId) continue;
      } else if (msg.seq < latestFinalSeq) {
        continue;
      }
    }
    out.push(msg);
  }

  out.sort((a, b) => a.seq - b.seq);
  return out;
}

export interface PetStreamProps {
  hostId: string | null;
  pet: PetSummary;
  /** Optional custom persona greeting shown in a warm opening bubble when the conversation is empty. */
  greeting?: string | null;
  /** Optional persona tone subtitle shown quietly in the Empty Companion Sanctuary. */
  tone?: string | null;
  messages: readonly PetPublicMessage[];
  turns?: readonly PetTurn[];
  permissions?: readonly PetPendingPermission[];
  status: string;
  error: string | null;
  hasOlder: boolean;
  hasNewer: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
  loadOlder: (limit?: number) => Promise<void>;
  loadNewer: (limit?: number) => Promise<void>;
  reload: (forceTail?: boolean) => Promise<void>;
  scrollAnchorSeq: number | null;
  setScrollAnchorSeq: (seq: number | null) => void;
  phase: PetStreamPhase | null;
  phaseLive: boolean;
  outbox: readonly PetOutboxItem[];
  disconnectNoticeVisible: boolean;
  voice: ReturnType<typeof usePetVoice>;
  onAnswerChoice: (messageId: string, choiceId: string, note?: string) => Promise<unknown>;
  onAnswerPermission?:
    | ((turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") => Promise<unknown>)
    | undefined;
  onUpgradePermissionAndApprove?: ((turnId: string, requestId: string) => Promise<unknown>) | undefined;
  onCancelTurn?: ((turnId?: string, opts?: { withdrawMessage?: boolean }) => Promise<unknown>) | undefined;
  onRetryTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onCheckTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onWithdrawQueued?: ((turnId: string, restoreText: string) => Promise<unknown>) | undefined;
  onMarkRead?: ((lastReadSeq: number) => Promise<unknown>) | undefined;
  onQuoteReply?: ((quote: PetReplyQuote) => void) | undefined;
  onOpenProviders?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onReconcileOutbox: (commandId?: string) => Promise<unknown>;
  onRetryOutbox: (commandId: string) => Promise<unknown>;
  onDismissOutbox: (commandId: string) => Promise<void>;
  onUsePrompt: (text: string) => void;
  searchMatchIds?: readonly string[] | undefined;
  activeSearchMsgId?: string | null | undefined;
  /** When true, PetTalkView renders the shared full-stage ambient backdrop behind both stream and composer. */
  stageHandlesBackdrop?: boolean | undefined;
  /** Registers an imperative jump-to-latest callback so PetComposer capsule expansion can lock to the latest turn. */
  onRegisterJumpToLatest?: ((fn: (() => void) | null) => void) | undefined;
}

export const PetStream = memo(function PetStream({
  hostId,
  pet,
  greeting,
  tone,
  messages,
  turns = [],
  permissions = [],
  status,
  error,
  hasOlder,
  hasNewer,
  loadingOlder,
  loadingNewer,
  loadOlder,
  loadNewer,
  reload,
  scrollAnchorSeq,
  setScrollAnchorSeq,
  phase,
  phaseLive,
  outbox,
  disconnectNoticeVisible,
  voice,
  onAnswerChoice,
  onAnswerPermission,
  onUpgradePermissionAndApprove,
  onCancelTurn,
  onRetryTurn,
  onCheckTurn,
  onWithdrawQueued,
  onMarkRead,
  onQuoteReply,
  onOpenProviders,
  onOpenSettings,
  onReconcileOutbox,
  onRetryOutbox,
  onDismissOutbox,
  onUsePrompt,
  searchMatchIds,
  activeSearchMsgId = null,
  stageHandlesBackdrop = false,
  onRegisterJumpToLatest,
}: PetStreamProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { peekRun, openFile } = usePetActions();
  const petStatus = usePetStatus(pet);
  const summary = usePetSummary(toPetRef(pet));
  const {
    patted,
    patTier,
    squished,
    bubble: patBubble,
    pat,
    pressHandlers,
  } = usePatReaction(summary.species.id, summary.locale, pet.appearance.customAvatar?.patLines);
  const isListening = usePetComposerListening(pet.petId);
  const isCelebrating = useTurnCelebrate(petStatus.tone === "working", petStatus.tone === "ready");
  const sanctuaryStageRef = useRef<HTMLDivElement>(null);
  const sanctuaryPose =
    petStatus.tone === "ready"
      ? isCelebrating
        ? "celebrate"
        : isListening && petStatus.pose === "idle"
          ? "listening"
          : petStatus.pose
      : petStatus.pose;
  const lightbox = useImageLightbox();
  const backdrop = usePetBackdrop(pet.petId, pet.appearance.backdropPreset);
  const [previewArtifact, setPreviewArtifact] = useState<PetArtifact | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [unseenCount, setUnseenCount] = useState(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMarkedReadSeqRef = useRef<number>(pet.lastReadSeq ?? 0);
  const lastSeenTailSeqRef = useRef<number>(0);
  const restoredAnchorPetRef = useRef<string | null>(null);

  const turnsById = useMemo(() => new Map(turns.map((turn) => [turn.turnId, turn])), [turns]);
  const messagesById = useMemo(() => new Map(messages.map((m) => [m.messageId, m])), [messages]);
  const searchMatchSet = useMemo(() => new Set(searchMatchIds ?? []), [searchMatchIds]);
  const allConversationArtifacts = useMemo(() => {
    const out: PetArtifact[] = [];
    for (const m of messages) {
      for (const a of m.artifacts) out.push(a);
    }
    return out;
  }, [messages]);
  const allConversationArtifactsRef = useRef(allConversationArtifacts);
  allConversationArtifactsRef.current = allConversationArtifacts;

  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(() => loadPetSavedScrollAnchor(pet.petId)?.atBottom ?? true);
  const [expandedRefs, setExpandedRefs] = useState<Record<string, boolean>>({});
  const [rawUserMsgIds, setRawUserMsgIds] = useState<Record<string, boolean>>({});
  const [revealedTouchId, setRevealedTouchId] = useState<string | null>(null);
  const [answeringChoice, setAnsweringChoice] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [viewportBucket, setViewportBucket] = useState("wide");
  const prevFirstKeyRef = useRef<string | null>(null);
  const prevScrollHeightRef = useRef<number>(0);
  const autoReadDoneRef = useRef<Set<string>>(new Set());
  const mountHighWaterRef = useRef<{ petId: string; seeded: boolean; maxSeq: number }>({
    petId: pet.petId,
    seeded: false,
    maxSeq: 0,
  });
  const [initialMaxSeq, setInitialMaxSeq] = useState<number>(Number.MAX_SAFE_INTEGER);
  const initialSeqPetRef = useRef<string>(pet.petId);
  const initialSeqSeededRef = useRef(false);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopyMessage = useCallback(
    (msg: PetPublicMessage) => {
      void writeClipboardText(msg.text).then((ok) => {
        if (!ok) {
          api.overlays.toast(t("common.copyFailed"), { kind: "err" });
          return;
        }
        triggerHaptic(api.platform, api.ui, "light");
        setCopiedMsgId(msg.messageId);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedMsgId(null), 1600);
      });
    },
    [api.overlays, api.platform, api.ui, t],
  );

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const tier = document.documentElement.dataset.tier || "wide";
      const bucket = `${tier}:${Math.max(1, Math.round(el.clientWidth / 160))}`;
      setViewportBucket(bucket);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const visibleMessages = useMemo(() => filterVisibleStreamMessages(messages), [messages]);

  // Defensively filter outbox items already represented by persisted messages in the stream.
  const visibleOutbox = useMemo(() => {
    if (outbox.length === 0) return outbox;
    const cmdIds = new Set<string>();
    const msgIds = new Set<string>();
    const answeredMsgIds = new Set<string>();
    for (const m of messages) {
      if (m.clientCommandId) cmdIds.add(m.clientCommandId);
      msgIds.add(m.messageId);
      if (m.choices?.some((c) => c.chosen)) answeredMsgIds.add(m.messageId);
    }
    return outbox.filter((item) => {
      if (cmdIds.has(item.commandId)) return false;
      const receiptMsgId = typeof item.receipt?.result?.messageId === "string" ? item.receipt.result.messageId : null;
      if (receiptMsgId && msgIds.has(receiptMsgId)) return false;
      if (
        item.commandType === "pet.choice.answer" &&
        item.status === "accepted" &&
        typeof item.payload.messageId === "string" &&
        answeredMsgIds.has(item.payload.messageId)
      ) {
        return false;
      }
      return true;
    });
  }, [messages, outbox]);

  const items = useMemo<VirtualStreamItem[]>(() => {
    const out: VirtualStreamItem[] = [];
    const lastIdx = visibleMessages.length - 1;
    let prevDay: string | null = null;
    for (let i = 0; i < visibleMessages.length; i++) {
      const msg = visibleMessages[i];
      if (!msg) continue;
      const day = dayKey(msg.createdAt);
      if (day !== prevDay) {
        prevDay = day;
        out.push({ kind: "date", key: `day:${day}:${msg.messageId}`, at: msg.createdAt });
      }
      const prev = visibleMessages[i - 1];
      const next = visibleMessages[i + 1];
      const prevHasAttachments =
        prev !== undefined && (prev.choices.length > 0 || prev.artifacts.length > 0 || prev.refs.length > 0);
      const curHasAttachments = msg.choices.length > 0 || msg.artifacts.length > 0 || msg.refs.length > 0;
      const groupPrev =
        prev !== undefined &&
        msg.role !== "system" &&
        prev.role === msg.role &&
        dayKey(prev.createdAt) === day &&
        !prevHasAttachments;
      const groupNext =
        next !== undefined &&
        msg.role !== "system" &&
        next.role === msg.role &&
        dayKey(next.createdAt) === day &&
        !curHasAttachments;
      out.push({
        kind: "message",
        key: msg.messageId,
        message: msg,
        groupPrev,
        groupNext,
        isTrailingUser: i === lastIdx && msg.role === "user",
      });
    }
    return out;
  }, [visibleMessages]);

  const tabHidden = useTabHidden();
  const getRowCacheKey = useCallback(
    (rowKey: string) => `${hostId ?? "local"}::${pet.petId}::${viewportBucket}::${rowKey}`,
    [hostId, pet.petId, viewportBucket],
  );
  const getRowCacheKeyRef = useRef(getRowCacheKey);
  getRowCacheKeyRef.current = getRowCacheKey;
  const cssZoom = useCssZoom();
  const cssZoomRef = useRef(cssZoom);
  cssZoomRef.current = cssZoom;
  const atBottomRef = useRef(atBottom);
  atBottomRef.current = atBottom;
  const listRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const marginMeasuredRef = useRef<{ cssZoom: number; hasOlder: boolean } | null>(null);
  const programmaticScrollAtRef = useRef(0);
  const virtScrollWriteAtRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const lastAutoOlderAtRef = useRef(0);
  const lastAutoNewerAtRef = useRef(0);
  const loadingOlderInFlightRef = useRef(false);
  const loadingNewerInFlightRef = useRef(false);
  const showOlderLoading = useDelayedPending(loadingOlder, 180);
  const showNewerLoading = useDelayedPending(loadingNewer, 180);
  const measuredKeysRef = useRef<{ petId: string; keys: Set<string | number | bigint> }>({
    petId: pet.petId,
    keys: new Set(),
  });
  if (measuredKeysRef.current.petId !== pet.petId) {
    measuredKeysRef.current = { petId: pet.petId, keys: new Set() };
    prevScrollTopRef.current = 0;
    lastAutoOlderAtRef.current = 0;
    lastAutoNewerAtRef.current = 0;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure scrollMargin when zoom, older pager, or initial list mount changes
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = scrollRef.current;
    if (!list || !scroller || tabHidden) return;
    let deferredMeasure = false;
    const measureMargin = () => {
      if (isKeyboardAnimating() || isComposerMorphing()) {
        deferredMeasure = true;
        return;
      }
      if (scroller.clientHeight <= 0) return;
      const visualOffset = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const next = Math.max(0, Math.round(visualOffset / cssZoomRef.current + scroller.scrollTop));
      marginMeasuredRef.current = { cssZoom: cssZoomRef.current, hasOlder };
      setScrollMargin((prev) => (Math.abs(prev - next) > 1 ? next : prev));
    };
    const prevMeasured = marginMeasuredRef.current;
    const needsSyncMeasure =
      !prevMeasured ||
      prevMeasured.cssZoom !== cssZoom ||
      prevMeasured.hasOlder !== hasOlder ||
      typeof ResizeObserver === "undefined";
    if (needsSyncMeasure) {
      measureMargin();
    }
    const stopKeyboardAnim = subscribeKeyboardAnimating((animating) => {
      if (!animating && deferredMeasure) {
        deferredMeasure = false;
        measureMargin();
      }
    });
    if (typeof ResizeObserver === "undefined") return stopKeyboardAnim;
    const ro = new ResizeObserver(measureMargin);
    ro.observe(scroller);
    let sib = list.previousElementSibling;
    while (sib) {
      ro.observe(sib);
      sib = sib.previousElementSibling;
    }
    return () => {
      stopKeyboardAnim();
      ro.disconnect();
    };
  }, [cssZoom, hasOlder, items.length, tabHidden]);

  const scrollToFn = useCallback<typeof elementScroll>((offset, options, instance) => {
    const now = Date.now();
    programmaticScrollAtRef.current = now;
    virtScrollWriteAtRef.current = now;
    elementScroll(offset, options, instance);
  }, []);

  const estimatePetRow = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item) return 96;
      if (item.kind === "date") return 38;
      const cached = ROW_HEIGHT_CACHE.get(getRowCacheKey(item.key));
      if (cached) return cached;
      const w =
        scrollRef.current?.clientWidth || (typeof window !== "undefined" ? Math.min(720, window.innerWidth) : 640);
      const lineW = Math.max(200, Math.min(680, w - 48));
      const text = item.message.text;
      const sampleLen = Math.min(text.length, 200);
      let cjk = 0;
      for (let i = 0; i < sampleLen; i++) {
        const c = text.charCodeAt(i);
        if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
      }
      const avgPx = 8.2 + (sampleLen > 0 ? (cjk / sampleLen) * 7.2 : 0);
      const cpl = Math.max(12, Math.floor(lineW / avgPx));
      const lines = Math.min(36, Math.max(1, Math.ceil(text.length / cpl)));
      return Math.max(56, Math.min(820, 48 + lines * 22));
    },
    [getRowCacheKey, items],
  );

  const initialPetOffset = useCallback(() => {
    const el = scrollRef.current;
    const curTop = el?.scrollTop ?? 0;
    if (curTop > 0) return curTop;
    if (!atBottomRef.current || items.length === 0) return 0;
    let total = 0;
    for (let i = 0; i < items.length; i++) total += estimatePetRow(i);
    const ch = el?.clientHeight || (typeof window !== "undefined" ? Math.max(360, window.innerHeight - 180) : 640);
    return Math.max(0, total - ch);
  }, [estimatePetRow, items.length]);

  const virtualizer = useVirtualizer({
    count: items.length,
    enabled: !tabHidden,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => items[index]?.key ?? index,
    measureElement: (el, entry, instance) => {
      const zoom = cssZoomRef.current || 1;
      let h: number;
      if (entry?.borderBoxSize?.[0]) {
        h = entry.borderBoxSize[0].blockSize;
      } else {
        if (!entry) {
          const idx = instance.indexFromElement(el);
          const key = instance.options.getItemKey(idx);
          const cached = instance.itemSizeCache.get(key);
          if (cached !== undefined) return cached;
        }
        const rectH = el.getBoundingClientRect().height / zoom;
        h = rectH > 0 ? rectH : (el as HTMLElement).offsetHeight;
      }
      const rowKey = (el as HTMLElement).dataset?.rowKey;
      if (h > 0 && rowKey) setCachedHeight(getRowCacheKeyRef.current(rowKey), Math.round(h));
      return h;
    },
    estimateSize: estimatePetRow,
    initialOffset: initialPetOffset,
    scrollMargin,
    overscan: 6,
    anchorTo: "end",
    scrollEndThreshold: -1,
    scrollToFn,
  });

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const scroller = scrollRef.current;
    if (!scroller || tabHidden || scroller.clientHeight <= 0 || atBottomRef.current) return false;
    const scrollOffset = instance.scrollOffset ?? 0;
    const isFirstMeasure = !measuredKeysRef.current.keys.has(item.key);
    measuredKeysRef.current.keys.add(item.key);
    const shouldAdjust = isFirstMeasure ? item.start < scrollOffset : item.end <= scrollOffset + 1;
    if (shouldAdjust) {
      const now = Date.now();
      programmaticScrollAtRef.current = now;
      virtScrollWriteAtRef.current = now;
    }
    return shouldAdjust;
  };

  // Seed animation high-water mark so only live post-hydration arrivals animate in.
  useEffect(() => {
    if (initialSeqPetRef.current !== pet.petId) {
      initialSeqPetRef.current = pet.petId;
      initialSeqSeededRef.current = false;
      setInitialMaxSeq(Number.MAX_SAFE_INTEGER);
    }
    if (!initialSeqSeededRef.current && status !== "loading") {
      initialSeqSeededRef.current = true;
      const maxSeq = visibleMessages.reduce((m, r) => Math.max(m, r.seq), 0);
      setInitialMaxSeq(maxSeq);
    }
  }, [pet.petId, status, visibleMessages]);

  // Auto-read ONLY newly arrived post-mount final pet answers when autoReadReplies is enabled
  useEffect(() => {
    if (mountHighWaterRef.current.petId !== pet.petId) {
      mountHighWaterRef.current = { petId: pet.petId, seeded: false, maxSeq: 0 };
    }
    if (!mountHighWaterRef.current.seeded) {
      if (status === "loading") return;
      const initialMax = visibleMessages.reduce((m, r) => Math.max(m, r.seq), 0);
      mountHighWaterRef.current = { petId: pet.petId, seeded: true, maxSeq: initialMax };
      return;
    }
    if (!voice.autoReadReplies || voice.inQuietHours || visibleMessages.length === 0) return;
    const last = visibleMessages[visibleMessages.length - 1];
    if (!last || last.seq <= mountHighWaterRef.current.maxSeq) return;
    mountHighWaterRef.current.maxSeq = last.seq;
    if (last.role !== "pet" || last.intent !== "answer") return;
    if (autoReadDoneRef.current.has(last.messageId)) return;
    autoReadDoneRef.current.add(last.messageId);
    if (autoReadDoneRef.current.size > 120) {
      const first = autoReadDoneRef.current.values().next().value;
      if (first) autoReadDoneRef.current.delete(first);
    }
    const plain = stripMarkdownForSpeech(last.text);
    if (plain.trim()) void voice.speak(last.messageId, plain);
  }, [pet.petId, status, visibleMessages, voice]);

  // Sync scroll baselines after item commits; TanStack Virtual (`anchorTo: "end"`) owns prepend anchoring
  // and iOS `_holdOffset` so we never double-write `scrollTop` during native touch momentum.
  useLayoutEffect(() => {
    if (tabHidden) return;
    const el = scrollRef.current;
    prevFirstKeyRef.current = items[0]?.key ?? null;
    if (el) {
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
    }
  }, [items, tabHidden]);

  // Clean up timers on unmount
  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  // Restore persisted per-Pet reading scroll position synchronously before paint on mount / Pet switch
  useLayoutEffect(() => {
    if (restoredAnchorPetRef.current === pet.petId) return;
    if (items.length === 0) return;
    restoredAnchorPetRef.current = pet.petId;
    lastMarkedReadSeqRef.current = pet.lastReadSeq ?? 0;
    lastSeenTailSeqRef.current = visibleMessages.at(-1)?.seq ?? 0;
    setUnseenCount(0);
    if (scrollAnchorSeq !== null) return;
    const saved = loadPetSavedScrollAnchor(pet.petId);
    if (saved && !saved.atBottom && saved.seq !== null) {
      const idx = items.findIndex((it) => it.kind === "message" && it.message.seq === saved.seq);
      if (idx >= 0) {
        setAtBottom(false);
        virtualizer.scrollToIndex(idx, { align: "center" });
        return;
      }
    }
    setAtBottom(true);
  }, [items, pet.lastReadSeq, pet.petId, scrollAnchorSeq, virtualizer, visibleMessages]);

  // Preserve last rendered virtual slice across KeepAliveStage hides so message rows, Markdown
  // trees, and GenUI cards never unmount/remount on Workbench <-> Pet switches (mirrors Thread.tsx).
  const lastValidItemsRef = useRef<VirtualItem[]>([]);
  const lastTotalSizeRef = useRef(0);
  const lastVirtualPetIdRef = useRef(pet.petId);
  if (lastVirtualPetIdRef.current !== pet.petId) {
    lastVirtualPetIdRef.current = pet.petId;
    lastValidItemsRef.current = [];
    lastTotalSizeRef.current = 0;
  }

  const liveVirtualItems = virtualizer.getVirtualItems();
  const liveTotalVirtualSize = virtualizer.getTotalSize();
  if (liveVirtualItems.length > 0 && !tabHidden) {
    lastValidItemsRef.current = liveVirtualItems;
    lastTotalSizeRef.current = liveTotalVirtualSize;
  }
  const vItems =
    liveVirtualItems.length > 0 ? liveVirtualItems : lastValidItemsRef.current.filter((vi) => vi.index < items.length);
  const totalVirtualSize =
    liveVirtualItems.length > 0 ? liveTotalVirtualSize : Math.max(liveTotalVirtualSize, lastTotalSizeRef.current);

  // Keep pinned to bottom when new tail messages, outbox items, permissions, or measured heights settle
  const lastPinSnapRef = useRef<{
    itemsLen: number;
    outboxLen: number;
    permsLen: number;
    phase: PetStreamPhase | null;
    totalVirtualSize: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (tabHidden) return;
    if (!atBottom || hasNewer || scrollAnchorSeq !== null) {
      lastPinSnapRef.current = null;
      return;
    }
    if (isKeyboardAnimating()) return;
    const el = scrollRef.current;
    if (!el) return;
    const prev = lastPinSnapRef.current;
    if (
      prev &&
      prev.itemsLen === items.length &&
      prev.outboxLen === visibleOutbox.length &&
      prev.permsLen === permissions.length &&
      prev.phase === phase &&
      prev.totalVirtualSize === totalVirtualSize &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - 2
    ) {
      return;
    }
    lastPinSnapRef.current = {
      itemsLen: items.length,
      outboxLen: visibleOutbox.length,
      permsLen: permissions.length,
      phase,
      totalVirtualSize,
    };
    programmaticScrollAtRef.current = Date.now();
    el.scrollTop = el.scrollHeight;
  }, [
    atBottom,
    hasNewer,
    items.length,
    permissions.length,
    phase,
    scrollAnchorSeq,
    tabHidden,
    totalVirtualSize,
    visibleOutbox.length,
  ]);

  const syncScrollEdges = useCallback((el: HTMLDivElement | null) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    if (!el || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + 4) {
      delete wrap.dataset.scrollTop;
      delete wrap.dataset.scrollBottom;
      return;
    }
    if (el.scrollTop > 4) wrap.dataset.scrollTop = "true";
    else delete wrap.dataset.scrollTop;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 6) wrap.dataset.scrollBottom = "true";
    else delete wrap.dataset.scrollBottom;
  }, []);

  // Keep bottom-anchored synchronously when tail images, live phase cards, or rich embeds grow.
  useLayoutEffect(() => {
    const inner = innerRef.current;
    const el = scrollRef.current;
    if (!inner || !el || tabHidden || typeof ResizeObserver === "undefined") return;
    syncScrollEdges(el);
    const ro = new ResizeObserver(() => {
      if (
        !isKeyboardAnimating() &&
        !isComposerMorphing() &&
        atBottomRef.current &&
        !hasNewer &&
        scrollAnchorSeq === null &&
        el.clientHeight > 0
      ) {
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (gap > 1) {
          programmaticScrollAtRef.current = Date.now();
          el.scrollTop = el.scrollHeight;
        }
      }
      syncScrollEdges(el);
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasNewer, scrollAnchorSeq, syncScrollEdges, tabHidden]);

  // Track unseen incoming messages while scrolled up & auto mark-read when viewing tail
  useEffect(() => {
    const tailSeq = visibleMessages.at(-1)?.seq ?? 0;
    if (tailSeq <= 0) return;
    if (atBottom && !hasNewer) {
      setUnseenCount(0);
      lastSeenTailSeqRef.current = Math.max(lastSeenTailSeqRef.current, tailSeq);
      if (onMarkRead && !tabHidden && tailSeq > Math.max(lastMarkedReadSeqRef.current, pet.lastReadSeq ?? 0)) {
        lastMarkedReadSeqRef.current = tailSeq;
        void onMarkRead(tailSeq);
      }
    } else if (tailSeq > lastSeenTailSeqRef.current && lastSeenTailSeqRef.current > 0) {
      const newlyArrived = visibleMessages.filter((r) => r.seq > lastSeenTailSeqRef.current && r.role === "pet").length;
      if (newlyArrived > 0) {
        setUnseenCount((c) => c + newlyArrived);
      }
      lastSeenTailSeqRef.current = tailSeq;
    }
  }, [atBottom, hasNewer, onMarkRead, pet.lastReadSeq, tabHidden, visibleMessages]);

  const jumpToMessageById = useCallback(
    (messageId: string) => {
      const idx = items.findIndex((it) => it.kind === "message" && it.message.messageId === messageId);
      if (idx < 0) return;
      virtualizer.scrollToIndex(idx, { align: "center" });
      setHighlightedMsgId(messageId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightedMsgId(null), 1800);
    },
    [items, virtualizer],
  );

  // Honor active in-conversation search navigation
  useEffect(() => {
    if (!activeSearchMsgId || items.length === 0) return;
    const idx = items.findIndex((it) => it.kind === "message" && it.message.messageId === activeSearchMsgId);
    if (idx >= 0) {
      virtualizer.scrollToIndex(idx, { align: "center" });
    }
  }, [activeSearchMsgId, items, virtualizer]);

  // Honor scrollAnchorSeq jump requests
  useEffect(() => {
    if (scrollAnchorSeq === null || items.length === 0) return;
    const idx = items.findIndex((it) => it.kind === "message" && it.message.seq === scrollAnchorSeq);
    if (idx >= 0) {
      const found = items[idx];
      const targetMsgId = found?.kind === "message" ? found.message.messageId : null;
      virtualizer.scrollToIndex(idx, { align: "center" });
      if (targetMsgId) {
        setHighlightedMsgId(targetMsgId);
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => setHighlightedMsgId(null), 1800);
      }
      setScrollAnchorSeq(null);
    }
  }, [items, scrollAnchorSeq, setScrollAnchorSeq, virtualizer]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const pendingScrollAnchorRef = useRef<{ petId: string; anchor: PetSavedScrollAnchor } | null>(null);
  const scrollAnchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushPendingScrollAnchor = useCallback(() => {
    if (scrollAnchorTimerRef.current) {
      clearTimeout(scrollAnchorTimerRef.current);
      scrollAnchorTimerRef.current = null;
    }
    const pending = pendingScrollAnchorRef.current;
    if (!pending) return;
    pendingScrollAnchorRef.current = null;
    savePetScrollAnchor(pending.petId, pending.anchor);
  }, []);

  useEffect(() => {
    if (tabHidden) flushPendingScrollAnchor();
  }, [flushPendingScrollAnchor, tabHidden]);

  useEffect(() => {
    const onHide = () => flushPendingScrollAnchor();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      flushPendingScrollAnchor();
    };
  }, [flushPendingScrollAnchor]);

  const scrollAnchorPetIdRef = useRef(pet.petId);
  if (scrollAnchorPetIdRef.current !== pet.petId) {
    scrollAnchorPetIdRef.current = pet.petId;
    flushPendingScrollAnchor();
  }

  const triggerLoadOlder = useCallback(
    async (manual = false) => {
      if (loadingOlder || loadingOlderInFlightRef.current || !hasOlder) return;
      loadingOlderInFlightRef.current = true;
      try {
        await loadOlder();
        if (!manual) lastAutoOlderAtRef.current = Date.now();
      } finally {
        loadingOlderInFlightRef.current = false;
      }
    },
    [hasOlder, loadOlder, loadingOlder],
  );

  const triggerLoadNewer = useCallback(
    async (manual = false) => {
      if (loadingNewer || loadingNewerInFlightRef.current || !hasNewer) return;
      loadingNewerInFlightRef.current = true;
      try {
        await loadNewer();
        if (!manual) lastAutoNewerAtRef.current = Date.now();
      } finally {
        loadingNewerInFlightRef.current = false;
      }
    },
    [hasNewer, loadNewer, loadingNewer],
  );

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prevSh = prevScrollHeightRef.current;
    const curSh = el.scrollHeight;
    const curTop = el.scrollTop;
    const scrollDelta = curTop - prevScrollTopRef.current;
    prevScrollTopRef.current = curTop;
    const maxTop = Math.max(0, curSh - el.clientHeight);
    const distFromBottom = curSh - curTop - el.clientHeight;
    const grewWithoutUpwardScroll = atBottomRef.current && prevSh > 0 && curSh > prevSh + 1;
    const kbWriteAt = Number(el.dataset.kbScrollWriteAt || 0);
    const now = Date.now();
    const isProgrammatic = now - programmaticScrollAtRef.current <= 120 || (kbWriteAt > 0 && now - kbWriteAt <= 160);
    const nearBottom = distFromBottom < 68 || ((grewWithoutUpwardScroll || isProgrammatic) && atBottomRef.current);
    setAtBottom(nearBottom);
    if (nearBottom) setUnseenCount(0);
    prevScrollHeightRef.current = curSh;
    syncScrollEdges(el);

    // Debounce localStorage scroll anchor writes so scrolling never blocks frames on synchronous I/O.
    const vList = virtualizer.getVirtualItems();
    const midVirtual = vList[Math.floor(vList.length / 2)];
    const midItem = midVirtual ? itemsRef.current[midVirtual.index] : null;
    const anchorSeq = midItem?.kind === "message" ? midItem.message.seq : null;
    pendingScrollAnchorRef.current = {
      petId: pet.petId,
      anchor: {
        seq: nearBottom ? null : anchorSeq,
        atBottom: nearBottom,
        updatedAt: now,
      },
    };
    if (!scrollAnchorTimerRef.current) {
      scrollAnchorTimerRef.current = setTimeout(flushPendingScrollAnchor, 250);
    }

    if (isProgrammatic || el.clientHeight <= 0 || maxTop <= 4) return;
    const edgePx = Math.min(
      Math.min(300, Math.max(140, Math.round(el.clientHeight * 0.28))),
      Math.max(48, Math.round(maxTop * 0.45)),
    );
    if (
      scrollDelta < -0.5 &&
      curTop <= edgePx &&
      hasOlder &&
      !loadingOlder &&
      now - lastAutoOlderAtRef.current >= 380
    ) {
      void triggerLoadOlder(false);
    } else if (
      scrollDelta > 0.5 &&
      distFromBottom <= edgePx &&
      hasNewer &&
      !loadingNewer &&
      now - lastAutoNewerAtRef.current >= 380
    ) {
      void triggerLoadNewer(false);
    }
  }, [
    flushPendingScrollAnchor,
    hasNewer,
    hasOlder,
    loadingNewer,
    loadingOlder,
    pet.petId,
    syncScrollEdges,
    triggerLoadNewer,
    triggerLoadOlder,
    virtualizer,
  ]);

  const jumpToLatest = useCallback(() => {
    setUnseenCount(0);
    if (hasNewer) {
      void reload(true);
      return;
    }
    setAtBottom(true);
    atBottomRef.current = true;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0 || isKeyboardAnimating()) return;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxTop - el.scrollTop <= 1) return;
    programmaticScrollAtRef.current = Date.now();
    el.scrollTop = el.scrollHeight;
  }, [hasNewer, reload]);

  useEffect(() => {
    if (!onRegisterJumpToLatest) return;
    onRegisterJumpToLatest(jumpToLatest);
    return () => onRegisterJumpToLatest(null);
  }, [jumpToLatest, onRegisterJumpToLatest]);

  useEffect(() => {
    if (tabHidden) return;
    return subscribeKeyboardAnimating((animating) => {
      if (animating || !atBottomRef.current || hasNewer || scrollAnchorSeq !== null) return;
      const el = scrollRef.current;
      if (!el || el.clientHeight <= 0) return;
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
        programmaticScrollAtRef.current = Date.now();
        el.scrollTop = el.scrollHeight;
      }
    });
  }, [hasNewer, scrollAnchorSeq, tabHidden]);

  const measureEl = virtualizer.measureElement;

  const handleOpenImage = useCallback(
    (url: string, label: string) => {
      lightbox?.open([{ id: url, name: label, previewUrl: url }], 0);
    },
    [lightbox],
  );

  const handleMarkdownLink = useCallback(
    (href: string, msgArtifacts: readonly PetArtifact[]) => {
      const trimmed = href.trim();
      const matchArtifact = (needle: string): PetArtifact | undefined => {
        const clean = needle
          .replace(/^\.\//, "")
          .replace(/^artifacts\//, "")
          .trim()
          .toLowerCase();
        if (!clean) return undefined;
        return (
          msgArtifacts.find((a) => a.name.toLowerCase() === clean || a.artifactId.toLowerCase() === clean) ??
          allConversationArtifactsRef.current.find(
            (a) => a.name.toLowerCase() === clean || a.artifactId.toLowerCase() === clean,
          )
        );
      };
      if (/^artifact:/i.test(trimmed)) {
        const found = matchArtifact(trimmed.slice("artifact:".length));
        if (found) {
          setPreviewArtifact(found);
          return;
        }
      }
      if (isSafeRamulusHref(trimmed)) {
        if (
          openRamulusUri(api, trimmed, {
            artifacts: [...msgArtifacts, ...allConversationArtifactsRef.current],
            onPreviewArtifact: (art) => setPreviewArtifact(art),
          })
        ) {
          return;
        }
      }
      if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
        const found = matchArtifact(trimmed);
        if (found) {
          setPreviewArtifact(found);
          return;
        }
        openFile(trimmed, { petId: pet.petId });
        return;
      }
      void openExternalUrl(trimmed);
    },
    [api, openFile, pet.petId],
  );

  const handleOpenPetFile = useCallback(
    (path: string, line?: number, opts?: { endLine?: number | undefined; workspaceId?: string | undefined }) => {
      openFile(path, {
        petId: pet.petId,
        ...(line !== undefined ? { line } : {}),
        ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      });
    },
    [openFile, pet.petId],
  );
  const handleExternalLink = useCallback((href: string) => void openExternalUrl(href), []);
  const handleClipboardCopy = useCallback((txt: string) => void writeClipboardText(txt), []);
  const handleExpandRefs = useCallback((messageId: string) => {
    setExpandedRefs((prev) => ({ ...prev, [messageId]: true }));
  }, []);
  const handleToggleRawUserMsg = useCallback((messageId: string) => {
    setRawUserMsgIds((prev) => ({ ...prev, [messageId]: !prev[messageId] }));
  }, []);
  const handlePeekRun = useCallback(
    (turnId: string | null) => {
      if (turnId) peekRun(turnId, pet.petId);
    },
    [peekRun, pet.petId],
  );
  const handleOpenMessageRef = useCallback(
    (ref: PetMessageRef) => {
      openPetMessageRef(api, ref, api.host);
    },
    [api],
  );

  const openMessageContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLElement>, msg: PetPublicMessage, linkedTurn: PetTurn | null) => {
      if (e.shiftKey || isTouchContextMenu(e.nativeEvent)) return;
      const target = e.target as Element;
      if (target.closest("a,input,textarea")) return;
      e.preventDefault();
      const selText = window.getSelection()?.toString().trim() ?? "";
      const parsed = parseQuotedMessage(msg.text);
      const cleanBody = parsed.body || msg.text;
      const authorName = msg.role === "user" ? t("pet.stream.you") : pet.name;
      const menuItems: MenuItem[] = [];

      if (selText) {
        menuItems.push({
          label: t("pet.stream.copySelection"),
          icon: "copy",
          run: () => void writeClipboardText(selText),
        });
        if (onQuoteReply) {
          menuItems.push({
            label: t("pet.stream.quoteSelection"),
            icon: "reply",
            run: () =>
              onQuoteReply({
                messageId: msg.messageId,
                author: authorName,
                excerpt: buildQuoteExcerpt(selText),
              }),
          });
        }
        menuItems.push({ sep: true });
      }

      menuItems.push({
        label: t("common.copy"),
        icon: "copy",
        run: () => handleCopyMessage(msg),
      });

      if (onQuoteReply) {
        menuItems.push({
          label: t("pet.stream.quoteReply"),
          icon: "reply",
          run: () =>
            onQuoteReply({
              messageId: msg.messageId,
              author: authorName,
              excerpt: buildQuoteExcerpt(cleanBody || msg.artifacts[0]?.name || ""),
            }),
        });
      }

      if (msg.role === "user") {
        menuItems.push({
          label: t("pet.stream.editInComposer"),
          icon: "edit",
          run: () => onUsePrompt(cleanBody),
        });
        if (linkedTurn?.status === "queued" && onWithdrawQueued) {
          menuItems.push({
            label: t("pet.stream.withdrawQueued"),
            icon: "undo",
            run: () => void onWithdrawQueued(linkedTurn.turnId, cleanBody),
          });
        }
      }

      if (msg.turnId) {
        menuItems.push({ sep: true });
        menuItems.push({
          label: t("pet.turn.detail"),
          icon: "inspect",
          run: () => peekRun(msg.turnId, pet.petId),
        });
      }

      if (msg.role === "pet" && voice.ttsEnabled) {
        const isSpeaking = voice.speakingMessageId === msg.messageId;
        menuItems.push({
          label: isSpeaking ? t("pet.voice.stop") : t("pet.voice.play"),
          icon: isSpeaking ? "mute" : "volume",
          run: () => {
            if (isSpeaking) voice.stopSpeaking();
            else void voice.speak(msg.messageId, stripMarkdownForSpeech(cleanBody));
          },
        });
      }

      api.overlays.menu(e.currentTarget, menuItems, { point: { x: e.clientX, y: e.clientY } });
    },
    [
      api.overlays,
      handleCopyMessage,
      onQuoteReply,
      onUsePrompt,
      onWithdrawQueued,
      peekRun,
      pet.name,
      pet.petId,
      t,
      voice,
    ],
  );

  const handlePickChoice = useCallback(
    async (msg: PetPublicMessage, choiceId: string) => {
      const key = `${msg.messageId}:${choiceId}`;
      setAnsweringChoice(key);
      try {
        await onAnswerChoice(msg.messageId, choiceId);
      } finally {
        setAnsweringChoice(null);
      }
    },
    [onAnswerChoice],
  );

  const toggleTouchMeta = useCallback((messageId: string) => {
    setRevealedTouchId((cur) => (cur === messageId ? null : messageId));
  }, []);

  const trimmedGreeting = greeting?.trim() ?? "";
  const openingGreeting =
    trimmedGreeting && (trimmedGreeting !== DEFAULT_PET_PERSONA.greeting || pet.name === DEFAULT_PET_PERSONA.name)
      ? trimmedGreeting
      : t("pet.hello", { name: pet.name });
  const trimmedTone = tone?.trim() ?? "";
  const palette = resolvePetPalette(pet.appearance);
  const bubbleTone = useMemo(() => resolvePetBubbleTone(palette), [palette]);
  const isEmpty = visibleMessages.length === 0 && visibleOutbox.length === 0 && status !== "loading";
  usePetGaze(sanctuaryStageRef, isEmpty);

  useLayoutEffect(() => {
    if (isEmpty) {
      syncScrollEdges(null);
    } else {
      syncScrollEdges(scrollRef.current);
    }
  }, [isEmpty, syncScrollEdges]);

  return (
    <div
      ref={wrapRef}
      className={`pet-stream-wrap${backdrop.preset !== "none" ? " has-backdrop" : ""}${isEmpty ? " is-empty" : ""}`}
      data-backdrop={backdrop.preset}
      style={
        {
          "--pet-tint": palette.coat,
          "--pet-tint-2": palette.accent,
          ...(bubbleTone
            ? {
                "--pet-bubble-light-bg": bubbleTone.light.bg,
                "--pet-bubble-light-ink": bubbleTone.light.ink,
                "--pet-bubble-light-border": bubbleTone.light.border,
                "--pet-bubble-light-accent": bubbleTone.light.accent,
                "--pet-bubble-dark-bg": bubbleTone.dark.bg,
                "--pet-bubble-dark-ink": bubbleTone.dark.ink,
                "--pet-bubble-dark-border": bubbleTone.dark.border,
                "--pet-bubble-dark-accent": bubbleTone.dark.accent,
              }
            : {}),
          "--pet-bg-opacity": backdrop.style.opacity,
          "--pet-bg-blur": `${backdrop.style.blur}px`,
        } as CSSProperties
      }
    >
      {!stageHandlesBackdrop && backdrop.preset !== "none" ? (
        <div
          className="pet-backdrop-layer"
          data-preset={backdrop.preset}
          aria-hidden="true"
          style={
            backdrop.preset === "custom" && backdrop.customUrl
              ? { backgroundImage: `url("${backdrop.customUrl}")` }
              : undefined
          }
        />
      ) : null}
      {disconnectNoticeVisible ? (
        <div className="pet-reconnect-banner" role="status">
          <span className="pet-reconnect-banner-left">
            <Icon name="reload" cls="xs" />
            <span>{t("pet.reconnect.notice")}</span>
          </span>
          <button type="button" className="btn sm" onClick={() => void reload(true)}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="pet-reconnect-banner" role="alert">
          <span className="pet-reconnect-banner-left">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </span>
          <button type="button" className="btn sm" onClick={() => void reload(true)}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className={`pet-stream-scroll${isEmpty ? " is-empty" : ""}`}
        data-pin={atBottom ? "latest" : "reading"}
        onScroll={handleScroll}
      >
        <div ref={innerRef} className={`pet-stream-inner${isEmpty ? " is-empty" : ""}`}>
          {hasOlder ? (
            <div className="pet-stream-pager" data-state={showOlderLoading ? "loading" : "idle"}>
              <div className="pet-stream-pager-rail">
                <button
                  type="button"
                  className="pet-stream-pager-pill"
                  disabled={loadingOlder}
                  aria-busy={loadingOlder || undefined}
                  onClick={() => void triggerLoadOlder(true)}
                >
                  {showOlderLoading ? (
                    <span className="pet-stream-pager-dots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                  ) : (
                    <Icon name="arrowUp" cls="xs" />
                  )}
                  <span>{showOlderLoading ? t("conv.loading") : t("pet.stream.loadOlder")}</span>
                </button>
              </div>
            </div>
          ) : null}

          {isEmpty ? (
            <section
              className="pet-empty-chat"
              aria-label={pet.name}
              style={{ "--pet-tint": palette.coat, "--pet-tint-2": palette.accent } as CSSProperties}
            >
              <div ref={sanctuaryStageRef} className="pet-empty-stage">
                <div className="pet-empty-aura" aria-hidden="true" />
                <button
                  type="button"
                  className="pet-sanctuary-avatar"
                  aria-label={`${pet.name} · ${t("pet.pat")}`}
                  {...pressHandlers}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    pat();
                  }}
                >
                  <PetAvatar
                    petId={pet.petId}
                    appearance={pet.appearance}
                    state={sanctuaryPose}
                    size={92}
                    patted={patted}
                    patTier={patTier}
                    squished={squished}
                    motion="hero"
                  />
                </button>
                {patBubble ? (
                  <span className="pet-pat-bubble" role="status">
                    {patBubble}
                  </span>
                ) : null}
              </div>
              <div className="pet-empty-copy">
                <h2 className="pet-empty-name">{pet.name}</h2>
                <p className="pet-empty-greeting">{openingGreeting}</p>
                {trimmedTone ? <span className="pet-empty-tone">{trimmedTone}</span> : null}
              </div>
            </section>
          ) : null}

          {items.length > 0 ? (
            <div
              ref={listRef}
              style={{
                height: `${totalVirtualSize}px`,
                width: "100%",
                position: "relative",
              }}
            >
              {vItems.map((vItem) => {
                const item = items[vItem.index];
                if (!item) return null;

                if (item.kind === "date") {
                  return (
                    <div
                      key={item.key}
                      data-index={vItem.index}
                      data-row-key={item.key}
                      ref={measureEl}
                      className="pet-vrow is-date"
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        transform: `translateY(${vItem.start - virtualizer.options.scrollMargin}px)`,
                      }}
                    >
                      <div className="pet-date-marker" aria-hidden="true">
                        {formatDayDivider(item.at, locale, t)}
                      </div>
                    </div>
                  );
                }

                const { message: msg, groupPrev, groupNext, isTrailingUser } = item;
                const linkedTurn = msg.turnId ? (turnsById.get(msg.turnId) ?? null) : null;
                const originMsg = linkedTurn?.originMessageId
                  ? (messagesById.get(linkedTurn.originMessageId) ?? null)
                  : null;
                const answeringChoiceId =
                  answeringChoice && answeringChoice.startsWith(`${msg.messageId}:`)
                    ? answeringChoice.slice(msg.messageId.length + 1)
                    : null;

                return (
                  <PetMessageRow
                    key={item.key}
                    index={vItem.index}
                    rowKey={item.key}
                    translateY={vItem.start - virtualizer.options.scrollMargin}
                    measureEl={measureEl}
                    msg={msg}
                    petId={pet.petId}
                    petName={pet.name}
                    petWorkspacePath={pet.workspacePath}
                    groupPrev={groupPrev}
                    groupNext={groupNext}
                    showTrailingReceipt={isTrailingUser && visibleOutbox.length === 0 && !phase}
                    isFreshArrival={msg.seq > initialMaxSeq}
                    isRefsOpen={Boolean(expandedRefs[msg.messageId])}
                    isRawUserMsg={Boolean(rawUserMsgIds[msg.messageId])}
                    isCopied={copiedMsgId === msg.messageId}
                    isRevealed={revealedTouchId === msg.messageId}
                    isHighlighted={highlightedMsgId === msg.messageId}
                    isSearchHit={searchMatchSet.has(msg.messageId)}
                    isSearchCurrent={activeSearchMsgId === msg.messageId}
                    answeringChoiceId={answeringChoiceId}
                    linkedTurn={linkedTurn}
                    originMsg={originMsg}
                    ttsEnabled={voice.ttsEnabled}
                    isSpeaking={voice.speakingMessageId === msg.messageId}
                    onSpeak={voice.speak}
                    onStopSpeaking={voice.stopSpeaking}
                    onToggleTouchMeta={toggleTouchMeta}
                    onContextMenu={openMessageContextMenu}
                    onOpenImage={handleOpenImage}
                    onPreviewArtifact={setPreviewArtifact}
                    onJumpToMessage={jumpToMessageById}
                    onMarkdownLink={handleMarkdownLink}
                    onOpenPetFile={handleOpenPetFile}
                    onExternalLink={handleExternalLink}
                    onClipboardCopy={handleClipboardCopy}
                    onExpandRefs={handleExpandRefs}
                    onToggleRawUserMsg={handleToggleRawUserMsg}
                    onCopyMessage={handleCopyMessage}
                    onPickChoice={handlePickChoice}
                    onPeekRun={handlePeekRun}
                    onOpenMessageRef={handleOpenMessageRef}
                    onQuoteReply={onQuoteReply}
                    onUsePrompt={onUsePrompt}
                    onRetryTurn={onRetryTurn}
                    onCheckTurn={onCheckTurn}
                    onWithdrawQueued={onWithdrawQueued}
                    onOpenProviders={onOpenProviders}
                    onOpenSettings={onOpenSettings}
                  />
                );
              })}
            </div>
          ) : null}

          {hasNewer ? (
            <div className="pet-stream-pager" data-state={showNewerLoading ? "loading" : "idle"}>
              <div className="pet-stream-pager-rail">
                <button
                  type="button"
                  className="pet-stream-pager-pill"
                  disabled={loadingNewer}
                  aria-busy={loadingNewer || undefined}
                  onClick={() => void triggerLoadNewer(true)}
                >
                  {showNewerLoading ? (
                    <span className="pet-stream-pager-dots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                  ) : (
                    <Icon name="arrowDown" cls="xs" />
                  )}
                  <span>{showNewerLoading ? t("conv.loading") : t("pet.stream.loadNewer")}</span>
                </button>
              </div>
            </div>
          ) : null}

          {visibleOutbox.length > 0 ? (
            <div className="pet-outbox-list" aria-live="polite">
              {visibleOutbox.map((item) => {
                const payloadText =
                  typeof item.payload.text === "string"
                    ? item.payload.text
                    : typeof item.payload.choiceId === "string"
                      ? item.payload.choiceId
                      : "...";
                const needsRecovery = item.status === "unconfirmed" || item.status === "rejected";

                return (
                  <article key={item.commandId} className="pet-msg is-user pet-outbox-entry" data-state={item.status}>
                    <div className="pet-msg-row is-user">
                      <div className="pet-msg-user-bubble is-pending" data-state={item.status}>
                        <UserMessageContent
                          text={payloadText}
                          onLink={(href) => void openExternalUrl(href)}
                          onCopy={(txt) => void writeClipboardText(txt)}
                        />
                      </div>
                    </div>
                    {needsRecovery ? (
                      <div className="pet-outbox-recovery" data-state={item.status} role="status">
                        <div className="pet-outbox-recovery-copy">
                          <Icon name="info" cls="xs" />
                          <b>{t(`pet.outbox.${item.status}`)}</b>
                          {item.errorMessage ? <span className="ell">{item.errorMessage}</span> : null}
                        </div>
                        <div className="pet-outbox-recovery-acts">
                          {item.status === "unconfirmed" ? (
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() => void onReconcileOutbox(item.commandId)}
                            >
                              {t("pet.outbox.reconcile")}
                            </button>
                          ) : null}
                          {item.canExplicitRetry ? (
                            <button
                              type="button"
                              className="btn xs primary"
                              onClick={() => void onRetryOutbox(item.commandId)}
                            >
                              {t("pet.outbox.retry")}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => void onDismissOutbox(item.commandId)}
                          >
                            {t("pet.outbox.dismiss")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="pet-msg-delivered is-outbox" data-state={item.status}>
                        {item.status === "sending" ? (
                          <span className="spin" aria-hidden="true" />
                        ) : item.status === "queued_offline" ? (
                          <Icon name="clock" cls="xs" />
                        ) : (
                          <Icon name="check" cls="xs" />
                        )}
                        <span>{t(`pet.outbox.${item.status}`)}</span>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          ) : null}

          {permissions.length > 0 && onAnswerPermission ? (
            <div className="pet-perm-stack" aria-live="polite">
              {permissions.map((perm) => (
                <PetPermissionCard
                  key={perm.requestId}
                  permission={perm}
                  onAnswer={onAnswerPermission}
                  onUpgradeAndApprove={onUpgradePermissionAndApprove}
                />
              ))}
            </div>
          ) : null}

          {phase ? (
            <PetLivePhaseCard
              pet={pet}
              phase={phase}
              live={phaseLive}
              onPeekRun={() => peekRun(phase.turnId, pet.petId)}
              onCancelTurn={onCancelTurn}
            />
          ) : null}
        </div>
      </div>

      {!atBottom ? (
        <button
          type="button"
          className={`pet-stream-jump-pill${unseenCount > 0 ? " has-unseen" : ""}`}
          onClick={() => {
            setUnseenCount(0);
            if (hasNewer) {
              void reload(true);
            } else if (scrollRef.current) {
              scrollRef.current.scrollTo({
                top: scrollRef.current.scrollHeight,
                behavior: "smooth",
              });
            }
          }}
        >
          <Icon name="arrowDown" cls="xs" />
          <span>{unseenCount > 0 ? t("pet.stream.jumpNewCount", { n: unseenCount }) : t("pet.stream.jumpLatest")}</span>
        </button>
      ) : null}

      <PetArtifactPreviewModal
        petId={pet.petId}
        artifact={previewArtifact}
        onClose={() => setPreviewArtifact(null)}
        onJumpToMessage={jumpToMessageById}
      />
    </div>
  );
});

interface PetMessageRowProps {
  index: number;
  rowKey: string;
  translateY: number;
  measureEl: (el: Element | null) => void;
  msg: PetPublicMessage;
  petId: string;
  petName: string;
  petWorkspacePath: string;
  groupPrev: boolean;
  groupNext: boolean;
  showTrailingReceipt: boolean;
  isFreshArrival: boolean;
  isRefsOpen: boolean;
  isRawUserMsg: boolean;
  isCopied: boolean;
  isRevealed: boolean;
  isHighlighted: boolean;
  isSearchHit: boolean;
  isSearchCurrent: boolean;
  answeringChoiceId: string | null;
  linkedTurn: PetTurn | null;
  originMsg: PetPublicMessage | null;
  ttsEnabled: boolean;
  isSpeaking: boolean;
  onSpeak: (messageId: string, text: string) => Promise<void> | void;
  onStopSpeaking: () => void;
  onToggleTouchMeta: (messageId: string) => void;
  onContextMenu: (e: ReactMouseEvent<HTMLElement>, msg: PetPublicMessage, linkedTurn: PetTurn | null) => void;
  onOpenImage: (url: string, label: string) => void;
  onPreviewArtifact: (art: PetArtifact) => void;
  onJumpToMessage: (messageId: string) => void;
  onMarkdownLink: (href: string, artifacts: readonly PetArtifact[]) => void;
  onOpenPetFile: (
    path: string,
    line?: number,
    opts?: { endLine?: number | undefined; workspaceId?: string | undefined },
  ) => void;
  onExternalLink: (href: string) => void;
  onClipboardCopy: (txt: string) => void;
  onExpandRefs: (messageId: string) => void;
  onToggleRawUserMsg: (messageId: string) => void;
  onCopyMessage: (msg: PetPublicMessage) => void;
  onPickChoice: (msg: PetPublicMessage, choiceId: string) => Promise<void>;
  onPeekRun: (turnId: string | null) => void;
  onOpenMessageRef: (ref: PetMessageRef) => void;
  onQuoteReply?: ((quote: PetReplyQuote) => void) | undefined;
  onUsePrompt: (text: string) => void;
  onRetryTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onCheckTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onWithdrawQueued?: ((turnId: string, restoreText: string) => Promise<unknown>) | undefined;
  onOpenProviders?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
}

const PetMessageRow = memo(function PetMessageRow({
  index,
  rowKey,
  translateY,
  measureEl,
  msg,
  petId,
  petName,
  petWorkspacePath,
  groupPrev,
  groupNext,
  showTrailingReceipt,
  isFreshArrival,
  isRefsOpen,
  isRawUserMsg,
  isCopied,
  isRevealed,
  isHighlighted,
  isSearchHit,
  isSearchCurrent,
  answeringChoiceId,
  linkedTurn,
  originMsg,
  ttsEnabled,
  isSpeaking,
  onSpeak,
  onStopSpeaking,
  onToggleTouchMeta,
  onContextMenu,
  onOpenImage,
  onPreviewArtifact,
  onJumpToMessage,
  onMarkdownLink,
  onOpenPetFile,
  onExternalLink,
  onClipboardCopy,
  onExpandRefs,
  onToggleRawUserMsg,
  onCopyMessage,
  onPickChoice,
  onPeekRun,
  onOpenMessageRef,
  onQuoteReply,
  onUsePrompt,
  onRetryTurn,
  onCheckTurn,
  onWithdrawQueued,
  onOpenProviders,
  onOpenSettings,
}: PetMessageRowProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const tap = useMessageTap(() => onToggleTouchMeta(msg.messageId));
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") tap.onRelease(event);
  };

  const handleLink = useCallback(
    (href: string) => onMarkdownLink(href, msg.artifacts),
    [msg.artifacts, onMarkdownLink],
  );

  const anyChoicePicked = msg.choices.some((c) => c.chosen);
  const hasPendingChoice = msg.choices.length > 0 && !anyChoicePicked;
  const intent = msg.intent ?? "answer";
  const visibleRefs =
    isRefsOpen || msg.refs.length <= VISIBLE_REF_LIMIT ? msg.refs : msg.refs.slice(0, VISIBLE_REF_LIMIT);
  const hiddenRefCount = Math.max(0, msg.refs.length - visibleRefs.length);

  const traceSummaryParts: string[] = [];
  if (msg.execSummary?.toolCount) {
    traceSummaryParts.push(t("pet.exec.tools", { n: msg.execSummary.toolCount }));
  }
  const dur = msg.execSummary ? formatShortDuration(msg.execSummary.durationMs) : "";
  if (dur) traceSummaryParts.push(dur);

  const parsedQuote = parseQuotedMessage(msg.text);
  const msgBodyText = parsedQuote.body;
  const msgHasGenui = msg.role === "pet" && hasInlineGenui(msgBodyText);
  const isQueuedUserMsg = msg.role === "user" && linkedTurn?.status === "queued";
  const isFailureNotice =
    msg.role === "system" &&
    (msg.intent === "alert" ||
      extractRawErrorFromNotice(msg.text).isMissingReply ||
      linkedTurn?.status === "failed" ||
      linkedTurn?.status === "unknown");

  return (
    <div
      data-index={index}
      data-row-key={rowKey}
      ref={measureEl}
      className={`pet-vrow${isHighlighted ? " is-highlighted" : ""}${isSearchHit ? " is-search-hit" : ""}${isSearchCurrent ? " is-search-current" : ""}`}
      data-group-prev={groupPrev ? "true" : undefined}
      data-group-next={groupNext ? "true" : undefined}
      data-fresh={isFreshArrival ? "true" : undefined}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        transform: `translateY(${translateY}px)`,
      }}
    >
      {msg.role === "user" ? (
        <article
          className="pet-msg is-user"
          data-revealed={isRevealed ? "true" : undefined}
          onPointerDown={tap.onPointerDown}
          onPointerUp={onPointerUp}
          onContextMenu={(e) => onContextMenu(e, msg, linkedTurn)}
        >
          {msg.artifacts.length > 0 ? (
            <div className="pet-artifacts-grid is-user">
              {msg.artifacts.map((art) => (
                <PetArtifactCard
                  key={art.artifactId}
                  petId={petId}
                  artifact={art}
                  onOpenImage={onOpenImage}
                  onPreviewArtifact={onPreviewArtifact}
                />
              ))}
            </div>
          ) : null}
          <div className="pet-msg-user-group">
            {parsedQuote.quote ? (
              <button
                type="button"
                className="pet-msg-quote-chip is-user"
                onClick={() => {
                  if (parsedQuote.quote) onJumpToMessage(parsedQuote.quote.messageId);
                }}
              >
                <span className="pet-msg-quote-bar" aria-hidden="true" />
                <span className="pet-msg-quote-copy">
                  <b className="ell">{parsedQuote.quote.author}</b>
                  <span className="ell">{parsedQuote.quote.excerpt}</span>
                </span>
              </button>
            ) : null}
            {msgBodyText.trim() || !parsedQuote.quote ? (
              <div className="pet-msg-row is-user">
                <div className="pet-msg-side-tools is-user">
                  {isQueuedUserMsg && linkedTurn && onWithdrawQueued ? (
                    <button
                      type="button"
                      className="pet-msg-icon-btn"
                      aria-label={t("pet.stream.withdrawQueued")}
                      data-tip={t("pet.stream.withdrawQueued")}
                      onClick={() => void onWithdrawQueued(linkedTurn.turnId, msgBodyText || msg.text)}
                    >
                      <Icon name="undo" cls="xs" />
                    </button>
                  ) : null}
                  {onQuoteReply ? (
                    <button
                      type="button"
                      className="pet-msg-icon-btn"
                      aria-label={t("pet.stream.quoteReply")}
                      data-tip={t("pet.stream.quoteReply")}
                      onClick={() =>
                        onQuoteReply({
                          messageId: msg.messageId,
                          author: t("pet.stream.you"),
                          excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                        })
                      }
                    >
                      <Icon name="reply" cls="xs" />
                    </button>
                  ) : null}
                  {hasRichUserMarkdown(msgBodyText) ? (
                    <button
                      type="button"
                      className={`pet-msg-icon-btn${isRawUserMsg ? " is-ok" : ""}`}
                      aria-pressed={isRawUserMsg}
                      aria-label={t(isRawUserMsg ? "msg.viewRendered" : "msg.viewRaw")}
                      data-tip={t(isRawUserMsg ? "msg.viewRendered" : "msg.viewRaw")}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        onToggleRawUserMsg(msg.messageId);
                      }}
                    >
                      <Icon name={isRawUserMsg ? "read" : "code"} cls="xs" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`pet-msg-icon-btn${isCopied ? " is-ok" : ""}`}
                    aria-label={t("common.copy")}
                    data-tip={isCopied ? t("msg.copied") : t("common.copy")}
                    onClick={() => onCopyMessage(msg)}
                  >
                    <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                  </button>
                  <span className="pet-msg-hover-time">{formatShortTime(msg.createdAt, locale)}</span>
                </div>
                <div
                  className="pet-msg-user-bubble"
                  data-rich={hasRichUserMarkdown(msgBodyText) && !isRawUserMsg ? "true" : undefined}
                  data-has-quote={parsedQuote.quote ? "true" : undefined}
                  data-group-prev={groupPrev ? "true" : undefined}
                  data-group-next={groupNext ? "true" : undefined}
                >
                  {msgBodyText.trim() ? (
                    <UserMessageContent
                      text={msgBodyText}
                      rawMode={isRawUserMsg}
                      onLink={onExternalLink}
                      onCopy={onClipboardCopy}
                    />
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
          <div className="pet-msg-touch-meta is-user" aria-hidden={!isRevealed || undefined}>
            <span className="pet-msg-touch-pill">
              <span className="pet-msg-touch-time">{formatShortTime(msg.createdAt, locale)}</span>
              {onQuoteReply ? (
                <button
                  type="button"
                  className="pet-msg-foot-btn"
                  aria-label={t("pet.stream.quoteReply")}
                  onClick={() =>
                    onQuoteReply({
                      messageId: msg.messageId,
                      author: t("pet.stream.you"),
                      excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                    })
                  }
                >
                  <Icon name="reply" cls="xs" />
                  <span>{t("pet.stream.quoteReply")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`pet-msg-foot-btn${isCopied ? " is-ok" : ""}`}
                aria-label={t("common.copy")}
                onClick={() => onCopyMessage(msg)}
              >
                <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                <span>{isCopied ? t("msg.copied") : t("common.copy")}</span>
              </button>
            </span>
          </div>
          {msg.refs.length > 0 ? (
            <div className="pet-refs-row is-user">
              {withOccurrenceKeys(visibleRefs, refIdentity).map(({ item: ref, key }) => (
                <button key={key} type="button" className="pet-ref-pill" onClick={() => onOpenMessageRef(ref)}>
                  <Icon name={refIcon(ref.kind)} cls="xs" />
                  <span className="ell">{refLabel(ref)}</span>
                </button>
              ))}
              {hiddenRefCount > 0 ? (
                <button type="button" className="pet-ref-pill is-more" onClick={() => onExpandRefs(msg.messageId)}>
                  {t("pet.stream.moreRefs", { n: hiddenRefCount })}
                </button>
              ) : null}
            </div>
          ) : null}
          {isQueuedUserMsg && linkedTurn ? (
            <div className="pet-msg-delivered is-queued">
              <Icon name="clock" cls="xs" />
              <span>{t("pet.turn.status.queued")}</span>
              {onWithdrawQueued ? (
                <button
                  type="button"
                  className="pet-msg-inline-link"
                  onClick={() => void onWithdrawQueued(linkedTurn.turnId, msgBodyText || msg.text)}
                >
                  {t("pet.stream.withdrawQueued")}
                </button>
              ) : null}
            </div>
          ) : showTrailingReceipt ? (
            <div className="pet-msg-delivered">
              <Icon name="check" cls="xs" />
              <span>{t("pet.stream.delivered")}</span>
            </div>
          ) : null}
        </article>
      ) : msg.role === "system" ? (
        <article className="pet-msg is-system">
          {isFailureNotice ? (
            <PetFailureSystemCard
              msg={msg}
              turn={linkedTurn}
              originMsg={originMsg}
              locale={locale}
              onRetry={onRetryTurn}
              onCheck={onCheckTurn}
              onEditPrompt={onUsePrompt}
              onOpenProviders={onOpenProviders}
              onOpenSettings={onOpenSettings}
              onInspectTurn={onPeekRun}
            />
          ) : (
            <div className="pet-msg-system-line">
              <Icon name="info" cls="xs" />
              <span>{msg.text}</span>
              <span className="pet-msg-time">{formatShortTime(msg.createdAt, locale)}</span>
              {msg.turnId ? (
                <button type="button" className="pet-msg-system-link" onClick={() => onPeekRun(msg.turnId)}>
                  <span>{t("pet.turn.detail")}</span>
                  <Icon name="chev" cls="xs" />
                </button>
              ) : null}
            </div>
          )}
        </article>
      ) : (
        <article
          className="pet-msg is-pet"
          data-revealed={isRevealed ? "true" : undefined}
          onPointerDown={tap.onPointerDown}
          onPointerUp={onPointerUp}
          onContextMenu={(e) => onContextMenu(e, msg, linkedTurn)}
        >
          <div className="pet-msg-pet-col">
            <div className="pet-msg-pet-lead">
              {msg.sourceLabel || (intent !== "answer" && intent !== "question") ? (
                <div className="pet-msg-overline">
                  {intent !== "answer" && intent !== "question" ? <span>{t(`pet.intent.${intent}`)}</span> : null}
                  {msg.sourceLabel ? <span>{msg.sourceLabel}</span> : null}
                </div>
              ) : null}
              {parsedQuote.quote ? (
                <button
                  type="button"
                  className="pet-msg-quote-chip is-pet"
                  onClick={() => {
                    if (parsedQuote.quote) onJumpToMessage(parsedQuote.quote.messageId);
                  }}
                >
                  <span className="pet-msg-quote-bar" aria-hidden="true" />
                  <span className="pet-msg-quote-copy">
                    <b className="ell">{parsedQuote.quote.author}</b>
                    <span className="ell">{parsedQuote.quote.excerpt}</span>
                  </span>
                </button>
              ) : null}
              <div className="pet-msg-row is-pet" data-has-genui={msgHasGenui ? "true" : undefined}>
                <div
                  className="pet-msg-bubble"
                  data-intent={intent}
                  data-urgency={msg.urgency}
                  data-pending-choice={hasPendingChoice ? "true" : undefined}
                  data-has-quote={parsedQuote.quote ? "true" : undefined}
                  data-has-genui={msgHasGenui ? "true" : undefined}
                  data-group-prev={groupPrev ? "true" : undefined}
                  data-group-next={groupNext ? "true" : undefined}
                >
                  <div className="pet-msg-body prose-a">
                    <Markdown
                      text={msgBodyText}
                      petId={petId}
                      workspaceId={petFsWorkspaceId(petId)}
                      workspacePath={petWorkspacePath}
                      onLink={handleLink}
                      onOpenFile={onOpenPetFile}
                      onFillComposer={onUsePrompt}
                    />
                    <ComposioConnectCards text={msgBodyText} onContinue={onUsePrompt} />
                  </div>
                </div>
                <div className="pet-msg-side-meta is-pet">
                  <div className="pet-msg-side-row">
                    <span className="pet-msg-hover-time">{formatShortTime(msg.createdAt, locale)}</span>
                    {onQuoteReply ? (
                      <button
                        type="button"
                        className="pet-msg-icon-btn"
                        aria-label={t("pet.stream.quoteReply")}
                        data-tip={t("pet.stream.quoteReply")}
                        onClick={() =>
                          onQuoteReply({
                            messageId: msg.messageId,
                            author: petName,
                            excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                          })
                        }
                      >
                        <Icon name="reply" cls="xs" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`pet-msg-icon-btn${isCopied ? " is-ok" : ""}`}
                      aria-label={t("common.copy")}
                      data-tip={isCopied ? t("msg.copied") : t("common.copy")}
                      onClick={() => onCopyMessage(msg)}
                    >
                      <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                    </button>
                    {ttsEnabled ? (
                      <button
                        type="button"
                        className="pet-msg-icon-btn"
                        aria-label={isSpeaking ? t("pet.voice.stop") : t("pet.voice.play")}
                        data-tip={isSpeaking ? t("pet.voice.stop") : t("pet.voice.play")}
                        onClick={() => {
                          if (isSpeaking) onStopSpeaking();
                          else void onSpeak(msg.messageId, stripMarkdownForSpeech(msg.text));
                        }}
                      >
                        <Icon name={isSpeaking ? "mute" : "volume"} cls="xs" />
                      </button>
                    ) : null}
                  </div>
                  {msg.turnId ? (
                    <button type="button" className="pet-msg-trace-btn" onClick={() => onPeekRun(msg.turnId)}>
                      <span className="ell">
                        {traceSummaryParts.length > 0 ? traceSummaryParts.join(" · ") : t("pet.turn.detail")}
                      </span>
                      <Icon name="chev" cls="xs" />
                    </button>
                  ) : null}
                </div>
              </div>
            </div>

            {msg.execSummary && msg.execSummary.publicDelivery !== "published" ? (
              <div className="pet-msg-delivery-note">
                <span className={`pill${msg.execSummary.publicDelivery === "missing" ? " warn" : " muted"}`}>
                  {t(`pet.delivery.${msg.execSummary.publicDelivery}`)}
                </span>
              </div>
            ) : null}

            {msg.artifacts.length > 0 ? (
              <div className="pet-artifacts-grid">
                {msg.artifacts.map((art) => (
                  <PetArtifactCard
                    key={art.artifactId}
                    petId={petId}
                    artifact={art}
                    onOpenImage={onOpenImage}
                    onPreviewArtifact={onPreviewArtifact}
                  />
                ))}
              </div>
            ) : null}

            {msg.choices.length > 0 ? (
              <div className="pet-choice-row">
                {msg.choices.map((choice) => {
                  const busy = answeringChoiceId === choice.id;
                  return (
                    <button
                      key={choice.id}
                      type="button"
                      className="pet-choice-pill"
                      aria-pressed={choice.chosen}
                      disabled={anyChoicePicked || busy}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        void onPickChoice(msg, choice.id);
                      }}
                    >
                      {busy || choice.chosen ? (
                        <span className="pet-choice-mark" aria-hidden="true">
                          {busy ? <span className="spin" /> : <Icon name="check" cls="xs" />}
                        </span>
                      ) : null}
                      <span>{choice.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {msg.refs.length > 0 ? (
              <div className="pet-refs-row">
                {withOccurrenceKeys(visibleRefs, refIdentity).map(({ item: ref, key }) => (
                  <button key={key} type="button" className="pet-ref-pill" onClick={() => onOpenMessageRef(ref)}>
                    <Icon name={refIcon(ref.kind)} cls="xs" />
                    <span className="ell">{refLabel(ref)}</span>
                  </button>
                ))}
                {hiddenRefCount > 0 ? (
                  <button type="button" className="pet-ref-pill is-more" onClick={() => onExpandRefs(msg.messageId)}>
                    {t("pet.stream.moreRefs", { n: hiddenRefCount })}
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="pet-msg-touch-meta is-pet" aria-hidden={!isRevealed || undefined}>
              <span className="pet-msg-touch-pill">
                <span className="pet-msg-touch-time">{formatShortTime(msg.createdAt, locale)}</span>
                {msg.turnId ? (
                  <button type="button" className="pet-msg-foot-btn is-trace" onClick={() => onPeekRun(msg.turnId)}>
                    <span>{traceSummaryParts.length > 0 ? traceSummaryParts.join(" · ") : t("pet.turn.detail")}</span>
                    <Icon name="chev" cls="xs" />
                  </button>
                ) : null}
                {onQuoteReply ? (
                  <button
                    type="button"
                    className="pet-msg-foot-btn"
                    aria-label={t("pet.stream.quoteReply")}
                    onClick={() =>
                      onQuoteReply({
                        messageId: msg.messageId,
                        author: petName,
                        excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                      })
                    }
                  >
                    <Icon name="reply" cls="xs" />
                    <span>{t("pet.stream.quoteReply")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`pet-msg-foot-btn${isCopied ? " is-ok" : ""}`}
                  aria-label={t("common.copy")}
                  onClick={() => onCopyMessage(msg)}
                >
                  <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                  <span>{isCopied ? t("msg.copied") : t("common.copy")}</span>
                </button>
                {ttsEnabled ? (
                  <button
                    type="button"
                    className="pet-msg-foot-btn"
                    onClick={() => {
                      if (isSpeaking) onStopSpeaking();
                      else void onSpeak(msg.messageId, stripMarkdownForSpeech(msg.text));
                    }}
                  >
                    <Icon name={isSpeaking ? "mute" : "volume"} cls="xs" />
                    <span>{isSpeaking ? t("pet.voice.stop") : t("pet.voice.play")}</span>
                  </button>
                ) : null}
              </span>
            </div>
          </div>
        </article>
      )}
    </div>
  );
});
