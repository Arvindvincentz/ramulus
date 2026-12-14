import "./library.css";
import "./library-orchestration.css";
import "../workbench/orchestration-cards.css";
import "../workbench/new-agent-orchestration.css";
import "../styles/pages.css";
import { newCommandId } from "@ramulus/client";
import {
  type ComposioStatus,
  type ExecutorId,
  type LibraryEntry,
  type LibraryExecutor,
  type LibraryKind,
  LibraryResource,
  type McpHealthReport,
  type McpRouterStatus,
  type NativeSyncStatus,
  resolveLibraryTarget,
  type SkillUpdateReport,
} from "@ramulus/core";
import { type ChangeEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEnsureDeferredSnapshot, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, Icon, type IconName } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { copyClientText, saveClientFile } from "../platform-io.ts";
import { draftKey } from "../shell/api.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { composerOf, useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { type MenuItem, useOverlays } from "../ui/overlays.tsx";
import { useLongPress } from "../ui/use-long-press.ts";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { currentWs } from "../workbench/actions.tsx";
import { Section, StaticRow } from "./common.tsx";
import { ByAgentView } from "./library/ByAgentView.tsx";
import { useUnmanagedNativeSummary } from "./library/bring-in.ts";
import { CapabilityRoutingPage } from "./library/CapabilityRoutingPage.tsx";
import { ConnectorsPanel } from "./library/ConnectorsPanel.tsx";
import {
  type LibrarySectionCountDetail,
  type LibrarySectionCounts,
  useLibrarySectionCounts,
} from "./library/counts.ts";
import { HookEditorModal } from "./library/HooksSection.tsx";
import {
  AgentFilesSection,
  EffectivePreviewModal,
  InstructionEditorModal,
  InstructionSetsBar,
} from "./library/InstructionsAndFiles.tsx";
import { InYourAgentsSection } from "./library/InYourAgentsSection.tsx";
import { LibraryItemIcon, libraryEntryIconProps } from "./library/LibraryItemIcon.tsx";
import { MarketView } from "./library/MarketView.tsx";
import { McpConnectModal } from "./library/McpConnectModal.tsx";
import { McpEditorModal, McpHealthBadge, McpInlineToolsDrawer } from "./library/McpSection.tsx";
import { NativeSyncModal } from "./library/NativeSyncModal.tsx";
import { PackageInstallModal } from "./library/PackageInstallModal.tsx";
import { PluginsSection } from "./library/PluginsSection.tsx";
import { ProfileGallery } from "./library/ProfileGallery.tsx";
import { ProfileEditorModal, SuiteEditorModal, SuiteTopologyPreview } from "./library/ProfilesAndSuites.tsx";
import { ProjectSyncSection } from "./library/ProjectSyncSection.tsx";
import { RevisionHistoryModal } from "./library/RevisionHistoryModal.tsx";
import { SkillFilesModal } from "./library/SkillFilesModal.tsx";
import {
  BuiltinSkillsSection,
  SkillEditorModal,
  SkillUpdatesStrip,
  useBuiltinSkillSearch,
} from "./library/SkillsSection.tsx";
import { SuiteGallery } from "./library/SuiteGallery.tsx";
import {
  buildToggleTargetCommand,
  confirmHookEnable,
  EXECUTOR_NAMES,
  LIBRARY_GROUPS,
  LibraryError,
  LibrarySegmentedTabs,
  LibraryTopChrome,
  type NativeStatusSummary,
  promptPathDialog,
  SECTIONS,
  TargetChipMatrix,
  useLibraryMutation,
  useLibraryScope,
  useLibrarySection,
  useLibrarySettings,
  useLibraryViewMode,
  useRawLibrarySectionId,
  useTargetExecutors,
} from "./library/shared.tsx";
import { hookEventLabel } from "./library-hooks.tsx";
import { useActiveStrip } from "./use-active-strip.ts";

function formatSectionCountTip(
  detail: LibrarySectionCountDetail | null | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (!detail || (detail.discovered === 0 && detail.builtin === 0)) return undefined;
  const parts: string[] = [];
  if (detail.managed > 0) parts.push(t("library.count.managed", { count: detail.managed }));
  if (detail.discovered > 0) parts.push(t("library.count.inAgents", { count: detail.discovered }));
  if (detail.builtin > 0) parts.push(t("library.count.builtin", { count: detail.builtin }));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function LibraryBody() {
  useEnsureDeferredSnapshot(true);
  const api = useShell();
  const t = useT();
  const current = useLibrarySection();
  const counts = useLibrarySectionCounts();
  return (
    <>
      {LIBRARY_GROUPS.map((group) => {
        const items = SECTIONS.filter((section) => section.group === group.id);
        return (
          <Section key={group.id} title={t(group.label)}>
            {items.map((section) => {
              const detail = counts[section.id];
              const count = detail ? detail.total : null;
              const tip = formatSectionCountTip(detail, t);
              return (
                <StaticRow
                  key={section.id}
                  icon={section.icon}
                  title={t(section.titleKey)}
                  {...(count !== null ? { meta: String(count), metaMuted: count === 0 } : {})}
                  {...(tip ? { tip } : {})}
                  current={current.id === section.id}
                  onOpen={() => {
                    api.go("library");
                    api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:sec": section.id } }));
                  }}
                />
              );
            })}
          </Section>
        );
      })}
    </>
  );
}

function summary(resource: LibraryEntry["resource"], t: ReturnType<typeof useT>): string {
  switch (resource.kind) {
    case "instruction":
      return resource.linkedFile
        ? `${resource.linkedFile} · ${resource.text.split("\n").find((l) => l.trim()) ?? ""}`
        : (resource.text.split("\n").find((line) => line.trim()) ?? "");
    case "skill":
      return resource.description;
    case "hook":
      return [
        hookEventLabel(t, resource.event),
        resource.matcher,
        t("library.hook.seconds", { seconds: resource.timeout }),
      ]
        .filter(Boolean)
        .join(" · ");
    case "mcp":
      return resource.server.transport === "stdio"
        ? `${resource.server.command} ${resource.server.args.join(" ")}`.trim()
        : resource.server.url;
    case "profile":
      return [
        resource.access === "read-only" ? t("library.profile.readOnlyTag") : null,
        resource.model ?? null,
        resource.description,
      ]
        .filter(Boolean)
        .join(" · ");
    case "suite":
      return [
        t(`library.suite.mode.${resource.orchestration.mode}` as "library.suite.mode.worktree-fanout"),
        t("library.suite.rolesCount", { count: resource.profiles.length }),
        resource.description,
      ]
        .filter(Boolean)
        .join(" · ");
  }
}

function LibraryMobileToolbar({ counts }: { counts: LibrarySectionCounts }) {
  const api = useShell();
  const t = useT();
  const current = useLibrarySection();
  const scope = useLibraryScope();

  const chooseSection = (id: string) => {
    api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:sec": id } }));
  };
  const openSections = (anchor: HTMLButtonElement) => {
    triggerHaptic(api.platform, api.ui, "selection");
    const items: MenuItem[] = [];
    for (const group of LIBRARY_GROUPS) {
      items.push({ group: t(group.label) });
      for (const section of SECTIONS) {
        if (section.group !== group.id) continue;
        const count = counts[section.id]?.total;
        items.push({
          label: t(section.titleKey),
          icon: section.icon,
          checked: current.id === section.id,
          ...(count === undefined ? {} : { r: String(count) }),
          run: () => chooseSection(section.id),
        });
      }
    }
    api.overlays.menu(anchor, items);
  };
  const strip = useActiveStrip(current.id);
  const hideScope =
    current.id === "market" || current.id === "connectors" || current.id === "suites" || current.id === "plugins";
  const trailing = hideScope ? null : (
    <button
      type="button"
      className="mob-dest-pill lib-mob-scope-pill"
      aria-haspopup="menu"
      aria-label={`${t("library.scope.label")} · ${scope.isGlobal ? t("library.scope.global") : (scope.workspace?.name ?? t("lib.selectWorkspace"))}`}
      onClick={(event) => {
        triggerHaptic(api.platform, api.ui, "selection");
        const items: MenuItem[] = [
          {
            label: t("library.scope.global"),
            icon: "globe",
            checked: scope.isGlobal,
            run: () => scope.setScope("global"),
          },
          { sep: true },
          ...scope.available.map((w) => {
            const projectName = scope.projects.find((p) => p.id === w.projectId)?.name ?? "";
            return {
              label: w.name,
              ...(projectName ? { sub: projectName } : {}),
              icon: (w.role === "home" ? "home" : w.role === "companion" ? "mark" : "work") as IconName,
              checked: !scope.isGlobal && w.id === scope.workspace?.id,
              run: () => scope.setScope(w.id),
            };
          }),
        ];
        api.overlays.menu(event.currentTarget, items);
      }}
    >
      <Icon name={scope.isGlobal ? "globe" : "work"} cls="xs" />
      <span className="lib-mob-scope-label ell">
        {scope.isGlobal ? t("library.instr.source.global") : (scope.workspace?.name ?? t("lib.selectWorkspace"))}
      </span>
      <Icon name="down" cls="xs" />
    </button>
  );

  return (
    <nav className="lib-mob-nav" aria-label={t("lib.allSections")}>
      <button
        type="button"
        className="ibtn lib-sections-trigger"
        aria-label={t("lib.allSections")}
        aria-haspopup="menu"
        onClick={(event) => openSections(event.currentTarget)}
      >
        <Icon name="list" cls="sm" />
      </button>
      <div className="lib-mob-tabs" ref={strip}>
        {SECTIONS.map((section) => (
          <button
            key={section.id}
            type="button"
            className="lib-mob-tab"
            aria-current={section.id === current.id ? "page" : undefined}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              chooseSection(section.id);
            }}
          >
            {t(section.shortTitleKey)}
          </button>
        ))}
      </div>
      {trailing}
    </nav>
  );
}

