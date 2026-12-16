// New-Agent draft orchestration & role pickers:
// Always-compact single-row trigger (popover-first: Suite/Role stays sleek in the attached tray
// while rich team roster and role selection open in the unified 2-tab Studio Popover / mobile BottomSheet).
import "./new-agent-orchestration.css";
import type { HostStore } from "@ramulus/client";
import type { LibraryEntry, ProfilePackage, SuitePackage } from "@ramulus/core";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { useOptionalHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { deferredSurface } from "../ui/lazy-chunk.tsx";
import type { OrchStudioTab } from "./DraftOrchStudio.tsx";
import {
  type DraftOrchSelection,
  formatOrchSelectionLabel,
  normalizeAgentOrchSelection,
  profileIcon,
  resolveDraftOrchState,
  resolveProfileChoices,
  resolveSuiteChoices,
  suiteEmblemIcon,
  suiteShortTitle,
} from "./draft-orch-model.ts";

const LazySessionOrchStudio = deferredSurface(() =>
  import("./DraftOrchStudio.tsx").then((m) => ({ default: m.SessionOrchStudio })),
);

export {
  archetypeIcon,
  archetypeLabel,
  type DraftOrchSelection,
  type GroupedProfileChoices,
  normalizeAgentOrchSelection,
  openLibrarySection,
  type ProfileChoice,
  profileIcon,
  ROLE_ARCHETYPES,
  resolveDraftOrchState,
  resolveProfileChoices,
  resolveSuiteChoices,
  routingSourceLabel,
  SUITE_CATEGORIES,
  type SuiteChoice,
  suiteCategoryLabel,
  suiteCategoryShortLabel,
  suiteEmblemIcon,
  suiteModeLabel,
  suiteShortTitle,
} from "./draft-orch-model.ts";
export type { OrchStudioTab };

/* ── Progressive Trigger Bar (Whisper-Quiet Default → Causal Chain) ─────────── */

export interface DraftOrchBarProps {
  suite: string | null;
  profile: string | null;
  graphLaunchMode?: "direct" | "confirm" | undefined;
  suitesCatalog: readonly SuitePackage[] | null | undefined;
  suitesLoading?: boolean;
  profilesCatalog: readonly ProfilePackage[] | null | undefined;
  profilesLoading?: boolean;
  library: readonly LibraryEntry[];
  workspaceId?: string | null | undefined;
  parentExecutor?: string | null | undefined;
  disabled?: boolean;
  extra?: ReactNode;
  workspaceDefault?: {
    suite: string | null;
    profile: string | null;
    isPinned: boolean;
  };
  onPinWorkspaceDefault?: (selection?: DraftOrchSelection) => void;
  onClearWorkspaceDefault?: () => void;
  onSelectStarter?: (suiteName: string, prompt: string) => void;
  onChange: (next: DraftOrchSelection) => void;
}

export function DraftOrchBar(p: DraftOrchBarProps) {
  const api = useShell();
  const t = useT();

  const latestPropsRef = useRef(p);
  latestPropsRef.current = p;
  const dockRef = useRef<HTMLDivElement>(null);

  const suites = useMemo(
    () => resolveSuiteChoices(p.suitesCatalog, p.library, p.profilesCatalog),
    [p.library, p.profilesCatalog, p.suitesCatalog],
  );
  const activeSuiteForProfiles = useMemo(
    () => (p.suite ? (suites.find((s) => s.name === p.suite) ?? null) : null),
    [p.suite, suites],
  );
  const profiles = useMemo(
    () =>
      resolveProfileChoices({
        activeSuite: activeSuiteForProfiles,
        catalog: p.profilesCatalog,
        library: p.library,
      }),
    [activeSuiteForProfiles, p.profilesCatalog, p.library],
  );
  const resolved = useMemo(
    () =>
      resolveDraftOrchState({
        selection: {
          suite: p.suite,
          profile: p.profile,
          ...(p.graphLaunchMode ? { graphLaunchMode: p.graphLaunchMode } : {}),
        },
        suites,
        profiles,
      }),
    [p.suite, p.profile, p.graphLaunchMode, suites, profiles],
  );

  const isConfirmGraph = p.graphLaunchMode === "confirm";
  const suiteValueText = formatOrchSelectionLabel(t, {
    suite: p.suite,
    profile: p.profile,
    ...(p.graphLaunchMode ? { graphLaunchMode: p.graphLaunchMode } : {}),
  });
  const suiteShortText = p.suite
    ? suiteShortTitle(t, p.suite)
    : p.profile
      ? p.profile
      : isConfirmGraph
        ? t("draft.orch.launchMode.confirmShort")
        : t("draft.orch.singleShort");
  const suiteAriaValue = p.suite ?? t("draft.vanilla");
  const profileAriaValue = resolved.effectiveProfileName ?? t("draft.vanilla");

  const suiteTip =
    p.suite && p.profile
      ? `${t("draft.orch.suite.tip", { value: suiteAriaValue })} · ${profileAriaValue}`
      : !p.suite && p.profile
        ? t("draft.orch.profile.tip", { value: profileAriaValue })
        : t("draft.orch.suite.tip", { value: suiteAriaValue });

  const openStudio = (anchor: HTMLElement, initialTab: OrchStudioTab) => {
    const cur = latestPropsRef.current;
    api.overlays.popover(
      dockRef.current ?? anchor,
      (close) => (
        <LazySessionOrchStudio
          initialTab={initialTab}
          initialSelection={{
            suite: cur.suite,
            profile: cur.profile,
            ...(cur.graphLaunchMode ? { graphLaunchMode: cur.graphLaunchMode } : {}),
          }}
          suites={suites}
          suitesLoading={Boolean(cur.suitesLoading)}
          profilesCatalog={cur.profilesCatalog}
          profilesLoading={Boolean(cur.profilesLoading)}
          library={cur.library}
          workspaceId={cur.workspaceId}
          parentExecutor={cur.parentExecutor}
          workspaceDefault={cur.workspaceDefault}
          onPinWorkspaceDefault={
            cur.onPinWorkspaceDefault ? (sel) => latestPropsRef.current.onPinWorkspaceDefault?.(sel) : undefined
          }
          onClearWorkspaceDefault={
            cur.onClearWorkspaceDefault ? () => latestPropsRef.current.onClearWorkspaceDefault?.() : undefined
          }
          onChange={(next) => latestPropsRef.current.onChange(next)}
          onSelectStarter={
            cur.onSelectStarter
              ? (suiteName, prompt) => latestPropsRef.current.onSelectStarter?.(suiteName, prompt)
              : undefined
          }
          close={close}
        />
      ),
      {
        side: "top",
        align: "start",
        cls: "orch-pop orch-studio-pop",
        role: "dialog",
        focus: false,
        lockX: true,
      },
    );
  };

  const hasSuiteOrProfile = p.suite !== null || p.profile !== null || isConfirmGraph;
  const primaryIcon: IconName = resolved.activeSuite
    ? suiteEmblemIcon(resolved.activeSuite)
    : resolved.effectiveProfile
      ? profileIcon(resolved.effectiveProfile)
      : isConfirmGraph
        ? "diagram"
        : "sparkles";
  const primaryTab: OrchStudioTab = !p.suite && p.profile ? "profile" : "suite";
  const primaryAriaLabel =
    !p.suite && p.profile
      ? `${t("draft.profile")}: ${profileAriaValue}`
      : `${t("draft.suite")}: ${suiteAriaValue}${p.profile ? ` · ${p.profile}` : ""}`;

  return (
    <div className={`new-orch-stage${resolved.activeSuite ? " has-suite" : ""}`}>
      <fieldset className="new-orch-chips" aria-label={t("draft.orch.barAria")}>
        <div
          ref={dockRef}
          className={`new-orch-dock is-compact${resolved.isCustomized ? " is-customized" : ""}${
            resolved.activeSuite ? " is-suite-active" : ""
          }`}
          data-category={resolved.activeSuite?.category}
        >
          <button
            type="button"
            className={`new-orch-chip is-seg is-compact-mode${hasSuiteOrProfile ? " is-active" : ""}`}
            data-kind={primaryTab}
            data-category={resolved.activeSuite?.category}
            disabled={!!p.disabled}
            aria-haspopup="dialog"
            aria-label={primaryAriaLabel}
            data-tip={suiteTip}
            onClick={(e) => openStudio(e.currentTarget, primaryTab)}
          >
            <span className="orch-chip-ic" aria-hidden="true">
              <Icon name={primaryIcon} cls="xs" />
            </span>
            <span className="orch-chip-v">
              <span className="tray-lbl-full">{suiteValueText}</span>
              <span className="tray-lbl-short">{suiteShortText}</span>
            </span>
            <Icon name="down" cls="xs orch-chip-chev" />
          </button>

          {resolved.isCustomized ? (
            <button
              type="button"
              className="new-orch-reset"
              disabled={!!p.disabled}
              aria-label={t("draft.orch.resetAria")}
              data-tip={t("draft.orch.resetTip")}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "light");
                p.onChange({
                  suite: null,
                  profile: null,
                  ...(isConfirmGraph ? { graphLaunchMode: "direct" as const } : {}),
                });
              }}
            >
              <Icon name="reset" cls="xs" />
            </button>
          ) : null}
        </div>

        {p.extra}
      </fieldset>
    </div>
  );
}

