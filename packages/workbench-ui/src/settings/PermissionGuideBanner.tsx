// Hook & inline live-status strip for the native macOS floating Drag-to-Authorize helper.
// The floating AppKit panel (`ramulus-permission-guide`) launches automatically whenever the user
// clicks a macOS privacy authorize action — never competing as a separate top-level workflow.
import "./permission-guide.css";
import type { MessageKey } from "@ramulus/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import type {
  SystemPermissionDragTarget,
  SystemPermissionGuideCopy,
  SystemPermissionGuidePhase,
  SystemPermissionGuideState,
  SystemPermissionId,
  WorkbenchSystemPermissionsAdapter,
} from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";

const DEFAULT_GUIDE_PANES: readonly SystemPermissionId[] = [
  "accessibility",
  "screen_recording",
  "full_disk_access",
] as const;

const IDLE_GUIDE_STATE: SystemPermissionGuideState = {
  active: false,
  pane: null,
  phase: "idle",
  queue: [],
};

/** Resolves the active Workbench `--brand-accent` token into `#RRGGBB` so the native macOS panel matches the user's palette. */
function resolveBrandAccentHex(appearance: "light" | "dark"): string {
  const fallback = appearance === "dark" ? "#4BB390" : "#1F6A52";
  if (typeof document === "undefined" || typeof window === "undefined") return fallback;
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--brand-accent").trim();
    if (!raw) return fallback;
    if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw;
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallback;
    ctx.fillStyle = fallback;
    ctx.fillStyle = raw;
    ctx.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data;
    if (a === 0) return fallback;
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  } catch {
    return fallback;
  }
}

export interface NativePermissionGuideControls {
  guideState: SystemPermissionGuideState;
  launchingPane: SystemPermissionId | null;
  launchGuide: (pane: SystemPermissionId, queue?: readonly SystemPermissionId[]) => Promise<boolean>;
  closeGuide: () => Promise<boolean>;
}

export function useNativePermissionGuide(
  adapter: WorkbenchSystemPermissionsAdapter | undefined,
): NativePermissionGuideControls {
  const t = useT();
  const api = useShell();
  const resolvedTheme = useResolvedTheme();
  const [guideState, setGuideState] = useState<SystemPermissionGuideState>(IDLE_GUIDE_STATE);
  const [launchingPane, setLaunchingPane] = useState<SystemPermissionId | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!adapter) {
      setGuideState(IDLE_GUIDE_STATE);
      return;
    }
    let alive = true;
    if (typeof adapter.getDragGuideState === "function") {
      void adapter
        .getDragGuideState()
        .then((st) => {
          if (alive && st) setGuideState(st);
        })
        .catch(() => {});
    }
    const unsub =
      typeof adapter.onDragGuideChange === "function"
        ? adapter.onDragGuideChange((st) => {
            if (alive) setGuideState(st);
          })
        : undefined;
    return () => {
      alive = false;
      unsub?.();
    };
  }, [adapter]);

  const buildCopy = useCallback((): SystemPermissionGuideCopy => {
    const vars = { app: "{app}", pane: "{pane}" };
    return {
      waitingSettings: t("sysPerm.drag.panel.waitingSettings"),
      instruction: t("sysPerm.drag.panel.instruction", vars),
      instructionDragging: t("sysPerm.drag.panel.instructionDragging", vars),
      instructionDropped: t("sysPerm.drag.panel.instructionDropped"),
      instructionGranted: t("sysPerm.drag.panel.instructionGranted", { pane: "{pane}" }),
      instructionAllGranted: t("sysPerm.drag.panel.instructionAllGranted"),
      dragHint: t("sysPerm.drag.panel.dragHint"),
      dragBadge: t("sysPerm.drag.panel.dragBadge"),
      draggingHint: t("sysPerm.drag.panel.draggingHint"),
      droppedHint: t("sysPerm.drag.panel.droppedHint"),
      grantedHint: t("sysPerm.drag.panel.grantedHint"),
      relaunchHint: t("sysPerm.drag.panel.relaunchHint"),
      relaunchButton: t("sysPerm.drag.panel.relaunchButton"),
      nextButton: t("sysPerm.drag.panel.nextButton", { pane: "{pane}" }),
      doneButton: t("sysPerm.drag.panel.doneButton"),
      revealTooltip: t("sysPerm.drag.revealFinder"),
      focusSettingsTooltip: t("sysPerm.drag.focusSettings"),
      closeTooltip: t("sysPerm.drag.closeGuide"),
      fallbackHint: t("sysPerm.drag.panel.fallbackHint"),
      devBadge: t("sysPerm.drag.devTag"),
      paneLabels: {
        accessibility: t("sysPerm.item.accessibility"),
        screen_recording: t("sysPerm.item.screen_recording"),
        full_disk_access: t("sysPerm.item.full_disk_access"),
      },
    };
  }, [t]);

  const launchGuide = useCallback(
    async (pane: SystemPermissionId, queue?: readonly SystemPermissionId[]): Promise<boolean> => {
      if (!adapter) return false;
      setLaunchingPane(pane);
      triggerHaptic(api.platform, api.ui, "selection");
      try {
        if (typeof adapter.openDragGuide === "function") {
          return await adapter.openDragGuide({
            pane,
            ...(queue ? { queue } : {}),
            appearance: resolvedTheme.appearance,
            accentHex: resolveBrandAccentHex(resolvedTheme.appearance),
            copy: buildCopy(),
          });
        }
        return await adapter.openSettings(pane);
      } finally {
        if (mountedRef.current) setLaunchingPane(null);
      }
    },
    [adapter, api.platform, api.ui, buildCopy, resolvedTheme.appearance],
  );

  const closeGuide = useCallback(async (): Promise<boolean> => {
    if (!adapter || typeof adapter.closeDragGuide !== "function") return false;
    return adapter.closeDragGuide();
  }, [adapter]);

  return {
    guideState,
    launchingPane,
    launchGuide,
    closeGuide,
  };
}

