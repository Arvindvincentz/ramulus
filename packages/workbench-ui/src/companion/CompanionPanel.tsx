// Companion right sidebar (`DestDef.right`): Companion Overview (activity), Files (reused Workbench `FilesPanel`),
// and session-first Computer Control.
import "./companion-dest-styles.ts";
import { resolveCompanionPalette } from "@ramulus/companion";
import {
  type CompanionArtifact,
  type CompanionDelegation,
  type CompanionMatter,
  type CompanionPublicMessage,
  type CompanionSummary,
  type CompanionTriggerRule,
  type CompanionTurn,
  type ComputerIsolationMode,
  ComputerScope,
  type ComputerSession,
  companionExecutorSettings,
  companionFsWorkspaceId,
  companionPreviewText,
  defaultCompanionExecutor,
  type FileEntry,
} from "@ramulus/core";
import { Component, type CSSProperties, type ErrorInfo, memo, type ReactNode, useMemo, useState } from "react";
import { ComputerPermissionsCard, useComputerReadiness } from "../computer/ComputerPermissionsCard.tsx";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { keyType } from "../shell/api.ts";
import { type Seats, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { InspectorLoading } from "../workbench/InspectorLoading.tsx";
import { computerKey, graphKey, wsAndRest } from "../workbench/keys.ts";
import { resolveModel } from "../workbench/model/composer.ts";
import { FilesPanel } from "../workbench/Right.tsx";
import { formatImageBytes } from "../workbench/rich/image-format.ts";
import { resolveDownloadFilename, saveMediaFile } from "../workbench/rich/media-actions.ts";
import {
  CompanionArtifactPreviewModal,
  classifyCompanionArtifactPreview,
  companionArtifactIcon,
} from "./CompanionArtifactPreviewModal.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionDelegationCard } from "./CompanionDelegationCard.tsx";
import { openCompanionDelegationWizard } from "./CompanionDelegationWizard.tsx";
import { CompanionStatusLabel, useCompanionStatus } from "./CompanionList.tsx";
import { CompanionPermissionCard } from "./CompanionPermissionCard.tsx";
import { openCompanionTriggerWizard } from "./CompanionTriggerWizard.tsx";
import { CompanionWorkspacesPane } from "./CompanionWorkspacesPane.tsx";
import { attachRefToCompanionComposer } from "./companion-composer-refs.ts";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { formatShortDuration, turnStatusKey } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import {
  rawCompanionId,
  toCompanionRef,
  useCompanionActions,
  useCompanionArtifacts,
  useCompanionDelegations,
  useCompanionMatters,
  useCompanionMemory,
  useCompanionPendingQuestions,
  useCompanionPermissions,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTriggers,
  useCompanionTurns,
  useCompanionWorkers,
  usePatReaction,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

const EMPTY_COMPUTER_SESSIONS: readonly ComputerSession[] = [];
const COMPUTER_ISOLATION_MODES: readonly ComputerIsolationMode[] = ["background_only", "allow_foreground"];

function useActiveCompanion(): CompanionSummary | null {
  const { selectedCompanion, primaryCompanion } = useCompanionsDirectory();
  return selectedCompanion ?? primaryCompanion;
}

/** Per-tab error boundary: switching tabs or retrying recovers cleanly inside the right sidebar. */
class PanelErrorBoundary extends Component<
  { title: string; retryLabel: string; children: ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Contained within the right sidebar; user can retry or switch tabs.
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="companion-activity">
          <div className="companion-activity-body">
            <div className="notice err" role="alert">
              <span>{this.props.title}</span>
              <button type="button" className="btn xs ghost" onClick={() => this.setState({ error: null })}>
                {this.props.retryLabel}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const COMPANION_RIGHT_TAB_ORDER = ["overview", "workspaces", "work", "memory", "files"] as const;
const COMPANION_FILES_SUBTAB_ORDER = ["files", "artifacts", "computer"] as const;

export const CompanionPanel = memo(function CompanionPanel({
  tab,
  activeKey,
  seat = "dock",
  visible = true,
}: {
  tab: string;
  activeKey?: string | null;
  seat?: Seats["right"];
  visible?: boolean;
}) {
  const t = useT();
  const companion = useActiveCompanion();
  const api = useShell();
  const stored = useUi((s) => s.rtab.companion);
  const backToOverview = () => api.setRtab("overview");

  if (!companion) {
    return (
      <EmptyState
        surface="rail"
        scene="companion"
        title={t("companion.empty.rightTitle")}
        body={t("companion.empty.rightBody")}
      />
    );
  }

  const wsId = companionFsWorkspaceId(companion.companionId);
  const activeFilePath =
    activeKey && keyType(activeKey) === "file" && wsAndRest(activeKey).ws === wsId ? wsAndRest(activeKey).rest : null;
  // The shell highlights Overview for these detail pages. Preserve saved tabs,
  // command-palette links and shortcuts that address them directly.
  const page =
    tab === "overview" && (stored === "memory" || stored === "workspaces" || stored === "computer") ? stored : tab;
  const activeTab =
    page === "computer"
      ? "files"
      : page === "workspaces" || page === "work" || page === "memory" || page === "files"
        ? page
        : "overview";

  return (
    <div className="rb-wb companion-panel">
      <KeepAlivePanels
        activeKey={activeTab}
        order={COMPANION_RIGHT_TAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        panelClassName="rb-pane"
        entries={[
          {
            key: "overview",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:overview`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionActivity key={companion.companionId} companion={companion} />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "workspaces",
            className: "companion-files-pane",
            render: (panelVisible) => (
              <PanelErrorBoundary
                key={`${companion.companionId}:workspaces`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionWorkspacesPane
                  key={companion.companionId}
                  listHeader={<PageBar title={t("companion.panel.workspaces")} onBack={backToOverview} />}
                  companion={companion}
                  activeKey={activeKey}
                  overlay={seat !== "dock"}
                  visible={panelVisible}
                />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "work",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:work`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionWorkDelegationsPane key={companion.companionId} companion={companion} />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "memory",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:memory`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <PageBar title={t("companion.panel.memoryTriggers")} onBack={backToOverview} />
                <CompanionMemoryTriggersPane key={companion.companionId} companion={companion} />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "files",
            className: "companion-files-pane",
            render: (panelVisible) => (
              <PanelErrorBoundary
                key={`${companion.companionId}:files`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionFilesView
                  key={companion.companionId}
                  companion={companion}
                  wsId={wsId}
                  activeFilePath={activeFilePath}
                  overlay={seat !== "dock"}
                  visible={panelVisible}
                  initialSubTab={page === "computer" ? "computer" : "files"}
                />
              </PanelErrorBoundary>
            ),
          },
        ]}
      />
    </div>
  );
});

// ── Shared right-sidebar primitives ───────────────────────────────────────────

function PanelSection({
  title,
  count,
  tone,
  defaultOpen = true,
  actions,
  children,
}: {
  title: string;
  count?: number;
  tone?: "attention" | "working";
  defaultOpen?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="companion-sec" data-tone={tone}>
      <div className="companion-sec-head">
        <button type="button" className="companion-sec-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="companion-sec-title">{title}</span>
          {count !== undefined ? <span className="companion-sec-count num">{count}</span> : null}
          <span className="companion-sec-chev" data-open={open ? "true" : undefined} aria-hidden="true">
            <Icon name="chev" cls="xs" />
          </span>
        </button>
        {actions ? <span className="companion-sec-acts">{actions}</span> : null}
      </div>
      <SidebarCollapse open={open}>
        <div className="companion-sec-body">{children}</div>
      </SidebarCollapse>
    </section>
  );
}

function PanelRow({
  icon,
  iconTone,
  spinning = false,
  title,
  subtitle,
  tooltip,
  meta,
  dimmed = false,
  actions,
  onClick,
  onContextMenu,
}: {
  icon: IconName;
  iconTone?: "attention" | "working" | "ok" | "error" | "brand" | "muted" | undefined;
  spinning?: boolean | undefined;
  title: string;
  subtitle?: string | undefined;
  tooltip?: string | undefined;
  meta?: ReactNode;
  dimmed?: boolean | undefined;
  actions?: ReactNode;
  onClick?: (() => void) | undefined;
  onContextMenu?: ((e: React.MouseEvent<HTMLElement>) => void) | undefined;
}) {
  const hasActions = Boolean(actions);
  const leading = (
    <span className="companion-orow-ic" data-tone={iconTone} aria-hidden="true">
      {spinning ? <span className="companion-orow-spin" /> : <Icon name={icon} cls="xs" />}
    </span>
  );
  const content = (
    <>
      {leading}
      <span className="companion-orow-copy">
        <span className="companion-orow-title ell">{title}</span>
        {subtitle ? <span className="companion-orow-sub ell">{subtitle}</span> : null}
      </span>
      {meta !== undefined && meta !== null ? <span className="companion-orow-meta num">{meta}</span> : null}
    </>
  );

  return (
    <div
      className="companion-orow"
      data-dimmed={dimmed ? "true" : undefined}
      data-has-actions={hasActions ? "true" : undefined}
      title={tooltip ?? title}
    >
      {onClick ? (
        <button type="button" className="companion-orow-main" onClick={onClick} onContextMenu={onContextMenu}>
          {content}
        </button>
      ) : (
        <div className="companion-orow-main">{content}</div>
      )}
      {actions ? <span className="companion-orow-acts">{actions}</span> : null}
    </div>
  );
}

function PageBar({ title, onBack, children }: { title: string; onBack: () => void; children?: ReactNode }) {
  const t = useT();
  return (
    <div className="companion-page-bar">
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("companion.panel.back")}
        data-tip={t("companion.panel.back")}
        onClick={onBack}
      >
        <Icon name="left" cls="sm" />
      </button>
      <b className="ell">{title}</b>
      {children}
    </div>
  );
}

function formatShortWhen(ts: number, locale: string): string {
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return d.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

function useCompanionEffectiveRuntimeLabel(companion: CompanionSummary): string {
  const api = useShell();
  const { config, hostDefaults } = useSelectedCompanionConfig(companion.companionId);
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === companion.hostId));
  const rawExecutors = useHostTree((s) => s.executors);
  const executors = useMemo(
    () => (source && api.host.directory ? api.host.directory.executors(source.key) : rawExecutors),
    [api.host.directory, rawExecutors, source],
  );
  return useMemo(() => {
    const effective = companionExecutorSettings(hostDefaults, config, "main");
    const exec = effective.executor
      ? findExecutorByRawKey(executors, effective.executor)
      : defaultCompanionExecutor(executors);
    const model = resolveModel(exec, effective.model, effective.effort, effective.serviceTier);
    const execLabel = exec?.name ?? effective.executor ?? "";
    const modelOpt = exec?.readiness.models.find((m) => m.id === model.modelId);
    const modelLabel = modelOpt?.label ?? model.modelId ?? "";
    return [execLabel, modelLabel].filter(Boolean).join(" · ");
  }, [config, executors, hostDefaults]);
}

// ── Activity (Companion Overview) ─────────────────────────────────────────────

type ActivityRoute =
  | { kind: "overview" }
  | { kind: "history" }
  | { kind: "question"; messageId: string }
  | { kind: "delegation"; delegationId: string }
  | { kind: "matter"; matterId: string };

function CompanionActivity({ companion }: { companion: CompanionSummary }) {
  const t = useT();
  const { peekRun, setView, openMatter, openFile } = useCompanionActions();
  const [route, setRoute] = useState<ActivityRoute>({ kind: "overview" });
  const { questions, answerChoice } = useCompanionPendingQuestions(companion.companionId);
  const turnState = useCompanionTurns(companion.companionId, 40);
  const delegationState = useCompanionDelegations(companion.companionId);
  const { turns } = turnState;
  const { delegations, replyDelegation } = delegationState;
  const { matters, resolveMatter } = useCompanionMatters(companion.companionId);

  if (route.kind === "history") {
    return (
      <div className="companion-page">
        <PageBar title={t("companion.panel.history")} onBack={() => setRoute({ kind: "overview" })}>
          <span className="companion-page-count num">{turns.length}</span>
        </PageBar>
        <div className="companion-page-body companion-rows-list">
          {turns.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.inspector.emptyRun")}</p>
          ) : (
            turns.map((turn) => (
              <TurnRow key={turn.turnId} turn={turn} onOpen={() => peekRun(turn.turnId, companion.companionId)} />
            ))
          )}
        </div>
      </div>
    );
  }

  if (route.kind === "question") {
    const msg = questions.find((m) => m.messageId === route.messageId) ?? null;
    return (
      <QuestionDetailPane
        companionId={companion.companionId}
        companionWorkspacePath={companion.workspacePath}
        msg={msg}
        onBack={() => setRoute({ kind: "overview" })}
        onAnswer={async (messageId, choiceId) => {
          await answerChoice(messageId, choiceId);
          setRoute({ kind: "overview" });
        }}
        onOpenFile={(path, line, opts) =>
          openFile(path, {
            companionId: companion.companionId,
            ...(line !== undefined ? { line } : {}),
            ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
            ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
          })
        }
        onOpenInTalk={() => {
          setView("talk", { companionId: companion.companionId });
          setRoute({ kind: "overview" });
        }}
      />
    );
  }

  if (route.kind === "delegation") {
    const del = delegations.find((d) => d.delegationId === route.delegationId) ?? null;
    return (
      <DelegationDetailPane
        del={del}
        onBack={() => setRoute({ kind: "overview" })}
        onReply={async (delegationId, text) => {
          const res = await replyDelegation(delegationId, text);
          if (!res.error) setRoute({ kind: "overview" });
          return res;
        }}
      />
    );
  }

  if (route.kind === "matter") {
    const matter = matters.find((m) => m.matterId === route.matterId) ?? null;
    return (
      <MatterDetailPane
        matter={matter}
        onBack={() => setRoute({ kind: "overview" })}
        onFocusInTalk={(m) => {
          openMatter(m.slug, companion.companionId);
          setView("talk", { companionId: companion.companionId });
        }}
        onOpenFull={(m) => {
          setView("matters", { companionId: companion.companionId, matterSlug: m.slug });
        }}
        onOpenDoc={(m) => {
          if (m.fileRelPath) openFile(m.fileRelPath, { companionId: companion.companionId });
        }}
        onResolve={async (m) => {
          await resolveMatter(m.matterId);
          setRoute({ kind: "overview" });
        }}
      />
    );
  }

  return (
    <ActivityOverview
      companion={companion}
      turnState={turnState}
      delegationState={delegationState}
      questions={questions}
      onOpenHistory={() => setRoute({ kind: "history" })}
      onOpenQuestion={(messageId) => setRoute({ kind: "question", messageId })}
    />
  );
}

function CompanionHeroCard({
  companion,
  turns,
  needsAttention,
  hostName,
  showHost,
  runtimeLabel,
}: {
  companion: CompanionSummary;
  hostName: string;
  showHost: boolean;
  runtimeLabel: string;
  turns: readonly CompanionTurn[];
  needsAttention: boolean;
}) {
  const api = useShell();
  const t = useT();
  const status = useCompanionStatus(companion);
  const summary = useCompanionSummary(toCompanionRef(companion));
  const { setView, openStudio, pauseCompanion, resumeCompanion } = useCompanionActions();
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(
    summary.species.id,
    summary.locale,
    companion.appearance.customAvatar?.patLines,
  );
  const heroPose = useLiveCompanionPose(
    companion.companionId,
    needsAttention && status.pose !== "sleeping" && status.pose !== "failed" ? "waiting" : status.pose,
    turns,
  );
  const palette = resolveCompanionPalette(companion.appearance);
  const isPaused = companion.status === "paused";
  const metaParts = [runtimeLabel, showHost ? hostName : ""].filter(Boolean);

  return (
    <section
      className="companion-hero-card is-compact"
      style={{ "--companion-tint": palette.coat, "--companion-tint-2": palette.accent } as CSSProperties}
      aria-label={companion.name}
    >
      <div className="companion-hero-top">
        <button
          type="button"
          className="companion-hero-face is-compact"
          aria-label={`${companion.name} · ${t("companion.pat")}`}
          data-tip={t("companion.pat")}
          {...pressHandlers}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            pat();
          }}
        >
          <CompanionAvatar
            companionId={companion.companionId}
            appearance={companion.appearance}
            followWork
            state={heroPose}
            size={38}
            patted={patted}
            patTier={patTier}
            squished={squished}
            motion="hero"
          />
        </button>

        <div className="companion-hero-id">
          <div className="companion-hero-name-row">
            <b className="ell">{companion.name}</b>
          </div>
          <div className="companion-hero-meta-row">
            <CompanionStatusLabel status={status} className="companion-hero-status" />
            {metaParts.length > 0 ? (
              <span className="companion-hero-sub ell" title={metaParts.join(" · ")}>
                {metaParts.join(" · ")}
              </span>
            ) : (
              <span className="companion-hero-sub ell">{hostName || t("companion.panel.idle")}</span>
            )}
          </div>
        </div>

        <div className="companion-hero-compact-acts">
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("companion.studio.title")}
            data-tip={t("companion.studio.title")}
            onClick={() => openStudio(companion.companionId)}
          >
            <Icon name="palette" cls="xs" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("companion.settings")}
            data-tip={t("companion.settings")}
            onClick={() => setView("settings", { companionId: companion.companionId })}
          >
            <Icon name="sliders" cls="xs" />
          </button>
          {isPaused ? (
            <button
              type="button"
              className="ibtn sm is-accent"
              aria-label={t("companion.enableNow")}
              data-tip={t("companion.enableNow")}
              onClick={() => void resumeCompanion(companion.companionId)}
            >
              <Icon name="play" cls="xs" />
            </button>
          ) : companion.status !== "archived" ? (
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("companion.cfg.pauseAction")}
              data-tip={t("companion.cfg.pauseAction")}
              onClick={() => void pauseCompanion(companion.companionId)}
            >
              <Icon name="pause" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>

      {bubble ? (
        <div className="companion-pat-bubble is-hero" role="status" aria-live="polite">
          {bubble}
        </div>
      ) : null}
    </section>
  );
}

function ActivityOverview({
  companion,
  turnState,
  delegationState,
  questions,
  onOpenHistory,
  onOpenQuestion,
}: {
  companion: CompanionSummary;
  turnState: ReturnType<typeof useCompanionTurns>;
  delegationState: ReturnType<typeof useCompanionDelegations>;
  questions: readonly CompanionPublicMessage[];
  onOpenHistory: () => void;
  onOpenQuestion: (messageId: string) => void;
}) {
  const api = useShell();
  const t = useT();
  const { setView, openPanel, peekRun, openFile } = useCompanionActions();
  const { hostGroups } = useCompanionsDirectory();
  const { turns, activeTurn, cancelTurn } = turnState;
  const { workers, stopWorker, archiveWorker } = useCompanionWorkers(companion.companionId);
  const { delegations, targets, replyDelegation, cancelDelegation } = delegationState;
  const { runs: memoryRuns, resolveMemoryConflict } = useCompanionMemory(companion.companionId);
  const { permissions, answerPermission } = useCompanionPermissions(companion.companionId);
  const runtimeLabel = useCompanionEffectiveRuntimeLabel(companion);

  const hostName = hostGroups.find((g) => g.hostId === companion.hostId)?.hostName ?? "";
  const showHost = hostGroups.length > 1;

  const waiting = delegations.filter((d) => d.status === "needs_input");
  const liveDelegations = delegations.filter(
    (d) => d.status === "pending_delivery" || d.status === "accepted" || d.status === "running",
  );
  const liveWorkers = workers.filter((w) => w.status === "running" || w.status === "queued" || w.status === "idle");
  const pendingMemConflicts = useMemo(
    () =>
      memoryRuns
        .filter((r) => r.status === "needs_confirmation")
        .flatMap((r) =>
          r.conflicts.filter((c) => c.status === "pending").map((c) => ({ runId: r.runId, conflict: c })),
        ),
    [memoryRuns],
  );
  const recentTurns = turns.slice(0, 5);

  const needsCount = permissions.length + questions.length + waiting.length + pendingMemConflicts.length;
  const progressCount = (activeTurn ? 1 : 0) + liveWorkers.length + liveDelegations.length;

  const openGraph = (coordinationId: string | null) => {
    if (coordinationId) api.openTab(graphKey(coordinationId), { dest: "companion", beside: true });
  };

  return (
    <div className="companion-activity">
      <div className="companion-activity-body" data-companion-space={companion.companionId}>
        <CompanionHeroCard
          turns={turns}
          needsAttention={needsCount > 0}
          companion={companion}
          hostName={hostName}
          showHost={showHost}
          runtimeLabel={runtimeLabel}
        />

        <div className="companion-overview-links">
          <PanelRow
            icon="branch"
            title={t("companion.panel.workspaces")}
            meta={<Icon name="chev" cls="xs" />}
            onClick={() => openPanel("workspaces")}
          />
          <PanelRow
            icon="read"
            title={t("companion.panel.memoryTriggers")}
            meta={pendingMemConflicts.length || <Icon name="chev" cls="xs" />}
            onClick={() => openPanel("memory")}
          />
        </div>
        {needsCount > 0 ? (
          <section className="companion-panel-card is-attention" aria-label={t("companion.panel.needsYou")}>
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <span className="companion-panel-dot is-attention" aria-hidden="true" />
                <span>{t("companion.panel.needsYou")}</span>
              </span>
              <span className="companion-sec-count num">{needsCount}</span>
            </div>
            <div className="companion-sec-body">
              {permissions.map((perm) => (
                <CompanionPermissionCard
                  key={`${perm.turnId}:${perm.requestId}`}
                  permission={perm}
                  compact
                  onAnswer={answerPermission}
                />
              ))}
              {questions.map((msg) => {
                const title = companionPreviewText(msg.text);
                return (
                  <PanelRow
                    key={msg.messageId}
                    icon="shield"
                    iconTone="attention"
                    title={title}
                    onClick={() => onOpenQuestion(msg.messageId)}
                    actions={
                      <button
                        type="button"
                        className="btn xs primary"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenQuestion(msg.messageId);
                        }}
                      >
                        {t("companion.panel.handle")}
                      </button>
                    }
                  />
                );
              })}
              {waiting.map((del) => (
                <CompanionDelegationCard
                  key={del.delegationId}
                  delegation={del}
                  currentCompanionId={companion.companionId}
                  currentHostId={companion.hostId}
                  targets={targets}
                  variant="panel"
                  onReply={replyDelegation}
                  onCancel={cancelDelegation}
                  onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                />
              ))}
              {pendingMemConflicts.map(({ runId, conflict }) => (
                <div key={conflict.conflictId} className="companion-mem-conflict-mini">
                  <div className="companion-mem-conflict-mini-copy">
                    <span className="companion-mem-conflict-tag">{t("companion.panel.memoryConflictTitle")}</span>
                    <b className="ell">{conflict.title}</b>
                    <span className="dim">{conflict.summary}</span>
                  </div>
                  <div className="companion-mem-conflict-mini-acts">
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "keep_existing")}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "accept_proposed")}
                    >
                      {t("common.confirm")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        {progressCount > 0 ? (
          <section className="companion-panel-card is-working" aria-label={t("companion.panel.inProgress")}>
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <span className="companion-panel-dot is-working" aria-hidden="true" />
                <span>{t("companion.panel.inProgress")}</span>
              </span>
              <span className="companion-sec-count num">{progressCount}</span>
            </div>
            <div className="companion-sec-body">
              {activeTurn ? (
                <PanelRow
                  icon="bolt"
                  iconTone="working"
                  spinning
                  title={activeTurn.inputPreview || activeTurn.turnId}
                  meta={t(turnStatusKey(activeTurn.status))}
                  onClick={() => peekRun(activeTurn.turnId, companion.companionId)}
                  actions={
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.turn.cancel")}
                      data-tip={t("companion.turn.cancel")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void cancelTurn(activeTurn.turnId);
                      }}
                    >
                      <Icon name="stop" cls="xs" />
                    </button>
                  }
                />
              ) : null}
              {liveWorkers.map((w) => (
                <PanelRow
                  key={w.workerId}
                  icon="agent"
                  iconTone={w.status === "running" ? "working" : "muted"}
                  spinning={w.status === "running"}
                  title={w.title}
                  subtitle={
                    w.workspaceRef
                      ? `${t("companion.worker.readonlyWorkspace")} · ${w.workspaceRef.branch ?? w.workspaceRef.path ?? w.workspaceRef.workspaceId}`
                      : (w.latestProgress ?? undefined)
                  }
                  tooltip={w.latestProgress ?? w.title}
                  meta={t(`companion.worker.status.${w.status}`)}
                  onClick={w.coordinationId ? () => openGraph(w.coordinationId) : undefined}
                  actions={
                    <>
                      {w.coordinationId ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("companion.matter.openGraph")}
                          data-tip={t("companion.matter.openGraph")}
                          onClick={(e) => {
                            e.stopPropagation();
                            openGraph(w.coordinationId);
                          }}
                        >
                          <Icon name="diagram" cls="xs" />
                        </button>
                      ) : null}
                      {w.status === "running" || w.status === "queued" ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("companion.worker.stop")}
                          data-tip={t("companion.worker.stop")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void stopWorker(w.workerId);
                          }}
                        >
                          <Icon name="stop" cls="xs" />
                        </button>
                      ) : w.status === "idle" ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("companion.worker.archive")}
                          data-tip={t("companion.worker.archive")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void archiveWorker(w.workerId);
                          }}
                        >
                          <Icon name="archive" cls="xs" />
                        </button>
                      ) : null}
                    </>
                  }
                />
              ))}
              {liveDelegations.map((d) => (
                <CompanionDelegationCard
                  key={d.delegationId}
                  delegation={d}
                  currentCompanionId={companion.companionId}
                  currentHostId={companion.hostId}
                  targets={targets}
                  variant="panel"
                  onReply={replyDelegation}
                  onCancel={cancelDelegation}
                  onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                />
              ))}
            </div>
          </section>
        ) : null}

        {needsCount === 0 && progressCount === 0 ? (
          <section className="companion-panel-card companion-all-clear-card">
            <div className="companion-all-clear-row">
              <span className="companion-all-clear-ic" aria-hidden="true">
                <Icon name="check" cls="xs" />
              </span>
              <div className="companion-all-clear-copy">
                <b>{t("companion.panel.allClear")}</b>
                <span>{t("companion.panel.allClearSub")}</span>
              </div>
            </div>
            <div className="companion-quick-strip">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openCompanionDelegationWizard(api, { companionId: companion.companionId })}
              >
                <Icon name="reply" cls="xs" />
                <span>{t("companion.panel.newDelegation")}</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() =>
                  openCompanionTriggerWizard(api, {
                    companionId: companion.companionId,
                    onSaved: () => openPanel("memory"),
                  })
                }
              >
                <Icon name="bolt" cls="xs" />
                <span>{t("companion.panel.newTrigger")}</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => setView("matters", { companionId: companion.companionId })}
              >
                <Icon name="goal" cls="xs" />
                <span>{t("companion.panel.newMatter")}</span>
              </button>
            </div>
          </section>
        ) : null}

        <section className="companion-panel-card companion-turns-card" aria-label={t("companion.panel.history")}>
          <div className="companion-panel-card-head">
            <span className="companion-panel-card-title">
              <Icon name="history" cls="xs" />
              <span>{t("companion.panel.history")}</span>
            </span>
            {turns.length > 0 ? (
              <button type="button" className="companion-panel-card-link" onClick={onOpenHistory}>
                <span className="num">{turns.length}</span>
                <Icon name="chev" cls="xs" />
              </button>
            ) : null}
          </div>
          {recentTurns.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.panel.noTurnsYet")}</p>
          ) : (
            <div className="companion-sec-body">
              {recentTurns.map((turn) => (
                <TurnRow key={turn.turnId} turn={turn} onOpen={() => peekRun(turn.turnId, companion.companionId)} />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

// ── In-panel Detail Panes ─────────────────────────────────────────────────────

function QuestionDetailPane({
  companionId,
  companionWorkspacePath,
  msg,
  onBack,
  onAnswer,
  onOpenFile,
  onOpenInTalk,
}: {
  companionId: string;
  companionWorkspacePath?: string | null | undefined;
  msg: CompanionPublicMessage | null;
  onBack: () => void;
  onAnswer: (messageId: string, choiceId: string) => Promise<unknown>;
  onOpenFile?: (
    path: string,
    line?: number,
    opts?: { endLine?: number | undefined; workspaceId?: string | undefined },
  ) => void;
  onOpenInTalk: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <div className="companion-page">
      <PageBar title={t("companion.panel.needsYou")} onBack={onBack} />
      <div className="companion-page-body companion-detail-pane">
        {!msg ? (
          <p className="companion-quiet-note">{t("companion.panel.allClear")}</p>
        ) : (
          <>
            <div className="companion-detail-prose prose-a">
              <Markdown
                text={msg.text}
                companionId={companionId}
                workspaceId={companionFsWorkspaceId(companionId)}
                workspacePath={companionWorkspacePath}
                onOpenFile={onOpenFile}
              />
            </div>
            <div className="companion-detail-actions">
              {msg.choices.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  className="btn sm"
                  disabled={busy !== null || choice.chosen}
                  aria-busy={busy === choice.id || undefined}
                  onClick={() => {
                    setBusy(choice.id);
                    void onAnswer(msg.messageId, choice.id).finally(() => setBusy(null));
                  }}
                >
                  {busy === choice.id ? <span className="spin" /> : null}
                  <span>{choice.label}</span>
                </button>
              ))}
            </div>
            <button type="button" className="link-btn companion-detail-link" onClick={onOpenInTalk}>
              {t("companion.panel.openInTalk")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function DelegationDetailPane({
  del,
  onBack,
  onReply,
}: {
  del: CompanionDelegation | null;
  onBack: () => void;
  onReply: (delegationId: string, text: string) => Promise<{ error: string | null }>;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = () => {
    if (!del) return;
    const text = draft.trim();
    if (!text) return;
    setBusy(true);
    void onReply(del.delegationId, text)
      .then((res) => {
        if (!res.error) setDraft("");
      })
      .finally(() => setBusy(false));
  };
  return (
    <div className="companion-page">
      <PageBar title={del?.title ?? t("companion.panel.needsYou")} onBack={onBack} />
      <div className="companion-page-body companion-detail-pane">
        {!del ? (
          <p className="companion-quiet-note">{t("companion.panel.allClear")}</p>
        ) : (
          <>
            <div className="companion-detail-meta">
              <span>{t(`companion.delegate.mode.${del.transportMode}`)}</span>
            </div>
            {del.needsInputPrompt ? <p className="companion-detail-prose">{del.needsInputPrompt}</p> : null}
            <form
              className="companion-reply"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <input
                className="input"
                placeholder={t("companion.delegate.reply")}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <button
                type="submit"
                className="companion-reply-send"
                aria-label={t("companion.delegate.reply")}
                disabled={!draft.trim() || busy}
              >
                {busy ? <span className="spin" /> : <Icon name="arrowUp" cls="sm" />}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

function MatterDetailPane({
  matter,
  onBack,
  onFocusInTalk,
  onOpenFull,
  onOpenDoc,
  onResolve,
}: {
  matter: CompanionMatter | null;
  onBack: () => void;
  onFocusInTalk: (m: CompanionMatter) => void;
  onOpenFull: (m: CompanionMatter) => void;
  onOpenDoc: (m: CompanionMatter) => void;
  onResolve: (m: CompanionMatter) => Promise<void>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  return (
    <div className="companion-page">
      <PageBar title={matter?.title ?? t("companion.panel.matters")} onBack={onBack} />
      <div className="companion-page-body companion-detail-pane">
        {!matter ? (
          <p className="companion-quiet-note">{t("companion.panel.allClear")}</p>
        ) : (
          <>
            <div className="companion-detail-meta">
              <span className="pill">{t(`companion.matter.status.${matter.status}`)}</span>
              <span className="mono">@{matter.slug}</span>
            </div>
            <div className="companion-detail-actions">
              <button type="button" className="btn sm primary" onClick={() => onFocusInTalk(matter)}>
                <Icon name="comment" cls="xs" />
                <span>{t("companion.panel.focusInTalk")}</span>
              </button>
              {matter.fileRelPath ? (
                <button type="button" className="btn sm" onClick={() => onOpenDoc(matter)}>
                  <Icon name="file" cls="xs" />
                  <span>MATTER.md</span>
                </button>
              ) : null}
              {matter.status !== "resolved" ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void onResolve(matter).finally(() => setBusy(false));
                  }}
                >
                  <Icon name="check" cls="xs" />
                  <span>{t("companion.matter.resolve")}</span>
                </button>
              ) : null}
            </div>
            <button type="button" className="link-btn companion-detail-link" onClick={() => onOpenFull(matter)}>
              {t("companion.view.matters")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function TurnRow({ turn, onOpen }: { turn: CompanionTurn; onOpen: () => void }) {
  const t = useT();
  const locale = useLocale();
  const title =
    turn.sourceKind === "internal_wake"
      ? t("companion.trigger.channel.internal_wake")
      : turn.inputPreview || turn.turnId;
  const dur = turn.startedAt && turn.endedAt ? formatShortDuration(Math.max(0, turn.endedAt - turn.startedAt)) : null;
  const tone =
    turn.status === "failed"
      ? "error"
      : turn.status === "running" || turn.status === "queued"
        ? "working"
        : turn.status === "completed"
          ? "ok"
          : "muted";
  const subParts = [
    turn.toolCount > 0 ? t("companion.exec.tools", { n: turn.toolCount }) : "",
    dur ?? t(turnStatusKey(turn.status)),
  ].filter(Boolean);
  return (
    <PanelRow
      icon={turn.status === "failed" ? "info" : turn.status === "completed" ? "check" : "clock"}
      iconTone={tone}
      spinning={turn.status === "running"}
      title={title}
      subtitle={subParts.join(" · ")}
      tooltip={[title, t(turnStatusKey(turn.status)), dur].filter(Boolean).join(" · ")}
      meta={formatShortWhen(turn.endedAt ?? turn.startedAt ?? turn.queuedAt, locale)}
      onClick={onOpen}
    />
  );
}

// ── Flat Tab 3: Matters, Workers & Delegations ────────────────────────────────

function CompanionWorkDelegationsPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const { setView, openFile } = useCompanionActions();
  const { activeMatters, matters, resolveMatter } = useCompanionMatters(companion.companionId);
  const { workers, stopWorker, archiveWorker } = useCompanionWorkers(companion.companionId);
  const { delegations, targets, replyDelegation, cancelDelegation } = useCompanionDelegations(companion.companionId);

  const openMatters = activeMatters.filter((m) => m.status === "active" || m.status === "blocked");
  const liveWorkers = workers.filter((w) => w.status === "running" || w.status === "queued" || w.status === "idle");
  const rawSelfId = rawCompanionId(companion.companionId);
  const outbound = delegations.filter(
    (d) => rawCompanionId(d.fromCompanion.companionId) === rawSelfId && d.fromCompanion.hostId === companion.hostId,
  );
  const inbound = delegations.filter(
    (d) => rawCompanionId(d.toCompanion.companionId) === rawSelfId && d.toCompanion.hostId === companion.hostId,
  );

  return (
    <div className="companion-activity">
      <div className="companion-activity-body">
        <div className="companion-pane-toolbar">
          <button
            type="button"
            className="btn xs"
            onClick={() => setView("matters", { companionId: companion.companionId })}
          >
            <Icon name="plus" cls="xs" />
            <span>{t("companion.panel.newMatter")}</span>
          </button>
          <button
            type="button"
            className="btn xs primary"
            onClick={() => openCompanionDelegationWizard(api, { companionId: companion.companionId })}
          >
            <Icon name="reply" cls="xs" />
            <span>{t("companion.panel.newDelegation")}</span>
          </button>
        </div>

        <PanelSection
          title={t("companion.panel.matters")}
          count={openMatters.length}
          actions={
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("companion.view.matters")}
              data-tip={t("companion.view.matters")}
              onClick={() => setView("matters", { companionId: companion.companionId })}
            >
              <Icon name="arrowDiag" cls="xs" />
            </button>
          }
        >
          {openMatters.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.panel.bentoEmpty")}</p>
          ) : (
            openMatters.map((m) => (
              <PanelRow
                key={m.matterId}
                icon="goal"
                iconTone={m.status === "blocked" ? "attention" : "brand"}
                title={m.title}
                subtitle={m.fileRelPath}
                meta={m.status === "blocked" ? t("companion.matter.status.blocked") : undefined}
                onClick={() => {
                  setView("matters", { companionId: companion.companionId, matterSlug: m.slug });
                }}
                actions={
                  <>
                    {m.fileRelPath ? (
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("companion.view.matters")}
                        data-tip={t("companion.view.matters")}
                        onClick={(e) => {
                          e.stopPropagation();
                          openFile(m.fileRelPath, { companionId: companion.companionId });
                        }}
                      >
                        <Icon name="file" cls="xs" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.matter.resolve")}
                      data-tip={t("companion.matter.resolve")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void resolveMatter(m.matterId);
                      }}
                    >
                      <Icon name="check" cls="xs" />
                    </button>
                  </>
                }
              />
            ))
          )}
          {matters.length > openMatters.length ? (
            <button
              type="button"
              className="companion-sec-more"
              onClick={() => setView("matters", { companionId: companion.companionId })}
            >
              <span>{t("companion.panel.allMatters", { n: matters.length })}</span>
              <Icon name="chev" cls="xs" />
            </button>
          ) : null}
        </PanelSection>

        <PanelSection
          title={t("companion.worker.title")}
          count={liveWorkers.length}
          defaultOpen={liveWorkers.length > 0}
        >
          {liveWorkers.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.panel.bentoEmpty")}</p>
          ) : (
            liveWorkers.map((w) => (
              <PanelRow
                key={w.workerId}
                icon="agent"
                iconTone={w.status === "running" ? "working" : "muted"}
                spinning={w.status === "running"}
                title={w.title}
                subtitle={
                  w.workspaceRef
                    ? `${t("companion.worker.readonlyWorkspace")} · ${w.workspaceRef.branch ?? w.workspaceRef.path ?? w.workspaceRef.workspaceId}`
                    : (w.latestProgress ?? undefined)
                }
                meta={t(`companion.worker.status.${w.status}`)}
                actions={
                  w.status === "running" || w.status === "queued" ? (
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.worker.stop")}
                      onClick={() => void stopWorker(w.workerId)}
                    >
                      <Icon name="stop" cls="xs" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.worker.archive")}
                      onClick={() => void archiveWorker(w.workerId)}
                    >
                      <Icon name="archive" cls="xs" />
                    </button>
                  )
                }
              />
            ))
          )}
        </PanelSection>

        <PanelSection
          title={t("companion.panel.outboundDelegations")}
          count={outbound.length}
          {...(outbound.some((d) => d.status === "needs_input") ? { tone: "attention" as const } : {})}
        >
          {outbound.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.panel.bentoEmpty")}</p>
          ) : (
            <div className="companion-del-stack">
              {outbound.map((d) => (
                <CompanionDelegationCard
                  key={d.delegationId}
                  delegation={d}
                  currentCompanionId={companion.companionId}
                  currentHostId={companion.hostId}
                  targets={targets}
                  variant="panel"
                  onReply={replyDelegation}
                  onCancel={cancelDelegation}
                  onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                />
              ))}
            </div>
          )}
        </PanelSection>

        <PanelSection
          title={t("companion.panel.inboundDelegations")}
          count={inbound.length}
          defaultOpen={inbound.length > 0}
        >
          {inbound.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.panel.bentoEmpty")}</p>
          ) : (
            <div className="companion-del-stack">
              {inbound.map((d) => (
                <CompanionDelegationCard
                  key={d.delegationId}
                  delegation={d}
                  currentCompanionId={companion.companionId}
                  currentHostId={companion.hostId}
                  targets={targets}
                  variant="panel"
                  onReply={replyDelegation}
                  onCancel={cancelDelegation}
                  onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                />
              ))}
            </div>
          )}
        </PanelSection>
      </div>
    </div>
  );
}

// ── Flat Tab 4: Private Memory & Friendly Watches ─────────────────────────────

function formatHumanPanelTrigger(tr: CompanionTriggerRule, t: ReturnType<typeof useT>): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  let when = "";
  if (tr.source.type === "schedule") {
    const c = tr.source.cadence;
    const clock = "hour" in c ? `${pad2(c.hour)}:${pad2(c.minute)}` : `:${pad2(c.minute)}`;
    when = `${c.kind} ${clock}`;
  } else if (tr.source.type === "ramulus_event") {
    when = tr.source.eventTypes.join(", ");
  } else if (tr.source.type === "filesystem") {
    when = tr.source.basePath?.trim() || tr.source.globs?.join(", ") || "";
  } else if (tr.source.type === "webhook") {
    when = `Webhook`;
  } else {
    when = `MCP · ${tr.source.serverName}`;
  }
  const quiet =
    tr.quietHoursPolicy === "silence"
      ? t("companion.triggers.humanQuietDrop")
      : tr.quietHoursPolicy === "urgent_breakthrough"
        ? t("companion.triggers.humanQuietBreak")
        : t("companion.triggers.humanQuietDefer");
  return [when.trim(), quiet.trim()].filter(Boolean).join(" · ");
}

function CompanionMemoryTriggersPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { setView, openFile } = useCompanionActions();
  const { overview, files, runs, organizeMemory, rollbackMemoryRun, resolveMemoryConflict } = useCompanionMemory(
    companion.companionId,
  );
  const {
    triggers,
    enableTrigger,
    testTrigger,
    refresh: refreshTriggers,
  } = useCompanionTriggers(companion.companionId);
  const [organizing, setOrganizing] = useState(false);

  const hotUsed = overview?.hotBytes ?? 0;
  const hotLimit = overview?.hotLimitBytes ?? 4096;
  const hotPct = Math.min(100, Math.round((hotUsed / Math.max(1, hotLimit)) * 100));
  const latestAppliedRun = runs.find((r) => r.status === "applied" && Boolean(r.snapshotId)) ?? null;
  const pendingConflicts = runs
    .filter((r) => r.status === "needs_confirmation")
    .flatMap((r) => r.conflicts.filter((c) => c.status === "pending").map((c) => ({ runId: r.runId, conflict: c })));

  return (
    <div className="companion-activity">
      <div className="companion-activity-body">
        <section className="companion-panel-card" aria-label={t("companion.memory")}>
          <div className="companion-panel-card-head">
            <span className="companion-panel-card-title">
              <Icon name="read" cls="xs" />
              <span>{t("companion.memory")}</span>
            </span>
            <span className="companion-private-pill">{t("companion.panel.memoryPrivateBadge")}</span>
          </div>

          <div className="companion-mem-budget">
            <div className="companion-mem-budget-row">
              <span className="mono">MEMORY.md</span>
              <span className="num dim">
                {hotUsed} / {hotLimit} B ({hotPct}%)
              </span>
            </div>
            <div className="companion-mem-bar">
              <div
                className="companion-mem-bar-fill"
                data-warn={hotPct >= 85 ? "true" : undefined}
                style={{ width: `${hotPct}%` }}
              />
            </div>
          </div>

          {pendingConflicts.length > 0 ? (
            <div className="companion-sec-body">
              {pendingConflicts.map(({ runId, conflict }) => (
                <div key={conflict.conflictId} className="companion-mem-conflict-mini">
                  <div className="companion-mem-conflict-mini-copy">
                    <span className="companion-mem-conflict-tag">{t("companion.panel.memoryConflictTitle")}</span>
                    <b className="ell">{conflict.title}</b>
                    <span className="dim">{conflict.summary}</span>
                  </div>
                  <div className="companion-mem-conflict-mini-acts">
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "keep_existing")}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "accept_proposed")}
                    >
                      {t("common.confirm")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {latestAppliedRun ? (
            <div className="companion-mem-lastrun">
              <div className="companion-mem-lastrun-copy">
                <span className="dim">{t("companion.panel.memoryLatestRun")}</span>
                <span className="ell">{latestAppliedRun.summary}</span>
              </div>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => void rollbackMemoryRun(latestAppliedRun.runId)}
              >
                <Icon name="undo" cls="xs" />
                <span>{t("companion.panel.undoRun")}</span>
              </button>
            </div>
          ) : null}

          <div className="companion-sec-body">
            {files.length === 0 ? (
              <p className="companion-quiet-note">{t("companion.memory.emptyTitle")}</p>
            ) : (
              files
                .slice(0, 8)
                .map((f) => (
                  <PanelRow
                    key={f.relPath}
                    icon={f.tier === "hot" ? "spark" : f.pinned ? "pin" : "read"}
                    iconTone={f.secretWarning ? "error" : f.tier === "hot" ? "brand" : "muted"}
                    title={f.title || f.topic}
                    subtitle={f.summary || f.relPath}
                    meta={f.accessCount > 0 ? `${f.accessCount}×` : undefined}
                    onClick={() => openFile(f.relPath, { companionId: companion.companionId })}
                  />
                ))
            )}
          </div>

          <div className="companion-pane-toolbar is-inline">
            <button
              type="button"
              className="btn xs ghost"
              disabled={organizing}
              onClick={() => {
                setOrganizing(true);
                void organizeMemory("sweep").finally(() => setOrganizing(false));
              }}
            >
              <Icon name="spark" cls="xs" />
              <span>{t("companion.memory.compact.run")}</span>
            </button>
            <button
              type="button"
              className="btn xs"
              onClick={() => setView("workspace", { companionId: companion.companionId })}
            >
              <span>{t("companion.view.workspace")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          </div>
        </section>

        <section className="companion-panel-card" aria-label={t("companion.view.triggers")}>
          <div className="companion-panel-card-head">
            <span className="companion-panel-card-title">
              <Icon name="bolt" cls="xs" />
              <span>{t("companion.view.triggers")}</span>
            </span>
            <button
              type="button"
              className="btn xs primary"
              onClick={() =>
                openCompanionTriggerWizard(api, {
                  companionId: companion.companionId,
                  onSaved: () => void refreshTriggers(),
                })
              }
            >
              <Icon name="plus" cls="xs" />
              <span>{t("companion.panel.newTrigger")}</span>
            </button>
          </div>
          <p className="companion-plans-boundary-note">{t("companion.triggers.plansBoundary")}</p>

          <div className="companion-sec-body">
            {triggers.length === 0 ? (
              <p className="companion-quiet-note">{t("companion.trigger.empty")}</p>
            ) : (
              triggers.map((tr) => (
                <div key={tr.triggerId} className="companion-watch-row" data-enabled={tr.enabled ? "true" : "false"}>
                  <button
                    type="button"
                    className="companion-watch-row-main"
                    onClick={() =>
                      openCompanionTriggerWizard(api, {
                        companionId: companion.companionId,
                        initialTrigger: tr,
                        onSaved: () => void refreshTriggers(),
                      })
                    }
                  >
                    <b className="ell">{tr.title}</b>
                    <span className="ell dim">{formatHumanPanelTrigger(tr, t)}</span>
                    {tr.nextRunAt ? (
                      <span className="companion-watch-next num">{formatShortWhen(tr.nextRunAt, locale)}</span>
                    ) : null}
                  </button>
                  <div className="companion-watch-row-acts">
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.panel.runNow")}
                      data-tip={t("companion.panel.runNow")}
                      onClick={() => void testTrigger(tr.triggerId)}
                    >
                      <Icon name="play" cls="xs" />
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={tr.enabled}
                      aria-label={tr.title}
                      className="companion-pill-switch"
                      data-checked={tr.enabled ? "true" : "false"}
                      onClick={() => void enableTrigger(tr.triggerId, !tr.enabled)}
                    >
                      <span className="companion-pill-switch-knob" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
          <button
            type="button"
            className="companion-sec-more"
            onClick={() => setView("triggers", { companionId: companion.companionId })}
          >
            <span>{t("companion.panel.allTriggers", { n: triggers.length })}</span>
            <Icon name="chev" cls="xs" />
          </button>
        </section>
      </div>
    </div>
  );
}

// ── Files, Published Artifacts & Computer Control ─────────────────────────────

function CompanionFilesView({
  companion,
  wsId,
  activeFilePath,
  overlay,
  visible,
  initialSubTab = "files",
}: {
  companion: CompanionSummary;
  wsId: string;
  activeFilePath: string | null;
  overlay: boolean;
  visible: boolean;
  initialSubTab?: "files" | "artifacts" | "computer";
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const status = useCompanionStatus(companion);
  const { setView, openStudio } = useCompanionActions();
  const {
    artifacts,
    loading: artifactsLoading,
    refresh: refreshArtifacts,
  } = useCompanionArtifacts(companion.companionId);
  const [subTab, setSubTab] = useState<"files" | "artifacts" | "computer">(initialSubTab);
  const [previewArtifact, setPreviewArtifact] = useState<CompanionArtifact | null>(null);
  const compactPath = formatWorkspacePath(companion.workspacePath) || companion.workspacePath;

  const sendEntryToCompanionTalk = (entry: FileEntry) => {
    const name = entry.path.split("/").pop() || entry.path;
    attachRefToCompanionComposer(api, companion.companionId, {
      ref: { kind: "file", workspaceId: null, path: entry.path },
      label: name,
      sub: entry.path !== name ? entry.path : undefined,
      icon: entry.kind === "dir" ? "folder" : "file",
    });
    if (overlay) api.setRight(false);
  };

  const downloadArtifact = async (art: CompanionArtifact) => {
    const companionClient = api.host.client.companion;
    if (!companionClient) return;
    await saveMediaFile({
      filename: resolveDownloadFilename({
        fileName: art.name,
        sourcePath: art.sourceRelPath,
        mime: art.mime,
        fallbackBase: "artifact",
      }),
      mimeType: art.mime,
      loadBlob: () => companionClient.artifact(companion.companionId, art.artifactId, { variant: "full" }),
      platform: api.platform,
      overlays: api.overlays,
      t,
    });
  };

  return (
    <>
      <div className="rctx companion-rctx">
        <button
          type="button"
          className="rctx-mark companion-rctx-av"
          data-tip={t("companion.studio.title")}
          aria-label={`${companion.name} · ${t("companion.studio.title")}`}
          onClick={() => openStudio(companion.companionId)}
        >
          <CompanionAvatar appearance={companion.appearance} state={status.pose} size={30} />
        </button>
        <div className="rctx-id">
          <div className="rctx-top">
            <b title={companion.name}>{companion.name}</b>
            <span className="companion-rctx-tag">{t("companion.panel.companionDir")}</span>
          </div>
          <button
            type="button"
            className="rctx-path"
            title={companion.workspacePath}
            data-tip={`${companion.workspacePath} · ${t("file.copyFullPath")}`}
            aria-label={`${companion.workspacePath} · ${t("file.copyFullPath")}`}
            onClick={() =>
              void writeClipboardText(companion.workspacePath).then((ok) => {
                if (ok) triggerHaptic(api.platform, api.ui, "light");
                api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
              })
            }
          >
            <span className="rctx-path-text">{compactPath}</span>
          </button>
        </div>
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("companion.view.workspace")}
          data-tip={t("companion.view.workspace")}
          onClick={() => setView("workspace", { companionId: companion.companionId })}
        >
          <Icon name="read" cls="sm" />
        </button>
      </div>

      <CompanionFilesSubtabs
        subTab={subTab}
        visible={visible}
        artifactsCount={artifacts.length}
        onSelectFiles={() => setSubTab("files")}
        onSelectArtifacts={() => {
          setSubTab("artifacts");
          void refreshArtifacts();
        }}
        onSelectComputer={() => setSubTab("computer")}
      />

      <KeepAlivePanels
        activeKey={subTab}
        order={COMPANION_FILES_SUBTAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        entries={[
          {
            key: "files",
            className: "companion-files-subpane",
            render: (panelVisible) => (
              <FilesPanel
                wsId={wsId}
                wsPath={companion.workspacePath}
                archived={companion.status === "archived"}
                unavailable={
                  companion.status === "workspace_unavailable"
                    ? companion.workspaceUnavailableReason || t("companion.dir.unavailableTitle")
                    : null
                }
                activeFilePath={activeFilePath}
                overlay={overlay}
                visible={panelVisible}
                openDest="companion"
                onSendToChat={sendEntryToCompanionTalk}
              />
            ),
          },
          {
            key: "artifacts",
            className: "companion-activity companion-artifacts-pane",
            render: () => (
              <div className="companion-activity-body">
                <div className="companion-artifacts-toolbar">
                  <span className="muted num">{t("companion.panel.artifactsCount", { n: artifacts.length })}</span>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("companion.action.refresh")}
                    data-tip={t("companion.action.refresh")}
                    disabled={artifactsLoading}
                    onClick={() => void refreshArtifacts()}
                  >
                    <Icon name="reload" cls="xs" />
                  </button>
                </div>
                {artifactsLoading && artifacts.length === 0 ? (
                  <InspectorLoading label={t("conv.loading")} />
                ) : artifacts.length === 0 ? (
                  <EmptyState
                    surface="rail"
                    scene="companion"
                    title={t("companion.panel.artifactsEmptyTitle")}
                    body={t("companion.panel.artifactsEmptyBody")}
                  />
                ) : (
                  <div className="companion-artifacts-list">
                    {artifacts.map((art) => (
                      <PanelRow
                        key={art.artifactId}
                        icon={companionArtifactIcon(classifyCompanionArtifactPreview(art))}
                        iconTone="brand"
                        title={art.name}
                        subtitle={[formatImageBytes(art.sizeBytes), formatShortWhen(art.createdAt, locale)]
                          .filter(Boolean)
                          .join(" · ")}
                        tooltip={`${art.name} (${art.mime})`}
                        onClick={() => setPreviewArtifact(art)}
                        actions={
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("common.download")}
                            data-tip={t("common.download")}
                            onClick={(e) => {
                              e.stopPropagation();
                              void downloadArtifact(art);
                            }}
                          >
                            <Icon name="download" cls="xs" />
                          </button>
                        }
                      />
                    ))}
                  </div>
                )}
              </div>
            ),
          },
          {
            key: "computer",
            render: () => <CompanionComputerPane key={companion.companionId} companion={companion} />,
          },
        ]}
      />

      <CompanionArtifactPreviewModal
        companionId={companion.companionId}
        artifact={previewArtifact}
        onClose={() => setPreviewArtifact(null)}
        onJumpToMessage={() => {
          setPreviewArtifact(null);
          openCompanionViewTab(api, "talk", { companionId: companion.companionId });
        }}
      />
    </>
  );
}

// ── Computer Control Pane (Session-First Live Thumbnails, Single Toggle & Quiet Setup) ──

/** Theme-aware mini desktop screen vignette for active Computer sessions. */
function ComputerSessionThumb({ state }: { state: ComputerSession["state"] }) {
  const tone =
    state === "handoff_waiting" || state === "human_control"
      ? "attention"
      : state === "agent_acting"
        ? "working"
        : state === "stopped"
          ? "error"
          : "ready";
  return (
    <span className="companion-comp-thumb" data-tone={tone} aria-hidden="true">
      <span className="companion-comp-thumb-dots">
        <span />
        <span />
        <span />
      </span>
      <span className="companion-comp-thumb-canvas">
        <span className="companion-comp-thumb-line is-accent" />
        <span className="companion-comp-thumb-line is-wide" />
        <span className="companion-comp-thumb-line is-short" />
      </span>
      <span className={`companion-comp-thumb-led${state === "agent_acting" ? " is-live" : ""}`} />
    </span>
  );
}

function CompanionComputerPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const { config, refresh } = useSelectedCompanionConfig(companion.companionId);
  const { configure } = useCompanionActions();
  const readiness = useComputerReadiness();
  const computerSessions = useHostTree((s) => s.computerSessions ?? EMPTY_COMPUTER_SESSIONS);
  const [busy, setBusy] = useState(false);
  const [sessionBusyId, setSessionBusyId] = useState<string | null>(null);

  const scope = config?.computerScope ?? null;
  const activeSessions = useMemo(() => computerSessions.filter((s) => s.state !== "closed"), [computerSessions]);

  const updateScope = async (next: ComputerScope | null) => {
    setBusy(true);
    try {
      const res = await configure(companion.companionId, { computerScope: next });
      if (!res.error) {
        triggerHaptic(api.platform, api.ui, "selection");
        api.overlays.toast(t(next ? "companion.computer.scopeEnabled" : "companion.computer.scopeDisabled"), {
          kind: "ok",
        });
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const openSession = (sess: ComputerSession) => {
    api.openTab(computerKey(sess.id), { dest: "companion", beside: true });
  };

  const takeOver = async (sess: ComputerSession) => {
    if (sessionBusyId) return;
    setSessionBusyId(sess.id);
    try {
      await api.host.client.computer?.takeControl(sess.id);
      openSession(sess);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSessionBusyId(null);
    }
  };

  const handBack = async (sess: ComputerSession) => {
    if (sessionBusyId) return;
    setSessionBusyId(sess.id);
    try {
      if (sess.handoff) {
        await api.host.client.computer?.resumeHandoff(sess.id, { handoffId: sess.handoff.handoffId });
        api.overlays.toast(t("computer.card.handoffResolved"), { kind: "ok" });
      } else if (sess.controller.leaseId) {
        await api.host.client.computer?.releaseControl(sess.id, sess.controller.leaseId);
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSessionBusyId(null);
    }
  };

  const emergencyStop = async (sess: ComputerSession) => {
    if (sessionBusyId) return;
    setSessionBusyId(sess.id);
    try {
      await api.host.client.computer?.emergencyStop(sess.id, "companion_panel_emergency_stop");
      api.overlays.toast(t("computer.emergencyStopped"), { kind: "err" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSessionBusyId(null);
    }
  };

  const heroTone = !scope ? "off" : readiness.needsAttention ? "attention" : "ready";
  const heroSubtitle = !scope
    ? t("companion.cfg.toggleOff")
    : readiness.needsAttention
      ? t(readiness.restartRequired ? "companion.computer.perm.refreshRuntime" : "companion.computer.perm.needsSetup")
      : `${t("companion.computer.perm.readyBadge")} · ${t(`companion.computer.mode.${scope.isolationMode}`)}`;

  return (
    <div className="companion-activity companion-computer-pane">
      <div className="companion-activity-body">
        {activeSessions.length > 0 ? (
          <section className="companion-comp-section" aria-label={t("companion.computer.sessionsTitle")}>
            <div className="companion-comp-sec-head">
              <span>{t("companion.computer.sessionsTitle")}</span>
              <span className="companion-sec-count num">{activeSessions.length}</span>
            </div>
            <div className="companion-computer-sessions">
              {activeSessions.map((sess) => {
                const isHandoff = sess.state === "handoff_waiting";
                const isHuman = sess.state === "human_control";
                const isActing = sess.state === "agent_acting";
                const sessBusy = sessionBusyId === sess.id;
                return (
                  <article
                    key={sess.id}
                    className={`companion-comp-sess${isHandoff ? " is-handoff" : isActing ? " is-acting" : ""}`}
                  >
                    <button
                      type="button"
                      className="companion-comp-sess-hit"
                      onClick={() => openSession(sess)}
                      aria-label={`${sess.target.label} · ${t("companion.computer.watch")}`}
                    >
                      <ComputerSessionThumb state={sess.state} />
                      <span className="companion-comp-sess-copy">
                        <span className="companion-comp-sess-title ell">{sess.target.label}</span>
                        {sess.target.detail ? (
                          <span className="companion-comp-sess-sub ell">{sess.target.detail}</span>
                        ) : null}
                        <span className="companion-comp-sess-status">
                          <span className={`pill${isHandoff ? " att" : isActing ? " brand" : isHuman ? " ok" : ""}`}>
                            {t(`computer.state.${sess.state}`)}
                          </span>
                        </span>
                      </span>
                      <Icon name="chev" cls="xs companion-comp-sess-chev" />
                    </button>

                    {sess.handoff?.reason ? (
                      <p className="companion-comp-handoff-callout">{sess.handoff.reason}</p>
                    ) : null}

                    <div className="companion-comp-sess-bar">
                      {isHandoff ? (
                        <button
                          type="button"
                          className="btn xs primary"
                          disabled={sessBusy}
                          onClick={() => void takeOver(sess)}
                        >
                          <Icon name="hand" cls="xs" />
                          <span>{t("computer.mode.takeOver")}</span>
                        </button>
                      ) : (
                        <button type="button" className="btn xs primary" onClick={() => openSession(sess)}>
                          <Icon name="inspect" cls="xs" />
                          <span>{t("companion.computer.watch")}</span>
                        </button>
                      )}
                      {isHuman && (sess.handoff || sess.controller.leaseId) ? (
                        <button
                          type="button"
                          className="btn xs"
                          disabled={sessBusy}
                          onClick={() => void handBack(sess)}
                        >
                          <Icon name="play" cls="xs" />
                          <span>{t("computer.card.handBack")}</span>
                        </button>
                      ) : !isHandoff ? (
                        <button
                          type="button"
                          className="btn xs"
                          disabled={sessBusy}
                          onClick={() => void takeOver(sess)}
                        >
                          <Icon name="hand" cls="xs" />
                          <span>{t("computer.mode.takeOver")}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ibtn sm danger companion-comp-stop-btn"
                        disabled={sessBusy}
                        aria-label={t("computer.mode.emergencyStop")}
                        data-tip={t("computer.mode.emergencyStop")}
                        onClick={() => void emergencyStop(sess)}
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        ) : null}

        {!config ? (
          <InspectorLoading label={t("conv.loading")} />
        ) : (
          <section
            className="companion-panel-card companion-comp-hero"
            data-tone={heroTone}
            aria-label={t("companion.panel.computer")}
          >
            <div className="companion-comp-hero-head">
              <span className="companion-comp-hero-ic" data-tone={heroTone} aria-hidden="true">
                <Icon name="monitor" cls="sm" />
              </span>
              <div className="companion-comp-hero-copy">
                <b>{t("companion.computer.scopeTitle")}</b>
                <span className="companion-comp-hero-sub" data-tone={heroTone}>
                  {heroSubtitle}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                className="switch companion-comp-switch"
                aria-checked={Boolean(scope)}
                aria-label={t("companion.computer.scopeTitle")}
                disabled={busy || !config}
                onClick={() => void updateScope(scope ? null : ComputerScope.parse({ blockPasswordFields: true }))}
              />
            </div>

            {!scope ? <p className="companion-quiet-note">{t("companion.computer.scopeDesc")}</p> : null}

            {scope ? (
              <>
                <div className="companion-comp-hero-acts">
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={readiness.driverUnavailable}
                    onClick={() => void import("../computer/ComputerWizard.tsx").then((m) => m.openComputerWizard(api))}
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("companion.computer.newSession")}</span>
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => api.go("computer")}>
                    <Icon name="monitor" cls="xs" />
                    <span>{t("companion.computer.openHub")}</span>
                  </button>
                </div>

                <Disclosure
                  variant="card"
                  className="companion-comp-mode-disc"
                  summary={
                    <span className="companion-comp-mode-summary">
                      <span>{t("companion.computer.isolationMode")}</span>
                      <span className="pill">{t(`companion.computer.mode.${scope.isolationMode}`)}</span>
                    </span>
                  }
                >
                  <div className="companion-comp-mode-body">
                    <fieldset className="seg companion-computer-seg" aria-label={t("companion.computer.isolationMode")}>
                      {COMPUTER_ISOLATION_MODES.map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          disabled={busy}
                          aria-pressed={scope.isolationMode === mode}
                          onClick={() => void updateScope({ ...scope, isolationMode: mode })}
                        >
                          {t(`companion.computer.mode.${mode}`)}
                        </button>
                      ))}
                    </fieldset>
                    <p className="companion-comp-mode-hint">
                      {t(`companion.computer.modeDesc.${scope.isolationMode}`)}
                    </p>
                  </div>
                </Disclosure>
              </>
            ) : (
              <div className="companion-computer-footer">
                <button type="button" className="btn xs ghost" onClick={() => api.go("computer")}>
                  <Icon name="monitor" cls="xs" />
                  <span>{t("companion.computer.openHub")}</span>
                </button>
              </div>
            )}
          </section>
        )}

        {scope || readiness.needsAttention ? <ComputerPermissionsCard compact hideWhenReady /> : null}
      </div>
    </div>
  );
}

function CompanionFilesSubtabs({
  subTab,
  visible,
  artifactsCount,
  onSelectFiles,
  onSelectArtifacts,
  onSelectComputer,
}: {
  subTab: "files" | "artifacts" | "computer";
  visible: boolean;
  artifactsCount: number;
  onSelectFiles: () => void;
  onSelectArtifacts: () => void;
  onSelectComputer: () => void;
}) {
  const t = useT();
  const thumb = useSlidingThumb<HTMLFieldSetElement>(subTab, { active: visible, measureDeps: artifactsCount });
  return (
    <div className="companion-panel-subtabs">
      <fieldset
        ref={thumb.trackRef}
        className="seg companion-panel-subtabs-seg"
        aria-label={t("companion.panel.filesComputer")}
      >
        <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        <button ref={thumb.setItemRef("files")} type="button" aria-pressed={subTab === "files"} onClick={onSelectFiles}>
          <Icon name="folder" cls="xs" />
          <span className="ell">{t("companion.panel.workspaceFiles")}</span>
        </button>
        <button
          ref={thumb.setItemRef("artifacts")}
          type="button"
          aria-pressed={subTab === "artifacts"}
          onClick={onSelectArtifacts}
        >
          <Icon name="file" cls="xs" />
          <span className="ell">{t("companion.panel.artifacts")}</span>
          {artifactsCount > 0 ? <span className="companion-seg-count num">{artifactsCount}</span> : null}
        </button>
        <button
          ref={thumb.setItemRef("computer")}
          type="button"
          aria-pressed={subTab === "computer"}
          onClick={onSelectComputer}
        >
          <Icon name="monitor" cls="xs" />
          <span className="ell">{t("companion.panel.computer")}</span>
        </button>
      </fieldset>
    </div>
  );
}
