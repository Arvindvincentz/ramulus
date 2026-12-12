// New-Agent draft tab: nothing exists until the first send, which
// issues agent.create and turns this tab into the Agent's conversation in place.
import "./new-agent-orchestration.css";
import {
  type AgentProfile,
  type BuiltinSkillsPolicy,
  builtinSkillsPoliciesEqual,
  type ExecutorBinding,
  type ExecutorBindingTarget,
  type ExecutorId,
  type HostCredential,
  isAllBuiltinSkillsEnabled,
  isExecutorCompatibleWithProvider,
  normalizeBuiltinSkillsPolicy,
  type PeerHostSummary,
  type ProfilePackage,
  rawExecutorKey,
  type SuitePackage,
  type SuitePreview,
  type SyncedDraft,
  unscopeIdentifier,
} from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { openConnectionPopover } from "../host/ConnectionControls.tsx";
import { buildConnectionGuidance, useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, BrandEmblem, ExecLogo, Icon } from "../icons.tsx";
import { permissionHostKey, useHostPermissionPrefs } from "../model/host-permission-settings.ts";
import { isRemote } from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { canManageAgentAuth, canManageAgentSoftware } from "../settings/agents/use-agent-software.ts";
import { useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { captureMobileCreateComposer } from "../shell/stage-motion.ts";
import {
  forgetWorkspaceOrchDefault,
  pinWorkspaceOrchDefault,
  resolveInitialExecutor,
  resolvePreferredModelConfig,
  resolveWorkspaceOrchDefault,
} from "../state/composer-memory.ts";
import { resolvePermission } from "../state/permissions.ts";
import {
  composerOf,
  type DraftMaterial,
  type DraftSubmission,
  type StashedNewDraft,
  useUi,
} from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { WizardFooter, WizardHead, WizardStep, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { DraftBuiltinSkillsChip } from "./BuiltinSkillsPicker.tsx";
import { Composer } from "./Composer.tsx";
import {
  DraftOrchBar,
  resolveDraftOrchState,
  resolveProfileChoices,
  resolveSuiteChoices,
} from "./DraftOrchPickers.tsx";
import { DraftTargetBar, DraftTrayActions } from "./DraftTargetPickers.tsx";
import { agentKey, wsAndRest } from "./keys.ts";
import { useAgentLabel } from "./labels.ts";
import {
  buildMaterialsFromSyncedDraft,
  joinDraftTexts,
  mergeDraftMaterials,
  useSyncedDraftContinuity,
} from "./model/draft-continuity.ts";
import { type OptimisticSend, recordFirstPrompt } from "./model/entries.ts";
import { StashedDraftBanner, SyncedDraftBanner } from "./SyncedDraftBanner.tsx";
import { OpeningPrompt } from "./Thread.tsx";

const EMPTY_DRAFT_MATERIALS: DraftMaterial[] = [];

function AgentPeerPermissions({
  peers,
  initial,
  close,
  apply,
}: {
  peers: readonly PeerHostSummary[];
  initial: readonly string[];
  close: () => void;
  apply: (ids: string[]) => void;
}) {
  const t = useT();
  const [selected, setSelected] = useState([...initial]);
  return (
    <form
      className="wiz-form"
      onSubmit={(event) => {
        event.preventDefault();
        apply(selected);
        close();
      }}
    >
      <WizardStep stepKey="agent-peer-permissions">
        <WizardHead title={t("host.allowAgentDispatch")} sub={t("host.allowAgentDispatchDescription")} />
        <div className="wiz-scroll">
          <WizardToggleList>
            {peers.map((peer) => {
              const cap = peer.capacity;
              const loadPart = cap
                ? cap.slots.hostLimit !== null
                  ? t("sb.hostLoadSlots", { active: cap.slots.hostUsed, limit: cap.slots.hostLimit })
                  : t("sb.hostLoad", { active: cap.slots.hostUsed })
                : null;
              const platformPart = cap ? `${cap.platform.os}/${cap.platform.arch}` : null;
              const wsPart = peer.delegationWorkspaceIds?.length ? `${peer.delegationWorkspaceIds.length} ws` : null;
              const desc = [
                peer.connection === "live" ? t("orch.crossHost.peerOnline") : t("orch.crossHost.peerOffline"),
                loadPart,
                platformPart,
                wsPart,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <WizardToggleRow
                  key={peer.hostId}
                  icon="server"
                  title={peer.alias || peer.name}
                  description={desc}
                  checked={selected.includes(peer.hostId)}
                  onChange={(enabled) =>
                    setSelected((current) =>
                      enabled ? [...current, peer.hostId] : current.filter((id) => id !== peer.hostId),
                    )
                  }
                />
              );
            })}
          </WizardToggleList>
        </div>
      </WizardStep>
      <WizardFooter onCancel={close} primaryLabel={t("common.save")} />
    </form>
  );
}

function firstPromptFromSubmission(submission: DraftSubmission | undefined, tabKey: string): OptimisticSend | null {
  if (submission?.command.type !== "agent.create") return null;
  const { commandId, text, mentions, attachments } = submission.command;
  return {
    agentId: tabKey,
    commandId,
    text,
    mentions,
    ...(attachments ? { attachments } : {}),
    startedAt: submission.sentAt ?? Date.now(),
  };
}

const EMPTY_PROFILES: readonly AgentProfile[] = [];
const EMPTY_CREDS: readonly HostCredential[] = [];
const EMPTY_BINDINGS: readonly ExecutorBinding[] = [];

export function NewAgentDraft({
  tabKey,
  defaultWorkspaceId,
  layout = "tab",
}: {
  tabKey: string;
  defaultWorkspaceId?: string | null | undefined;
  layout?: "tab" | "mobile-hub";
}) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const hidden = useTabHidden();
  const t = useT();
  const label = useAgentLabel();
  const isMobileHub = layout === "mobile-hub";
  const keyWs = tabKey.includes(":") ? wsAndRest(tabKey).ws : "";
  const fallbackWs = defaultWorkspaceId ?? (keyWs || null);
  const prefs = useUi((s) => composerOf(s, tabKey));
  const composerMemory = useUi((s) => s.prefs.composer);
  const pending = useUi((s) => s.submissions[tabKey]);
  const wsId = prefs.workspaceId ?? fallbackWs;
  const stashedDraft = useUi((s) => (wsId ? s.newDraftStash[wsId] : undefined));
  const ws = useHostTree((s) => {
    const exact = wsId ? s.workspaces.find((w) => w.id === wsId) : undefined;
    if (exact && (!isMobileHub || (!exact.archived && exact.role !== "pet"))) return exact;
    if (isMobileHub && fallbackWs) {
      const fb = s.workspaces.find((w) => w.id === fallbackWs && !w.archived && w.role !== "pet");
      if (fb) return fb;
    }
    return exact;
  });
  const project = useHostTree((s) => s.projects.find((p) => p.id === ws?.projectId));
  const host = useHostTree((s) => s.host);
  const executors = useHostTree((s) => (ws ? api.host.executorsForWorkspace?.(ws.id) : null) ?? s.executors);
  const agents = useHostTree((s) => s.agents);
  const workspaces = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  const hostSources = useHostTree((s) => s.hostSources);
  const peers = useHostTree((s) => {
    const hostKey = permissionHostKey(api.host, { workspaceId: ws?.id ?? wsId });
    return typeof hostKey === "string" ? api.host.directory?.hostState?.(hostKey)?.peerHosts : s.peerHosts;
  });
  const agentProfiles = useHostTree((s) => s.agentProfiles ?? EMPTY_PROFILES);
  const vaultCredentials = useHostTree((s) => s.vaultCredentials ?? EMPTY_CREDS);
  const executorBindings = useHostTree((s) => s.executorBindings ?? EMPTY_BINDINGS);
  const [authOverride, setAuthOverride] = useState<{
    executor: string;
    target: Exclude<ExecutorBindingTarget, { kind: "native_default" }>;
    label: string;
  } | null>(null);
  const [dispatchScope, setDispatchScope] = useState<{ workspaceId: string; peerIds: string[] } | null>(null);
  const library = useHostTree((s) => s.library);
  const librarySettings = useHostTree((s) => s.librarySettings);
  const globalBuiltinSkills = useMemo(
    () => normalizeBuiltinSkillsPolicy(librarySettings?.builtinSkills),
    [librarySettings?.builtinSkills],
  );
  const effectiveBuiltinSkills = useMemo(
    () => normalizeBuiltinSkillsPolicy(prefs.builtinSkills ?? globalBuiltinSkills),
    [prefs.builtinSkills, globalBuiltinSkills],
  );
  const localCtrl = useLocalHostControl({
    enabled: Boolean(ws?.unavailable && (!ws.hostId || !host || ws.hostId === host.id)),
  });
  const conn = useConnectionOverview();
  const [acceptedRun, setAcceptedRun] = useState<{ id: string; prompt: OptimisticSend } | null>(null);
  const waitingRunId = acceptedRun?.id ?? null;
  const waitingRun = useHostTree((s) => (waitingRunId ? s.runs.find((r) => r.id === waitingRunId) : undefined));
  const openingPrompt = firstPromptFromSubmission(pending, tabKey) ?? acceptedRun?.prompt ?? null;
  const wsOrchDefault = resolveWorkspaceOrchDefault(composerMemory, ws?.id ?? wsId);
  const suite = prefs.orchTouched ? (prefs.suite ?? null) : wsOrchDefault.suite;
  const profile = prefs.orchTouched ? (prefs.profile ?? null) : wsOrchDefault.profile;
  const autoSyncedReadOnlyRef = useRef(false);
  if (prefs.perm !== "read-only") autoSyncedReadOnlyRef.current = false;
  const wrapRef = useRef<HTMLDivElement>(null);
  const openCreatedConversation = useCallback(
    (agentId: string) => {
      const key = agentKey(agentId);
      if (isMobileHub) {
        captureMobileCreateComposer(wrapRef.current, agentId);
        api.openTab(key, { dest: "workbench" });
      } else {
        api.replaceKey(tabKey, key);
      }
      return key;
    },
    [api, isMobileHub, tabKey],
  );
  const localDraftText = useUi((s) => s.drafts[tabKey] ?? "");
  const localDraftMaterials = useUi((s) => s.draftMaterials[tabKey] ?? EMPTY_DRAFT_MATERIALS);
  const wsLive = useHostTree(
    (s) => (ws ? (api.host.connectionForWorkspace?.(ws.id) ?? s.connection) : s.connection) === "live",
  );
  const wsCaps = useHostTree(() => (ws ? api.host.directory?.sourceForWorkspace(ws.id)?.capabilities : null));
  const wsCanRun = !wsCaps || wsCaps.includes("operate");

  const focusNewComposer = useCallback(() => {
    requestAnimationFrame(() => {
      const el = wrapRef.current?.querySelector<HTMLElement>(".composer-editor, textarea");
      if (!el) return;
      el.focus();
      if (el instanceof HTMLTextAreaElement) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      } else if (typeof window !== "undefined" && typeof document !== "undefined") {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    });
  }, []);

  const applyNewSyncedDraft = useCallback(
    (draft: SyncedDraft, mode: "apply" | "replace") => {
      const curState = api.ui.getState();
      const prevText = curState.drafts[tabKey] ?? "";
      const prevMaterials = curState.draftMaterials[tabKey] ?? EMPTY_DRAFT_MATERIALS;
      const nextMaterials = buildMaterialsFromSyncedDraft(draft);
      api.ui.getState().set((s) => {
        const draftMaterials = { ...s.draftMaterials };
        if (nextMaterials.length > 0) draftMaterials[tabKey] = nextMaterials;
        else delete draftMaterials[tabKey];
        return {
          drafts: { ...s.drafts, [tabKey]: draft.text },
          draftMaterials,
          comp: { ...s.comp, [tabKey]: { ...composerOf(s, tabKey), mode: "agent" } },
        };
      });
      triggerHaptic(api.platform, api.ui, "selection");
      focusNewComposer();
      if (mode === "replace" && (prevText.trim() || prevMaterials.length > 0)) {
        api.overlays.toast(t("continuity.replacedToast"), {
          kind: "info",
          ms: 5000,
          action: {
            label: t("common.undo"),
            run: () => {
              api.ui.getState().set((s) => {
                const draftMaterials = { ...s.draftMaterials };
                if (prevMaterials.length > 0) draftMaterials[tabKey] = prevMaterials;
                else delete draftMaterials[tabKey];
                return {
                  drafts: { ...s.drafts, [tabKey]: prevText },
                  draftMaterials,
                };
              });
              focusNewComposer();
            },
          },
        });
      }
    },
    [api, focusNewComposer, t, tabKey],
  );

  const appendNewSyncedDraft = useCallback(
    (draft: SyncedDraft) => {
      const curState = api.ui.getState();
      const prevText = curState.drafts[tabKey] ?? "";
      const prevMaterials = curState.draftMaterials[tabKey] ?? EMPTY_DRAFT_MATERIALS;
      const incomingMaterials = buildMaterialsFromSyncedDraft(draft);
      api.ui.getState().set((s) => {
        const curText = s.drafts[tabKey] ?? "";
        const curMaterials = s.draftMaterials[tabKey] ?? EMPTY_DRAFT_MATERIALS;
        const mergedMaterials = mergeDraftMaterials(curMaterials, incomingMaterials);
        const draftMaterials = { ...s.draftMaterials };
        if (mergedMaterials.length > 0) draftMaterials[tabKey] = mergedMaterials;
        else delete draftMaterials[tabKey];
        return {
          drafts: { ...s.drafts, [tabKey]: joinDraftTexts(curText, draft.text) },
          draftMaterials,
          comp: { ...s.comp, [tabKey]: { ...composerOf(s, tabKey), mode: "agent" } },
        };
      });
      triggerHaptic(api.platform, api.ui, "selection");
      focusNewComposer();
      if (prevText.trim() || prevMaterials.length > 0) {
        api.overlays.toast(
          draft.deviceName
            ? t("continuity.appendedToast", { device: draft.deviceName })
            : t("continuity.appendedGenericToast"),
          {
            kind: "info",
            ms: 5000,
            action: {
              label: t("common.undo"),
              run: () => {
                api.ui.getState().set((s) => {
                  const draftMaterials = { ...s.draftMaterials };
                  if (prevMaterials.length > 0) draftMaterials[tabKey] = prevMaterials;
                  else delete draftMaterials[tabKey];
                  return {
                    drafts: { ...s.drafts, [tabKey]: prevText },
                    draftMaterials,
                  };
                });
                focusNewComposer();
              },
            },
          },
        );
      }
    },
    [api, focusNewComposer, t, tabKey],
  );

  const draftContinuity = useSyncedDraftContinuity({
    host: api.host,
    scope: "new_agent",
    targetId: ws?.id ?? null,
    live: wsLive,
    canWrite: Boolean(ws && !ws.archived && !ws.unavailable && wsCanRun && !waitingRunId),
    localText: localDraftText,
    localMaterials: localDraftMaterials,
    onApply: applyNewSyncedDraft,
    onAppend: appendNewSyncedDraft,
    onDiscarded: (draft, undo) => {
      api.overlays.toast(
        draft.deviceName
          ? t("continuity.discardedToast", { device: draft.deviceName })
          : t("continuity.discardedGenericToast"),
        {
          kind: "info",
          ms: 6000,
          action: {
            label: t("common.undo"),
            run: () => void undo(),
          },
        },
      );
    },
    onDiscardError: (err) => {
      api.overlays.toast(t("continuity.discardFailed", { message: formatUserError(err, t) }), { kind: "err" });
    },
  });

  const hostStore = useHostStore();
  const listSuites = hostStore.client.listSuites;
  const suitesCatalog = useHostResource<SuitePackage[]>(
    hostStore,
    listSuites ? "library:suites" : null,
    (signal) =>
      listSuites ? listSuites.call(hostStore.client, signal) : Promise.reject(new Error("listSuites unavailable")),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(ws && !hidden && listSuites) },
  );
  const listProfiles = hostStore.client.listProfiles;
  const profilesCatalog = useHostResource<ProfilePackage[]>(
    hostStore,
    listProfiles ? "library:profiles" : null,
    (signal) =>
      listProfiles
        ? listProfiles.call(hostStore.client, signal)
        : Promise.reject(new Error("listProfiles unavailable")),
    {
      staleTimeMs: 60_000,
      tags: ["library:profiles"],
      enabled: Boolean(ws && !hidden && listProfiles),
    },
  );

  const suiteChoices = useMemo(
    () => resolveSuiteChoices(suitesCatalog.data, library, profilesCatalog.data),
    [library, profilesCatalog.data, suitesCatalog.data],
  );
  const activeSuiteForProfiles = useMemo(
    () => (suite ? (suiteChoices.find((s) => s.name === suite) ?? null) : null),
    [suite, suiteChoices],
  );
  const profileChoices = useMemo(
    () =>
      resolveProfileChoices({
        activeSuite: activeSuiteForProfiles,
        catalog: profilesCatalog.data,
        library,
      }),
    [activeSuiteForProfiles, profilesCatalog.data, library],
  );
  const resolvedOrch = useMemo(
    () =>
      resolveDraftOrchState({
        selection: { suite, profile },
        suites: suiteChoices,
        profiles: profileChoices,
      }),
    [suite, profile, suiteChoices, profileChoices],
  );
  const [activeSuitePreview, setActiveSuitePreview] = useState<SuitePreview | null>(null);
  const activeSuiteName = resolvedOrch.activeSuite?.name ?? null;
  const routingPreviewKey = JSON.stringify(librarySettings?.capabilityRouting ?? null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch Host suite preview when capabilityRouting changes
  useEffect(() => {
    if (!activeSuiteName || hidden || !hostStore.client.previewSuite) {
      setActiveSuitePreview(null);
      return;
    }
    const controller = new AbortController();
    void hostStore.client
      .previewSuite(
        activeSuiteName,
        {
          ...(ws?.id ? { workspaceId: ws.id } : {}),
          ...(prefs.executor ? { parentExecutor: prefs.executor as ExecutorId } : {}),
        },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted) setActiveSuitePreview(res);
      })
      .catch(() => {
        if (!controller.signal.aborted) setActiveSuitePreview(null);
      });
    return () => controller.abort();
  }, [activeSuiteName, hidden, hostStore.client, ws?.id, prefs.executor, routingPreviewKey]);

  const permissionPrefs = useHostPermissionPrefs(ws?.id ?? wsId);
  const draftPermission = resolvePermission({
    prefs: permissionPrefs,
    surface: "workbench",
    workspaceId: ws ? unscopeIdentifier(ws.id) : null,
    executor: executors.find((exec) => exec.id === prefs.executor),
    explicit: prefs.perm,
  }).effective;
  const dispatchPeers =
    draftPermission !== "read-only" && ws
      ? (peers ?? []).filter((peer) => peer.enabled && (!peer.paired || peer.capabilities.includes("dispatch")))
      : [];
  const allowedPeerHostIds =
    dispatchScope && dispatchScope.workspaceId === ws?.id
      ? dispatchScope.peerIds.filter((id) => dispatchPeers.some((peer) => peer.hostId === id))
      : permissionPrefs.autoDispatchPeers
        ? dispatchPeers.map((peer) => peer.hostId)
        : [];

  // Resolve initial executor, model, effort & Fast from scoped memory / pinned defaults once the snapshot is known.
  // Never writes back into user memory on automatic initialization or cross-Host degradation.
  useEffect(() => {
    if (!executors.length) return;
    const current = executors.find((e) => e.id === prefs.executor);
    if (
      current &&
      (prefs.executorTouched || current.readiness.status === "ready" || current.readiness.status === "partial")
    )
      return;
    const memory = api.ui.getState().prefs.composer;
    const targetWs = ws?.id ?? wsId;
    const resolvedExec = resolveInitialExecutor({
      prefs: memory,
      executors,
      workspaceId: targetWs,
      explicitExecutorId: prefs.executorTouched ? prefs.executor : null,
    });
    const e = resolvedExec.executor;
    if (!e || e === current) return;
    const sameRaw = Boolean(prefs.executor && rawExecutorKey(prefs.executor) === rawExecutorKey(e.id));
    const canCarryModel =
      sameRaw &&
      prefs.model !== null &&
      (e.readiness.models.length === 0 || e.readiness.models.some((m) => m.id === prefs.model));
    const preferred = canCarryModel
      ? { model: prefs.model, effort: prefs.effort, fast: Boolean(prefs.fast) }
      : resolvePreferredModelConfig({ prefs: memory, exec: e, workspaceId: targetWs });
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          executor: e.id,
          model: preferred.model,
          effort: preferred.effort,
          fast: preferred.fast,
        },
      },
    }));
  }, [
    prefs.executor,
    prefs.executorTouched,
    prefs.model,
    prefs.effort,
    prefs.fast,
    executors,
    api,
    tabKey,
    ws?.id,
    wsId,
  ]);

  // If a receipt without agentId was returned (e.g. legacy remote Host or recovered run), stay in Workbench and
  // switch in place as soon as the run creates its Agent.
  useEffect(() => {
    if (!acceptedRun || !waitingRun) return;
    if (waitingRun.agentId) {
      if (wsId) {
        recordFirstPrompt({
          ...acceptedRun.prompt,
          workspaceId: wsId,
          agentId: waitingRun.agentId,
          turnId: waitingRun.turnId,
        });
      }
      setAcceptedRun(null);
      openCreatedConversation(waitingRun.agentId);
      return;
    }
    if (
      waitingRun.status === "rejected" ||
      waitingRun.status === "cancelled" ||
      waitingRun.status === "failed" ||
      waitingRun.status === "skipped"
    ) {
      setAcceptedRun(null);
      api.overlays.toast(waitingRun.reason ?? t(`plans.status.${waitingRun.status}`), { kind: "err" });
    }
  }, [acceptedRun, api, openCreatedConversation, t, waitingRun, wsId]);

  const uid = `nw${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [wtMode, setWtMode] = useState<"current" | "new">("current");
  const [wtBranch, setWtBranch] = useState("");
  const [wtCarry, setWtCarry] = useState<"none" | "copy" | "move">("none");
  const [creatingWt, setCreatingWt] = useState(false);
  const wsDirtyCount = useHostTree((s) => (wsId ? (s.changesByWorkspace[wsId]?.data?.files.length ?? 0) : 0));
  const waitingForHost = !ws && conn.phase !== "live" && conn.fleetSummary.online === 0;
  const showConnecting = useDelayedPending(waitingForHost && conn.isBusy);

  if (!ws) {
    const canPairRemote = Boolean(api.platform.remoteHosts);
    const canScanQr = typeof api.platform.device?.scanQrCode === "function";
    const guidance = buildConnectionGuidance(conn, api.platform.kind, canPairRemote, t);
    const emptyContent =
      conn.phase === "no_host" ? (
        <EmptyState
          surface="stage"
          scene="stage"
          title={t("conn.guide.noHostTitle")}
          body={t("conn.guide.noHostBody")}
          actions={
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
              {canPairRemote ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() =>
                    void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api))
                  }
                >
                  <Icon name={canScanQr ? "camera" : "plus"} cls="sm" />
                  {t(canScanQr ? "ob.connect.scanQr" : "host.addRemote")}
                </button>
              ) : null}
              <button type="button" className="btn ghost" onClick={() => api.openOnboarding("connect")}>
                <Icon name="sparkles" cls="sm" />
                {t("conn.openGuide")}
              </button>
            </div>
          }
        />
      ) : waitingForHost ? (
        conn.isBusy && !showConnecting ? null : (
          <EmptyState
            surface="stage"
            scene="stage"
            role="status"
            title={
              conn.phase === "local_stopped" ? t("host.diag.stageStoppedTitle") : (guidance?.title ?? conn.statusText)
            }
            body={guidance?.body}
            actions={
              conn.isBusy ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  onClick={(e) => {
                    switch (guidance?.primaryAction) {
                      case "start_local":
                        return void conn.localCtrl.startNow();
                      case "connect_paused":
                        return void conn.connectPausedHosts();
                      case "retry":
                        return void conn.retry();
                      default:
                        openConnectionPopover(api, e.currentTarget);
                    }
                  }}
                >
                  {t(
                    guidance?.primaryAction === "start_local"
                      ? "host.quickStart"
                      : guidance?.primaryAction === "connect_paused"
                        ? "conn.connectNow"
                        : guidance?.primaryAction === "retry"
                          ? "common.retry"
                          : "conn.viewDetails",
                  )}
                </button>
              )
            }
          />
        )
      ) : (
        <EmptyState
          surface="stage"
          scene="files"
          title={t("draft.noWorkspace")}
          body={t("draft.noWorkspaceBody")}
          actions={
            <button type="button" className="btn primary" onClick={() => api.actions.addWorkspace()}>
              <Icon name="folder" cls="sm" />
              {t("create.addWorkspace")}
            </button>
          }
        />
      );
    if (isMobileHub) {
      return (
        <div className="mob-create-stage">
          <div className="mob-create-scroll" data-shell-swipe="reading">
            <div className="mob-create-empty">{emptyContent}</div>
          </div>
        </div>
      );
    }
    return (
      <div className="stage-empty" data-shell-swipe="reading">
        {emptyContent}
      </div>
    );
  }

  const where =
    project?.name && project.name.trim().toLowerCase() !== ws.name.trim().toLowerCase()
      ? `${project.name} · ${ws.name}`
      : ws.name;
  const selectTargetWorkspace = (nextWsId: string) =>
    api.ui.getState().set((s) => {
      const cur = composerOf(s, tabKey);
      if (cur.executorTouched) {
        return { comp: { ...s.comp, [tabKey]: { ...cur, workspaceId: nextWsId } } };
      }
      return {
        comp: {
          ...s.comp,
          [tabKey]: {
            ...cur,
            workspaceId: nextWsId,
            executor: null,
            model: null,
            effort: null,
            fast: false,
          },
        },
      };
    });

  const applyStashedDraft = (stash: StashedNewDraft) => {
    api.ui.getState().set((s) => {
      const nextStash = { ...s.newDraftStash };
      delete nextStash[ws.id];
      const nextMaterials = { ...s.draftMaterials };
      if (stash.materials.length > 0) nextMaterials[tabKey] = stash.materials;
      return {
        newDraftStash: nextStash,
        drafts: stash.text ? { ...s.drafts, [tabKey]: stash.text } : s.drafts,
        draftMaterials: nextMaterials,
        comp: {
          ...s.comp,
          [tabKey]: {
            ...composerOf(s, tabKey),
            ...(stash.suite !== undefined || stash.profile !== undefined
              ? {
                  suite: stash.suite ?? null,
                  profile: stash.profile ?? null,
                  orchTouched: Boolean(stash.suite || stash.profile),
                }
              : {}),
          },
        },
      };
    });
    triggerHaptic(api.platform, api.ui, "selection");
    focusNewComposer();
  };

  const dismissStashedDraft = () => {
    const saved = api.ui.getState().newDraftStash[ws.id];
    if (!saved) return;
    api.ui.getState().set((s) => {
      if (!s.newDraftStash[ws.id]) return {};
      const nextStash = { ...s.newDraftStash };
      delete nextStash[ws.id];
      return { newDraftStash: nextStash };
    });
    api.overlays.toast(t("continuity.discardedLocalToast"), {
      kind: "info",
      ms: 6000,
      action: {
        label: t("common.undo"),
        run: () => {
          api.ui.getState().set((s) => ({
            newDraftStash: { ...s.newDraftStash, [ws.id]: saved },
          }));
        },
      },
    });
  };

  // leads read from this Workspace's own state; a lead about an existing Agent opens it
  const here = agents.filter((a) => a.workspaceId === ws.id && !a.archived);
  const need = here.find((a) => a.attention);
  const idle = here.find((a) => a.state === "idle" && !a.parentId && a.id !== need?.id);
  const leads = [
    need
      ? {
          key: `n-${need.id}`,
          mark: need,
          html: t(`draft.lead.${need.attention ?? "approval"}` as "draft.lead.approval", { title: need.title }),
          open: need.id,
        }
      : null,
    idle
      ? {
          key: `i-${idle.id}`,
          mark: idle,
          html: t("draft.lead.idle", { title: idle.title, exec: label.execName(idle.executor) }),
          open: idle.id,
        }
      : null,
  ].filter((x) => x !== null);

  const source = api.host.directory?.sourceForWorkspace(ws.id);
  const remote = source ? !source.local : isRemote(ws, host);
  const hostKey = source?.key ?? "local";
  const hostKind = source ? (source.local ? "local" : "remote") : host?.kind;
  const targetClient = api.host.directory?.clientForHost?.(hostKey) ?? api.host.client;
  const canAuth = canManageAgentAuth(api.platform.kind, hostKind, targetClient.baseUrl, source);
  const canSoftware = canManageAgentSoftware(api.platform.kind, hostKind, targetClient.baseUrl, source);
  const hasReadyExecutor = executors.some(
    (e) => e.readiness.status === "ready" || e.readiness.status === "partial" || e.readiness.status === "probing",
  );
  const needsLoginQuick = executors.filter((e) => e.readiness.status === "needs-login").slice(0, 3);
  const flagshipMissing = executors
    .filter((e) => e.kind === "external" && e.readiness.status === "not-installed")
    .sort((a, b) => {
      const rank = (id: string) => {
        const raw = api.host.directory?.unscopeExecutorId?.(id).executor ?? id;
        return raw === "codex" ? 2 : raw === "claude" ? 1 : 0;
      };
      return rank(b.id) - rank(a.id);
    })
    .slice(0, 2);

  const mascotEl = (
    <div className="newwrap-mascot">
      <svg className="newwrap-mascot-halo" viewBox="0 0 116 86" fill="none" aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`${uid}-aura`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--brand-accent)" stopOpacity="0.13" />
            <stop offset="58%" stopColor="var(--brand-accent)" stopOpacity="0.04" />
            <stop offset="100%" stopColor="var(--brand-accent)" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={`${uid}-tile`} x1="58" y1="14" x2="58" y2="72" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--raised)" stopOpacity="0.96" />
            <stop offset="100%" stopColor="var(--surface)" stopOpacity="0.88" />
          </linearGradient>
        </defs>
        <ellipse cx="58" cy="43" rx="52" ry="35" fill={`url(#${uid}-aura)`} />
        <rect
          x="29"
          y="14"
          width="58"
          height="58"
          rx="19"
          fill={`url(#${uid}-tile)`}
          stroke="var(--border)"
          strokeOpacity="0.85"
          strokeWidth="1"
        />
        <rect
          x="30"
          y="15"
          width="56"
          height="56"
          rx="18"
          fill="none"
          stroke="var(--glass-rim, #ffffff)"
          strokeOpacity="0.72"
          strokeWidth="1"
        />
      </svg>
      <span className="ramulus" aria-hidden="true">
        <BrandEmblem size={isMobileHub ? 32 : 34} variant="hero" />
      </span>
    </div>
  );

  const headingEl = (
    <h2>
      {t("draft.headPre")}
      <b>{where}</b>
      {t("draft.headPost")}
    </h2>
  );

  const zeroReadyCard =
    executors.length > 0 && !hasReadyExecutor ? (
      <section className="zero-agent-card" aria-label={t("agents.store.zeroReadyTitle")}>
        <b>{t("agents.store.zeroReadyTitle")}</b>
        <p>{t("agents.store.zeroReadyDesc")}</p>
        {needsLoginQuick.length > 0 ? (
          <div className="zero-agent-quick">
            {needsLoginQuick.map((e) => (
              <div className="zero-agent-row" key={e.id}>
                <span className="set-logo" style={{ width: 22, height: 22 }}>
                  <ExecLogo executor={e.id} />
                </span>
                <span className="ell">{e.name}</span>
                <button
                  type="button"
                  className="btn xs primary"
                  onClick={() => {
                    if (canAuth) {
                      void import("../settings/agents/AuthWizard.tsx").then((m) =>
                        m.openAuthWizard(api, { executor: e, hostKey, remoteHost: remote }),
                      );
                    } else {
                      api.ui.getState().set(() => ({ settings: "agents" }));
                    }
                  }}
                >
                  {t("agents.store.pill.signIn")}
                </button>
              </div>
            ))}
          </div>
        ) : flagshipMissing.length > 0 ? (
          <div className="zero-agent-quick">
            {flagshipMissing.map((e) => {
              const rawId = api.host.directory?.unscopeExecutorId?.(e.id).executor ?? e.id;
              return (
                <div className="zero-agent-row" key={e.id}>
                  <span className="set-logo" style={{ width: 22, height: 22 }}>
                    <ExecLogo executor={e.id} />
                  </span>
                  <span className="ell">{e.name}</span>
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={async () => {
                      if (canSoftware && targetClient.agentSoftware) {
                        try {
                          await targetClient.agentSoftware.request(rawId as never, { action: "install" });
                          api.overlays.toast(`${e.name} · ${t("agentSoftware.phase.installing")}`, {
                            kind: "info",
                          });
                        } catch (err) {
                          api.overlays.toast(formatUserError(err, t), { kind: "err" });
                        }
                      }
                      api.ui.getState().set(() => ({ settings: "agents" }));
                    }}
                  >
                    {t("agents.store.pill.get")}
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
        <div className="zero-agent-acts">
          <button
            type="button"
            className="btn sm primary"
            onClick={() => api.ui.getState().set(() => ({ settings: "agents" }))}
          >
            <Icon name="agent" cls="xs" />
            {t("agents.store.manageAgents")}
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => api.ui.getState().set(() => ({ settings: "providers" }))}
          >
            <Icon name="key" cls="xs" />
            {t("accounts.title")}
          </button>
        </div>
      </section>
    ) : null;

  const welcome = openingPrompt ? null : (
    <>
      {mascotEl}
      {headingEl}
      <DraftTargetBar
        project={project}
        workspace={ws}
        projects={projects}
        workspaces={workspaces}
        agents={agents}
        host={host}
        hostSources={hostSources}
        sourceForWorkspace={(id) => api.host.directory?.sourceForWorkspace(id)}
        disabled={!!pending || !!waitingRunId || creatingWt}
        onSelectWorkspace={(nextId) => {
          setWtMode("current");
          selectTargetWorkspace(nextId);
        }}
        onAddWorkspace={(pid) => api.actions.addWorkspace(pid)}
        onCreateProject={() => api.actions.createProject()}
        worktreeEnabled={false}
        showHistory={false}
      />
      {zeroReadyCard}
    </>
  );

  const worktreeEnabled = Boolean(ws.git && !ws.unavailable && !ws.archived);
  const showWorktreeDrawer = wtMode === "new" && worktreeEnabled;

  const worktreeDrawerEl = showWorktreeDrawer ? (
    <div className="new-tray-drawer is-wt">
      <div className="draft-wt-fields">
        <Icon name="branch" cls="xs draft-wt-ic" />
        <input
          type="text"
          className="input sm mono draft-wt-branch"
          value={wtBranch}
          placeholder={t("draft.wt.branchPlaceholder")}
          disabled={creatingWt}
          onChange={(e) => setWtBranch(e.currentTarget.value)}
        />
        {ws.branch ? <span className="draft-wt-from mono">{t("draft.wt.fromHint", { ref: ws.branch })}</span> : null}
        {wsDirtyCount > 0 ? (
          <div className="seg draft-wt-carry">
            {(["none", "copy", "move"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={wtCarry === m}
                disabled={creatingWt}
                onClick={() => setWtCarry(m)}
              >
                {t(m === "none" ? "draft.wt.carryClean" : m === "copy" ? "draft.wt.carryCopy" : "draft.wt.carryMove")}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  ) : null;

  const pinOrch = (sel?: { suite: string | null; profile: string | null }) => {
    const nextSuite = sel ? sel.suite : suite;
    const nextProfile = sel ? sel.profile : profile;
    api.ui.getState().set((s) => ({
      prefs: {
        ...s.prefs,
        composer: pinWorkspaceOrchDefault(s.prefs.composer, {
          workspaceId: ws.id,
          suite: nextSuite,
          profile: nextProfile,
        }),
      },
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          suite: nextSuite,
          profile: nextProfile,
          orchTouched: false,
        },
      },
    }));
    api.overlays.toast(t("draft.orch.pinnedToast"), { kind: "ok" });
  };

  const clearOrchPin = () => {
    api.ui.getState().set((s) => ({
      prefs: {
        ...s.prefs,
        composer: forgetWorkspaceOrchDefault(s.prefs.composer, ws.id),
      },
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          suite: null,
          profile: null,
          orchTouched: false,
        },
      },
    }));
    api.overlays.toast(t("draft.orch.clearedWorkspaceDefaultToast"), { kind: "ok" });
  };

  const orchBarEl = openingPrompt
    ? null
    : (() => {
        const rawExec = rawExecutorKey(prefs.executor);
        let authChip: ReactNode = null;
        if (rawExec) {
          const activeExec = executors.find((e) => rawExecutorKey(e.id) === rawExec);
          const matchingProfiles = agentProfiles.filter((p) => p.executor === rawExec);
          const matchingCreds = vaultCredentials.filter((c) =>
            isExecutorCompatibleWithProvider(rawExec, c.provider, c.kind),
          );
          const nativeAccounts =
            activeExec?.auth?.canSwitchAccount && activeExec.auth.accounts.length > 1 ? activeExec.auth.accounts : [];
          if (matchingProfiles.length > 0 || matchingCreds.length > 0 || nativeAccounts.length > 0) {
            const activeOverride = authOverride?.executor === rawExec ? authOverride : null;
            const execBindings = executorBindings.filter((b) => b.executor === rawExec);
            const effBinding =
              execBindings.find((b) => b.scope.kind === "workspace" && b.scope.workspaceId === wsId) ??
              (ws
                ? execBindings.find((b) => b.scope.kind === "project" && b.scope.projectId === ws.projectId)
                : undefined) ??
              execBindings.find((b) => b.scope.kind === "executor_default");
            const activeNative = activeExec?.auth?.accounts.find((a) => a.isActive) ?? activeExec?.auth?.accounts[0];
            let defaultDetail = activeNative?.email ?? activeNative?.displayName ?? t("newAgent.authEffectiveNative");
            if (effBinding?.target.kind === "host_credential") {
              const credId = effBinding.target.credentialId;
              const cred = vaultCredentials.find((c) => c.id === credId);
              if (cred) defaultDetail = cred.label;
            } else if (effBinding?.target.kind === "isolated_profile") {
              const profId = effBinding.target.profileId;
              const prof = agentProfiles.find((p) => p.id === profId);
              if (prof) defaultDetail = prof.name;
            }
            const wsSourceKey = ws ? (api.host.directory?.sourceForWorkspace(ws.id)?.key ?? "local") : "local";
            const targetClient = api.host.directory?.clientForHost?.(wsSourceKey) ?? api.host.client;
            authChip = (
              <button
                type="button"
                className={`new-orch-aux${activeOverride ? " is-active" : ""}`}
                disabled={!!pending || !!waitingRunId}
                onClick={(event) =>
                  api.overlays.menu(
                    event.currentTarget,
                    [
                      {
                        label: t("newAgent.authEffectiveDefault", { detail: defaultDetail }),
                        checked: !activeOverride,
                        run: () => setAuthOverride(null),
                      },
                      ...(nativeAccounts.length && targetClient.agentAuth
                        ? [
                            { sep: true as const },
                            ...nativeAccounts.map((acct) => {
                              const acctLabel = acct.email ?? acct.displayName ?? acct.id;
                              return {
                                label: acctLabel,
                                sub:
                                  [acct.provider, acct.plan].filter(Boolean).join(" · ") ||
                                  t("newAgent.authNativeSection"),
                                checked: !activeOverride && Boolean(acct.isActive),
                                run: async () => {
                                  try {
                                    await targetClient.agentAuth?.switchAccount(rawExec, {
                                      accountId: acct.id,
                                      ...(acct.provider ? { provider: acct.provider } : {}),
                                    });
                                    setAuthOverride(null);
                                    api.overlays.toast(
                                      t("newAgent.authSwitchedNative", {
                                        name: activeExec?.name ?? rawExec,
                                        account: acctLabel,
                                      }),
                                      { kind: "ok" },
                                    );
                                  } catch (err) {
                                    api.overlays.toast(formatUserError(err, t), { kind: "err" });
                                  }
                                },
                              };
                            }),
                          ]
                        : []),
                      ...(matchingProfiles.length ? [{ sep: true as const }] : []),
                      ...matchingProfiles.map((p) => {
                        const sub = p.lastAccountSummary?.email ?? p.lastAccountSummary?.displayName ?? null;
                        return {
                          label: t("newAgent.authOverrideProfile", { name: p.name }),
                          ...(sub ? { sub } : {}),
                          checked:
                            activeOverride?.target.kind === "isolated_profile" &&
                            activeOverride.target.profileId === p.id,
                          run: () =>
                            setAuthOverride({
                              executor: rawExec,
                              target: { kind: "isolated_profile", profileId: p.id },
                              label: t("newAgent.authOverrideProfile", { name: p.name }),
                            }),
                        };
                      }),
                      ...(matchingCreds.length ? [{ sep: true as const }] : []),
                      ...matchingCreds.slice(0, 10).map((c) => ({
                        label: t("newAgent.authOverrideCred", { name: c.label }),
                        sub:
                          c.verifyStatus === "invalid"
                            ? `${c.provider} · ${t("newAgent.authCredInvalid")}`
                            : c.provider,
                        checked:
                          activeOverride?.target.kind === "host_credential" &&
                          activeOverride.target.credentialId === c.id,
                        run: () =>
                          setAuthOverride({
                            executor: rawExec,
                            target: { kind: "host_credential", credentialId: c.id },
                            label: t("newAgent.authOverrideCred", { name: c.label }),
                          }),
                      })),
                    ],
                    { align: "start", side: "top" },
                  )
                }
              >
                <Icon name="key" cls="xs" />
                {activeOverride ? (
                  <span>{activeOverride.label}</span>
                ) : (
                  <>
                    <span className="tray-lbl-full">{t("newAgent.authOverride")}</span>
                    <span className="tray-lbl-short">{t("newAgent.authShort")}</span>
                  </>
                )}
                <Icon name="down" cls="xs orch-chip-chev" />
              </button>
            );
          }
        }
        const peerChip: ReactNode =
          dispatchPeers.length > 0 ? (
            <button
              type="button"
              className={`new-orch-aux is-peer${allowedPeerHostIds.length > 0 ? " is-active" : ""}`}
              disabled={!!pending || !!waitingRunId}
              aria-label={t("host.allowAgentDispatch")}
              data-tip={t("host.allowAgentDispatch")}
              onClick={() =>
                api.overlays.dialog(
                  (close) => (
                    <AgentPeerPermissions
                      peers={dispatchPeers}
                      initial={allowedPeerHostIds}
                      apply={(peerIds) => setDispatchScope({ workspaceId: ws.id, peerIds })}
                      close={close}
                    />
                  ),
                  { title: t("host.allowAgentDispatch"), cls: "wiz" },
                )
              }
            >
              <Icon name="server" cls="xs" />
              <span className="tray-peer-lbl">{t("draft.orch.peerShort")}</span>
              {allowedPeerHostIds.length ? (
                <span className="orch-dock-count num">{allowedPeerHostIds.length}</span>
              ) : null}
            </button>
          ) : null;
        const builtinsChip: ReactNode = (
          <DraftBuiltinSkillsChip
            policy={effectiveBuiltinSkills}
            globalDefault={globalBuiltinSkills}
            disabled={!!pending || !!waitingRunId}
            onChange={(next: BuiltinSkillsPolicy) => {
              const normalized = normalizeBuiltinSkillsPolicy(next);
              const matchesGlobal = builtinSkillsPoliciesEqual(normalized, globalBuiltinSkills);
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: matchesGlobal ? null : normalized,
                  },
                },
              }));
            }}
            onResetToGlobal={() => {
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: null,
                  },
                },
              }));
            }}
            onSavedAsGlobal={() => {
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: null,
                  },
                },
              }));
            }}
          />
        );
        const extraAux = (
          <span className="new-orch-aux-grp">
            {builtinsChip}
            {authChip}
            {peerChip}
          </span>
        );
        return (
          <DraftOrchBar
            suite={suite}
            profile={profile}
            suitesCatalog={suitesCatalog.data}
            suitesLoading={suitesCatalog.loading}
            profilesCatalog={profilesCatalog.data}
            profilesLoading={profilesCatalog.loading}
            library={library}
            workspaceId={ws.id}
            parentExecutor={prefs.executor}
            activeSuitePreview={activeSuitePreview}
            extra={extraAux}
            disabled={!!pending || !!waitingRunId}
            workspaceDefault={wsOrchDefault}
            onPinWorkspaceDefault={pinOrch}
            onClearWorkspaceDefault={clearOrchPin}
            onSelectStarter={(_suiteName, prompt) => {
              api.ui.getState().set((s) => ({
                drafts: { ...s.drafts, [tabKey]: prompt },
              }));
              focusNewComposer();
            }}
            onChange={(next) => {
              const nextSuiteObj = next.suite ? (suiteChoices.find((s) => s.name === next.suite) ?? null) : null;
              const nextProfiles = resolveProfileChoices({
                activeSuite: nextSuiteObj,
                catalog: profilesCatalog.data,
                library,
              });
              const nextResolved = resolveDraftOrchState({
                selection: next,
                suites: suiteChoices,
                profiles: nextProfiles,
              });
              const nextIsReadOnly = nextResolved.effectiveProfile?.access === "read-only";
              api.ui.getState().set((s) => {
                const cur = composerOf(s, tabKey);
                let nextPerm = cur.perm;
                if (nextIsReadOnly) {
                  if (cur.perm === null || autoSyncedReadOnlyRef.current) {
                    nextPerm = "read-only";
                    autoSyncedReadOnlyRef.current = true;
                  }
                } else if (autoSyncedReadOnlyRef.current && cur.perm === "read-only") {
                  nextPerm = null;
                  autoSyncedReadOnlyRef.current = false;
                }
                return {
                  comp: {
                    ...s.comp,
                    [tabKey]: {
                      ...cur,
                      suite: next.suite,
                      profile: next.profile,
                      perm: nextPerm,
                      orchTouched: true,
                    },
                  },
                };
              });
            }}
          />
        );
      })();

  const mobileFollowUps =
    isMobileHub && !openingPrompt && showWorktreeDrawer ? (
      <div className="mob-create-tray has-wt">{worktreeDrawerEl}</div>
    ) : null;

  const composerEl = (
    <Composer
      target={tabKey}
      workspaceId={ws.id}
      fixedExecutor={null}
      running={false}
      newDraft
      autoFocus={!hidden && !env.keyboardAware}
      followUps={mobileFollowUps}
      draftBanner={
        openingPrompt ? null : draftContinuity.promptDraft ? (
          <SyncedDraftBanner
            draft={draftContinuity.promptDraft}
            hasLocalContent={draftContinuity.hasLocalContent}
            discarding={draftContinuity.discarding}
            onApply={draftContinuity.apply}
            onAppend={draftContinuity.append}
            onReplace={draftContinuity.replace}
            onDiscard={() => void draftContinuity.discard()}
          />
        ) : stashedDraft && !localDraftText.trim() && localDraftMaterials.length === 0 ? (
          <StashedDraftBanner
            draft={stashedDraft}
            onApply={() => applyStashedDraft(stashedDraft)}
            onDiscard={dismissStashedDraft}
          />
        ) : null
      }
      blocked={
        ws.unavailable
          ? {
              text: t("draft.wsUnavailable", { why: formatUserError(ws.unavailable, t) }),
              err: true,
              action: !remote
                ? localCtrl.canStart
                  ? {
                      label: localCtrl.starting ? t("host.quickStarting") : t("host.quickStart"),
                      run: () => void localCtrl.startNow(),
                    }
                  : { label: t("host.openSettings"), run: () => api.openSettings("host") }
                : {
                    label: t("common.retry"),
                    run: () => void api.host.directory?.recheck(undefined, { reason: "manual" }),
                  },
            }
          : source?.capabilities && !source.capabilities.includes("operate")
            ? { text: t("host.readOnly") }
            : waitingRunId
              ? { text: t("plans.status.starting") }
              : null
      }
      beforeSend={
        wtMode === "new" && ws.git
          ? async (promptText) => {
              setCreatingWt(true);
              const autoSlug = promptText
                .toLowerCase()
                .replaceAll(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 32);
              const branchName =
                wtBranch.trim() || (autoSlug ? `feat/${autoSlug}` : `feat/wt-${Date.now().toString(36).slice(-4)}`);
              const res = await runCommand(api.host, "worktree.create", {
                sourceWorkspaceId: ws.id,
                branch: branchName,
                createBranch: true,
                baseRef: ws.branch ?? null,
                path: null,
                name: branchName,
                projectId: ws.projectId,
                grantToCaller: true,
                carryChanges: wsDirtyCount > 0 ? wtCarry : "none",
                includeUntracked: true,
                runBootstrap: true,
              });
              setCreatingWt(false);
              if (res.error || !res.receipt?.result?.workspaceId) {
                api.overlays.toast(res.error ?? t("host.operation.failed"), { kind: "err" });
                return { cancel: true };
              }
              const newWsId = res.receipt.result.workspaceId;
              setWtMode("current");
              selectTargetWorkspace(newWsId);
              api.ui.getState().set(() => ({ ws: newWsId }));
              return { workspaceId: newWsId };
            }
          : undefined
      }
      prepareSend={(r, commandId) => ({
        type: "agent.create",
        commandId,
        workspaceId: r.overrideWorkspaceId ?? ws.id,
        executor: r.prefs.executor,
        model: r.prefs.model,
        effort: r.prefs.effort,
        ...(r.prefs.fast ? { fast: true } : {}),
        permissionMode: r.prefs.perm,
        parentId: null,
        text: r.text,
        ...(r.startAsGoal ? { startAsGoal: true } : {}),
        mentions: r.mentions,
        ...(r.attachments?.length ? { attachments: r.attachments } : {}),
        ...(r.carriedContext ? { carriedContext: r.carriedContext } : {}),
        ...(suite ? { suite } : {}),
        ...(profile ? { profile } : {}),
        ...(!isAllBuiltinSkillsEnabled(effectiveBuiltinSkills) || prefs.builtinSkills
          ? { builtinSkills: effectiveBuiltinSkills }
          : {}),
        ...(prefs.guidanceScenario ? { guidanceScenario: prefs.guidanceScenario } : {}),
        ...(prefs.browserSessionId ? { browserSessionId: prefs.browserSessionId } : {}),
        ...(prefs.computerSessionId ? { computerSessionId: prefs.computerSessionId } : {}),
        ...(r.prefs.perm !== "read-only" && allowedPeerHostIds.length ? { allowedPeerHostIds } : {}),
        ...(authOverride && authOverride.executor === rawExecutorKey(r.prefs.executor)
          ? { authBindingOverride: authOverride.target }
          : {}),
      })}
      onSent={(receipt) => {
        const run = receipt.result?.runId;
        const id =
          receipt.result?.agentId ?? (run ? api.host.getState().runs.find((r) => r.id === run)?.agentId : null);
        const prompt = firstPromptFromSubmission(api.ui.getState().submissions[tabKey], tabKey);
        if (!prompt) return;
        if (!id) {
          if (run) setAcceptedRun({ id: run, prompt });
          return;
        }
        recordFirstPrompt({ ...prompt, workspaceId: ws.id, agentId: id, turnId: receipt.result?.turnId ?? null });
        return openCreatedConversation(id);
      }}
    />
  );

  const leadsEl =
    !openingPrompt && leads.length ? (
      <fieldset className="starters" aria-label={t("draft.starters")}>
        {leads.map((l) => (
          <button key={l.key} type="button" className="starter" onClick={() => api.openTab(agentKey(l.open))}>
            <AgentMark agent={l.mark} label={label.mark(l.mark)} stateLabel={label.state(l.mark)} />
            <span className="ell">{l.html}</span>
            <Icon name="arrowDiag" cls="sm go" />
          </button>
        ))}
      </fieldset>
    ) : null;

  if (isMobileHub) {
    return (
      <div ref={wrapRef} className={`mob-create-stage${openingPrompt ? " is-sending" : ""}`}>
        <div className="mob-create-scroll" data-shell-swipe="reading">
          {openingPrompt ? (
            <OpeningPrompt
              prompt={openingPrompt}
              workspaceId={ws.id}
              sending={Boolean(pending?.sending || acceptedRun)}
            />
          ) : (
            <div className="mob-create-body">
              <div className="mob-create-hero">
                {mascotEl}
                {headingEl}
              </div>
              {zeroReadyCard}
              <fieldset className="mob-create-quick" aria-label={t("mobile.create.quickActions")}>
                {worktreeEnabled ? (
                  <button
                    type="button"
                    className={`mob-create-qbtn${wtMode === "new" ? " is-active" : ""}`}
                    data-act="quick-worktree"
                    aria-pressed={wtMode === "new"}
                    disabled={!!pending || !!waitingRunId || creatingWt}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setWtMode((m) => (m === "new" ? "current" : "new"));
                    }}
                  >
                    <span className="mob-create-qic" aria-hidden="true">
                      <Icon name="branch" cls="sm" />
                    </span>
                    <span className="mob-create-qlbl ell">{t("mobile.create.worktree")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="mob-create-qbtn"
                    data-act="quick-project"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      api.actions.createProject();
                    }}
                  >
                    <span className="mob-create-qic" aria-hidden="true">
                      <Icon name="tree" cls="sm" />
                    </span>
                    <span className="mob-create-qlbl ell">{t("mobile.create.project")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-terminal"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.newTerminal(ws.id);
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="term" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.terminal")}</span>
                </button>
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-browser"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.newBrowser();
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="globe" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.browser")}</span>
                </button>
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-workspace"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.addWorkspace(ws.projectId);
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="folder" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.workspace")}</span>
                </button>
              </fieldset>
              {orchBarEl ? <div className="mob-create-orch-strip">{orchBarEl}</div> : null}
              {leadsEl}
            </div>
          )}
        </div>
        {composerEl}
      </div>
    );
  }

  return (
    <div className={openingPrompt ? "conv" : "scroll new-agent-scroll"}>
      <div ref={wrapRef} data-shell-swipe="reading" className={openingPrompt ? "conv" : "newwrap"}>
        {openingPrompt ? (
          <OpeningPrompt
            prompt={openingPrompt}
            workspaceId={ws.id}
            sending={Boolean(pending?.sending || acceptedRun)}
          />
        ) : (
          welcome
        )}
        {composerEl}
        {openingPrompt ? null : (
          <div className="new-composer-tray">
            <div className="new-tray-row">
              <div className="new-tray-left">{orchBarEl}</div>
              <DraftTrayActions
                workspace={ws}
                disabled={!!pending || !!waitingRunId || creatingWt}
                worktreeEnabled={worktreeEnabled}
                worktreeState={{ mode: wtMode, branch: wtBranch, carry: wtCarry }}
                dirtyCount={wsDirtyCount}
                onChangeWorktree={(next) => {
                  setWtMode(next.mode);
                  setWtBranch(next.branch);
                  setWtCarry(next.carry);
                }}
              />
            </div>
          </div>
        )}
        {leadsEl}
      </div>
    </div>
  );
}
