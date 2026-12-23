// Right Inspector "Sessions" panel: structured live management for Workspace Terminals,
// Browsers, Computer sessions, unbound Host sessions, and tiered local dev servers
// (This workspace vs. collapsible Other local), supporting "By Agent" and "By Type" views.
import "./sessions-panel.css";
import type { Agent, BrowserDiscoveredServer, Workspace } from "@ramulus/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, Icon, SafeFavicon } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";
import { activeKey } from "../state/layout.ts";
import { useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import {
  browserSessionMenuItems,
  computerSessionMenuItems,
  killTerminalTab,
  terminalMenuItems,
  writeClipboardText,
} from "./actions.tsx";
import { monogramOf } from "./browser/model.ts";
import { InspectorLoading } from "./InspectorLoading.tsx";
import { agentKey, deviceKey, keyArg, keyType, termKey } from "./keys.ts";
import { DeviceView } from "./lazy-surfaces.ts";
import { useAgentLabel } from "./labels.ts";
import { buildAgentOwnershipIndex } from "./model/agent-ownership.ts";
import {
  collectUnboundRuntimeSessions,
  collectWorkspaceRuntimeSessions,
  formatRuntimeOwnerTag,
  type RuntimeSessionView,
  sortRuntimeSessions,
} from "./model/runtime-sessions.ts";
import { openWebLink } from "./model/web-links.ts";

function serverOriginKey(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const host =
      parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1"
        ? "127.0.0.1"
        : parsed.hostname;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return `${parsed.protocol}//${host}:${port}`;
  } catch {
    return null;
  }
}

function serverSubpath(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : null;
  } catch {
    return null;
  }
}

