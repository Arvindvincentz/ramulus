// Act 1 · Device Deck: warm, generous-radius spatial gallery of paired Remote Computers & Local Host.
// Surfaces live route/RTT, OS + hardware encoder, active sessions & Handoff alerts, and 1-tap Enter Desktop.
import { type HostSourceSummary, newCommandId } from "@ramulus/client";
import { type BrowserSession, type ComputerSession, splitHostScope } from "@ramulus/core";
import { type ReactNode, useEffect, useId, useState } from "react";
import { openComputerWizard } from "../../computer/ComputerWizard.tsx";
import { getSessionThumbnail, subscribeSessionThumbnails } from "../../computer/host-helpers.ts";
import { openLiveEntry } from "../../computer/LiveEntry.tsx";
import { liveEntryLabel, liveSessionsForEntry } from "../../computer/live-entry.ts";
import { formatUserError } from "../../errors.ts";
import { runCommand, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { openPairRemoteHostDialog } from "../../settings/host/HostConnections.tsx";
import { useFormTier, useShell, useTabHidden } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { useUi } from "../../state/ui-store.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { PullToRefresh } from "../../ui/PullToRefresh.tsx";
import { displayHost } from "../../workbench/browser/model.ts";
import { formatRouteLabel, formatRttMs } from "../../workbench/HostChip.tsx";
import { browserKey } from "../../workbench/keys.ts";
import { computerSessionTitle } from "../../workbench/model/runtime-sessions.ts";
import { workspaceStudio } from "../../workbench/model/studio-entry.ts";
import { useComputerDestStore } from "./store.ts";
import { type ComputerHostEntry, useComputerFleet } from "./use-host-computers.ts";

const EMPTY_BROWSERS: readonly BrowserSession[] = [];

interface SessionClosure {
  commandId: string;
  busy: boolean;
}

function osDisplayLabel(platform: string | undefined, arch: string | undefined): string | null {
  if (!platform) return null;
  const os = /darwin|mac/i.test(platform)
    ? "macOS"
    : /win/i.test(platform)
      ? "Windows"
      : /linux/i.test(platform)
        ? "Linux"
        : platform;
  return arch ? `${os} · ${arch}` : os;
}

function encoderLabel(encoders: readonly string[] | undefined): string | null {
  const first = encoders?.[0];
  if (first === undefined) return null;
  if (first === "videotoolbox") return "VideoToolbox";
  if (first === "nvenc") return "NVENC";
  if (first === "vaapi") return "VA-API";
  if (first === "mediafoundation") return "Media Foundation";
  return first;
}

export function ComputerDeviceDeck() {
  const api = useShell();
  const tier = useFormTier();
  const t = useT();
  const sessionLabelId = useId();
  const workspaceId = useUi((s) => s.ws);
  const workspace = useHostTree((s) => s.workspaces.find((w) => w.id === workspaceId));
  const studio = workspaceStudio(api, workspace?.id ?? null);
  const {
    hosts,
    activeSessions,
    hostSnapshots,
    openingHostKey,
    recoveringHostKey,
    probeHost,
    recoverHostService,
    refreshAll,
    enterSession,
    enterHostDesktop,
  } = useComputerFleet({ probe: true });
  const [refreshing, setRefreshing] = useState(false);
  const [recheckingKey, setRecheckingKey] = useState<string | null>(null);
  const [closures, setClosures] = useState<ReadonlyMap<string, SessionClosure>>(() => new Map());
  const [, setThumbTick] = useState(0);
  const browserSessions = useHostTree((s) => s.browserSessions ?? EMPTY_BROWSERS);
  const tabHidden = useTabHidden();
  const isDeckVisible = useComputerDestStore((s) => s.route.view === "deck") && !tabHidden;

  useEffect(() => {
    if (!isDeckVisible) return;
    setThumbTick((n) => n + 1);
    return subscribeSessionThumbnails(() => setThumbTick((n) => n + 1));
  }, [isDeckVisible]);

  const activeBrowsers = browserSessions.filter((b) => b.state !== "hibernated");
  const handoffBrowsers = activeBrowsers.filter(
    (b) =>
      b.state === "handoff_waiting" || b.handoff?.status === "waiting" || b.handoff?.status === "human_taking_over",
  );
  const handoffSessions = activeSessions.filter((s) => s.state === "handoff_waiting");
  const liveCount = hosts.filter((h) => h.source.enabled && h.source.connection === "live").length;

  const handleRefresh = async () => {
    if (refreshing) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setRefreshing(true);
    try {
      await refreshAll();
    } finally {
      setRefreshing(false);
    }
  };

  const openBrowserSession = (sess: BrowserSession) => {
    api.openTab(browserKey(sess.id), { dest: "workbench" });
  };

  const handleRecheck = async (key: string) => {
    if (!api.host.directory) return;
    setRecheckingKey(key);
    try {
      await api.host.directory.recheck(key, { reason: "manual" });
    } finally {
      setRecheckingKey(null);
    }
  };

  const browserSource = (session: BrowserSession) => {
    const { sourceKey } = splitHostScope(session.id);
    return hosts.find(({ source }) => (sourceKey ? source.reference === sourceKey : source.local))?.source;
  };

  const browserTitle = (session: BrowserSession) =>
    session.customTitle || session.title || (session.url ? displayHost(session.url) : t("browser.newTab"));

  const setClosure = (sessionId: string, closure: SessionClosure | null) => {
    setClosures((previous) => {
      const next = new Map(previous);
      if (closure) next.set(sessionId, closure);
      else next.delete(sessionId);
      return next;
    });
  };

  const renderCloseButton = (
    session: ComputerSession | BrowserSession,
    name: string,
    descriptionId: string,
    source: HostSourceSummary,
  ) => {
    const desktop = "target" in session;
    const label = t(desktop ? "sessions.endSession" : "computer.dest.closeBrowser");
    const pending = closures.get(session.id);
    const isRetry = Boolean(pending && !pending.busy);
    const accessibleLabel = isRetry ? t("common.retry") : label;

    const close = async () => {
      const sessionId = session.id;
      const type = desktop ? "computer.session.close" : "browser.session.close";
      const commandId = pending?.commandId ?? newCommandId();
      const command = { type, commandId, sessionId } as const;
      let unresolved = Boolean(pending);
      setClosure(sessionId, { commandId, busy: true });
      try {
        if (
          !pending &&
          !(await api.overlays.confirm({
            title: t(desktop ? "computer.dest.closeDesktopTitle" : "computer.dest.closeBrowserTitle", { name }),
            body: t(desktop ? "computer.dest.closeDesktopBody" : "computer.dest.closeBrowserBody"),
            ok: label,
            danger: true,
          }))
        ) {
          return;
        }
        let receipt = pending ? await api.host.recoverReceipt?.(command) : null;
        if (!receipt) {
          const result = await runCommand(api.host, type, { sessionId }, commandId);
          receipt = result.receipt;
          unresolved = result.transportUnknown;
          if (unresolved) {
            receipt = await api.host.recoverReceipt?.(command).catch(() => null);
            unresolved = !receipt;
          }
          if (!receipt && result.error) api.overlays.toast(result.error, { kind: "err" });
        }
        if (receipt) {
          unresolved = false;
          if (receipt.status === "rejected") {
            api.overlays.toast(formatUserError(receipt.error ?? receipt.status, t), { kind: "err" });
          }
        }
      } catch (err) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        setClosure(sessionId, unresolved ? { commandId, busy: false } : null);
      }
    };

    if (isRetry) {
      return (
        <button
          type="button"
          className="btn sm comp-deck-close is-retry"
          disabled={!source.enabled || source.connection !== "live"}
          aria-label={accessibleLabel}
          aria-describedby={descriptionId}
          onClick={() => void close()}
        >
          <Icon name="reload" cls="xs" />
          <span>{accessibleLabel}</span>
        </button>
      );
    }

    return (
      <button
        type="button"
        className="ibtn sm comp-deck-close is-icon"
        disabled={!source.enabled || source.connection !== "live" || pending?.busy}
        aria-label={accessibleLabel}
        aria-describedby={descriptionId}
        aria-busy={pending?.busy || undefined}
        data-tip={label}
        onClick={() => void close()}
      >
        {pending?.busy ? <span className="spin" aria-hidden="true" /> : <Icon name="x" cls="xs" />}
      </button>
    );
  };

  const renderCard = (entry: ComputerHostEntry) => {
    const { source, canView, canControl, sessions } = entry;
    const snap = hostSnapshots[source.key];
    const status = snap?.status ?? null;
    const probeError = !status ? snap?.error : null;
    const deviceNameId = `${sessionLabelId}-device-${source.key}`;
    const targets = snap?.targets ?? [];
    const isOnline = source.enabled && source.connection === "live";
    const isBusy = openingHostKey === source.key;
    const isRecovering = recoveringHostKey === source.key;
    const isRechecking = recheckingKey === source.key;
    const permsMissing = status?.status === "permissions-required";
    const serviceNotInstalled = status?.status === "not-installed" || status?.status === "unsupported";
    const serviceOffline = Boolean(status && !status.ready && !permsMissing);
    const route = source.local ? null : source.path ? formatRouteLabel(t, source.path) : null;
    const rtt = isOnline ? formatRttMs(source.rttMs) : null;
    const osText = osDisplayLabel(status?.platform, status?.arch);
    const encText = encoderLabel(status?.encoders);
    const displays = targets.filter((target) => target.kind === "display");
    const primaryDisplay = displays.find((target) => target.id === "primary") ?? displays[0];
    const liveSessions = liveSessionsForEntry(sessions);
    const liveSessionCount = liveSessions.length;
    const openLive = () => openLiveEntry(api, { hostKey: source.key, onDeviceSession: enterSession });
    const desktopSession = sessions.find((s) => s.mode !== "live" && s.state !== "stopped");
    const hasHandoff = sessions.some((s) => s.state === "handoff_waiting");
    const hasAgentActing = sessions.some((s) => s.state === "agent_acting");
    const preview = desktopSession ?? (liveSessionCount === 1 ? liveSessions[0] : null);
    const lastFrame = canView && status?.ready && preview ? getSessionThumbnail(preview.id) : null;

    const previewAction = (() => {
      if (!isOnline || !canView || isBusy || isRecovering || !status) return null;
      if (permsMissing) {
        return () =>
          openComputerWizard(api, {
            initialStep: "perms",
            hostKey: source.key,
            workspaceId: null,
            onOpened: (sess) => enterSession(sess.id),
          });
      }
      if (serviceNotInstalled) return null;
      if (serviceOffline) return () => void recoverHostService(source);
      if (canControl) {
        if (desktopSession) return () => enterSession(desktopSession.id);
        if (liveSessionCount) return openLive;
        return () => void enterHostDesktop(entry, "pick");
      }
      const first = sessions[0];
      if (first) return () => enterSession(first.id);
      return null;
    })();

    const specItems: { key: string; node: ReactNode }[] = [];
    if (osText) specItems.push({ key: "os", node: osText });
    if (encText) specItems.push({ key: "enc", node: encText });
    if (displays.length > 0) {
      specItems.push({
        key: "displays",
        node: <span className="num">{t("computer.dest.displayCount", { count: displays.length })}</span>,
      });
    }
    if (!isOnline) specItems.push({ key: "conn", node: t(`conn.${source.connection}`) });

    const statusTone = hasHandoff ? "att" : hasAgentActing ? "run" : isOnline ? "accent" : "muted";
    const hasSecondaryActions = Boolean(
      isOnline &&
        canView &&
        !probeError &&
        ((serviceOffline && !serviceNotInstalled) || (canControl && !permsMissing && !serviceNotInstalled)),
    );

    const previewContent = (
      <>
        <span className="comp-deck-preview-badges">
          <span className={`comp-deck-badge is-${isOnline ? "live" : "off"}`}>
            <span className={`comp-status-dot is-${statusTone}`} />
            <span>{source.local ? t("computer.dest.thisDevice") : t("computer.dest.remoteDevice")}</span>
          </span>
          {route ? (
            <span className="comp-deck-badge">
              <span>{route}</span>
              {rtt ? <span className="comp-deck-rtt num">{rtt}</span> : null}
            </span>
          ) : !isOnline ? (
            <span className="comp-deck-badge is-off">{t(`conn.${source.connection}`)}</span>
          ) : null}
        </span>

        {lastFrame ? (
          <>
            <img src={lastFrame} alt="" className="comp-deck-last-thumb" />
            <span className="comp-deck-preview-scrim" aria-hidden="true" />
            <span className="comp-deck-badge comp-deck-last-frame">{t("computer.dest.lastFrame")}</span>
          </>
        ) : (
          <span className="comp-deck-screen-stage">
            <span className="comp-deck-screen">
              <span className="comp-deck-screen-bar" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              <span className="comp-deck-screen-center">
                <span className="comp-deck-screen-emblem" aria-hidden="true">
                  <Icon name={source.local ? "monitor" : "server"} cls="md" />
                </span>
                {primaryDisplay ? (
                  <span className="comp-deck-res num">
                    {Math.round(primaryDisplay.bounds.width)}×{Math.round(primaryDisplay.bounds.height)}
                  </span>
                ) : null}
              </span>
              <span className="comp-deck-screen-dock" aria-hidden="true" />
            </span>
          </span>
        )}
      </>
    );

    return (
      <article
        key={source.key}
        className={`comp-deck-card${!isOnline ? " is-offline" : ""}${hasHandoff ? " is-handoff" : ""}${hasAgentActing ? " is-acting" : ""}${permsMissing || serviceOffline ? " is-attention" : ""}`}
        data-remote={source.local ? "false" : "true"}
      >
        <div className="comp-deck-head">
          <div className="comp-deck-title-row">
            <div className="comp-deck-identity">
              <h2 className="ell" id={deviceNameId} title={source.name || source.key}>
                {source.name || source.key}
              </h2>
              {serviceNotInstalled ? (
                <span className="tag att">{t("computer.dest.serviceNotInstalled")}</span>
              ) : serviceOffline ? (
                <span className="tag att">{t("computer.dest.serviceOffline")}</span>
              ) : permsMissing ? (
                <span className="tag att">{t("computer.dest.permsNeeded")}</span>
              ) : hasHandoff ? (
                <span className="tag att">{t("computer.dest.handoffBadge")}</span>
              ) : null}
            </div>
            {isOnline && canView && canControl && (status?.ready || permsMissing) ? (
              <button
                type="button"
                className="btn sm comp-deck-live"
                data-testid="computer-device-live"
                aria-describedby={deviceNameId}
                disabled={isBusy || isRecovering}
                aria-haspopup={liveSessionCount === 1 ? undefined : "dialog"}
                onClick={openLive}
              >
                <Icon name="sparkles" cls="xs" />
                <span>{t(liveEntryLabel(liveSessionCount))}</span>
              </button>
            ) : null}
          </div>

          {specItems.length > 0 ? (
            <div className="comp-deck-meta">
              {specItems.map((item) => (
                <span key={item.key} className="comp-deck-meta-item">
                  {item.node}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        {/* Sculpted Concentric Studio Preview */}
        {previewAction ? (
          <button
            type="button"
            className="comp-deck-preview is-interactive"
            data-online={isOnline ? "true" : "false"}
            data-tone={statusTone}
            aria-label={source.name || source.key}
            onClick={() => previewAction()}
          >
            {previewContent}
          </button>
        ) : (
          <div className="comp-deck-preview" data-online={isOnline ? "true" : "false"} data-tone={statusTone}>
            {previewContent}
          </div>
        )}

        {/* Active sessions and device actions */}
        <div className="comp-deck-body">
          {/* Honest Authorization / Offline / Daemon-Unavailable Guidance */}
          {!isOnline ? (
            <p className="comp-deck-note">{t("computer.dest.offlineBody")}</p>
          ) : !canView ? (
            <p className="comp-deck-note">{t("computer.dest.noPermissionView")}</p>
          ) : probeError ? (
            <p className="comp-deck-note" role="alert">
              {probeError}
            </p>
          ) : serviceNotInstalled ? (
            <p className="comp-deck-note">{t("computer.dest.serviceNotInstalledBody")}</p>
          ) : serviceOffline ? (
            <p className="comp-deck-note">{t("computer.dest.serviceOfflineBody")}</p>
          ) : !canControl ? (
            <p className="comp-deck-note">{t("computer.dest.viewOnlyHint")}</p>
          ) : null}

          {sessions.length > 0 ? (
            <div className="comp-deck-sessions-wrap">
              <ul className="comp-deck-sessions" aria-label={t("computer.dest.liveSessions")}>
                {sessions.map((sess) => {
                  const name = computerSessionTitle(sess, t("tab.computer"));
                  const descriptionId = `${sessionLabelId}-${sess.id}`;
                  const sessTone =
                    sess.state === "handoff_waiting"
                      ? "att"
                      : sess.state === "agent_acting"
                        ? "run"
                        : sess.state === "human_control"
                          ? "accent"
                          : "muted";
                  return (
                    <li key={sess.id} className="comp-deck-sess-item">
                      <button type="button" className="comp-deck-sess-chip" onClick={() => enterSession(sess.id)}>
                        <span aria-hidden="true" className={`comp-status-dot is-${sessTone}`} />
                        <span className="comp-deck-sess-copy">
                          <span className="ell" id={descriptionId} title={name}>
                            {name}
                          </span>
                          <span className="comp-deck-sess-state">
                            {sess.mode === "live" ? <> {t("computer.loopTelemetry.mode.live")} · </> : null}
                            {t(`computer.state.${sess.state}`)}
                          </span>
                        </span>
                      </button>
                      {canControl ? renderCloseButton(sess, name, descriptionId, source) : null}
                    </li>
                  );
                })}
              </ul>
              <p className="comp-deck-hint">{t("computer.dest.sessionsStayOpen")}</p>
            </div>
          ) : null}

          {/* Grounded Card Action Footer */}
          <div className={`comp-deck-actions${hasSecondaryActions ? " has-secondary" : ""}`}>
            {!isOnline ? (
              <button
                type="button"
                className="btn sm comp-deck-btn-sec"
                disabled={isRechecking}
                onClick={() => void handleRecheck(source.key)}
              >
                {isRechecking ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("computer.dest.recheckConn")}</span>
              </button>
            ) : !canView ? null : !status && !probeError ? (
              <span className="comp-deck-muted" role="status">
                {t("computer.wizard.permChecking")}
              </span>
            ) : permsMissing ? (
              <button
                type="button"
                className="btn sm primary comp-deck-btn-main"
                onClick={() =>
                  openComputerWizard(api, {
                    initialStep: "perms",
                    hostKey: source.key,
                    workspaceId: null,
                    onOpened: (sess) => enterSession(sess.id),
                  })
                }
              >
                <Icon name="shield" cls="xs" />
                <span>{t("computer.dest.grantPerms")}</span>
              </button>
            ) : serviceNotInstalled || probeError ? (
              <button
                type="button"
                className="btn sm comp-deck-btn-sec"
                disabled={snap?.loading}
                onClick={() => void probeHost(source, undefined, { fresh: true })}
              >
                {snap?.loading ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("computer.dest.recheckService")}</span>
              </button>
            ) : serviceOffline ? (
              <>
                <button
                  type="button"
                  className="btn sm primary comp-deck-btn-main"
                  disabled={isRecovering}
                  aria-busy={isRecovering || undefined}
                  onClick={() => void recoverHostService(source)}
                >
                  {isRecovering ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                  <span>{t(isRecovering ? "computer.dest.startingService" : "computer.dest.startService")}</span>
                </button>
                <div className="comp-deck-sec-group">
                  <button
                    type="button"
                    className="btn sm comp-deck-btn-sec"
                    disabled={isRecovering || snap?.loading}
                    onClick={() => void probeHost(source, undefined, { fresh: true })}
                  >
                    <span>{t("computer.dest.recheckService")}</span>
                  </button>
                </div>
              </>
            ) : canControl ? (
              <>
                <button
                  type="button"
                  className="btn sm primary comp-deck-btn-main"
                  disabled={isBusy}
                  aria-busy={isBusy || undefined}
                  onClick={() =>
                    desktopSession ? enterSession(desktopSession.id) : void enterHostDesktop(entry, "pick")
                  }
                >
                  {isBusy ? <span className="spin" /> : <Icon name="monitor" cls="xs" />}
                  <span>{desktopSession ? t("computer.dest.resumeDesktop") : t("computer.dest.pickTarget")}</span>
                </button>
                {desktopSession ? (
                  <div className="comp-deck-sec-group">
                    <button
                      type="button"
                      className="btn sm comp-deck-btn-sec"
                      disabled={isBusy}
                      onClick={() => void enterHostDesktop(entry, "pick")}
                    >
                      <span>{t("computer.dest.pickTarget")}</span>
                    </button>
                  </div>
                ) : null}
              </>
            ) : sessions.length > 0 ? (
              <button
                type="button"
                className="btn sm primary comp-deck-btn-main"
                onClick={() => {
                  const first = sessions[0];
                  if (first) enterSession(first.id);
                }}
              >
                <Icon name="monitor" cls="xs" />
                <span>{t("computer.dest.watchDesktop")}</span>
              </button>
            ) : (
              <span className="comp-deck-muted">{t("computer.dest.noActiveToWatch")}</span>
            )}
          </div>
        </div>
      </article>
    );
  };

  const summaryPills =
    hosts.length > 0 ? (
      <div className="comp-deck-summary">
        <span className="comp-deck-stat">
          <span className={`comp-status-dot is-${liveCount > 0 ? "accent" : "muted"}`} aria-hidden="true" />
          <b className="num">
            {liveCount}/{hosts.length}
          </b>
          <span>{t("computer.dest.devices")}</span>
        </span>
        {activeSessions.length > 0 ? (
          <span className="comp-deck-stat is-secondary">
            <b className="num">{activeSessions.length}</b>
            <span>{t("computer.dest.liveSessions")}</span>
          </span>
        ) : null}
        {activeBrowsers.length > 0 ? (
          <span className="comp-deck-stat is-secondary">
            <b className="num">{activeBrowsers.length}</b>
            <span>{t("computer.dest.liveBrowsers")}</span>
          </span>
        ) : null}
      </div>
    ) : null;

  const deckInner = (
    <div className="comp-deck-inner">
      <header className="comp-deck-hero">
        <div className="comp-deck-hero-copy">
          <h1>{t("computer.dest.title")}</h1>
          {summaryPills}
        </div>
        <div className="comp-deck-hero-acts">
          <button
            type="button"
            className={`ibtn comp-deck-refresh${refreshing ? " is-busy" : ""}`}
            aria-busy={refreshing || undefined}
            aria-label={t("computer.wizard.refreshTargets")}
            data-tip={t("computer.wizard.refreshTargets")}
            onClick={() => void handleRefresh()}
          >
            <Icon name="reload" cls="sm" />
          </button>
          {studio ? (
            <button
              type="button"
              className="btn sm comp-deck-studio"
              aria-haspopup="dialog"
              data-tip={studio.sub}
              onClick={studio.run}
            >
              <Icon name={studio.icon} cls="sm" />
              <span className="ell">{studio.label}</span>
            </button>
          ) : null}
          <button type="button" className="btn sm primary" onClick={() => openPairRemoteHostDialog(api)}>
            <Icon name="plus" cls="xs" />
            <span>{t("computer.dest.pairDevice")}</span>
          </button>
        </div>
      </header>

      {/* Unified Urgent Handoff Attention Card across Computer & Browser Sessions */}
      {handoffSessions.length > 0 || handoffBrowsers.length > 0 ? (
        <section className="comp-deck-handoffs" aria-label={t("computer.card.handoffNeeded")}>
          {handoffSessions.map((sess) => (
            <div key={sess.id} className="comp-deck-handoff-row">
              <span className="comp-deck-handoff-ic" aria-hidden="true">
                <Icon name="hand" cls="sm" />
              </span>
              <div className="comp-deck-handoff-copy">
                <strong className="ell">{sess.target.label}</strong>
                <span>{sess.handoff?.reason ?? t("computer.card.handoffNeeded")}</span>
              </div>
              <button
                type="button"
                className="btn sm primary comp-deck-handoff-cta"
                onClick={() => enterSession(sess.id)}
              >
                {t("computer.card.takeOverResolve")}
              </button>
            </div>
          ))}
          {handoffBrowsers.map((bs) => (
            <div key={bs.id} className="comp-deck-handoff-row">
              <span className="comp-deck-handoff-ic" aria-hidden="true">
                <Icon name="globe" cls="sm" />
              </span>
              <div className="comp-deck-handoff-copy">
                <strong className="ell">{bs.customTitle || bs.title || (bs.url ? displayHost(bs.url) : bs.id)}</strong>
                <span>{bs.handoff?.reason ?? t("sessions.state.handoff")}</span>
              </div>
              <button
                type="button"
                className="btn sm primary comp-deck-handoff-cta"
                onClick={() => openBrowserSession(bs)}
              >
                {t("computer.card.takeOverResolve")}
              </button>
            </div>
          ))}
        </section>
      ) : null}

      {hosts.length === 0 ? (
        <div className="comp-deck-empty">
          <EmptyState
            surface="stage"
            scene="stage"
            title={t("computer.dest.emptyDevicesTitle")}
            body={t("computer.dest.emptyDevicesBody")}
            actions={
              <button type="button" className="btn sm primary" onClick={() => openPairRemoteHostDialog(api)}>
                <Icon name="plus" cls="xs" />
                <span>{t("computer.dest.pairDevice")}</span>
              </button>
            }
          />
        </div>
      ) : (
        <>
          <div className="comp-deck-grid" data-count={hosts.length === 1 ? "1" : "many"}>
            {hosts.map(renderCard)}
          </div>

          {activeBrowsers.length > 0 ? (
            <section className="comp-deck-browsers" aria-label={t("computer.dest.liveBrowsers")}>
              <div className="comp-deck-section-head">
                <span className="comp-deck-section-ic" aria-hidden="true">
                  <Icon name="globe" cls="xs" />
                </span>
                <h2>{t("computer.dest.liveBrowsers")}</h2>
                <span className="comp-deck-count num">{activeBrowsers.length}</span>
              </div>
              <div className="comp-deck-browser-grid">
                {activeBrowsers.map((bs) => {
                  const name = browserTitle(bs);
                  const descriptionId = `${sessionLabelId}-${bs.id}`;
                  const source = browserSource(bs);
                  const canClose = source && (!source.capabilities || source.capabilities.includes("operate"));
                  const errCount = (bs.consoleErrorCount ?? 0) + (bs.networkErrorCount ?? 0);
                  const backendText =
                    bs.backend === "headless_cdp" ? t("browser.backend.headless") : t("browser.backend.desktop");
                  const browserTone = bs.state === "handoff_waiting" ? "att" : "accent";
                  return (
                    <article
                      key={bs.id}
                      className={`comp-deck-browser-card${bs.state === "handoff_waiting" ? " is-handoff" : ""}`}
                    >
                      <div className="comp-deck-browser-head">
                        <span className="comp-deck-browser-ic" aria-hidden="true">
                          <Icon name="globe" cls="sm" />
                          <span className={`comp-status-dot is-${browserTone} comp-deck-browser-dot`} />
                        </span>
                        <div className="comp-deck-browser-copy">
                          <div className="comp-deck-browser-title-row">
                            <strong className="ell" id={descriptionId} title={name}>
                              {name}
                            </strong>
                            <span className="comp-deck-pill-tag">{backendText}</span>
                            {errCount > 0 ? <span className="tag att num">{errCount} err</span> : null}
                          </div>
                          <span className="ell mono">{bs.url || "about:blank"}</span>
                        </div>
                        {canClose ? renderCloseButton(bs, name, descriptionId, source) : null}
                      </div>
                      <div className="comp-deck-browser-acts">
                        <button type="button" className="btn sm primary" onClick={() => openBrowserSession(bs)}>
                          <Icon name="globe" cls="xs" />
                          <span>{t("computer.dest.openBrowser")}</span>
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ) : null}
        </>
      )}
    </div>
  );

  if (tier === "mobile") {
    return (
      <PullToRefresh
        className="comp-deck-page"
        onRefresh={async () => {
          await refreshAll();
        }}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        {deckInner}
      </PullToRefresh>
    );
  }

  return <div className="comp-deck-page">{deckInner}</div>;
}
