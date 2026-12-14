import "./pet-dest-styles.ts";
import type {
  AttachmentRef,
  ComputerSession,
  PermissionMode,
  PetConfigurePatch,
  PetMessageRef,
  PetRef,
  PetStreamPhase,
} from "@ramulus/core";
import { resolvePetPalette } from "@ramulus/pet";
import { type CSSProperties, type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { panes } from "../state/layout.ts";
import { useUi } from "../state/ui-store.ts";
import { computerKey } from "../workbench/keys.ts";
import { isBorrowedWorkbenchTabKey, petTalkKey } from "./keys.ts";
import { PetComposer } from "./PetComposer.tsx";
import { PetOfflineBanner } from "./PetCreateWizard.tsx";
import { filterVisibleStreamMessages, PetStream } from "./PetStream.tsx";
import { usePetBackdrop } from "./pet-backdrop.ts";
import { deriveStageContextRef } from "./pet-composer-refs.ts";
import type { PetReplyQuote } from "./pet-reply-quote.ts";
import { findPetMessageMatches } from "./pet-transcript.ts";

const EMPTY_COMPUTER_SESSIONS: readonly ComputerSession[] = [];

function hasDraggedFiles(e: DragEvent): boolean {
  return Boolean(e.dataTransfer && Array.from(e.dataTransfer.types ?? []).includes("Files"));
}

import {
  rawPetId,
  resolvePetFromList,
  usePetActions,
  usePetMatters,
  usePetPermissions,
  usePetStream,
  usePetSummary,
  usePetsDirectory,
  usePetTurns,
  usePetVoice,
  useSelectedPetConfig,
} from "./use-pet.ts";

export interface PetTalkViewProps {
  petRef?: PetRef | null;
}

export function PetTalkView({ petRef }: PetTalkViewProps) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();
  const conn = useConnectionOverview();
  const petActiveMatterSlug = useUi((s) => s.petActiveMatterSlug);
  const computerSessions = useVisibleHostTree((s) => s.computerSessions ?? EMPTY_COMPUTER_SESSIONS);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const agents = useVisibleHostTree((s) => s.agents);
  const [replyQuote, setReplyQuote] = useState<PetReplyQuote | null>(null);
  const [dismissedStageTabKey, setDismissedStageTabKey] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCursor, setSearchCursor] = useState(0);
  const [stageDragging, setStageDragging] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const dropIngestRef = useRef<((files: FileList | readonly File[]) => void) | null>(null);
  const jumpToLatestRef = useRef<(() => void) | null>(null);

  const { allPets, primaryPet } = usePetsDirectory();
  const summaryState = usePetSummary(petRef);
  const { setView, resumePet, openMatter, configure } = usePetActions();

  const pet = useMemo(
    () => summaryState.pet ?? resolvePetFromList(allPets, petRef, primaryPet?.petId) ?? null,
    [allPets, petRef, primaryPet?.petId, summaryState.pet],
  );

  const petId = pet?.petId ?? (petRef ? rawPetId(petRef.petId) : null);
  const selectedConfig = useSelectedPetConfig(petId);
  const { activeMatters, matters } = usePetMatters(petId);

  const prevPetIdRef = useRef(petId);
  useEffect(() => {
    if (prevPetIdRef.current === petId) return;
    prevPetIdRef.current = petId;
    setReplyQuote(null);
    setDismissedStageTabKey(null);
    setSearchOpen(false);
    setSearchQuery("");
    setSearchCursor(0);
    setStageDragging(false);
    dragDepthRef.current = 0;
  }, [petId]);

  const siblingSplitTabKey = useUi((s) => {
    if (!petId) return null;
    const grp = s.groups[`pet@${petId}`];
    if (!grp) return null;
    const allPanes = panes(grp.root);
    if (allPanes.length < 2) return null;
    const talkKey = petTalkKey(petId);
    for (const p of allPanes) {
      const active = p.tabs[p.act] ?? p.tabs[0];
      if (active && active !== talkKey && isBorrowedWorkbenchTabKey(active)) {
        return active;
      }
    }
    return null;
  });

  useEffect(() => {
    if (!siblingSplitTabKey || dismissedStageTabKey !== siblingSplitTabKey) {
      setDismissedStageTabKey(null);
    }
  }, [dismissedStageTabKey, siblingSplitTabKey]);

  const stageContext = useMemo(() => {
    if (!siblingSplitTabKey || dismissedStageTabKey === siblingSplitTabKey) return null;
    // Reference `workspaces` & `agents` so context titles stay fresh if renamed
    void workspaces;
    void agents;
    return deriveStageContextRef(siblingSplitTabKey, hostStore.getState());
  }, [agents, dismissedStageTabKey, hostStore, siblingSplitTabKey, workspaces]);

  const activeMatter = useMemo(() => {
    if (!petActiveMatterSlug) return null;
    return activeMatters.find((m) => m.slug === petActiveMatterSlug || m.matterId === petActiveMatterSlug) ?? null;
  }, [activeMatters, petActiveMatterSlug]);

  const stream = usePetStream(petId, activeMatter?.matterId ?? null, { includeDraft: false });
  const { turns, activeTurn } = usePetTurns(petId, 40);
  const { permissions, answerPermission } = usePetPermissions(petId);
  const voice = usePetVoice(selectedConfig.config, selectedConfig.hostDefaults);
  const backdrop = usePetBackdrop(petId ?? "", pet?.appearance.backdropPreset);
  const petPalette = useMemo(() => (pet ? resolvePetPalette(pet.appearance) : null), [pet]);
  const visibleMessages = useMemo(() => filterVisibleStreamMessages(stream.messages), [stream.messages]);

  const effectivePhase: PetStreamPhase | null = useMemo(() => {
    if (stream.phase) return stream.phase;
    if (!petId || !activeTurn) return null;
    return {
      type: "pet.phase",
      petId,
      turnId: activeTurn.turnId,
      phase: activeTurn.status === "queued" ? "queued" : "thinking",
      startedAt: activeTurn.startedAt ?? activeTurn.queuedAt,
      ...(activeTurn.activeTool ? { toolTitle: activeTurn.activeTool } : {}),
      ...(activeTurn.plan?.length ? { plan: activeTurn.plan } : {}),
      ...(activeTurn.lastEventAt ? { lastEventAt: activeTurn.lastEventAt } : {}),
    };
  }, [activeTurn, petId, stream.phase]);

  const historyPrompts = useMemo(() => {
    const out: string[] = [];
    for (let i = stream.messages.length - 1; i >= 0 && out.length < 30; i--) {
      const m = stream.messages[i];
      if (m && m.role === "user" && m.text.trim()) out.push(m.text);
    }
    return out;
  }, [stream.messages]);

  const isPaused = pet?.status === "paused";
  const isWorkspaceUnavailable = pet?.status === "workspace_unavailable";
  const resolvedPetId = pet?.petId ?? null;
  const activeMatterId = activeMatter?.matterId ?? null;
  const activeTurnId = effectivePhase?.turnId ?? null;
  const isEmptyChat =
    visibleMessages.length === 0 &&
    stream.outbox.length === 0 &&
    permissions.length === 0 &&
    !effectivePhase &&
    stream.status !== "loading";

  // Live Computer Control session banner (prioritize handoff_waiting, then agent_acting)
  const liveComputerSession = useMemo(() => {
    const active = computerSessions.filter((s) => s.state === "handoff_waiting" || s.state === "agent_acting");
    return active.find((s) => s.state === "handoff_waiting") ?? active[0] ?? null;
  }, [computerSessions]);

  // In-conversation search state
  const searchMatches = useMemo(
    () => (searchOpen && searchQuery.trim() ? findPetMessageMatches(stream.messages, searchQuery) : []),
    [searchOpen, searchQuery, stream.messages],
  );
  const clampedSearchIdx =
    searchMatches.length > 0
      ? ((searchCursor % searchMatches.length) + searchMatches.length) % searchMatches.length
      : 0;
  const activeSearchMsgId = searchMatches.length > 0 ? (searchMatches[clampedSearchIdx] ?? null) : null;

  useEffect(() => {
    setSearchCursor(searchQuery.trim() && searchMatches.length > 0 ? searchMatches.length - 1 : 0);
  }, [searchQuery, searchMatches.length]);

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchCursor(0);
  }, []);

  const stepSearch = useCallback(
    (delta: 1 | -1) => {
      if (searchMatches.length === 0) return;
      setSearchCursor((prev) => (prev + delta + searchMatches.length) % searchMatches.length);
    },
    [searchMatches.length],
  );

  // Intercept Cmd+F / Ctrl+F when focus is inside the Pet talk stage (or no dialog is blocking)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        const stage = stageRef.current;
        if (!stage) return;
        const activeEl = document.activeElement;
        const insideStage = activeEl ? stage.contains(activeEl) || activeEl === document.body : true;
        if (!insideStage) return;
        e.preventDefault();
        openSearchBar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openSearchBar]);

  const registerDropIngest = useCallback((fn: ((files: FileList | readonly File[]) => void) | null) => {
    dropIngestRef.current = fn;
  }, []);
  const registerJumpToLatest = useCallback((fn: (() => void) | null) => {
    jumpToLatestRef.current = fn;
  }, []);
  const handleCompactExpand = useCallback(() => {
    jumpToLatestRef.current?.();
  }, []);

  const handleStageDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setStageDragging(true);
  }, []);

  const handleStageDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setStageDragging(true);
  }, []);

  const handleStageDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setStageDragging(false);
  }, []);

  const handleStageDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setStageDragging(false);
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    dropIngestRef.current?.(files);
  }, []);

  const handleTakeOverComputer = useCallback(
    async (sess: ComputerSession) => {
      try {
        await api.host.client.computer?.takeControl(sess.id);
        api.openTab(computerKey(sess.id), { dest: "pet", beside: true });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [api],
  );

  const handleEmergencyStopComputer = useCallback(
    async (sess: ComputerSession) => {
      try {
        await api.host.client.computer?.emergencyStop(sess.id, "pet_talk_banner_stop");
        api.overlays.toast(t("computer.emergencyStopped"), { kind: "err" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [api, t],
  );

  const handleCancelTurn = useCallback(
    (turnId?: string, opts?: { withdrawMessage?: boolean }) => stream.cancelTurn(turnId, opts),
    [stream.cancelTurn],
  );
  const handleStop = useCallback(() => {
    if (!activeTurnId) return Promise.resolve();
    return stream.cancelTurn(activeTurnId);
  }, [activeTurnId, stream.cancelTurn]);
  const handleRetryTurn = useCallback(
    async (turnId: string) => {
      const res = await stream.retryTurn(turnId);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      return res;
    },
    [api.overlays, stream.retryTurn],
  );
  const handleCheckTurn = useCallback(
    async (turnId: string) => {
      const res = await stream.checkTurn(turnId);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      return res;
    },
    [api.overlays, stream.checkTurn],
  );
  const handleWithdrawQueued = useCallback(
    async (turnId: string, restoreText: string) => {
      const res = await stream.cancelTurn(turnId, { withdrawMessage: true });
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return res;
      }
      if (restoreText.trim()) {
        stream.setDraft(restoreText, { matterId: activeMatterId, mode: "queue", immediate: true });
        requestAnimationFrame(() => api.focusComposer());
      }
      api.overlays.toast(t("pet.stream.withdrawnToast"), { kind: "info" });
      return res;
    },
    [activeMatterId, api, stream.cancelTurn, stream.setDraft, t],
  );
  const handleOpenProviders = useCallback(() => {
    api.openSettings("providers");
  }, [api]);
  const handleOpenPetSettings = useCallback(() => {
    setView("settings");
  }, [setView]);
  const handleClearReplyQuote = useCallback(() => setReplyQuote(null), []);
  const handleUsePrompt = useCallback(
    (promptText: string) => {
      stream.setDraft(promptText, {
        matterId: activeMatterId,
        mode: "queue",
        immediate: true,
      });
      requestAnimationFrame(() => api.focusComposer());
    },
    [activeMatterId, api, stream.setDraft],
  );
  const handleConfigureExec = useCallback(
    (mainExec: NonNullable<PetConfigurePatch["mainExec"]>) => {
      if (!resolvedPetId) return Promise.resolve();
      return configure(resolvedPetId, { mainExec });
    },
    [configure, resolvedPetId],
  );
  const handleConfigurePermission = useCallback(
    (permissionMode: PermissionMode | null) => {
      if (!resolvedPetId) return Promise.resolve();
      return configure(resolvedPetId, { permissionMode });
    },
    [configure, resolvedPetId],
  );
  const currentPetPerm: PermissionMode =
    selectedConfig.config?.permissionMode ?? selectedConfig.hostDefaults?.permissionMode ?? "ask";
  const handleUpgradePermissionAndApprove = useCallback(
    async (turnId: string, requestId: string) => {
      if (!resolvedPetId) return;
      await configure(resolvedPetId, { permissionMode: "full" });
      await answerPermission(turnId, requestId, "allow_always");
      api.overlays.toast(t("approval.upgradeDone", { mode: t("perm.full") }), { kind: "ok" });
    },
    [answerPermission, api.overlays, configure, resolvedPetId, t],
  );
  const handleClearMatter = useCallback(() => openMatter(null), [openMatter]);
  const handleSend = useCallback(
    ({
      text,
      matterId,
      mode,
      attachments,
      refs,
    }: {
      text: string;
      matterId: string | null;
      mode: "queue" | "steer";
      attachments: AttachmentRef[];
      refs: PetMessageRef[];
    }) =>
      stream.sendMessage({
        text,
        matterId: matterId ?? undefined,
        mode,
        attachments: attachments.length > 0 ? attachments : undefined,
        refs: refs.length > 0 ? refs : undefined,
      }),
    [stream.sendMessage],
  );

  const hasNotices = !conn.online || isPaused || isWorkspaceUnavailable;
  const notices = useMemo(() => {
    if (!hasNotices || !resolvedPetId) return null;
    return (
      <>
        {!conn.online ? (
          <PetOfflineBanner message={conn.tipText || conn.statusText || t("pet.hostOfflineBanner")} />
        ) : null}
        {isWorkspaceUnavailable ? (
          <div className="pet-notice" data-tone="error" role="alert">
            <Icon name="info" cls="xs" />
            <span className="pet-notice-copy">
              <b>{t("pet.dir.unavailableTitle")}</b>
              <span>{t("pet.dir.unavailableBody")}</span>
            </span>
            <button type="button" className="btn xs primary" onClick={() => setView("settings")}>
              {t("pet.dir.rebind")}
            </button>
          </div>
        ) : null}
        {isPaused ? (
          <div className="pet-notice" data-tone="attention" role="status">
            <Icon name="pause" cls="xs" />
            <span className="pet-notice-copy">
              <b>{t("pet.status.paused")}</b>
            </span>
            <button type="button" className="btn xs" onClick={() => void resumePet(resolvedPetId)}>
              <Icon name="play" cls="xs" />
              {t("pet.enableNow")}
            </button>
          </div>
        ) : null}
      </>
    );
  }, [
    conn.online,
    conn.statusText,
    conn.tipText,
    hasNotices,
    isPaused,
    isWorkspaceUnavailable,
    resolvedPetId,
    resumePet,
    setView,
    t,
  ]);

  if (!pet) {
    return null;
  }

  return (
    <section
      ref={stageRef}
      className={`pet-talk-stage${stageDragging ? " is-stage-drag" : ""}${backdrop.preset !== "none" ? " has-backdrop" : ""}`}
      data-empty={isEmptyChat ? "true" : undefined}
      data-backdrop={backdrop.preset}
      aria-label={pet.name}
      style={
        {
          ...(petPalette ? { "--pet-tint": petPalette.coat, "--pet-tint-2": petPalette.accent } : {}),
          "--pet-bg-opacity": backdrop.style.opacity,
          "--pet-bg-blur": `${backdrop.style.blur}px`,
        } as CSSProperties
      }
      onDragEnter={handleStageDragEnter}
      onDragOver={handleStageDragOver}
      onDragLeave={handleStageDragLeave}
      onDrop={handleStageDrop}
    >
      {backdrop.preset !== "none" ? (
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
      {liveComputerSession ? (
        <section
          className={`pet-computer-live-banner${liveComputerSession.state === "handoff_waiting" ? " is-handoff" : ""}`}
          role="status"
          aria-label={t("pet.computer.liveBanner")}
        >
          <span
            className={`pet-computer-live-dot${liveComputerSession.state === "handoff_waiting" ? " is-handoff" : ""}`}
            aria-hidden="true"
          />
          <div className="pet-computer-live-copy">
            <div className="pet-computer-live-top">
              <b className="ell">{liveComputerSession.target.label}</b>
              <span className={`pill${liveComputerSession.state === "handoff_waiting" ? " att" : " brand"}`}>
                {t(`computer.state.${liveComputerSession.state}`)}
              </span>
            </div>
            {liveComputerSession.handoff?.reason ? (
              <span className="pet-computer-live-reason ell">{liveComputerSession.handoff.reason}</span>
            ) : null}
          </div>
          <div className="pet-computer-live-acts">
            <button
              type="button"
              className="btn xs primary"
              onClick={() => api.openTab(computerKey(liveComputerSession.id), { dest: "pet", beside: true })}
            >
              <Icon name="inspect" cls="xs" />
              <span>{t("pet.computer.watch")}</span>
            </button>
            <button type="button" className="btn xs" onClick={() => void handleTakeOverComputer(liveComputerSession)}>
              <Icon name="hand" cls="xs" />
              <span>{t("computer.mode.takeOver")}</span>
            </button>
            <button
              type="button"
              className="btn xs danger ghost"
              aria-label={t("computer.mode.emergencyStop")}
              data-tip={t("computer.mode.emergencyStop")}
              onClick={() => void handleEmergencyStopComputer(liveComputerSession)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </section>
      ) : null}

      {activeMatter ? (
        <section className="pet-matter-banner" aria-label={activeMatter.title}>
          <span className="pet-matter-banner-dot" data-status={activeMatter.status} aria-hidden="true" />
          <span className="pet-matter-banner-copy">
            <b className="ell">{activeMatter.title}</b>
            <span className="mono pet-matter-banner-slug">@{activeMatter.slug}</span>
          </span>
          <div className="pet-matter-banner-acts">
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => setView("matters", { petId: pet.petId, matterSlug: activeMatter.slug })}
            >
              <Icon name="goal" cls="xs" />
              <span>{t("pet.view.matters")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={() => openMatter(null)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </section>
      ) : null}

      {searchOpen ? (
        <search className="pet-search-bar" aria-label={t("pet.search.label")}>
          <Icon name="search" cls="xs" />
          <input
            ref={searchInputRef}
            type="search"
            className="pet-search-input"
            value={searchQuery}
            placeholder={t("pet.search.placeholder")}
            aria-label={t("pet.search.label")}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearchBar();
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepSearch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {searchQuery.trim() ? (
            <span className={`pet-search-count num${searchMatches.length === 0 ? " is-empty" : ""}`}>
              {searchMatches.length > 0
                ? `${clampedSearchIdx + 1} / ${searchMatches.length}`
                : t("pet.search.noMatches")}
            </span>
          ) : null}
          <div className="pet-search-nav">
            <button
              type="button"
              className="ibtn sm"
              disabled={searchMatches.length === 0}
              aria-label={t("pet.search.prev")}
              data-tip={t("pet.search.prev")}
              onClick={() => stepSearch(-1)}
            >
              <Icon name="arrowUp" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              disabled={searchMatches.length === 0}
              aria-label={t("pet.search.next")}
              data-tip={t("pet.search.next")}
              onClick={() => stepSearch(1)}
            >
              <Icon name="arrowDown" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={closeSearchBar}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </search>
      ) : null}

      <div className="pet-stream-host">
        <PetStream
          hostId={pet.hostId}
          pet={pet}
          greeting={selectedConfig.config?.persona.greeting ?? null}
          tone={selectedConfig.config?.persona.tone ?? null}
          messages={stream.messages}
          turns={turns}
          permissions={permissions}
          status={stream.status}
          error={stream.error}
          hasOlder={stream.hasOlder}
          hasNewer={stream.hasNewer}
          loadingOlder={stream.loadingOlder}
          loadingNewer={stream.loadingNewer}
          loadOlder={stream.loadOlder}
          loadNewer={stream.loadNewer}
          reload={stream.reload}
          scrollAnchorSeq={stream.scrollAnchorSeq}
          setScrollAnchorSeq={stream.setScrollAnchorSeq}
          phase={effectivePhase}
          phaseLive={conn.online && !isPaused && !isWorkspaceUnavailable}
          outbox={stream.outbox}
          disconnectNoticeVisible={stream.disconnectNoticeVisible}
          voice={voice}
          onAnswerChoice={stream.answerChoice}
          onAnswerPermission={answerPermission}
          onUpgradePermissionAndApprove={currentPetPerm !== "full" ? handleUpgradePermissionAndApprove : undefined}
          onCancelTurn={activeTurnId ? handleCancelTurn : undefined}
          onRetryTurn={handleRetryTurn}
          onCheckTurn={handleCheckTurn}
          onWithdrawQueued={handleWithdrawQueued}
          onMarkRead={stream.markRead}
          onQuoteReply={setReplyQuote}
          onOpenProviders={handleOpenProviders}
          onOpenSettings={handleOpenPetSettings}
          onReconcileOutbox={stream.reconcileOutbox}
          onRetryOutbox={stream.retryOutbox}
          onDismissOutbox={stream.dismissOutbox}
          onUsePrompt={handleUsePrompt}
          searchMatchIds={searchMatches}
          activeSearchMsgId={activeSearchMsgId}
          stageHandlesBackdrop
          onRegisterJumpToLatest={registerJumpToLatest}
        />
      </div>

      <PetComposer
        pet={pet}
        pets={allPets}
        matters={matters}
        activeMatter={activeMatter}
        config={selectedConfig.config}
        hostDefaults={selectedConfig.hostDefaults}
        running={Boolean(activeTurnId)}
        pendingApprovals={permissions.length}
        isEmpty={isEmptyChat}
        onStop={activeTurnId ? handleStop : undefined}
        onConfigureExec={handleConfigureExec}
        onConfigurePermission={handleConfigurePermission}
        historyPrompts={historyPrompts}
        setDraft={stream.setDraft}
        clearDraft={stream.clearDraft}
        voice={voice}
        disabled={isPaused}
        notices={notices}
        replyQuote={replyQuote}
        onClearReplyQuote={handleClearReplyQuote}
        onClearMatter={handleClearMatter}
        stageContext={stageContext}
        onDismissStageContext={siblingSplitTabKey ? () => setDismissedStageTabKey(siblingSplitTabKey) : undefined}
        onRegisterDropIngest={registerDropIngest}
        onCompactExpand={handleCompactExpand}
        onSend={handleSend}
      />

      {stageDragging ? (
        <div className="pet-stage-drop-overlay" aria-hidden="true">
          <div className="pet-stage-drop-card">
            <span className="pet-stage-drop-ic">
              <Icon name="file" cls="md" />
            </span>
            <b>{t("pet.drop.title", { name: pet.name })}</b>
            <span>{t("pet.drop.subtitle")}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