/* ── Active-Conversation Composer Chip (reuses the same 2-Tab Session Studio) ── */

export interface ComposerOrchChipProps {
  suite: string | null;
  profile: string | null;
  graphLaunchMode?: "direct" | "confirm" | undefined;
  suitesCatalog?: readonly SuitePackage[] | null | undefined;
  suitesLoading?: boolean;
  profilesCatalog?: readonly ProfilePackage[] | null | undefined;
  profilesLoading?: boolean;
  library: readonly LibraryEntry[];
  workspaceId?: string | null | undefined;
  parentExecutor?: string | null | undefined;
  disabled?: boolean;
  busy?: boolean;
  onOpenStudio?: () => void;
  onSelectStarter?: (suiteName: string, prompt: string) => void;
  onChange: (next: DraftOrchSelection) => void | Promise<string | null | void>;
}

function HostBackedOrchStudio({
  hostStore,
  initialTab,
  initialSelection,
  fallbackSuites,
  fallbackProfiles,
  library,
  workspaceId,
  parentExecutor,
  onChange,
  onSelectStarter,
  close,
}: {
  hostStore: HostStore;
  initialTab: OrchStudioTab;
  initialSelection: DraftOrchSelection;
  fallbackSuites?: readonly SuitePackage[] | null | undefined;
  fallbackProfiles?: readonly ProfilePackage[] | null | undefined;
  library: readonly LibraryEntry[];
  workspaceId?: string | null | undefined;
  parentExecutor?: string | null | undefined;
  onChange: (next: DraftOrchSelection) => void | Promise<string | null | void>;
  onSelectStarter?: ((suiteName: string, prompt: string) => void) | undefined;
  close: () => void;
}) {
  const listSuites = hostStore.client.listSuites;
  const suitesRes = useHostResource<SuitePackage[]>(
    hostStore,
    listSuites ? "library:suites" : null,
    (signal) =>
      listSuites ? listSuites.call(hostStore.client, signal) : Promise.reject(new Error("listSuites unavailable")),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(listSuites) },
  );
  const listProfiles = hostStore.client.listProfiles;
  const profilesRes = useHostResource<ProfilePackage[]>(
    hostStore,
    listProfiles ? "library:profiles" : null,
    (signal) =>
      listProfiles
        ? listProfiles.call(hostStore.client, signal)
        : Promise.reject(new Error("listProfiles unavailable")),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(listProfiles) },
  );
  const effSuitesCatalog = suitesRes.data ?? fallbackSuites;
  const effProfilesCatalog = profilesRes.data ?? fallbackProfiles;
  const suites = useMemo(
    () => resolveSuiteChoices(effSuitesCatalog, library, effProfilesCatalog),
    [effSuitesCatalog, effProfilesCatalog, library],
  );
  return (
    <LazySessionOrchStudio
      initialTab={initialTab}
      initialSelection={initialSelection}
      suites={suites}
      suitesLoading={suitesRes.loading && !effSuitesCatalog}
      profilesCatalog={effProfilesCatalog}
      profilesLoading={profilesRes.loading && !effProfilesCatalog}
      library={library}
      workspaceId={workspaceId}
      parentExecutor={parentExecutor}
      onChange={onChange}
      onSelectStarter={onSelectStarter}
      close={close}
    />
  );
}