function LibraryEntryRow({
  entry,
  isSuite,
  suiteOpen,
  mcpOpen,
  scopeWorkspaceId,
  workspaceName,
  targetExecutors,
  nativeStatus,
  sharedSkillsDir,
  mcpRouterEnabled,
  selectMode,
  selected,
  onToggleSelect,
  mutation,
  mcpHealth,
  mcpChecking,
  skillHasUpdate,
  composioStatus,
  onOpenConnectors,
  onCheckMcp,
  onToggleMcp,
  onToggleMcpPolicy,
  onAfterMcpToggle,
  onOpenSkillFiles,
  onToggleSuite,
  onEdit,
  onHistory,
  onTestHook,
  onTogglePause,
  onToggleOffHere,
  onBatchRow,
  onRemove,
  onSetTarget,
}: {
  entry: LibraryEntry;
  isSuite: boolean;
  suiteOpen: boolean;
  mcpOpen: boolean;
  scopeWorkspaceId: string | null;
  workspaceName: string | null;
  targetExecutors: readonly ExecutorId[];
  nativeStatus?: NativeSyncStatus | null | undefined;
  sharedSkillsDir?: boolean | undefined;
  mcpRouterEnabled?: boolean | undefined;
  selectMode?: boolean | undefined;
  selected?: boolean | undefined;
  onToggleSelect?: (() => void) | undefined;
  mutation: ReturnType<typeof useLibraryMutation>;
  mcpHealth?: McpHealthReport | undefined;
  mcpChecking?: boolean | undefined;
  skillHasUpdate?: boolean | undefined;
  composioStatus?: ComposioStatus | null | undefined;
  onOpenConnectors?: (() => void) | undefined;
  onCheckMcp?: (() => void) | undefined;
  onToggleMcp?: (() => void) | undefined;
  onToggleMcpPolicy?: (() => void) | undefined;
  onAfterMcpToggle?: (() => void) | undefined;
  onOpenSkillFiles?: (() => void) | undefined;
  onToggleSuite: () => void;
  onEdit: () => void;
  onHistory: () => void;
  onTestHook?: (() => void) | undefined;
  onTogglePause: () => void;
  onToggleOffHere: () => void;
  onBatchRow: (enabled: boolean) => void;
  onRemove: () => void;
  onSetTarget: (entry: LibraryEntry, executor: LibraryExecutor, enabled: boolean, inherit?: boolean) => void;
}) {
  const api = useShell();
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const isTurnedOff = Boolean(entry.disabled || entry.offHere);
  const isComposioGateway =
    entry.resource.kind === "mcp" &&
    (entry.resource.name.toLowerCase() === "composio" ||
      (entry.resource.server.transport !== "stdio" && entry.resource.server.url.includes("connect.composio.dev")));

  const composioSubtitle = useMemo(() => {
    if (!isComposioGateway) return null;
    const connectedApps = (composioStatus?.toolkits ?? []).filter((tk) => tk.status === "connected");
    const connectedCount = composioStatus?.connectedCount ?? connectedApps.length;
    if (connectedCount <= 0) return t("library.mcp.gatewaySetupApps");
    const prefix = t("library.mcp.gatewayConnectedApps", { count: connectedCount });
    if (connectedApps.length === 0) return prefix;
    const names = connectedApps.slice(0, 4).map((tk) => tk.name);
    const tail = connectedApps.length > 4 ? ` +${connectedApps.length - 4}` : "";
    return `${prefix} · ${names.join(" · ")}${tail}`;
  }, [composioStatus, isComposioGateway, t]);

  const openActionsMenu = (anchor: HTMLElement, point?: { x: number; y: number }) => {
    const items: MenuItem[] = [
      { label: t("common.edit"), icon: "edit", disabled: !!mutation.problem?.unresolved, run: onEdit },
    ];
    if (isComposioGateway && onOpenConnectors) {
      items.push({ label: t("library.mcp.gatewayManageApps"), icon: "link", run: onOpenConnectors });
    }
    if (onOpenSkillFiles) {
      items.push({ label: t("library.skill.files"), icon: "folder", run: onOpenSkillFiles });
    }
    if (entry.resource.kind === "mcp" && onCheckMcp) {
      items.push({ label: t("library.mcp.check"), icon: "reload", disabled: Boolean(mcpChecking), run: onCheckMcp });
    }
    if (entry.resource.kind === "mcp" && mcpRouterEnabled && onToggleMcpPolicy) {
      items.push({
        label:
          entry.resource.server.routerPolicy === "direct"
            ? t("library.mcp.switchShared")
            : t("library.mcp.switchDirect"),
        icon: "server",
        disabled: mutation.locked,
        run: onToggleMcpPolicy,
      });
    }
    if (entry.resource.kind === "hook" && onTestHook) {
      items.push({ label: t("library.hook.test"), icon: "play", run: onTestHook });
    }
    if (isSuite) {
      items.push({
        label: suiteOpen ? t("common.close") : t("agents.store.pill.open"),
        icon: "suites",
        run: onToggleSuite,
      });
    }
    items.push({ sep: true });
    if (entry.resource.kind !== "hook" && !isSuite) {
      items.push(
        {
          label: t("library.allAgents"),
          icon: "checks",
          disabled: mutation.locked || isTurnedOff,
          run: () => onBatchRow(true),
        },
        {
          label: t("library.noneAgents"),
          icon: "x",
          disabled: mutation.locked || isTurnedOff,
          run: () => onBatchRow(false),
        },
      );
    }
    items.push({
      label: entry.disabled ? t("library.resume") : t("library.pause"),
      icon: entry.disabled ? "play" : "pause",
      disabled: mutation.locked,
      run: onTogglePause,
    });
    if (!isSuite) {
      items.push({
        label: t("library.wysiwyg.offHereToggle"),
        icon: entry.offHere ? "check" : "pause",
        checked: Boolean(entry.offHere),
        disabled: mutation.locked,
        run: onToggleOffHere,
      });
    }
    items.push(
      { label: t("library.revisions.btn"), icon: "history", run: onHistory },
      {
        label: t("common.copy"),
        icon: "copy",
        run: () => {
          void copyClientText(entry.resource.name, api.platform);
        },
      },
      { sep: true },
      {
        label: t("library.remove"),
        icon: "trash",
        danger: true,
        disabled: mutation.locked,
        run: onRemove,
      },
    );
    api.overlays.menu(anchor, items, point ? { point } : undefined);
  };

  const lp = useLongPress({
    onLongPress: (ev) => {
      if (rowRef.current) openActionsMenu(rowRef.current, { x: ev.x, y: ev.y });
    },
    haptic: () => triggerHaptic(api.platform, api.ui, "medium"),
  });

  const isExpandable = isSuite || entry.resource.kind === "mcp";
  return (
    <li
      className={
        `${isExpandable ? "lib-expandable-item" : ""}${isTurnedOff ? " is-paused" : ""}${selected ? " is-selected" : ""}`.trim() ||
        undefined
      }
    >
      <div
        ref={rowRef}
        className={isExpandable ? "lib-expandable-row" : "lib-flat-row"}
        data-pressing={lp.pressing ? "true" : undefined}
      >
        <div className="lib-row-lead">
          {selectMode ? (
            <input
              type="checkbox"
              className="lib-select-cb"
              aria-label={entry.resource.name}
              checked={Boolean(selected)}
              onChange={() => onToggleSelect?.()}
            />
          ) : !isSuite ? (
            <button
              type="button"
              role="switch"
              aria-checked={!isTurnedOff}
              aria-label={entry.resource.name}
              className={`switch lib-row-switch${!isTurnedOff ? " on" : ""}`}
              disabled={mutation.locked}
              onClick={(e) => {
                e.stopPropagation();
                if (entry.offHere && !entry.disabled) onToggleOffHere();
                else onTogglePause();
              }}
            />
          ) : null}

          <button
            type="button"
            className="library-entry"
            onClick={() => (selectMode ? onToggleSelect?.() : isSuite ? onToggleSuite() : onEdit())}
            onPointerDown={lp.onPointerDown}
            onPointerMove={lp.onPointerMove}
            onPointerUp={lp.onPointerUp}
            onPointerCancel={lp.onPointerCancel}
            onContextMenu={(e) => {
              e.preventDefault();
              openActionsMenu(rowRef.current ?? e.currentTarget, { x: e.clientX, y: e.clientY });
            }}
            disabled={!!mutation.problem?.unresolved}
          >
            <LibraryItemIcon {...libraryEntryIconProps(entry)} size={34} />
            <span className="library-entry-copy">
              <strong>
                <span className="ell">{entry.resource.name}</span>
                {isComposioGateway ? (
                  <span className="orch-pill is-accent lib-inline-pill">{t("library.mcp.gatewayBadge")}</span>
                ) : null}
                {entry.resource.kind === "mcp" && mcpRouterEnabled ? (
                  <span className="orch-pill is-muted lib-inline-pill">
                    {entry.resource.server.routerPolicy === "direct"
                      ? t("library.mcp.modeDirect")
                      : t("library.mcp.modeShared")}
                  </span>
                ) : null}
                {entry.offHere ? (
                  <span className="orch-pill is-warn lib-inline-pill">{t("library.wysiwyg.offHere")}</span>
                ) : entry.disabled ? (
                  <span className="orch-pill is-warn lib-inline-pill">{t("library.paused")}</span>
                ) : null}
                {entry.removedUpstream ? (
                  <span className="orch-pill is-warn lib-inline-pill">{t("library.skill.removedUpstream")}</span>
                ) : null}
                {entry.resource.kind === "skill" && skillHasUpdate ? (
                  <span className="orch-pill is-run lib-inline-pill">{t("library.skill.updateAvailable")}</span>
                ) : null}
              </strong>
              <small>
                {composioSubtitle ??
                  (entry.note ? `${entry.note} · ${summary(entry.resource, t)}` : summary(entry.resource, t))}
              </small>
            </span>
          </button>
        </div>

        <div className="lib-row-actions">
          {entry.resource.kind === "mcp" ? (
            <McpHealthBadge report={mcpHealth} checking={mcpChecking} expanded={mcpOpen} onClick={onToggleMcp} />
          ) : null}

          {isComposioGateway && onOpenConnectors ? (
            <button
              type="button"
              className="btn xs lib-soft-btn lib-mcp-gateway-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenConnectors();
              }}
            >
              <Icon name="link" cls="xs" />
              <span>{t("library.mcp.gatewayManageApps")}</span>
            </button>
          ) : null}

          {isSuite ? (
            <button type="button" className="btn xs ghost" onClick={onEdit} disabled={!!mutation.problem?.unresolved}>
              <Icon name="edit" cls="xs" />
              <span>{t("common.edit")}</span>
            </button>
          ) : (
            <TargetChipMatrix
              entry={entry}
              scopeWorkspaceId={scopeWorkspaceId}
              workspaceName={workspaceName}
              targetExecutors={targetExecutors}
              nativeStatus={nativeStatus}
              sharedSkillsDir={sharedSkillsDir}
              mutation={mutation}
              onToggleTarget={onSetTarget}
            />
          )}

          <button
            type="button"
            className="ibtn sm lib-row-more"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            disabled={!!mutation.problem?.unresolved}
            onClick={(e) => {
              e.stopPropagation();
              openActionsMenu(e.currentTarget);
            }}
          >
            <Icon name="more" cls="xs" />
          </button>
        </div>
      </div>
      {suiteOpen && entry.resource.kind === "suite" ? (
        <SuiteTopologyPreview
          orchestration={entry.resource.orchestration}
          profiles={entry.resource.profiles}
          templates={entry.resource.templates}
        />
      ) : null}
      {mcpOpen && entry.resource.kind === "mcp" && onCheckMcp ? (
        <McpInlineToolsDrawer
          entry={entry}
          report={mcpHealth}
          checking={mcpChecking}
          onCheck={onCheckMcp}
          onAfterToggle={onAfterMcpToggle}
        />
      ) : null}
    </li>
  );
}