export interface PermissionGuideLiveStripProps {
  adapter: WorkbenchSystemPermissionsAdapter;
  dragTarget: SystemPermissionDragTarget;
  guide: NativePermissionGuideControls;
  paneIds?: readonly SystemPermissionId[];
  eyebrow?: string | null;
  phaseOverride?: SystemPermissionGuidePhase | null;
  advanceLabel?: string | null;
  disabled?: boolean;
  onAdvance?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}

/**
 * Single inline live-status bar rendered ONLY while the native floating drag card is active
 * beside macOS System Settings. Reflects real tracking, drag, drop-awaiting-Touch-ID, and grant states.
 */
export function PermissionGuideLiveStrip({
  adapter,
  dragTarget,
  guide,
  paneIds = DEFAULT_GUIDE_PANES,
  eyebrow = null,
  phaseOverride = null,
  advanceLabel = null,
  disabled = false,
  onAdvance,
  onDismiss,
}: PermissionGuideLiveStripProps) {
  const t = useT();
  const api = useShell();

  if (!guide.guideState.active) return null;

  const activePane = guide.guideState.pane ?? paneIds[0] ?? "accessibility";
  const permName = t(`sysPerm.item.${activePane}` as MessageKey);
  const phase = phaseOverride ?? guide.guideState.phase;
  const liveMessage =
    phase === "waiting_settings"
      ? t("sysPerm.drag.liveWaiting", { permission: permName })
      : phase === "dragging"
        ? t("sysPerm.drag.liveDragging", { app: dragTarget.bundleName, permission: permName })
        : phase === "dropped"
          ? t("sysPerm.drag.liveDropped", { app: dragTarget.bundleName })
          : phase === "granted"
            ? t("sysPerm.drag.liveGranted", { permission: permName })
            : t("sysPerm.drag.liveReady", { permission: permName });

  const handleRevealFinder = async () => {
    if (typeof adapter.revealAppBundle !== "function") return;
    triggerHaptic(api.platform, api.ui, "selection");
    await adapter.revealAppBundle();
  };

  const handleClose = async () => {
    await guide.closeGuide();
    onDismiss?.();
  };

  return (
    <div className="perm-guide-live" data-phase={phase} role="status" aria-live="polite">
      <span className="perm-guide-live-dot" aria-hidden="true" />
      <div className="perm-guide-live-text">
        {eyebrow ? <span className="perm-guide-live-eyebrow num">{eyebrow}</span> : null}
        <span className="perm-guide-live-copy">{liveMessage}</span>
      </div>
      <div className="perm-guide-live-acts">
        {onAdvance && advanceLabel ? (
          <button type="button" className="btn xs primary" disabled={disabled} onClick={onAdvance}>
            <span>{advanceLabel}</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn xs"
            disabled={disabled}
            onClick={() =>
              void guide.launchGuide(activePane, guide.guideState.queue.length > 0 ? guide.guideState.queue : paneIds)
            }
          >
            <Icon name="externalLink" cls="xs" />
            <span>{t("sysPerm.drag.focusSettings")}</span>
          </button>
        )}
        {typeof adapter.revealAppBundle === "function" ? (
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("sysPerm.drag.revealFinder")}
            data-tip={t("sysPerm.drag.revealFinder")}
            onClick={() => void handleRevealFinder()}
          >
            <Icon name="folder" cls="xs" />
          </button>
        ) : null}
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("sysPerm.drag.closeGuide")}
          data-tip={t("sysPerm.drag.closeGuide")}
          onClick={() => void handleClose()}
        >
          <Icon name="x" cls="xs" />
        </button>
      </div>
    </div>
  );
}