export function ComposerOrchChip(p: ComposerOrchChipProps) {
  const api = useShell();
  const hostStore = useOptionalHostStore();
  const t = useT();
  const [open, setOpen] = useState(false);

  const latestPropsRef = useRef(p);
  latestPropsRef.current = p;

  const suites = useMemo(
    () => resolveSuiteChoices(p.suitesCatalog, p.library, p.profilesCatalog),
    [p.library, p.profilesCatalog, p.suitesCatalog],
  );
  const normalized = useMemo(
    () => normalizeAgentOrchSelection(p.suite, p.profile, suites, p.graphLaunchMode),
    [p.suite, p.profile, p.graphLaunchMode, suites],
  );
  const activeSuiteForProfiles = useMemo(
    () => (normalized.suite ? (suites.find((s) => s.name === normalized.suite) ?? null) : null),
    [normalized.suite, suites],
  );
  const profiles = useMemo(
    () =>
      resolveProfileChoices({
        activeSuite: activeSuiteForProfiles,
        catalog: p.profilesCatalog,
        library: p.library,
      }),
    [activeSuiteForProfiles, p.profilesCatalog, p.library],
  );
  const resolved = useMemo(
    () =>
      resolveDraftOrchState({
        selection: normalized,
        suites,
        profiles,
      }),
    [normalized, suites, profiles],
  );

  const suiteAriaValue = normalized.suite ?? t("draft.vanilla");
  const profileAriaValue = resolved.effectiveProfileName ?? t("draft.vanilla");

  const suiteTip =
    normalized.suite && normalized.profile
      ? `${t("draft.orch.suite.tip", { value: suiteAriaValue })} · ${profileAriaValue}`
      : !normalized.suite && normalized.profile
        ? t("draft.orch.profile.tip", { value: profileAriaValue })
        : t("draft.orch.suite.tip", { value: suiteAriaValue });

  const isConfirmGraph = normalized.graphLaunchMode === "confirm";
  const hasSuiteOrProfile = normalized.suite !== null || normalized.profile !== null || isConfirmGraph;
  const primaryIcon: IconName = resolved.activeSuite
    ? suiteEmblemIcon(resolved.activeSuite)
    : resolved.effectiveProfile
      ? profileIcon(resolved.effectiveProfile)
      : isConfirmGraph
        ? "diagram"
        : "sparkles";
  const primaryTab: OrchStudioTab = !normalized.suite && normalized.profile ? "profile" : "suite";
  const primaryAriaLabel =
    !normalized.suite && normalized.profile
      ? `${t("draft.profile")}: ${profileAriaValue}`
      : `${t("draft.suite")}: ${suiteAriaValue}${normalized.profile ? ` · ${normalized.profile}` : ""}`;

  const openStudio = (anchor: HTMLElement) => {
    const cur = latestPropsRef.current;
    cur.onOpenStudio?.();
    setOpen(true);
    api.overlays.popover(
      anchor,
      (close) =>
        hostStore ? (
          <HostBackedOrchStudio
            hostStore={hostStore}
            initialTab={primaryTab}
            initialSelection={normalized}
            fallbackSuites={cur.suitesCatalog}
            fallbackProfiles={cur.profilesCatalog}
            library={cur.library}
            workspaceId={cur.workspaceId}
            parentExecutor={cur.parentExecutor}
            onChange={(next) => latestPropsRef.current.onChange(next)}
            onSelectStarter={
              cur.onSelectStarter
                ? (suiteName, prompt) => latestPropsRef.current.onSelectStarter?.(suiteName, prompt)
                : undefined
            }
            close={close}
          />
        ) : (
          <LazySessionOrchStudio
            initialTab={primaryTab}
            initialSelection={normalized}
            suites={suites}
            suitesLoading={Boolean(cur.suitesLoading)}
            profilesCatalog={cur.profilesCatalog}
            profilesLoading={Boolean(cur.profilesLoading)}
            library={cur.library}
            workspaceId={cur.workspaceId}
            parentExecutor={cur.parentExecutor}
            onChange={(next) => latestPropsRef.current.onChange(next)}
            onSelectStarter={
              cur.onSelectStarter
                ? (suiteName, prompt) => latestPropsRef.current.onSelectStarter?.(suiteName, prompt)
                : undefined
            }
            close={close}
          />
        ),
      {
        side: "top",
        align: "start",
        cls: "orch-pop orch-studio-pop",
        role: "dialog",
        focus: false,
        lockX: true,
        onClose: () => setOpen(false),
      },
    );
  };

  return (
    <button
      type="button"
      className={hasSuiteOrProfile ? "chip orch-pick is-active" : "chip icon"}
      data-kind={primaryTab}
      data-category={resolved.activeSuite?.category}
      data-busy={p.busy ? "true" : undefined}
      disabled={!!p.disabled}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={primaryAriaLabel}
      data-tip={suiteTip}
      onClick={(e) => openStudio(e.currentTarget)}
    >
      <Icon name={primaryIcon} cls="orch-chip-svg" />
      {hasSuiteOrProfile ? (
        <>
          <span className="orch-chip-lbl ell">
            <span className="tray-lbl-full">{formatOrchSelectionLabel(t, normalized)}</span>
            <span className="tray-lbl-short">
              {normalized.suite
                ? suiteShortTitle(t, normalized.suite)
                : normalized.profile
                  ? normalized.profile
                  : t("draft.orch.launchMode.confirmShort")}
            </span>
          </span>
          <span className="cfg-dot orch-dot" aria-hidden="true" />
          <Icon name="down" cls="xs" />
        </>
      ) : null}
    </button>
  );
}
