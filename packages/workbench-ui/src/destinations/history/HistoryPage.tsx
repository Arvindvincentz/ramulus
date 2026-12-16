// History Destination: unified browse, full-text FTS5 search, zero-side-effect read-only preview,
// and reuse actions across active and archived Ramulus conversations.
import "./history.css";
import "../../styles/pages.css";
import type { HistorySessionSummary } from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { runCommand, useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useFormTier, useShell } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { BottomSheet } from "../../ui/BottomSheet.tsx";
import { PullToRefresh } from "../../ui/PullToRefresh.tsx";
import {
  copyAgentContext,
  forkAgentWithFeedback,
  handOffAgentContext,
  toggleArchive,
} from "../../workbench/actions.tsx";
import { agentKey } from "../../workbench/keys.ts";
import {
  consumeHistoryFocus,
  requestConversationJump,
  subscribeHistoryFocus,
} from "../../workbench/model/conversation-jump.ts";
import { MobileDestToolbar } from "../common.tsx";
import { HistoryFilterBar } from "./HistoryFilterBar.tsx";
import { HistoryList, type HistorySessionActions } from "./HistoryList.tsx";
import { HistoryPreview } from "./HistoryPreview.tsx";
import { HistoryBody, HistorySearchBox } from "./HistorySidebar.tsx";
import {
  type HistoryPreviewJump,
  type HistorySeg,
  sameHistoryNativeSession,
  triggerTextDownload,
  useHistoryUi,
} from "./store.ts";

import { useHistoryPages } from "./use-history-pages.ts";