const DevServerRow = memo(function DevServerRow({
  server,
  openBrowser,
  onOpen,
  workspaceId,
  onCopyUrl,
}: {
  server: BrowserDiscoveredServer;
  workspaceId: string;
  openBrowser: RuntimeSessionView | null;
  onOpen: (server: BrowserDiscoveredServer, existing: RuntimeSessionView | null) => void;
  onCopyUrl: (url: string) => void;
}) {
  const t = useT();
  const [favFailed, setFavFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const title = server.title || server.framework || server.process || `:${server.port}`;
  const titleLower = title.toLowerCase();
  const isApi = server.kind === "api";
  const letter = !isApi ? monogramOf(title, server.url) : "";
  const subpath = serverSubpath(server.url);
  const frameworkMeta =
    server.framework && !titleLower.includes(server.framework.toLowerCase()) ? server.framework : null;
  const projectMeta =
    server.projectName && !titleLower.includes(server.projectName.toLowerCase()) ? server.projectName : null;
  const fallbackMeta = !frameworkMeta && !projectMeta && !subpath && !isApi ? server.process : null;
  const secondaryMeta = [frameworkMeta, projectMeta, subpath, fallbackMeta]
    .filter((part): part is string => Boolean(part))
    .join(" · ");

  const external = useUi((s) => s.prefs.webLinks === "external");
  const actionLabel = external
    ? t("links.openExternal")
    : openBrowser
      ? t("sessions.focusBrowserUrl")
      : t("sessions.openBrowserUrl");

  const handleCopy = () => {
    onCopyUrl(server.url);
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className={`sess-dev-item${openBrowser ? " is-open" : ""}`}>
      <button
        type="button"
        className="sess-dev-main"
        title={`${title} — ${server.url}`}
        aria-label={`${title} (${server.url}) · ${actionLabel}`}
        data-dev-url={server.url}
        data-link-ws={workspaceId}
        data-existing-tab={openBrowser?.tabKey}
        onClick={() => onOpen(server, openBrowser)}
      >
        <span className="sess-dev-ic" data-kind={isApi ? "api" : "web"} aria-hidden="true">
          {server.favicon && !favFailed ? (
            <img src={server.favicon} alt="" className="sess-dev-fav" onError={() => setFavFailed(true)} />
          ) : isApi ? (
            <Icon name="code" cls="sm" />
          ) : letter && letter !== "•" ? (
            <span className="sess-dev-mono">{letter}</span>
          ) : (
            <Icon name="globe" cls="sm" />
          )}
          <span className="sess-dev-dot" />
        </span>

        <span className="sess-dev-copy">
          <span className="sess-dev-title-row">
            <span className="sess-dev-title">{title}</span>
            {isApi ? <span className="sess-dev-badge is-api">{t("sessions.apiBadge")}</span> : null}
            {openBrowser ? <span className="sess-dev-open-pill">{t("sessions.serverOpen")}</span> : null}
          </span>
          <span className="sess-dev-meta">
            <span className="sess-dev-port num">:{server.port}</span>
            {secondaryMeta ? <span className="sess-dev-sub">{secondaryMeta}</span> : null}
          </span>
        </span>

        <span className="sess-dev-go" aria-hidden="true">
          <Icon name="arrowDiag" cls="xs" />
        </span>
      </button>

      <button
        type="button"
        className={`ibtn sm sess-dev-copy-btn${copied ? " is-copied" : ""}`}
        data-tip={copied ? t("sessions.urlCopied") : t("sessions.copyUrl")}
        aria-label={copied ? t("sessions.urlCopied") : t("sessions.copyUrl")}
        onClick={handleCopy}
      >
        <Icon name={copied ? "check" : "copy"} cls="xs" />
      </button>
    </div>
  );
});

export const SessionsPanel = memo(function SessionsPanel({ ws, visible = true }: { ws: Workspace; visible?: boolean }) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const label = useAgentLabel();
  const agents = useStableAgents();
  const workspaces = useHostTree((s) => s.workspaces);
  const assignments = useHostTree((s) => s.assignments);
  const terminals = useHostTree((s) => s.terminals);
  const browserSessions = useHostTree((s) => s.browserSessions);
  const computerSessions = useHostTree((s) => s.computerSessions);
  const groupBy = useUi((s) => s.prefs.sessionsGroupBy);
  const current = useUi((s) => (s.dest === "workbench" ? activeKey(api.group(s)) : null));
  const activeTermHostId = useUi((s) => {
    if (!current || keyType(current) !== "term") return null;
    const arg = keyArg(current);
    return s.terms[arg]?.terminalId ?? arg;
  });
  const [otherDisclosure, setOtherDisclosure] = useState<{ wsId: string; open: boolean } | null>(null);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const seenSessionsRef = useRef<Set<string> | null>(null);
  const freshTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [freshSessionKeys, setFreshSessionKeys] = useState<ReadonlySet<string>>(() => new Set());

  const ownership = useMemo(
    () =>
      buildAgentOwnershipIndex({
        agents,
        workspaces,
        assignments,
        terminals,
        browserSessions,
        computerSessions,
        t,
      }),
    [agents, assignments, browserSessions, computerSessions, t, terminals, workspaces],
  );

  const wsSessions = useMemo(
    () => collectWorkspaceRuntimeSessions({ terminals, browserSessions, computerSessions }, ws.id, t),
    [browserSessions, computerSessions, t, terminals, ws.id],
  );
  const unboundSessions = useMemo(
    () => collectUnboundRuntimeSessions({ browserSessions, computerSessions }, t),
    [browserSessions, computerSessions, t],
  );

  useEffect(() => {
    const keys = new Set<string>();
    for (const s of wsSessions) keys.add(s.tabKey);
    for (const s of unboundSessions) keys.add(s.tabKey);
    if (!seenSessionsRef.current) {
      seenSessionsRef.current = keys;
      return;
    }
    const added: string[] = [];
    for (const k of keys) {
      if (!seenSessionsRef.current.has(k)) {
        seenSessionsRef.current.add(k);
        added.push(k);
      }
    }
    for (const oldKey of [...seenSessionsRef.current]) {
      if (!keys.has(oldKey)) seenSessionsRef.current.delete(oldKey);
    }
    if (!added.length) return;
    setFreshSessionKeys((prev) => {
      const next = new Set(prev);
      for (const k of added) next.add(k);
      return next;
    });
    for (const k of added) {
      const prevTimer = freshTimersRef.current.get(k);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        freshTimersRef.current.delete(k);
        setFreshSessionKeys((prev) => {
          if (!prev.has(k)) return prev;
          const next = new Set(prev);
          next.delete(k);
          return next;
        });
      }, 1_100);
      freshTimersRef.current.set(k, timer);
    }
  }, [unboundSessions, wsSessions]);

  useEffect(
    () => () => {
      for (const timer of freshTimersRef.current.values()) clearTimeout(timer);
      freshTimersRef.current.clear();
    },
    [],
  );

  const wsTerminals = useMemo(() => wsSessions.filter((s) => s.kind === "terminal"), [wsSessions]);
  const wsBrowsers = useMemo(() => wsSessions.filter((s) => s.kind === "browser"), [wsSessions]);
  const wsComputers = useMemo(() => wsSessions.filter((s) => s.kind === "computer"), [wsSessions]);

  const profileId = useUi((s) => s.browserData.activeProfileId);
  const openBrowserByOrigin = useMemo(() => {
    const map = new Map<string, RuntimeSessionView>();
    const owner = host.scopeForResource?.(ws.id)?.hostId;
    for (const s of [...wsBrowsers, ...unboundSessions]) {
      if (s.kind !== "browser" || !s.browser?.url || s.browser.profileId !== profileId) continue;
      if (!s.browser.workspaceId && host.scopeForResource?.(s.id)?.hostId !== owner) continue;
      const origin = serverOriginKey(s.browser.url);
      if (origin && !map.has(origin)) map.set(origin, s);
    }
    return map;
  }, [host, profileId, unboundSessions, wsBrowsers, ws.id]);

  // Group workspace + unbound sessions by owning Agent for the "By Agent" view.
  const agentGrouped = useMemo(() => {
    const byAgent = new Map<string, { agent: Agent; sessions: RuntimeSessionView[] }>();
    const standaloneWs: RuntimeSessionView[] = [];
    const standaloneHost: RuntimeSessionView[] = [];
    const seen = new Set<string>();

    const place = (item: RuntimeSessionView, isUnbound: boolean) => {
      if (seen.has(item.tabKey)) return;
      seen.add(item.tabKey);
      const owner = ownership.resolveAgent(item.agentId);
      if (owner) {
        let bucket = byAgent.get(owner.id);
        if (!bucket) {
          bucket = { agent: owner, sessions: [] };
          byAgent.set(owner.id, bucket);
        }
        bucket.sessions.push(item);
        return;
      }
      if (isUnbound) standaloneHost.push(item);
      else standaloneWs.push(item);
    };

    for (const s of wsSessions) place(s, false);
    for (const s of unboundSessions) place(s, true);

    const groups = [...byAgent.values()];
    for (const g of groups) sortRuntimeSessions(g.sessions);
    groups.sort((a, b) => {
      const aAtt = a.sessions.some((s) => s.needsAttention) ? 1 : 0;
      const bAtt = b.sessions.some((s) => s.needsAttention) ? 1 : 0;
      if (aAtt !== bAtt) return bAtt - aAtt;
      const aSameWs = a.agent.workspaceId === ws.id ? 1 : 0;
      const bSameWs = b.agent.workspaceId === ws.id ? 1 : 0;
      if (aSameWs !== bSameWs) return bSameWs - aSameWs;
      const aActive = a.sessions.some((s) => s.active) ? 1 : 0;
      const bActive = b.sessions.some((s) => s.active) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.agent.updatedAt - a.agent.updatedAt;
    });
    return { groups, standaloneWs, standaloneHost };
  }, [ownership, unboundSessions, ws.id, wsSessions]);

  const adapter = api.platform.browser;
  const isLocalWs = api.host.isLocalWorkspace?.(ws.id) !== false;
  const canDiscover = Boolean(api.host.client.discoverDevServers || (adapter?.discoverServers && isLocalWs));
  const serverTags = useMemo(() => ["browser:servers"], []);
  const serversRes = useHostResource<BrowserDiscoveredServer[]>(
    host,
    canDiscover ? `sessions:servers:${ws.id}` : null,
    () => {
      if (api.host.client.discoverDevServers) return api.host.client.discoverDevServers(ws.id);
      if (adapter?.discoverServers && isLocalWs) return adapter.discoverServers(ws.path);
      return Promise.resolve([]);
    },
    { staleTimeMs: 25_000, tags: serverTags, enabled: visible && canDiscover && !ws.unavailable },
  );
  const devServers = serversRes.data ?? [];
  const wsServers = useMemo(() => devServers.filter((srv) => srv.workspaceMatch), [devServers]);
  const otherServers = useMemo(() => devServers.filter((srv) => !srv.workspaceMatch), [devServers]);
  const otherOpen = otherDisclosure && otherDisclosure.wsId === ws.id ? otherDisclosure.open : wsServers.length === 0;

  const isActive = useCallback(
    (item: RuntimeSessionView) => {
      if (!current) return false;
      if (item.kind === "terminal") return activeTermHostId === item.id;
      return current === item.tabKey;
    },
    [activeTermHostId, current],
  );

  const openSession = useCallback(
    (item: RuntimeSessionView, beside = false) => {
      if (item.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === item.id)?.[0];
        api.openTab(termKey(existingLocal ?? item.id), {
          dest: "workbench",
          ...(beside ? { beside: { force: true } } : {}),
        });
        return;
      }
      api.openTab(item.tabKey, {
        dest: "workbench",
        ...(beside ? { beside: { force: true } } : {}),
      });
    },
    [api],
  );

  const openDevServer = useCallback(
    (srv: BrowserDiscoveredServer, existing: RuntimeSessionView | null) => {
      openWebLink(api, srv.url, {
        server: true,
        existingKey: existing?.tabKey,
        workspaceId: ws.id,
        name: srv.title || srv.framework || srv.process || `port-${srv.port}`,
      });
    },
    [api, ws.id],
  );

  const copyServerUrl = useCallback(
    (url: string) => {
      void writeClipboardText(url).then((ok) => {
        api.overlays.toast(ok ? t("sessions.urlCopied") : t("err.clipboardUnavailable"), {
          kind: ok ? "ok" : "err",
        });
      });
    },
    [api.overlays, t],
  );

  const openOwnerAgent = useCallback(
    (agent: Agent) => {
      api.openTab(agentKey(agent.id), { dest: "workbench", beside: true });
    },
    [api],
  );

  const endSession = useCallback(
    (item: RuntimeSessionView) => {
      if (item.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === item.id)?.[0];
        killTerminalTab(api, existingLocal ?? item.id);
        return;
      }
      if (item.kind === "browser") {
        void api.host.client.browser
          ?.closeSession(item.id)
          .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
        return;
      }
      void api.host.client.computer
        ?.closeSession(item.id)
        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
    },
    [api, t],
  );

  const openMenu = useCallback(
    (anchor: HTMLElement, item: RuntimeSessionView) => {
      if (item.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === item.id)?.[0];
        api.overlays.menu(anchor, terminalMenuItems(api, existingLocal ?? item.id, { surface: "sidebar" }), {
          align: "end",
        });
        return;
      }
      if (item.kind === "browser" && item.browser) {
        api.overlays.menu(anchor, browserSessionMenuItems(api, item.browser, { surface: "sidebar" }), {
          align: "end",
        });
        return;
      }
      if (item.kind === "computer" && item.computer) {
        api.overlays.menu(anchor, computerSessionMenuItems(api, item.computer, { surface: "sidebar" }), {
          align: "end",
        });
      }
    },
    [api],
  );

  const renderSessionRow = (item: RuntimeSessionView, hideAgentOwnerChip = false) => {
    const active = isActive(item);
    const ownerAgent = ownership.resolveAgent(item.agentId);
    const fallbackOwnerTag = !ownerAgent ? formatRuntimeOwnerTag(item.ownerKind, t) : null;
    const browserErrors =
      item.kind === "browser" && item.browser ? item.browser.consoleErrorCount + item.browser.networkErrorCount : 0;
    const showBrowserResume =
      item.kind === "browser" &&
      item.browser?.handoff &&
      (item.browser.handoff.status === "waiting" || item.browser.handoff.status === "human_taking_over");
    const showComputerResume =
      item.kind === "computer" &&
      item.computer &&
      (item.computer.state === "stopped" || item.computer.state === "handoff_waiting");

    const isFresh = freshSessionKeys.has(item.tabKey);
    return (
      <div
        key={item.tabKey}
        className={`sess-item${active ? " is-active" : ""}${item.needsAttention ? " is-attention" : ""}${isFresh ? " is-fresh" : ""}`}
      >
        <div className="sess-item-row">
          <button type="button" className="sess-item-main" onClick={() => openSession(item)}>
            <span className="sess-item-ic" data-tone={item.tone} aria-hidden="true">
              {item.kind === "browser" && item.browser?.favicon ? (
                <SafeFavicon src={item.browser.favicon} fallback={item.icon} className="sess-item-fav" />
              ) : (
                <Icon name={item.icon} cls="sm" />
              )}
              <span className="sess-item-dot" />
            </span>
            <span className="sess-item-copy">
              <span className="sess-item-title-row">
                <span className="sess-item-title">{item.title}</span>
                {fallbackOwnerTag ? <span className="sess-owner-pill">{fallbackOwnerTag}</span> : null}
              </span>
              <span className="sess-item-sub">
                <span className="sess-item-sub-text">{item.subtitle}</span>
                {browserErrors > 0 ? <span className="sess-err-badge">{browserErrors}</span> : null}
              </span>
            </span>
          </button>

          <div className="sess-item-acts">
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("sessions.endSession")}
              aria-label={t("sessions.endSession")}
              onClick={() => endSession(item)}
            >
              <Icon name="x" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.more")}
              aria-haspopup="menu"
              onClick={(e) => openMenu(e.currentTarget, item)}
            >
              <Icon name="more" cls="xs" />
            </button>
          </div>
        </div>

        {!hideAgentOwnerChip && ownerAgent ? (
          <div className="sess-owner-row">
            <button
              type="button"
              className="sess-owner-chip"
              data-tip={t("sessions.openOwnerAgent", { title: ownerAgent.title })}
              aria-label={t("sessions.openOwnerAgent", { title: ownerAgent.title })}
              onClick={() => openOwnerAgent(ownerAgent)}
            >
              <span className="sess-owner-chip-mark" aria-hidden="true">
                <AgentMark agent={ownerAgent} label={label.mark(ownerAgent)} stateLabel={label.state(ownerAgent)} />
              </span>
              <span className="sess-owner-chip-lbl">{ownerAgent.title}</span>
              <Icon name="arrowDiag" cls="xs sess-owner-chip-go" />
            </button>
          </div>
        ) : null}

        {showBrowserResume || (showComputerResume && item.computer) ? (
          <div className="sess-item-foot">
            <span className="sess-item-foot-label">{item.stateLabel}</span>
            {showBrowserResume ? (
              <button
                type="button"
                className="btn xs primary sess-item-cta"
                onClick={() =>
                  void api.host.client.browser
                    ?.resumeHandoff(item.id)
                    .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }))
                }
              >
                <Icon name="play" cls="xs" />
                {t("sessions.handoffResume")}
              </button>
            ) : item.computer ? (
              <button
                type="button"
                className="btn xs primary sess-item-cta"
                onClick={() => {
                  const p =
                    item.computer?.state === "stopped"
                      ? api.host.client.computer?.resumeSession?.(item.id)
                      : api.host.client.computer?.resumeHandoff(item.id);
                  void p?.catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
                }}
              >
                <Icon name="play" cls="xs" />
                {item.computer.state === "stopped" ? t("sessions.resumeSession") : t("sessions.handoffResume")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const renderDevServerRow = (srv: BrowserDiscoveredServer) => {
    const origin = serverOriginKey(srv.url);
    const openBrowser = origin ? (openBrowserByOrigin.get(origin) ?? null) : null;
    return (
      <DevServerRow
        key={srv.url}
        workspaceId={ws.id}
        server={srv}
        openBrowser={openBrowser}
        onOpen={openDevServer}
        onCopyUrl={copyServerUrl}
      />
    );
  };

  const liveSessionCount = wsSessions.length + unboundSessions.length;
  const hasAnySessions = liveSessionCount > 0;
  const hasAgentOwnedSessions = agentGrouped.groups.length > 0;
  const effectiveGroupBy = hasAgentOwnedSessions ? groupBy : "kind";
  const serversPending = Boolean(canDiscover && serversRes.loading && devServers.length === 0);
  const showServersLoading = useDelayedPending(serversPending, 150);
  const serversSpinning = Boolean(serversRes.refreshing || (serversPending && showServersLoading));

  if (deviceOpen) {
    return (
      <div className="sess-panel is-device">
        <DeviceView
          mode="rail"
          hidden={!visible}
          onClose={() => setDeviceOpen(false)}
          onPopOut={(serial) => {
            setDeviceOpen(false);
            api.openTab(deviceKey(serial || "auto"), { dest: "workbench", beside: true });
          }}
        />
      </div>
    );
  }

  return (
    <div className="sess-panel">
      <div className="sess-launch-bar">
        <button
          type="button"
          className="btn sm sess-launch-btn"
          disabled={Boolean(ws.unavailable)}
          onClick={() => api.actions.newTerminal(ws.id)}
        >
          <Icon name="term" cls="xs" />
          <span>{t("tab.terminal")}</span>
        </button>
        <button type="button" className="btn sm sess-launch-btn" onClick={() => api.actions.newBrowser(ws.id)}>
          <Icon name="globe" cls="xs" />
          <span>{t("tab.browser")}</span>
        </button>
        <button type="button" className="btn sm sess-launch-btn" onClick={() => setDeviceOpen(true)}>
          <Icon name="phone" cls="xs" />
          <span>{t("tab.device")}</span>
        </button>
        <button
          type="button"
          className="btn sm sess-launch-btn"
          onClick={() =>
            void import("../computer/ComputerWizard.tsx").then((m) => m.openComputerWizard(api, { workspaceId: ws.id }))
          }
        >
          <Icon name="monitor" cls="xs" />
          <span>{t("tab.computer")}</span>
        </button>
      </div>

      {!hasAnySessions && devServers.length === 0 && !serversPending ? (
        <EmptyState surface="rail" scene="files" title={t("sessions.emptyTitle")} body={t("sessions.emptyBody")} />
      ) : null}

      {hasAnySessions ? (
        <div className="sess-zone">
          <div className="sess-zone-head">
            <span className="sess-zone-title">
              <span>{t("sessions.live")}</span>
              <span className="sess-count-pill">{liveSessionCount}</span>
            </span>
            {hasAgentOwnedSessions ? (
              <fieldset className="sess-mode-bar" aria-label={t("sessions.groupBy")}>
                <span className="seg sess-mode-seg">
                  <button
                    type="button"
                    aria-pressed={effectiveGroupBy === "agent"}
                    onClick={() => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, sessionsGroupBy: "agent" } }))}
                  >
                    {t("sessions.groupByAgent")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={effectiveGroupBy === "kind"}
                    onClick={() => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, sessionsGroupBy: "kind" } }))}
                  >
                    {t("sessions.groupByKind")}
                  </button>
                </span>
              </fieldset>
            ) : null}
          </div>

          <div className="sess-zone-body">
            {effectiveGroupBy === "agent" ? (
              <>
                {agentGrouped.groups.map(({ agent, sessions }) => {
                  const agentWs = workspaces.find((w) => w.id === agent.workspaceId);
                  const crossWsBranch = agent.workspaceId !== ws.id && agentWs ? agentWs.branch || agentWs.name : null;
                  return (
                    <section key={agent.id} className="sess-group-card is-agent-group">
                      <div className="sess-group-head sess-agent-head">
                        <button
                          type="button"
                          className="sess-agent-head-btn"
                          title={agent.title}
                          onClick={() => openOwnerAgent(agent)}
                        >
                          <span className="sess-agent-head-mark" aria-hidden="true">
                            <AgentMark agent={agent} label={label.mark(agent)} stateLabel={label.state(agent)} />
                          </span>
                          <strong className="ell">{agent.title}</strong>
                          {crossWsBranch ? <span className="sess-branch-pill mono">{crossWsBranch}</span> : null}
                          {agent.archived ? <span className="sess-owner-pill">{t("agent.archived")}</span> : null}
                        </button>
                        <span className="sess-count-pill">{sessions.length}</span>
                      </div>
                      <div className="sess-list">{sessions.map((item) => renderSessionRow(item, true))}</div>
                    </section>
                  );
                })}

                {agentGrouped.standaloneWs.length > 0 ? (
                  <section className="sess-group-card">
                    <div className="sess-group-head">
                      <Icon name="panels" cls="xs" />
                      <strong>{t("sessions.standalone")}</strong>
                      <span className="sess-count-pill">{agentGrouped.standaloneWs.length}</span>
                    </div>
                    <div className="sess-list">
                      {agentGrouped.standaloneWs.map((item) => renderSessionRow(item, true))}
                    </div>
                  </section>
                ) : null}

                {agentGrouped.standaloneHost.length > 0 ? (
                  <section className="sess-group-card">
                    <div className="sess-group-head">
                      <Icon name="server" cls="xs" />
                      <strong>{t("sessions.hostGroup")}</strong>
                      <span className="sess-count-pill">{agentGrouped.standaloneHost.length}</span>
                    </div>
                    <div className="sess-list">
                      {agentGrouped.standaloneHost.map((item) => renderSessionRow(item, true))}
                    </div>
                  </section>
                ) : null}
              </>
            ) : (
              <>
                {wsTerminals.length > 0 ? (
                  <section className="sess-group-card">
                    <div className="sess-group-head">
                      <Icon name="term" cls="xs" />
                      <strong>{t("sessions.terminals")}</strong>
                      <span className="sess-count-pill">{wsTerminals.length}</span>
                    </div>
                    <div className="sess-list">{wsTerminals.map((item) => renderSessionRow(item))}</div>
                  </section>
                ) : null}

                {wsBrowsers.length > 0 ? (
                  <section className="sess-group-card">
                    <div className="sess-group-head">
                      <Icon name="globe" cls="xs" />
                      <strong>{t("sessions.browsers")}</strong>
                      <span className="sess-count-pill">{wsBrowsers.length}</span>
                    </div>
                    <div className="sess-list">{wsBrowsers.map((item) => renderSessionRow(item))}</div>
                  </section>
                ) : null}

                {wsComputers.length > 0 ? (
                  <section className="sess-group-card">
                    <div className="sess-group-head">
                      <Icon name="monitor" cls="xs" />
                      <strong>{t("sessions.computers")}</strong>
                      <span className="sess-count-pill">{wsComputers.length}</span>
                    </div>
                    <div className="sess-list">{wsComputers.map((item) => renderSessionRow(item))}</div>
                  </section>
                ) : null}

                {unboundSessions.length > 0 ? (
                  <section className="sess-group-card">
                    <div className="sess-group-head">
                      <Icon name="server" cls="xs" />
                      <strong>{t("sessions.hostGroup")}</strong>
                      <span className="sess-count-pill">{unboundSessions.length}</span>
                    </div>
                    <div className="sess-list">{unboundSessions.map((item) => renderSessionRow(item))}</div>
                  </section>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}

      {canDiscover ? (
        <div className="sess-zone is-servers">
          <div className="sess-zone-head">
            <span className="sess-zone-title">
              <Icon name="bolt" cls="xs sess-zone-ic" />
              <span>{t("sessions.devServers")}</span>
              {devServers.length > 0 ? <span className="sess-count-pill">{devServers.length}</span> : null}
            </span>
            <button
              type="button"
              className={`ibtn sm sess-refresh-btn${serversSpinning ? " is-spinning" : ""}`}
              data-tip={t("sessions.refreshServers")}
              aria-label={t("sessions.refreshServers")}
              disabled={serversRes.loading || serversRes.refreshing}
              onClick={() => void serversRes.refresh(true)}
            >
              <Icon name="reload" cls="xs" />
            </button>
          </div>

          <div className="sess-zone-body">
            {devServers.length === 0 ? (
              serversPending ? (
                showServersLoading ? (
                  <section className="sess-group-card">
                    <InspectorLoading label={t("file.loading")} />
                  </section>
                ) : null
              ) : (
                <section className="sess-group-card is-empty">
                  <div className="sess-dev-empty-row">
                    <span className="sess-dev-empty-ic" aria-hidden="true">
                      <Icon name="server" cls="sm" />
                    </span>
                    <p className="sess-dev-empty">{t("sessions.noDevServers")}</p>
                  </div>
                </section>
              )
            ) : (
              <>
                {wsServers.length > 0 ? (
                  <section className="sess-group-card is-ws-servers">
                    <div className="sess-group-head is-sub">
                      <Icon name="folder" cls="xs" />
                      <strong>{t("sessions.workspaceServers")}</strong>
                      <span className="sess-count-pill">{wsServers.length}</span>
                    </div>
                    <div className="sess-list">{wsServers.map(renderDevServerRow)}</div>
                  </section>
                ) : (
                  <div className="sess-dev-ws-note">
                    <Icon name="folder" cls="xs" />
                    <span>{t("sessions.noWorkspaceServers")}</span>
                  </div>
                )}

                {otherServers.length > 0 ? (
                  <Disclosure
                    variant="card"
                    className="sess-dev-other"
                    summary={
                      <span className="sess-dev-other-sum">
                        <Icon name="server" cls="xs" />
                        <span>{t("sessions.otherLocalServers")}</span>
                      </span>
                    }
                    trailing={<span className="sess-count-pill">{otherServers.length}</span>}
                    open={otherOpen}
                    onToggle={(next) => setOtherDisclosure({ wsId: ws.id, open: next })}
                  >
                    <div className="sess-list">{otherServers.map(renderDevServerRow)}</div>
                  </Disclosure>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
});