function RemoveSkillConfirm({
  entry,
  onConfirm,
  close,
}: {
  entry: LibraryEntry;
  onConfirm: (putBack: boolean) => void;
  close: () => void;
}) {
  const t = useT();
  const [putBack, setPutBack] = useState(true);
  return (
    <div className="library-editor">
      <div className="library-editor-body">
        <p className="dlg-confirm-copy">{entry.resource.name}</p>
        {entry.homeOrigin ? (
          <WizardToggleList cls="lib-confirm-toggle-list">
            <WizardToggleRow
              icon="undo"
              title={t("library.skill.putBackLabel", { path: entry.homeOrigin.path })}
              checked={putBack}
              onChange={setPutBack}
            />
          </WizardToggleList>
        ) : null}
      </div>
      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn danger"
          onClick={() => {
            close();
            onConfirm(Boolean(entry.homeOrigin && putBack));
          }}
        >
          {t("library.remove")}
        </button>
      </div>
    </div>
  );
}

const ResourcePage = memo(function ResourcePage({
  sectionDetail,
  unmanagedSummary,
  title,
  kind,
  headerSwitch,
  nativeStatus,
  onOpenNativeSync,
  onRefreshNative,
  onOpenMarket,
}: {
  sectionDetail: LibrarySectionCountDetail | null;
  unmanagedSummary: ReturnType<typeof useUnmanagedNativeSummary>;
  title: string;
  kind: LibraryKind;
  headerSwitch?: React.ReactNode;
  nativeStatus: NativeStatusSummary | null;
  onOpenNativeSync: (initialTab?: "sync" | "conflicts" | "inventory", options?: { includeBuiltins?: boolean }) => void;
  onRefreshNative: () => void;
  onOpenMarket: (marketKind: "skills" | "mcp") => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const all = useHostTree((state) => state.library);
  const workspaces = useHostTree((state) => state.workspaces);
  const settings = useLibrarySettings();
  const scope = useLibraryScope();
  const [viewMode, setViewMode] = useLibraryViewMode();
  const [query, setQuery] = useState("");
  const [searchAll, setSearchAll] = useState(false);
  const clearSearch = useCallback(() => {
    setQuery("");
    setSearchAll(false);
  }, []);
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [expandedSuite, setExpandedSuite] = useState<string | null>(null);
  const [expandedMcp, setExpandedMcp] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [turnedOffExpanded, setTurnedOffExpanded] = useState(false);
  const [turnedOffMatchesOpen, setTurnedOffMatchesOpen] = useState(true);
  const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null);
  const [openNewInstrSet, setOpenNewInstrSet] = useState(false);
  const autoCheckedMcpRef = useRef(new Set<string>());
  const bundleInputRef = useRef<HTMLInputElement>(null);

  const prevKindRef = useRef(kind);
  useEffect(() => {
    if (prevKindRef.current === kind) return;
    prevKindRef.current = kind;
    setSelectMode(false);
    setSelectedIds(new Set());
  }, [kind]);

  // MCP live health, router & Composio gateway state
  const [mcpHealthMap, setMcpHealthMap] = useState<Map<string, McpHealthReport>>(() => new Map());
  const [checkingMcpIds, setCheckingMcpIds] = useState<Set<string>>(() => new Set());
  const [mcpRouterStatus, setMcpRouterStatus] = useState<McpRouterStatus | null>(null);

  const composioStatusRes = useHostResource<ComposioStatus>(
    host,
    kind === "mcp" && host.client.libraryComposioStatus ? "library:composioStatus" : null,
    (signal) =>
      host.client.libraryComposioStatus
        ? host.client.libraryComposioStatus({ refresh: false, signal })
        : Promise.reject(new Error("libraryComposioStatus unavailable")),
    { staleTimeMs: 30_000, tags: ["library:composioStatus", "library:native"] },
  );
  const composioStatus = kind === "mcp" ? composioStatusRes.data : null;
  const openConnectors = useCallback(() => {
    api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": "connectors" } }));
  }, [api.ui]);

  // Skills update check state
  const [skillUpdates, setSkillUpdates] = useState<SkillUpdateReport | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [cleaningGone, setCleaningGone] = useState(false);

  const connection = useHostTree((state) =>
    scope.workspace ? (host.connectionForWorkspace?.(scope.workspace.id) ?? state.connection) : state.connection,
  );
  const mutation = useLibraryMutation(scope.scopeWorkspaceId);
  const targetExecutors = useTargetExecutors(showAllAgents, nativeStatus?.full);

  const allRef = useRef(all);
  allRef.current = all;

  const checkMcpServers = useCallback(
    async (entryIds?: string[]) => {
      if (!host.client.libraryMcpCheck) return;
      const ids = entryIds ?? allRef.current.filter((e) => e.resource.kind === "mcp").map((e) => e.id);
      if (ids.length === 0) return;
      setCheckingMcpIds((prev) => new Set([...prev, ...ids]));
      try {
        const reports = await host.client.libraryMcpCheck(ids);
        setMcpHealthMap((prev) => {
          const next = new Map(prev);
          for (const r of reports) next.set(r.entryId, r);
          return next;
        });
        if (host.client.libraryMcpRouterStatus) {
          setMcpRouterStatus(await host.client.libraryMcpRouterStatus().catch(() => null));
        }
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      } finally {
        setCheckingMcpIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
      }
    },
    [api.overlays, host.client],
  );

  const refreshMcpStatus = useCallback(
    async (autoProbeUnchecked = false) => {
      let list: McpHealthReport[] = [];
      if (host.client.libraryMcpHealth) {
        try {
          list = await host.client.libraryMcpHealth();
          setMcpHealthMap(new Map(list.map((r) => [r.entryId, r])));
        } catch {
          // non-fatal
        }
      }
      if (host.client.libraryMcpRouterStatus) {
        try {
          setMcpRouterStatus(await host.client.libraryMcpRouterStatus());
        } catch {
          // non-fatal
        }
      }
      if (autoProbeUnchecked && host.client.libraryMcpCheck) {
        const toProbe = list
          .filter((r) => r.status === "unchecked" && !autoCheckedMcpRef.current.has(r.entryId))
          .map((r) => r.entryId);
        if (toProbe.length > 0) {
          for (const id of toProbe) autoCheckedMcpRef.current.add(id);
          void checkMcpServers(toProbe);
        }
      }
    },
    [checkMcpServers, host.client],
  );

  const mcpOAuthSeq = useHostTree((state) => state.mcpOAuthSeq ?? 0);
  const mcpRefreshSig = `${all.length}:${settings.mcpRouter.enabled}:${mcpOAuthSeq}`;
  const lastMcpRefreshRef = useRef<{ sig: string; refresh: typeof refreshMcpStatus } | null>(null);
  useEffect(() => {
    if (kind !== "mcp") {
      lastMcpRefreshRef.current = null;
      return;
    }
    if (lastMcpRefreshRef.current?.sig === mcpRefreshSig && lastMcpRefreshRef.current.refresh === refreshMcpStatus) {
      return;
    }
    lastMcpRefreshRef.current = { sig: mcpRefreshSig, refresh: refreshMcpStatus };
    void refreshMcpStatus(true);
  }, [kind, mcpRefreshSig, refreshMcpStatus]);

  const checkSkillUpdates = async () => {
    if (!host.client.librarySkillsUpdates) return;
    setCheckingUpdates(true);
    try {
      const report = await host.client.librarySkillsUpdates();
      setSkillUpdates(report);
      const count = report.items.filter((i) => i.hasUpdate).length + report.discoveredNew.length;
      if (count === 0) api.overlays.toast(t("library.skill.allUpToDate"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const cleanGoneSkills = async () => {
    if (!host.client.librarySkillsRemoveGone || cleaningGone) return;
    setCleaningGone(true);
    try {
      const res = await host.client.librarySkillsRemoveGone();
      api.overlays.toast(t("library.skill.cleanGoneDone", { count: res.removed.length }), { kind: "ok" });
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setCleaningGone(false);
    }
  };

  const importLocalPackage = async () => {
    if (!host.client.libraryPackageImport) return;
    const pickFolder = api.platform.pickFolder;
    const dirPath = await promptPathDialog(overlays, {
      title: t("library.importDirTitle"),
      label: t("library.importDirLabel"),
      placeholder: t("library.importDirPlaceholder"),
      okLabel: t("library.nativeSync.importBtn"),
      cancelLabel: t("common.cancel"),
      pickLabel: t("library.importDirPick"),
      ...(pickFolder ? { onPickFolder: () => pickFolder() } : {}),
    });
    if (!dirPath) return;
    try {
      const res = await host.client.libraryPackageImport(dirPath);
      api.overlays.toast(t("library.importedToast", { kind: res.kind, name: res.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const openRevisions = (entry: LibraryEntry) => {
    overlays.dialog(
      (close) => <RevisionHistoryModal entry={entry} scopeWorkspaceId={scope.scopeWorkspaceId} close={close} />,
      {
        title: t("library.revisions.title", { name: entry.resource.name }),
        cls: "wide library-editor-dialog",
      },
    );
  };

  const exportLibraryBundle = () => {
    const sanitized = all.map((e) => {
      let resource = e.resource;
      if (resource.kind === "mcp") {
        const srv = resource.server;
        if (srv.transport === "stdio" && srv.env && srv.env.length > 0) {
          resource = {
            ...resource,
            server: {
              ...srv,
              env: srv.env.map((item) => ({ name: item.name, variable: item.variable })),
            },
          };
        } else if (srv.transport !== "stdio" && srv.headers && srv.headers.length > 0) {
          resource = {
            ...resource,
            server: {
              ...srv,
              headers: srv.headers.map((item) => ({ name: item.name, value: `\${${item.name}}` })),
            },
          };
        }
      }
      return {
        resource,
        ...(e.note ? { note: e.note } : {}),
        ...(e.group ? { group: e.group } : {}),
      };
    });
    const bundle = {
      format: "ramulus-library-bundle",
      version: 1,
      exportedAt: new Date().toISOString(),
      entries: sanitized,
    };
    void saveClientFile(
      {
        filename: `ramulus-library-${new Date().toISOString().slice(0, 10)}.json`,
        text: JSON.stringify(bundle, null, 2),
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("library.bundle.exportDone", { count: sanitized.length }), { kind: "ok" });
  };

  const handleImportBundleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const entriesToImport: Array<{ resource: LibraryEntry["resource"]; note?: string; group?: string }> = [];
    try {
      const parsed = JSON.parse(await file.text()) as {
        format?: string;
        entries?: Array<{ resource?: unknown; note?: unknown; group?: unknown }>;
      };
      if (parsed?.format !== "ramulus-library-bundle" || !Array.isArray(parsed.entries)) {
        throw new Error(t("library.invalidBundle"));
      }
      for (const row of parsed.entries) {
        const res = LibraryResource.safeParse(row?.resource);
        if (!res.success) continue;
        const exists = all.some((ex) => ex.resource.kind === res.data.kind && ex.resource.name === res.data.name);
        if (exists) continue;
        entriesToImport.push({
          resource: res.data,
          ...(typeof row.note === "string" ? { note: row.note } : {}),
          ...(typeof row.group === "string" ? { group: row.group } : {}),
        });
      }
    } catch {
      api.overlays.toast(t("set.backup.importInvalid"), { kind: "err" });
      return;
    }
    if (entriesToImport.length === 0) {
      api.overlays.toast(t("library.bundle.importDone", { count: 0 }), { kind: "info" });
      return;
    }
    const ok = await overlays.confirm({
      title: `${t("library.bundle.importTitle")} (${entriesToImport.length})`,
      body: t("library.bundle.importHint"),
      ok: t("library.bundle.importConfirm"),
    });
    if (!ok) return;
    let imported = 0;
    for (const item of entriesToImport) {
      const receipt = await host.command(
        "library.add",
        {
          resource: item.resource,
          targets: [],
          ...(item.note ? { note: item.note } : {}),
          ...(item.group ? { group: item.group } : {}),
        },
        newCommandId(),
      );
      if (receipt.status === "accepted") imported += 1;
    }
    api.overlays.toast(t("library.bundle.importDone", { count: imported }), { kind: "ok" });
  };

  const openEffectivePreview = (initialExecutor: ExecutorId = "claude") => {
    const workspace = scope.workspace;
    if (!workspace) return;
    overlays.dialog(
      (close) => <EffectivePreviewModal workspaceId={workspace.id} initialExecutor={initialExecutor} close={close} />,
      { title: t("library.instr.effectiveTitle"), cls: "wide library-editor-dialog" },
    );
  };

  const openEditor = (entry?: LibraryEntry, hookInitialTab?: "config" | "test") => {
    const activeKind = entry?.resource.kind ?? kind;
    const titleText = entry
      ? activeKind === "hook"
        ? entry.resource.name
        : `${t("common.edit")} · ${entry.resource.name}`
      : t(`library.add.${activeKind}`);
    overlays.dialog(
      (close) => {
        if (activeKind === "instruction") return <InstructionEditorModal entry={entry} close={close} />;
        if (activeKind === "mcp") {
          return (
            <McpEditorModal
              entry={entry}
              healthReport={entry ? mcpHealthMap.get(entry.id) : undefined}
              onHealthUpdated={(reports) =>
                setMcpHealthMap((prev) => {
                  const next = new Map(prev);
                  for (const r of reports) next.set(r.entryId, r);
                  return next;
                })
              }
              close={close}
            />
          );
        }
        if (activeKind === "skill") return <SkillEditorModal entry={entry} close={close} />;
        if (activeKind === "hook") {
          return (
            <HookEditorModal
              entry={entry}
              workspaceId={scope.workspace?.id}
              initialTab={hookInitialTab}
              close={close}
            />
          );
        }
        if (activeKind === "profile") return <ProfileEditorModal entry={entry} close={close} />;
        return <SuiteEditorModal entry={entry} close={close} />;
      },
      {
        title: titleText,
        cls:
          activeKind === "profile" || activeKind === "suite"
            ? "wiz wide library-editor-dialog"
            : "wide library-editor-dialog",
      },
    );
  };

  const startChatWithSuite = (suiteName: string) => {
    const targetWs = currentWs(api);
    if (!targetWs) {
      api.overlays.toast(t("library.suite.detail.noWorkspaceHint"), { kind: "info" });
      api.actions.addWorkspace();
      return;
    }
    const key = draftKey(targetWs);
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [key]: {
          ...composerOf(s, key),
          workspaceId: targetWs,
          suite: suiteName,
          profile: null,
          orchTouched: true,
        },
      },
    }));
    api.openTab(key, { dest: "workbench" });
  };

  const setTarget = async (entry: LibraryEntry, executor: LibraryExecutor, enabled: boolean, inherit?: boolean) => {
    const itemKey = `${entry.id}:${executor}`;
    if (mutation.pendingKeys.has(itemKey)) return;
    if (enabled && entry.resource.kind === "hook") {
      const ok = await confirmHookEnable(
        overlays,
        t,
        entry,
        executor,
        scope.isGlobal ? null : (scope.workspace?.name ?? null),
      );
      if (!ok) return;
    }
    await mutation.performItem(
      itemKey,
      buildToggleTargetCommand(entry, scope.scopeWorkspaceId, executor, enabled, inherit),
    );
  };

  const batchRowTargets = async (entry: LibraryEntry, enabled: boolean) => {
    for (const ex of targetExecutors) {
      const resolved = resolveLibraryTarget(entry, scope.scopeWorkspaceId, ex);
      if (resolved.enabled === enabled) continue;
      await mutation.performItem(
        `${entry.id}:${ex}`,
        buildToggleTargetCommand(entry, scope.scopeWorkspaceId, ex, enabled),
      );
    }
  };

  const batchGroupExecutor = async (groupEntries: LibraryEntry[], executor: ExecutorId, enabled: boolean) => {
    const ids = groupEntries.filter((e) => !e.disabled).map((e) => e.id);
    if (ids.length === 0) return;
    await mutation.performItem(`group:${executor}`, {
      type: "library.targetBatch",
      commandId: newCommandId(),
      entryIds: ids,
      workspaceId: scope.scopeWorkspaceId,
      executor,
      enabled,
    });
  };

  const items = useMemo(() => {
    const byKind = all.filter(({ resource }) => resource.kind === kind);
    if (kind === "instruction") {
      return byKind.filter(
        ({ resource }) =>
          resource.kind === "instruction" && (resource.setId ?? "default") === settings.activeInstructionSetId,
      );
    }
    return byKind;
  }, [all, kind, settings.activeInstructionSetId]);

  const search = query.trim().toLowerCase();
  const turnedOffOpen = search ? turnedOffMatchesOpen : turnedOffExpanded;
  const sourceItems = searchAll && search ? all : items;
  const shown = useMemo(
    () =>
      sourceItems
        .filter(
          ({ resource, note, group }) =>
            !search ||
            `${resource.name} ${resource.kind} ${note ?? ""} ${group ?? ""} ${summary(resource, t)}`
              .toLowerCase()
              .includes(search),
        )
        .sort((a, b) =>
          a.resource.kind === "instruction" && b.resource.kind === "instruction"
            ? a.resource.order - b.resource.order
            : a.resource.name.localeCompare(b.resource.name),
        ),
    [sourceItems, search, t],
  );

  const skillUpdateIds = useMemo(
    () => new Set((skillUpdates?.items ?? []).filter((i) => i.hasUpdate).map((i) => i.entryId)),
    [skillUpdates],
  );

  const goneSkillsCount = useMemo(
    () => (kind === "skill" ? items.filter((e) => e.removedUpstream).length : 0),
    [items, kind],
  );

  const activeShown = useMemo(() => shown.filter((e) => !e.disabled && !e.offHere), [shown]);
  const turnedOffShown = useMemo(() => shown.filter((e) => Boolean(e.disabled || e.offHere)), [shown]);

  const skillGroups = useMemo(() => {
    if (kind !== "skill" || search) return null;
    const grouped = new Map<string, LibraryEntry[]>();
    const ungrouped: LibraryEntry[] = [];
    for (const e of activeShown) {
      if (e.group) {
        const list = grouped.get(e.group) ?? [];
        list.push(e);
        grouped.set(e.group, list);
      } else {
        ungrouped.push(e);
      }
    }
    if (grouped.size === 0) return null;
    return { grouped: [...grouped.entries()], ungrouped };
  }, [kind, activeShown, search]);

  const hooksDisabledAgents = useMemo(() => {
    if (kind !== "hook" || !nativeStatus?.full) return [];
    return nativeStatus.full.executors
      .filter((e) => e.installed && e.hooksDisabled)
      .map((e) => EXECUTOR_NAMES[e.executor] ?? e.executor);
  }, [kind, nativeStatus]);

  const inlineConflicts = nativeStatus?.full?.problems ?? [];

  const resolveInlineConflict = async (
    problemId: string,
    action: "take_edits" | "use_ramulus" | "keep_mine",
    name: string,
  ) => {
    setResolvingConflictId(problemId);
    try {
      if (action === "take_edits" && host.client.libraryNativeSyncTakeEdits) {
        await host.client.libraryNativeSyncTakeEdits(problemId);
        api.overlays.toast(t("library.nativeSync.takeEditsDone", { name }), { kind: "ok" });
      } else if (host.client.libraryNativeSyncResolve) {
        await host.client.libraryNativeSyncResolve(problemId, action);
        api.overlays.toast(t("set.saved"), { kind: "ok" });
      }
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setResolvingConflictId(null);
    }
  };

  const toggleMcpPolicy = async (entry: LibraryEntry) => {
    if (entry.resource.kind !== "mcp") return;
    const nextPolicy: "shared" | "direct" = entry.resource.server.routerPolicy === "direct" ? "shared" : "direct";
    const { routerPolicy: _prev, ...restServer } = entry.resource.server;
    const nextServer = nextPolicy === "direct" ? { ...restServer, routerPolicy: "direct" as const } : restServer;
    const ok = await mutation.performItem(`${entry.id}:policy`, {
      type: "library.update",
      commandId: newCommandId(),
      entryId: entry.id,
      revision: entry.revision,
      resource: { kind: "mcp", name: entry.resource.name, server: nextServer },
      note: entry.note ?? null,
    });
    if (ok) {
      void refreshMcpStatus(false);
      onRefreshNative();
    }
  };

  const handleRemoveEntry = (entry: LibraryEntry) => {
    if (entry.resource.kind === "skill" && entry.homeOrigin) {
      overlays.dialog(
        (close) => (
          <RemoveSkillConfirm
            entry={entry}
            close={close}
            onConfirm={(putBack) => {
              void mutation
                .perform({
                  type: "library.remove",
                  commandId: newCommandId(),
                  entryId: entry.id,
                  revision: entry.revision,
                  ...(putBack ? { putBack: true } : {}),
                })
                .then((ok) => {
                  if (ok) {
                    onRefreshNative();
                  }
                });
            }}
          />
        ),
        { title: t("library.remove"), cls: "confirm library-editor-dialog" },
      );
      return;
    }
    void overlays.confirm({ title: t("library.remove"), body: entry.resource.name, danger: true }).then((ok) => {
      if (!ok) return;
      void mutation
        .perform({
          type: "library.remove",
          commandId: newCommandId(),
          entryId: entry.id,
          revision: entry.revision,
        })
        .then((done) => {
          if (done) {
            onRefreshNative();
          }
        });
    });
  };

  const runBulkAction = async (action: "enable_all" | "disable_all" | "pause" | "resume" | "delete") => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    if (action === "delete") {
      const ok = await overlays.confirm({
        title: t("library.remove"),
        body: t("library.bulk.deleteConfirm", { count: ids.length }),
        danger: true,
      });
      if (!ok) return;
      const entries = ids
        .map((id) => all.find((e) => e.id === id))
        .filter((e): e is LibraryEntry => Boolean(e))
        .map((e) => ({ entryId: e.id, revision: e.revision }));
      if (entries.length === 0) return;
      const done = await mutation.perform({
        type: "library.removeBatch",
        commandId: newCommandId(),
        entries,
      });
      if (done) {
        setSelectedIds(new Set());
        setSelectMode(false);
        onRefreshNative();
      }
      return;
    }
    if (action === "pause" || action === "resume") {
      for (const id of ids) {
        await mutation.performItem(`${id}:bulk`, {
          type: "library.setDisabled",
          commandId: newCommandId(),
          entryId: id,
          disabled: action === "pause",
        });
      }
      setSelectedIds(new Set());
      onRefreshNative();
      return;
    }
    const enable = action === "enable_all";
    if (enable) {
      const selectedEntries = ids
        .map((id) => all.find((e) => e.id === id))
        .filter((e): e is LibraryEntry => Boolean(e));
      const nonHookIds = selectedEntries.filter((e) => e.resource.kind !== "hook").map((e) => e.id);
      const hookEntries = selectedEntries.filter((e) => e.resource.kind === "hook");
      if (nonHookIds.length > 0) {
        for (const ex of targetExecutors) {
          await mutation.performItem(`bulk:${ex}`, {
            type: "library.targetBatch",
            commandId: newCommandId(),
            entryIds: nonHookIds,
            workspaceId: scope.scopeWorkspaceId,
            executor: ex,
            enabled: true,
          });
        }
      }
      for (const hookEntry of hookEntries) {
        for (const ex of targetExecutors) {
          if (resolveLibraryTarget(hookEntry, scope.scopeWorkspaceId, ex).enabled) continue;
          const ok = await confirmHookEnable(
            overlays,
            t,
            hookEntry,
            ex,
            scope.isGlobal ? null : (scope.workspace?.name ?? null),
          );
          if (!ok) continue;
          await mutation.performItem(
            `${hookEntry.id}:${ex}`,
            buildToggleTargetCommand(hookEntry, scope.scopeWorkspaceId, ex, true),
          );
        }
      }
    } else {
      for (const ex of targetExecutors) {
        await mutation.performItem(`bulk:${ex}`, {
          type: "library.targetBatch",
          commandId: newCommandId(),
          entryIds: ids,
          workspaceId: scope.scopeWorkspaceId,
          executor: ex,
          enabled: false,
        });
      }
    }
    setSelectedIds(new Set());
    onRefreshNative();
  };

  // Build clean overflow menu items tailored to this resource kind (replaces 5-6 noisy header buttons!)
  const extraMenuItems: MenuItem[] = [];
  if (kind === "skill") {
    if (host.client.librarySkillsUpdates) {
      extraMenuItems.push({
        label: t("library.skill.checkUpdates"),
        icon: "reload",
        disabled: checkingUpdates,
        run: () => void checkSkillUpdates(),
      });
    }
    if (goneSkillsCount > 0 && host.client.librarySkillsRemoveGone) {
      extraMenuItems.push({
        label: t("library.skill.cleanGone", { count: goneSkillsCount }),
        icon: "trash",
        disabled: cleaningGone,
        run: () => void cleanGoneSkills(),
      });
    }
    if (host.client.libraryPackageImport) {
      extraMenuItems.push({
        label: t("library.skill.importPkg"),
        icon: "importData",
        run: () => void importLocalPackage(),
      });
    }
  }
  if (kind === "mcp") {
    if (host.client.libraryMcpCheck && items.length > 0) {
      extraMenuItems.push({
        label: t("library.mcp.checkAll"),
        icon: "checks",
        disabled: checkingMcpIds.size > 0,
        run: () => void checkMcpServers(),
      });
    }
    if (settings.mcpRouter.enabled && host.client.libraryMcpRouterConnect) {
      extraMenuItems.push({
        label: t("library.mcp.connect"),
        icon: "link",
        run: () =>
          overlays.dialog((close) => <McpConnectModal close={close} />, {
            title: t("library.mcp.connectTitle"),
            sub: t("library.mcp.connectSub"),
            cls: "wide library-editor-dialog",
          }),
      });
    }
  }
  if (kind === "instruction") {
    extraMenuItems.push({
      label: t("library.instr.newSet"),
      icon: "plus",
      run: () => setOpenNewInstrSet(true),
    });
  }
  if (kind === "profile" || kind === "suite") {
    if (host.client.libraryPackagesProbe && host.client.libraryPackagesInstall) {
      extraMenuItems.push({
        label: t("library.pkg.installBtn"),
        icon: "download",
        run: () =>
          overlays.dialog(
            (close) => (
              <PackageInstallModal
                defaultKinds={kind === "profile" ? ["profile"] : ["suite", "profile"]}
                onInstalled={onRefreshNative}
                close={close}
              />
            ),
            { title: t("library.pkg.installTitle"), cls: "wide library-editor-dialog" },
          ),
      });
    }
    if (host.client.libraryPackageImport) {
      extraMenuItems.push({
        label: t("library.skill.importPkg"),
        icon: "importData",
        run: () => void importLocalPackage(),
      });
    }
  }

  // Whisper-quiet status chip in toolbar ONLY when MCP Router or Skill Router is active
  const activeRouterChip = useMemo(() => {
    if (kind === "mcp" && settings.mcpRouter.enabled) {
      return (
        <button
          type="button"
          className="lib-router-chip"
          onClick={() =>
            host.client.libraryMcpRouterConnect
              ? overlays.dialog((close) => <McpConnectModal close={close} />, {
                  title: t("library.mcp.connectTitle"),
                  sub: t("library.mcp.connectSub"),
                  cls: "wide library-editor-dialog",
                })
              : onOpenNativeSync("sync")
          }
        >
          <Icon name="link" cls="xs" />
          <span>
            {t("library.mcp.routerShort")}
            {mcpRouterStatus ? ` · ${mcpRouterStatus.serverCount}` : ""}
          </span>
        </button>
      );
    }
    if (kind === "skill" && settings.skillRouter.enabled) {
      return (
        <button type="button" className="lib-router-chip" onClick={() => onOpenNativeSync("sync")}>
          <Icon name="sparkles" cls="xs" />
          <span>{t("library.skill.routerShort")}</span>
        </button>
      );
    }
    return null;
  }, [
    host.client.libraryMcpRouterConnect,
    kind,
    mcpRouterStatus,
    onOpenNativeSync,
    overlays,
    settings.mcpRouter.enabled,
    settings.skillRouter.enabled,
    t,
  ]);

  const renderRow = (entry: LibraryEntry) => {
    const entryKind = entry.resource.kind;
    const isSuite = entryKind === "suite";
    const suiteOpen = isSuite && (expandedSuite === entry.id || shown.length === 1);
    const mcpOpen = entryKind === "mcp" && expandedMcp === entry.id;
    return (
      <LibraryEntryRow
        key={entry.id}
        entry={entry}
        isSuite={isSuite}
        suiteOpen={suiteOpen}
        mcpOpen={mcpOpen}
        scopeWorkspaceId={scope.scopeWorkspaceId}
        workspaceName={scope.isGlobal ? null : (scope.workspace?.name ?? null)}
        targetExecutors={targetExecutors}
        nativeStatus={nativeStatus?.full}
        sharedSkillsDir={settings.nativeSync.sharedAgentsSkillsDir}
        mcpRouterEnabled={settings.mcpRouter.enabled}
        selectMode={selectMode}
        selected={selectedIds.has(entry.id)}
        onToggleSelect={() =>
          setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(entry.id)) next.delete(entry.id);
            else next.add(entry.id);
            return next;
          })
        }
        mutation={mutation}
        mcpHealth={entryKind === "mcp" ? mcpHealthMap.get(entry.id) : undefined}
        mcpChecking={entryKind === "mcp" ? checkingMcpIds.has(entry.id) : false}
        skillHasUpdate={entryKind === "skill" ? skillUpdateIds.has(entry.id) : false}
        composioStatus={kind === "mcp" ? composioStatus : null}
        onOpenConnectors={kind === "mcp" ? openConnectors : undefined}
        onCheckMcp={entryKind === "mcp" ? () => void checkMcpServers([entry.id]) : undefined}
        onToggleMcp={entryKind === "mcp" ? () => setExpandedMcp(mcpOpen ? null : entry.id) : undefined}
        onToggleMcpPolicy={entryKind === "mcp" ? () => void toggleMcpPolicy(entry) : undefined}
        onAfterMcpToggle={entryKind === "mcp" ? () => void refreshMcpStatus(false) : undefined}
        onOpenSkillFiles={
          entryKind === "skill" && host.client.librarySkillFiles
            ? () =>
                overlays.dialog((closeFiles) => <SkillFilesModal entry={entry} close={closeFiles} />, {
                  title: t("library.skill.filesTitle", { name: entry.resource.name }),
                  cls: "wide library-editor-dialog lib-files-dialog",
                })
            : undefined
        }
        onToggleSuite={() => setExpandedSuite(suiteOpen ? null : entry.id)}
        onEdit={() => openEditor(entry)}
        onHistory={() => openRevisions(entry)}
        onTestHook={entryKind === "hook" ? () => openEditor(entry, "test") : undefined}
        onTogglePause={() =>
          void mutation
            .performItem(`${entry.id}:pause`, {
              type: "library.setDisabled",
              commandId: newCommandId(),
              entryId: entry.id,
              disabled: !entry.disabled,
            })
            .then((ok) => {
              if (ok) onRefreshNative();
            })
        }
        onToggleOffHere={() =>
          void mutation
            .performItem(`${entry.id}:offHere`, {
              type: "library.setOffHere",
              commandId: newCommandId(),
              entryId: entry.id,
              offHere: !entry.offHere,
            })
            .then((ok) => {
              if (ok) onRefreshNative();
            })
        }
        onBatchRow={(enabled) => void batchRowTargets(entry, enabled)}
        onRemove={() => handleRemoveEntry(entry)}
        onSetTarget={(e, ex, en, inh) => void setTarget(e, ex, en, inh)}
      />
    );
  };

  const isGalleryKind = kind === "suite" || kind === "profile";
  const headerPrimaryCount = isGalleryKind
    ? (sectionDetail?.total ?? items.length)
    : (sectionDetail?.managed ?? items.length);
  const headerDiscoveredCount = sectionDetail?.discovered ?? 0;
  const headerBuiltinCount = sectionDetail?.builtin ?? 0;
  const headerCountTip =
    formatSectionCountTip(sectionDetail, t) ??
    (!isGalleryKind && headerPrimaryCount > 0
      ? t("library.count.summary", { managed: headerPrimaryCount })
      : undefined);
  const showProfileSyncChrome = kind === "profile" && items.length > 0;
  const builtinCatalog = useBuiltinSkillSearch(kind === "skill", search);
  const discovered = useMemo(
    () =>
      unmanagedSummary.allGroups.filter(
        (item) =>
          item.kind === kind &&
          (!search ||
            [item.name, item.summary, ...item.aliases, ...item.sources].some((value) =>
              value.toLowerCase().includes(search),
            )),
      ),
    [kind, search, unmanagedSummary.allGroups],
  );

  const discovery = (
    <InYourAgentsSection
      groups={discovered}
      filtered={!!search}
      loading={unmanagedSummary.loading}
      onRefresh={unmanagedSummary.refreshInventory}
      onChanged={onRefreshNative}
    />
  );

  return (
    <section className="doc library-page">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1>{title}</h1>
          {headerSwitch}
          {headerPrimaryCount > 0 ? (
            <span className="orch-pill is-muted num" title={headerCountTip}>
              {headerPrimaryCount}
            </span>
          ) : null}
          {headerDiscoveredCount > 0 ? (
            <span className="orch-pill is-muted lib-header-hint-pill" title={headerCountTip}>
              {t("library.count.discoveredHint", { count: headerDiscoveredCount })}
            </span>
          ) : !isGalleryKind && headerPrimaryCount === 0 && headerBuiltinCount > 0 ? (
            <span className="orch-pill is-muted lib-header-hint-pill" title={headerCountTip}>
              {t("library.count.builtin", { count: headerBuiltinCount })}
            </span>
          ) : null}
        </div>
        <div className="acts">
          {kind === "skill" || kind === "mcp" ? (
            <button type="button" className="btn sm" onClick={() => onOpenMarket(kind === "skill" ? "skills" : "mcp")}>
              <Icon name="globe" cls="xs" />
              <span>{t("library.section.market")}</span>
            </button>
          ) : null}
          <button type="button" className="btn primary" onClick={() => openEditor()} disabled={mutation.locked}>
            <Icon name="plus" cls="sm" />
            <span>{t(`library.add.${kind}`)}</span>
          </button>
        </div>
      </div>

      {connection === "connecting" && !workspaces.length ? <p role="status">{t("library.loading")}</p> : null}
      {connection !== "live" && connection !== "connecting" ? (
        <div className="notice" role="status">
          {t("library.offline")}
        </div>
      ) : null}

      <input
        ref={bundleInputRef}
        type="file"
        accept=".json,application/json"
        hidden
        className="lib-hidden-file-input"
        onChange={(e) => void handleImportBundleFile(e)}
      />
      <LibraryTopChrome
        query={query}
        onQueryChange={setQuery}
        onClearSearch={clearSearch}
        searchAll={searchAll}
        onToggleSearchAll={() => setSearchAll((v) => !v)}
        showAllAgents={showAllAgents}
        showScope={kind === "suite" ? false : kind === "profile" ? showProfileSyncChrome : true}
        showViewSwitch={!isGalleryKind}
        {...(isGalleryKind && !showProfileSyncChrome ? {} : { onToggleAllAgents: () => setShowAllAgents((v) => !v) })}
        nativeStatus={nativeStatus}
        unmanagedCount={kind === "suite" ? 0 : unmanagedSummary.totalActionable}
        onOpenBringIn={kind === "suite" ? undefined : () => onOpenNativeSync("inventory")}
        onOpenNativeSync={
          kind === "suite" || (kind === "profile" && !showProfileSyncChrome)
            ? undefined
            : () => onOpenNativeSync("sync")
        }
        onOpenBackups={kind === "suite" ? undefined : () => onOpenNativeSync("conflicts")}
        onOpenEffectivePreview={!isGalleryKind && scope.workspace ? () => openEffectivePreview("claude") : undefined}
        onExportBundle={exportLibraryBundle}
        onImportBundle={() => bundleInputRef.current?.click()}
        selectMode={selectMode}
        onToggleSelectMode={
          !isGalleryKind && viewMode === "item" && items.length > 0
            ? () => {
                setSelectMode((v) => !v);
                setSelectedIds(new Set());
              }
            : undefined
        }
        extraMenuItems={extraMenuItems}
        extraRight={activeRouterChip}
      />

      {inlineConflicts.length > 0 ? (
        <div className="lib-conflict-banner lib-conflict-inline" role="alert">
          <div className="lib-conflict-banner-head">
            <div className="lib-inline-title">
              <span className="lib-sync-dot is-warn-dot" aria-hidden="true" />
              <strong>{t("library.wysiwyg.conflictBanner", { count: inlineConflicts.length })}</strong>
            </div>
            <button type="button" className="btn xs" onClick={() => onOpenNativeSync("conflicts")}>
              {t("library.nativeSync.tab.conflicts")}
            </button>
          </div>
          <div className="lib-conflict-quick-list">
            {inlineConflicts.slice(0, 3).map((p) => {
              const busy = resolvingConflictId === p.id;
              const isCopyEdit = p.kind === "skill" && p.code === "user_modified";
              return (
                <div key={p.id} className="lib-conflict-quick-row">
                  <span className="lib-sync-agent-id">
                    <ExecLogo executor={p.executor} />
                    <strong className="mono">{p.name}</strong>
                    <span className="dim ell">{p.message}</span>
                  </span>
                  <div className="acts">
                    {isCopyEdit ? (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={busy}
                        onClick={() => void resolveInlineConflict(p.id, "take_edits", p.name)}
                      >
                        {busy ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                        <span>{t("library.wysiwyg.conflictOneClick")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`btn xs${isCopyEdit ? "" : " primary"}`}
                      disabled={busy}
                      onClick={() => void resolveInlineConflict(p.id, "use_ramulus", p.name)}
                    >
                      {t("library.nativeSync.useRamulus")}
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={busy}
                      onClick={() => void resolveInlineConflict(p.id, "keep_mine", p.name)}
                    >
                      {t("library.nativeSync.keepMine")}
                    </button>
                  </div>
                </div>
              );
            })}
            {inlineConflicts.length > 3 ? (
              <div className="lib-conflict-more-row">
                <button
                  type="button"
                  className="lib-mini-pill lib-conflict-more-btn"
                  onClick={() => onOpenNativeSync("conflicts")}
                >
                  <span className="num">+{inlineConflicts.length - 3}</span>
                  <span>{t("library.nativeSync.tab.conflicts")}</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {hooksDisabledAgents.length > 0 ? (
        <div className="lib-conflict-banner" role="status">
          <div className="lib-inline-title">
            <Icon name="info" cls="xs" />
            <span>{t("library.wysiwyg.hooksDisabledWarn", { agents: hooksDisabledAgents.join(", ") })}</span>
          </div>
          <button type="button" className="btn xs" onClick={() => onOpenNativeSync("sync")}>
            {t("library.nativeSync.tab.sync")}
          </button>
        </div>
      ) : null}

      {viewMode === "agent" && !isGalleryKind ? (
        <ByAgentView
          nativeStatus={nativeStatus}
          query={query}
          showAllAgents={showAllAgents}
          activeKind={kind}
          onEditEntry={(entry) => openEditor(entry)}
          onSwitchToItems={() => setViewMode("item")}
          onPreviewEffective={(ex) => openEffectivePreview(ex)}
          onChanged={onRefreshNative}
        />
      ) : kind === "suite" && !(searchAll && search) ? (
        <>
          <LibraryError mutation={mutation} />
          <SuiteGallery
            query={query}
            customEntries={items}
            onOpenWizard={(entry) => openEditor(entry)}
            onOpenRouting={() => api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": "routing" } }))}
            onStartChat={startChatWithSuite}
            onClearQuery={clearSearch}
            onRemoveEntry={handleRemoveEntry}
          />
        </>
      ) : kind === "profile" && !(searchAll && search) ? (
        <>
          <LibraryError mutation={mutation} />
          <ProfileGallery
            query={query}
            hasDiscoveredMatches={!!search && discovered.length > 0}
            customEntries={items}
            scopeWorkspaceId={scope.scopeWorkspaceId}
            workspaceName={scope.isGlobal ? null : (scope.workspace?.name ?? null)}
            targetExecutors={targetExecutors}
            nativeStatus={nativeStatus?.full}
            mutation={mutation}
            onOpenWizard={(entry) => openEditor(entry)}
            onOpenHistory={openRevisions}
            onTogglePause={(entry) =>
              void mutation
                .performItem(`${entry.id}:pause`, {
                  type: "library.setDisabled",
                  commandId: newCommandId(),
                  entryId: entry.id,
                  disabled: !entry.disabled,
                })
                .then((ok) => {
                  if (ok) onRefreshNative();
                })
            }
            onRemoveEntry={handleRemoveEntry}
            onSetTarget={(e, ex, en, inh) => void setTarget(e, ex, en, inh)}
            onClearQuery={clearSearch}
          />
          {discovery}
        </>
      ) : (
        <>
          {kind === "instruction" ? (
            <InstructionSetsBar
              forceOpen={openNewInstrSet}
              onForceOpenHandled={() => setOpenNewInstrSet(false)}
              onPreviewEffective={() => openEffectivePreview("claude")}
            />
          ) : null}

          {kind === "skill" ? (
            <SkillUpdatesStrip report={skillUpdates} onRefresh={() => void checkSkillUpdates()} />
          ) : null}

          <LibraryError mutation={mutation} />

          {kind === "skill" ? (
            <BuiltinSkillsSection catalog={builtinCatalog} onOpenNativeSync={onOpenNativeSync} />
          ) : null}

          {activeShown.length > 0 ? (
            skillGroups ? (
              <div className="lib-sync-stack">
                {skillGroups.grouped.map(([groupName, groupItems]) => {
                  const collapsed = collapsedGroups.has(groupName);
                  return (
                    <div key={groupName} className="lib-skill-group">
                      <div className="lib-skill-group-head">
                        <button
                          type="button"
                          className="lib-group-toggle"
                          aria-expanded={!collapsed}
                          onClick={() =>
                            setCollapsedGroups((prev) => {
                              const next = new Set(prev);
                              if (next.has(groupName)) next.delete(groupName);
                              else next.add(groupName);
                              return next;
                            })
                          }
                        >
                          <span className={`lib-chev${!collapsed ? " is-open" : ""}`} aria-hidden="true">
                            <Icon name="chev" cls="xs" />
                          </span>
                          <strong className="mono">{groupName}</strong>
                          <span className="orch-pill is-muted num">{groupItems.length}</span>
                        </button>
                        <fieldset className="library-targets" aria-label={t("library.groupAria", { name: groupName })}>
                          {targetExecutors.map((ex) => {
                            const activeCount = groupItems.filter(
                              (e) =>
                                !e.disabled &&
                                !e.offHere &&
                                resolveLibraryTarget(e, scope.scopeWorkspaceId, ex).enabled,
                            ).length;
                            const allOn = activeCount === groupItems.length && groupItems.length > 0;
                            const partial = activeCount > 0 && !allOn;
                            return (
                              <button
                                key={ex}
                                type="button"
                                className={`library-chip${partial ? " is-partial" : ""}`}
                                aria-label={EXECUTOR_NAMES[ex] ?? ex}
                                aria-pressed={allOn ? "true" : partial ? "mixed" : "false"}
                                title={`${EXECUTOR_NAMES[ex] ?? ex}: ${activeCount}/${groupItems.length}`}
                                disabled={mutation.locked}
                                onClick={() => void batchGroupExecutor(groupItems, ex, !allOn)}
                              >
                                <ExecLogo executor={ex} />
                              </button>
                            );
                          })}
                        </fieldset>
                      </div>
                      <div
                        className={`lib-collapse-grid${!collapsed ? " is-open" : ""}`}
                        aria-hidden={collapsed || undefined}
                        inert={collapsed || undefined}
                      >
                        <div className="lib-collapse-inner">
                          <ul className="library-rows lib-group-rows">{groupItems.map(renderRow)}</ul>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {skillGroups.ungrouped.length > 0 ? (
                  <ul className="library-rows">{skillGroups.ungrouped.map(renderRow)}</ul>
                ) : null}
              </div>
            ) : (
              <ul className="library-rows">{activeShown.map(renderRow)}</ul>
            )
          ) : turnedOffShown.length === 0 &&
            discovered.length === 0 &&
            (!search || builtinCatalog.matches.length === 0) &&
            (connection === "live" || items.length) &&
            !(isGalleryKind && !search) ? (
            unmanagedSummary.error && kind !== "suite" ? (
              <div role="alert" className="notice err">
                <span>{unmanagedSummary.error}</span>
                <button type="button" className="btn sm" onClick={() => void unmanagedSummary.refreshInventory()}>
                  {t("common.retry")}
                </button>
              </div>
            ) : unmanagedSummary.loading && kind !== "suite" ? (
              <p role="status">{t("library.loading")}</p>
            ) : !search && kind === "skill" && headerBuiltinCount > 0 ? (
              <div className="lib-empty-compact" role="status">
                <div className="lib-empty-compact-lead">
                  <span className="library-tile" aria-hidden="true">
                    <Icon name="sparkles" cls="sm" />
                  </span>
                  <div className="lib-empty-compact-copy">
                    <strong>{t("library.empty.builtinOnlyTitle")}</strong>
                    <p className="dim">{t("library.empty.builtinOnlyBody", { count: headerBuiltinCount })}</p>
                  </div>
                </div>
                <div className="acts lib-empty-compact-acts">
                  <button type="button" className="btn sm primary" onClick={() => onOpenMarket("skills")}>
                    <Icon name="globe" cls="xs" />
                    <span>{t("library.market.browseCta")}</span>
                  </button>
                  <button type="button" className="btn sm" onClick={() => openEditor()} disabled={mutation.locked}>
                    <Icon name="plus" cls="xs" />
                    <span>{t("library.add.skill")}</span>
                  </button>
                </div>
              </div>
            ) : (
              <EmptyState
                surface="doc"
                scene={search ? "search" : "library"}
                title={search ? t("library.noMatches") : t("library.emptyTitle", { section: title })}
                body={!search ? t(`library.start.${kind}`) : undefined}
                actions={
                  search ? (
                    <button type="button" className="btn sm" onClick={clearSearch}>
                      {t("right.clearFilter")}
                    </button>
                  ) : (
                    <div className="acts">
                      {kind === "skill" || kind === "mcp" ? (
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => onOpenMarket(kind === "skill" ? "skills" : "mcp")}
                        >
                          <Icon name="globe" cls="sm" />
                          <span>{t("library.market.browseCta")}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={kind === "skill" || kind === "mcp" ? "btn" : "btn primary"}
                        onClick={() => openEditor()}
                        disabled={mutation.locked}
                      >
                        <Icon name="plus" cls="sm" />
                        <span>{t(`library.add.${kind}`)}</span>
                      </button>
                    </div>
                  )
                }
              />
            )
          ) : null}

          {turnedOffShown.length > 0 ? (
            <section className="lib-turned-off-section">
              <button
                type="button"
                className="lib-group-toggle"
                aria-expanded={turnedOffOpen}
                onClick={() => (search ? setTurnedOffMatchesOpen : setTurnedOffExpanded)(!turnedOffOpen)}
              >
                <span className={`lib-chev${turnedOffOpen ? " is-open" : ""}`} aria-hidden="true">
                  <Icon name="chev" cls="xs" />
                </span>
                <span>{t("library.wysiwyg.turnedOff", { count: turnedOffShown.length })}</span>
              </button>
              <div
                className={`lib-collapse-grid${turnedOffOpen ? " is-open" : ""}`}
                aria-hidden={!turnedOffOpen || undefined}
                inert={!turnedOffOpen || undefined}
              >
                <div className="lib-collapse-inner">
                  <ul className="library-rows">{turnedOffShown.map(renderRow)}</ul>
                </div>
              </div>
            </section>
          ) : null}

          {!search &&
          !scope.isGlobal &&
          scope.scopeWorkspaceId &&
          (kind === "skill" || kind === "mcp" || kind === "hook") ? (
            <ProjectSyncSection
              focusWorkspaceId={scope.scopeWorkspaceId}
              filterKind={kind}
              onChanged={onRefreshNative}
            />
          ) : null}

          {kind !== "suite" ? discovery : null}

          {selectMode && selectedIds.size > 0 ? (
            <section className="lib-bulk-bar" aria-label={t("library.wysiwyg.select")}>
              <strong>{t("library.wysiwyg.selectedCount", { count: selectedIds.size })}</strong>
              <div className="acts">
                {kind !== "hook" ? (
                  <>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={mutation.locked}
                      onClick={() => void runBulkAction("enable_all")}
                    >
                      {t("library.bulk.enableAll")}
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={mutation.locked}
                      onClick={() => void runBulkAction("disable_all")}
                    >
                      {t("library.bulk.disableAll")}
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="btn xs"
                  disabled={mutation.locked}
                  onClick={() => void runBulkAction("pause")}
                >
                  {t("library.bulk.pause")}
                </button>
                <button
                  type="button"
                  className="btn xs"
                  disabled={mutation.locked}
                  onClick={() => void runBulkAction("resume")}
                >
                  {t("library.bulk.resume")}
                </button>
                <button
                  type="button"
                  className="btn xs danger"
                  disabled={mutation.locked}
                  onClick={() => void runBulkAction("delete")}
                >
                  <Icon name="trash" cls="xs" />
                  <span>{t("library.remove")}</span>
                </button>
              </div>
            </section>
          ) : null}
        </>
      )}
    </section>
  );
});

export function LibraryPage() {
  useEnsureDeferredSnapshot(true);
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const overlays = useOverlays();
  const tier = useFormTier();
  const rawSectionId = useRawLibrarySectionId();
  const section = useLibrarySection();
  const settings = useLibrarySettings();
  const openSyncTrigger = useUi((s) => s.filter["library:openNativeSync"]);
  const title = t(section.titleKey);
  const lead = t(section.leadKey);
  // The kept-alive sections share one inventory subscription and one set of counts.
  const sectionCounts = useLibrarySectionCounts();
  const unmanagedSummary = useUnmanagedNativeSummary();

  const libraryLen = useHostTree((state) => state.library.length);
  const nativeStatusRes = useHostResource<NativeSyncStatus>(
    host,
    host.client.libraryNativeStatus ? "library:nativeStatus" : null,
    (signal) =>
      host.client.libraryNativeStatus
        ? host.client.libraryNativeStatus(signal)
        : Promise.reject(new Error("libraryNativeStatus unavailable")),
    { staleTimeMs: 15_000, tags: ["library:native"] },
  );
  const nativeSyncStatus = nativeStatusRes.data;
  const refreshNativeStatus = useCallback(() => {
    void nativeStatusRes.refresh(true);
    host.resources?.invalidate("library:native");
    host.resources?.invalidate("library:plugins", { exact: true });
    host.resources?.invalidate("library:composioStatus", { exact: true });
  }, [host.resources, nativeStatusRes.refresh]);

  const nativeDepsRef = useRef<string | null>(null);
  const nativeDepsSig = `${settings.nativeSync.enabled}:${settings.nativeSync.sharedAgentsSkillsDir}:${settings.nativeSync.skillDelivery}:${libraryLen}`;
  useEffect(() => {
    if (nativeDepsRef.current === null) {
      nativeDepsRef.current = nativeDepsSig;
      return;
    }
    if (nativeDepsRef.current !== nativeDepsSig) {
      nativeDepsRef.current = nativeDepsSig;
      refreshNativeStatus();
    }
  }, [nativeDepsSig, refreshNativeStatus]);

  const nativeSummary = useMemo<NativeStatusSummary>(() => {
    if (!nativeSyncStatus) {
      return { enabled: settings.nativeSync.enabled, applied: 0, conflicts: 0, full: null };
    }
    const applied = nativeSyncStatus.executors.reduce((acc, e) => acc + e.appliedCount, 0);
    return {
      enabled: nativeSyncStatus.enabled,
      applied,
      conflicts: nativeSyncStatus.problems.length,
      ...(nativeSyncStatus.libraryDir ? { libraryDir: nativeSyncStatus.libraryDir } : {}),
      ...(nativeSyncStatus.skillsDir ? { skillsDir: nativeSyncStatus.skillsDir } : {}),
      ...(nativeSyncStatus.sharedSkillsDir ? { sharedSkillsDir: nativeSyncStatus.sharedSkillsDir } : {}),
      full: nativeSyncStatus,
    };
  }, [nativeSyncStatus, settings.nativeSync.enabled]);

  const openNativeSync = useCallback(
    (initialTab: "sync" | "conflicts" | "inventory" = "sync", options?: { includeBuiltins?: boolean }) => {
      overlays.dialog(
        (close) => (
          <NativeSyncModal
            initialTab={initialTab}
            initialIncludeBuiltins={options?.includeBuiltins}
            close={() => {
              refreshNativeStatus();
              close();
            }}
          />
        ),
        {
          title: t("library.nativeSync.title"),
          sub: t("library.nativeSync.sub"),
          cls: "wide library-editor-dialog",
        },
      );
    },
    [overlays, refreshNativeStatus, t],
  );

  const openMarket = useCallback(
    (marketKind: "skills" | "mcp") => {
      api.ui.getState().set((s) => ({
        filter: { ...s.filter, "library:sec": "market", "library:marketKind": marketKind },
      }));
    },
    [api.ui],
  );

  useEffect(() => {
    if (!openSyncTrigger) return;
    api.ui.getState().set((s) => {
      const nextFilter = { ...s.filter };
      delete nextFilter["library:openNativeSync"];
      return { filter: nextFilter };
    });
    openNativeSync("sync", { includeBuiltins: openSyncTrigger === "builtins" });
  }, [api.ui, openNativeSync, openSyncTrigger]);

  const setSec = useCallback(
    (sec: string) => {
      api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": sec } }));
    },
    [api.ui],
  );

  const instructionsSwitch = useMemo(
    () => (
      <LibrarySegmentedTabs
        ariaLabel={t("library.section.instructions")}
        value={rawSectionId === "files" ? "files" : "instructions"}
        onChange={setSec}
        options={[
          { value: "instructions", label: t("library.instr.tabShared") },
          { value: "files", label: t("library.section.short.files") },
        ]}
      />
    ),
    [rawSectionId, setSec, t],
  );

  const suitesSwitch = useMemo(
    () => (
      <LibrarySegmentedTabs
        ariaLabel={t("library.section.suites")}
        value={rawSectionId === "routing" ? "routing" : "suites"}
        onChange={setSec}
        options={[
          { value: "suites", label: t("library.section.short.suites") },
          { value: "routing", label: t("library.section.short.routing") },
        ]}
      />
    ),
    [rawSectionId, setSec, t],
  );

  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const bindScrollAnchor = useCallback((node: HTMLSpanElement | null) => {
    scrollContainerRef.current = node?.closest<HTMLElement>(".pane-body") ?? null;
  }, []);

  const targetExecutors = useTargetExecutors(false, nativeSummary.full);

  const libraryOrder = useMemo(() => {
    const ids: string[] = [];
    for (const s of SECTIONS) {
      ids.push(s.id);
      if (s.id === "instructions") ids.push("files");
      if (s.id === "suites") ids.push("routing");
    }
    return ids;
  }, []);

  const activeLibraryKey = libraryOrder.includes(rawSectionId) ? rawSectionId : section.id;

  const libraryEntries = useMemo(
    () =>
      libraryOrder.map((key) => {
        const sec =
          key === "files"
            ? SECTIONS.find((s) => s.id === "instructions")
            : key === "routing"
              ? SECTIONS.find((s) => s.id === "suites")
              : SECTIONS.find((s) => s.id === key);
        const secTitle = sec ? t(sec.titleKey) : title;
        const secLead = sec ? t(sec.leadKey) : lead;
        return {
          key,
          render: () => {
            if (key === "connectors") {
              return (
                <section className="doc library-page lib-market-page">
                  <div className="head-row">
                    <div className="lib-head-title-group">
                      <h1>{secTitle}</h1>
                    </div>
                    <div className="acts">
                      <button type="button" className="btn sm" onClick={() => openMarket("mcp")}>
                        <Icon name="globe" cls="xs" />
                        <span>{t("library.section.market")}</span>
                      </button>
                    </div>
                  </div>
                  <ConnectorsPanel scope={{ kind: "library", targetExecutors }} onChanged={refreshNativeStatus} />
                </section>
              );
            }
            if (key === "market") {
              return <MarketView nativeStatus={nativeSummary} onAfterInstall={refreshNativeStatus} />;
            }
            if (key === "routing") {
              return (
                <CapabilityRoutingPage
                  title={t("library.section.suites")}
                  headerSwitch={suitesSwitch}
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                />
              );
            }
            if (key === "files") {
              return (
                <AgentFilesSection
                  title={t("library.section.instructions")}
                  headerSwitch={instructionsSwitch}
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                  onRefreshNative={refreshNativeStatus}
                />
              );
            }
            if (key === "plugins") {
              return (
                <PluginsSection
                  title={secTitle}
                  lead={secLead}
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                  onRefreshNative={refreshNativeStatus}
                />
              );
            }
            if (sec?.kind) {
              return (
                <ResourcePage
                  sectionDetail={sectionCounts[sec.id] ?? null}
                  unmanagedSummary={unmanagedSummary}
                  title={secTitle}
                  kind={sec.kind}
                  headerSwitch={
                    sec.id === "instructions" ? instructionsSwitch : sec.id === "suites" ? suitesSwitch : undefined
                  }
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                  onRefreshNative={refreshNativeStatus}
                  onOpenMarket={openMarket}
                />
              );
            }
            return null;
          },
        };
      }),
    [
      instructionsSwitch,
      lead,
      libraryOrder,
      nativeSummary,
      openMarket,
      openNativeSync,
      refreshNativeStatus,
      sectionCounts,
      unmanagedSummary,
      suitesSwitch,
      t,
      targetExecutors,
      title,
    ],
  );

  return (
    <>
      <span ref={bindScrollAnchor} aria-hidden="true" className="lib-scroll-anchor" />
      {tier === "mobile" ? <LibraryMobileToolbar counts={sectionCounts} /> : null}
      <KeepAlivePanels
        activeKey={activeLibraryKey}
        order={libraryOrder}
        maxMounted={libraryOrder.length}
        motion="vertical"
        className="lib-view-stage"
        scrollContainerRef={scrollContainerRef}
        resetScrollOnFirstVisit
        entries={libraryEntries}
      />
    </>
  );
}

export function LibraryCrumb() {
  const t = useT();
  const rawSectionId = useRawLibrarySectionId();
  const section = useLibrarySection();
  const subCrumbKey =
    rawSectionId === "files"
      ? ("library.section.short.files" as const)
      : rawSectionId === "routing"
        ? ("library.section.short.routing" as const)
        : null;
  return (
    <>
      <span>{t("rail.library")}</span>
      <span className="sep">/</span>
      {subCrumbKey ? (
        <>
          <span>{t(section.titleKey)}</span>
          <span className="sep">/</span>
          <span className="cur">{t(subCrumbKey)}</span>
        </>
      ) : (
        <span className="cur">{t(section.titleKey)}</span>
      )}
    </>
  );
}