export function HistoryPage() {
  const api = useShell();
  const host = useHostStore();
  const tier = useFormTier();
  const t = useT();

  const agents = useHostTree((s) => s.agents);

  const seg = useHistoryUi((s) => s.seg);
  const submittedQuery = useHistoryUi((s) => s.submittedQuery);
  const bucket = useHistoryUi((s) => s.bucket);
  const projectId = useHistoryUi((s) => s.projectId);
  const workspaceId = useHistoryUi((s) => s.workspaceId);
  const executor = useHistoryUi((s) => s.executor);
  const hostId = useHistoryUi((s) => s.hostId);
  const lifecycle = useHistoryUi((s) => s.lifecycle);
  const flags = useHistoryUi((s) => s.flags);
  const sort = useHistoryUi((s) => s.sort);
  const includeAux = useHistoryUi((s) => s.includeAux);
  const selectedKey = useHistoryUi((s) => s.selectedKey);
  const selectedSession = useHistoryUi((s) => s.selectedSession);
  const previewExpanded = useHistoryUi((s) => s.previewExpanded);
  const refreshNonce = useHistoryUi((s) => s.refreshNonce);

  const setSeg = useHistoryUi((s) => s.setSeg);
  const setFacetsAndHostStates = useHistoryUi((s) => s.setFacetsAndHostStates);
  const selectPreview = useHistoryUi((s) => s.selectPreview);
  const syncSelectedSession = useHistoryUi((s) => s.syncSelectedSession);
  const bumpRefresh = useHistoryUi((s) => s.bumpRefresh);
  const applyFocusRequest = useHistoryUi((s) => s.applyFocusRequest);

  const [sheetOpen, setSheetOpen] = useState(false);

  const isSearchMode = submittedQuery.trim().length > 0;
  const tzOffsetMin = useMemo(() => new Date().getTimezoneOffset(), []);

  // Lightweight tree fingerprint so History refreshes when agents are created/archived/renamed without reacting to text deltas
  const agentTreeSig = useMemo(() => {
    let archived = 0;
    for (const a of agents) if (a.archived) archived += 1;
    return `${agents.length}:${archived}`;
  }, [agents]);

  // Bridge ⌘K "Search all History" & ⇧⌘F focus requests into the History UI store
  useEffect(() => {
    const consumeNow = () => {
      const req = consumeHistoryFocus();
      if (req) applyFocusRequest(req);
    };
    consumeNow();
    return subscribeHistoryFocus(consumeNow);
  }, [applyFocusRequest]);

  const query = useMemo(
    () => ({
      bucket,
      ...(hostId !== "all" ? { hostId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(executor ? { executor } : {}),
      ...(lifecycle !== "all" ? { lifecycle } : {}),
      ...(flags.length > 0 ? { has: flags } : {}),
      sort: !isSearchMode && sort === "relevance" ? ("updated" as const) : sort,
      limit: 40,
      tzOffsetMin,
      ...(isSearchMode
        ? { q: submittedQuery, ...(includeAux ? { includeReasoning: true, includeToolOutput: true } : {}) }
        : {}),
    }),
    [
      bucket,
      executor,
      flags,
      hostId,
      includeAux,
      isSearchMode,
      lifecycle,
      projectId,
      sort,
      submittedQuery,
      tzOffsetMin,
      workspaceId,
    ],
  );

  const {
    first,
    items,
    hits,
    totalCount,
    nextCursor,
    hint,
    hostStates,
    loading,
    loadingMore,
    loadMore,
    error,
    scope,
    denied,
  } = useHistoryPages(query, refreshNonce, { revision: agentTreeSig });
  const previousScope = useRef(scope);
  useLayoutEffect(() => {
    if (previousScope.current === scope && !denied) return;
    previousScope.current = scope;
    selectPreview(null);
    useHistoryUi.setState({ knownSessions: {}, facets: null, hostStates: [], selectedKeys: [], selectMode: false });
  }, [denied, scope, selectPreview]);
  const totalMatches = useMemo(() => hits.reduce((acc, hit) => acc + Math.max(1, hit.matchCount), 0), [hits]);
  useEffect(() => {
    if (!first) return;
    setFacetsAndHostStates(first.facets, first.hostStates);
    const sessions = "hits" in first ? first.hits.map((hit) => hit.session) : first.items;
    const ui = useHistoryUi.getState();
    ui.cacheSessions(sessions);
    if (!ui.selectedKey) return;
    const selected = sessions.find((item) => item.key === ui.selectedKey);
    if (selected) syncSelectedSession(selected);
    else if ("items" in first && ui.selectedSession?.nativeRef) {
      const matched = sessions.find((item) => sameHistoryNativeSession(ui.selectedSession, item));
      if (matched) selectPreview(matched);
    }
  }, [first, selectPreview, setFacetsAndHostStates, syncSelectedSession]);

  // Resolve full Agent record for Ramulus actions (handles archived agents outside the initial snapshot window via agentById)
  const resolveAgent = useCallback(
    async (agentId: string) => {
      const inStore = host.getState().agents.find((a) => a.id === agentId);
      if (inStore) return inStore;
      if (host.client.agentById) {
        return host.client.agentById(agentId);
      }
      return null;
    },
    [host],
  );

  const sessionActions: HistorySessionActions = useMemo(
    () => ({
      openInWorkbench(session: HistorySessionSummary, jump?: HistoryPreviewJump) {
        if (!session.agentId) return;
        if (jump?.turnIndex != null || jump?.itemId || jump?.query) {
          requestConversationJump({
            agentId: session.agentId,
            ...(jump.turnIndex != null ? { turnIndex: jump.turnIndex } : {}),
            ...(jump.itemId ? { itemId: jump.itemId } : {}),
            ...(jump.query ? { query: jump.query } : {}),
          });
        }
        api.openTab(agentKey(session.agentId), { dest: "workbench" });
      },

      async restoreAndOpen(session: HistorySessionSummary, jump?: HistoryPreviewJump) {
        if (!session.agentId) return;
        const res = await runCommand(host, "agent.archive", { agentId: session.agentId, archived: false });
        if (res.error) {
          api.overlays.toast(res.error, { kind: "err" });
          return;
        }
        api.overlays.toast(t("agent.restored"), { kind: "ok" });
        bumpRefresh();
        if (jump?.turnIndex != null || jump?.itemId || jump?.query) {
          requestConversationJump({
            agentId: session.agentId,
            ...(jump.turnIndex != null ? { turnIndex: jump.turnIndex } : {}),
            ...(jump.itemId ? { itemId: jump.itemId } : {}),
            ...(jump.query ? { query: jump.query } : {}),
          });
        }
        api.openTab(agentKey(session.agentId), { dest: "workbench" });
      },

      async forkSession(session: HistorySessionSummary, fromTurnId?: string | null): Promise<string | null> {
        if (!session.agentId) return null;
        const resolved = await resolveAgent(session.agentId);
        if (resolved) {
          const res = await forkAgentWithFeedback(api, resolved, {
            ...(fromTurnId ? { fromTurnId, isHead: false } : { isHead: true }),
            toastError: true,
          });
          return res.agentId;
        }
        const res = await runCommand(host, "agent.fork", {
          agentId: session.agentId,
          ...(fromTurnId ? { fromTurnId } : {}),
        });
        if (res.error) {
          api.overlays.toast(res.error, { kind: "err" });
          return null;
        }
        const newAgentId = res.receipt?.result?.agentId ?? null;
        if (newAgentId) {
          api.openTab(agentKey(newAgentId), { dest: "workbench" });
        }
        return newAgentId;
      },

      async copyContext(session: HistorySessionSummary, upToTurnId?: string | null) {
        if (!session.agentId) return;
        const agent = await resolveAgent(session.agentId);
        if (!agent) {
          api.overlays.toast(t("agent.copyContextFailed", { message: t("err.notFound") }), { kind: "err" });
          return;
        }
        await copyAgentContext(api, agent, upToTurnId !== undefined ? { upToTurnId } : undefined);
      },

      async handOff(session: HistorySessionSummary, upToTurnId?: string | null) {
        if (!session.agentId) return;
        const agent = await resolveAgent(session.agentId);
        if (!agent) return;
        await handOffAgentContext(api, agent, upToTurnId !== undefined ? { upToTurnId } : undefined);
      },

      async exportSession(session: HistorySessionSummary, format: "markdown" | "json") {
        const historyApi = host.client.history;
        if (!historyApi) return;
        try {
          const exported = await historyApi.exportSession({
            key: session.key,
            hostId: session.hostId,
            format,
            includeTools: true,
            includeReasoning: false,
          });
          triggerTextDownload(exported.content, exported.filename, exported.mime);
          api.overlays.toast(t("history.preview.exported", { name: exported.filename }), { kind: "ok" });
        } catch (err) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
        }
      },

      async archiveSingle(session: HistorySessionSummary) {
        if (!session.agentId) return;
        const agent = await resolveAgent(session.agentId);
        if (!agent) return;
        await toggleArchive(api, agent);
        bumpRefresh();
      },
    }),
    [api, bumpRefresh, host, resolveAgent, t],
  );

  const hasAnyFilter =
    submittedQuery.trim().length > 0 ||
    bucket !== "all" ||
    projectId !== null ||
    workspaceId !== null ||
    executor !== null ||
    hostId !== "all" ||
    lifecycle !== "all" ||
    flags.length > 0;

  // Resolve active preview session from either store cache or loaded list/hits
  const activePreviewSession = useMemo(() => {
    if (!selectedKey || denied) return null;
    if (selectedSession && selectedSession.key === selectedKey) return selectedSession;
    return items.find((i) => i.key === selectedKey) ?? hits.find((h) => h.session.key === selectedKey)?.session ?? null;
  }, [denied, hits, items, selectedKey, selectedSession]);

  const closePreview = useCallback(() => selectPreview(null), [selectPreview]);

  const previewMode: "split" | "sheet" | "mobile" = tier === "mobile" ? "mobile" : tier === "wide" ? "split" : "sheet";

  const showMobileDetail = tier === "mobile" && activePreviewSession !== null;

  const mobileSegPills = useMemo(
    () =>
      (
        [
          ["time", t("history.seg.time")],
          ["project", t("history.seg.project")],
          ["workspace", t("history.seg.workspace")],
          ["agent", t("history.seg.agent")],
        ] as [HistorySeg, string][]
      ).map(([id, label]) => ({
        id,
        label,
        active: seg === id,
        onSelect: () => setSeg(id),
      })),
    [seg, setSeg, t],
  );

  const showMobDetail = Boolean(showMobileDetail && activePreviewSession);

  return (
    <div
      className={`hist-shell${showMobDetail ? " is-mobile-detail" : ""}${!showMobDetail && previewMode === "split" && activePreviewSession ? " has-split" : ""}${!showMobDetail && previewExpanded && previewMode === "split" ? " is-preview-expanded" : ""}`}
    >
      <div className="hist-main" hidden={showMobDetail}>
        {tier === "mobile" ? (
          <>
            <div className="hist-mob-search-bar">
              <HistorySearchBox cls="hist-mob-search" />
            </div>
            <MobileDestToolbar
              ariaLabel={t("history.groupBy")}
              pills={mobileSegPills}
              trailing={
                <button
                  type="button"
                  className="mob-dest-pill"
                  aria-haspopup="dialog"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    setSheetOpen(true);
                  }}
                >
                  <Icon name="sliders" cls="xs" />
                  <span>{t("dest.filter")}</span>
                </button>
              }
            />
            <BottomSheet
              open={sheetOpen}
              onClose={() => setSheetOpen(false)}
              ariaLabel={t("dest.filter")}
              closeLabel={t("common.close")}
              header={
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                  <strong>{t("dest.filter")}</strong>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("common.close")}
                    onClick={() => setSheetOpen(false)}
                  >
                    <Icon name="x" cls="sm" />
                  </button>
                </div>
              }
              onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
            >
              <div className="sb mob-sb-sheet">
                <div className="sbb" data-tree="true">
                  <HistoryBody onSelectMobileFilter={() => setSheetOpen(false)} />
                </div>
              </div>
            </BottomSheet>
          </>
        ) : null}

        <PullToRefresh
          className="hist-scroll"
          onRefresh={async () => {
            await host.recheck?.();
            bumpRefresh();
          }}
          onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
        >
          <div className="hist-container">
            <HistoryFilterBar
              totalCount={totalCount}
              totalMatches={totalMatches}
              isSearchMode={isSearchMode}
              searchHint={hint ? t(hint) : null}
              hostStates={hostStates}
              onRetryHosts={() => {
                void host.recheck?.({ resetBackoff: true });
                bumpRefresh();
              }}
            />

            <HistoryList
              items={items}
              hits={hits}
              isSearchMode={isSearchMode}
              loading={loading}
              error={error}
              hasSearchHint={Boolean(hint)}
              loadingMore={loadingMore}
              nextCursor={nextCursor}
              hasAnyFilter={hasAnyFilter}
              onLoadMore={() => void loadMore()}
              actions={sessionActions}
            />
          </div>
        </PullToRefresh>
      </div>

      {showMobDetail && activePreviewSession ? (
        <HistoryPreview session={activePreviewSession} mode="mobile" actions={sessionActions} onClose={closePreview} />
      ) : null}

      {!showMobDetail && activePreviewSession && previewMode === "split" ? (
        <div className="hist-detail-pane">
          <HistoryPreview session={activePreviewSession} mode="split" actions={sessionActions} onClose={closePreview} />
        </div>
      ) : null}

      {!showMobDetail && activePreviewSession && previewMode === "sheet" ? (
        <HistoryPreview session={activePreviewSession} mode="sheet" actions={sessionActions} onClose={closePreview} />
      ) : null}
    </div>
  );
}
