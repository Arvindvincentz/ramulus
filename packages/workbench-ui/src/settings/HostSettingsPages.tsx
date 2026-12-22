import { isOfficialWebAppHost, RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { PageHead, Row, SetSection } from "./controls.tsx";
import { CloudSessionsSection } from "./host/AccountSecurityPanel.tsx";
import {
  AuthorizedDevices,
  HostConnections,
  openCreateDeviceInviteDialog,
  openPairRemoteHostDialog,
  StorageCorruptedNotice,
} from "./host/HostConnections.tsx";
import { HostMaintenanceCard } from "./host/HostMaintenanceCard.tsx";
import { LocalHostCard } from "./host/LocalHostCard.tsx";
import { CloudHostFleetBanner } from "./host/RamulusAccountCard.tsx";
import {
  BrowserSessionsSection,
  PendingStepUpCodesCard,
  RemoteAccessCard,
  StepUpUnlockCard,
  WebLanQrPairCard,
} from "./host/RemoteAccessCard.tsx";

export function HostPage({
  target,
  onConsumeTarget,
}: {
  target?: string | undefined;
  onConsumeTarget?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const sources = useHostTree((s) => s.hostSources);
  const [selected, setSelected] = useState(() => sources?.find((s) => s.local)?.key ?? sources?.[0]?.key ?? "local");
  const active = sources?.find((source) => source.key === selected) ?? sources?.[0];
  const local = sources?.find((source) => source.local);
  const currentHost = local ? local.host : host;
  const connected = local?.connection ?? connection;
  const localScope = local?.reference ?? JSON.stringify([currentHost?.id, currentHost?.dataEpoch]);
  const maintenance = {
    scope: localScope,
    request: (local ? api.host.directory?.clientForHost?.(local.key) : api.host.client)?.maintenance,
    enabled: local?.enabled !== false,
    live: connected === "live",
    name: currentHost?.name ?? local?.name ?? t("set.host.local"),
    version: currentHost?.version,
  };
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const hasNoRemoteHosts = isRemoteOnly && (!sources || sources.length === 0);
  const hasLocalSource = !isRemoteOnly && (!sources || sources.some((source) => source.local));
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const canScanQr = typeof api.platform.device?.scanQrCode === "function";
  const detailTargetKey = useMemo(() => {
    if (!target || !sources?.length) return null;
    return sources.some((source) => !source.local && source.key === target) ? target : null;
  }, [sources, target]);

  return (
    <>
      <PageHead
        title={t(isRemoteOnly ? "set.myHosts" : "set.host")}
        lead={t(isRemoteOnly ? "set.host.leadMobile" : "set.host.lead")}
      />
      <div className="set-section">
        <CloudHostFleetBanner onPaired={setSelected} />
      </div>
      {hasNoRemoteHosts ? (
        <>
          {api.platform.remoteHosts ? <StorageCorruptedNotice remote={api.platform.remoteHosts} /> : null}
          <section className="set-mobile-nohost" aria-label={t("host.mobileFirstTitle")}>
            <span className="set-mobile-nohost-ic" aria-hidden="true">
              <Icon name="server" cls="md" />
            </span>
            <div className="set-mobile-nohost-copy">
              <b>{t("host.mobileFirstTitle")}</b>
              <p>{t("host.mobileFirstBody")}</p>
            </div>
            <div className="set-mobile-nohost-acts">
              {canPairRemote ? (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => openPairRemoteHostDialog(api, setSelected)}
                >
                  <Icon name={canScanQr ? "camera" : "plus"} cls="xs" />
                  <span>{t(canScanQr ? "ob.connect.scanQr" : "host.connectRemote")}</span>
                </button>
              ) : null}
              <button type="button" className="btn sm ghost" onClick={() => api.openOnboarding("connect")}>
                <Icon name="sparkles" cls="xs" />
                <span>{t("conn.openGuide")}</span>
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() =>
                  openExternalUrl(ramulusSiteUrl("/docs/getting-started/quickstart/", locale), api.platform)
                }
              >
                <Icon name="article" cls="xs" />
                <span>{t("about.quickstartOpen")}</span>
              </button>
            </div>
          </section>
          {api.platform.kind === "web" ? (
            <div className="host-fallback-pill" role="status">
              <Icon name="info" cls="xs" />
              <span>{t("host.webStorageNote")}</span>
            </div>
          ) : null}
        </>
      ) : hasLocalSource && api.platform.localHost ? (
        <div className="set-section">
          <LocalHostCard manager={api.platform.localHost} maintenance={maintenance} />
        </div>
      ) : hasLocalSource && api.platform.kind === "web" ? (
        <HostMaintenanceCard
          key={localScope}
          {...maintenance}
          address={api.host.client.baseUrl || t("set.host.sameOrigin")}
        />
      ) : hasLocalSource ? (
        <SetSection setting="set.host.service" title={t("set.host.service")}>
          <Row
            title={currentHost?.name ?? local?.name ?? "—"}
            sub={t("set.host.serviceSub", {
              kind: t("set.host.local"),
              version: currentHost?.version ?? "—",
            })}
          >
            <span className={`set-status ${connected === "live" ? "ok" : local?.enabled === false ? "" : "att"}`}>
              {local?.enabled === false ? t("conn.paused") : t(`conn.${connected}`)}
            </span>
          </Row>
          <Row title={t("set.host.address")} sub={api.host.client.baseUrl || t("set.host.sameOrigin")} />
          <Row title={t("set.host.client")} sub={t(`set.host.client.${api.platform.kind}` as "set.host.client.web")} />
        </SetSection>
      ) : null}
      {(sources || api.host.client.peerHosts) && !hasNoRemoteHosts ? (
        <HostConnections
          active={active}
          sources={sources ?? []}
          select={setSelected}
          initialDetailKey={detailTargetKey}
          onDetailKeyConsumed={onConsumeTarget}
        />
      ) : null}
      {!hasNoRemoteHosts ? <RemoteAccessCard /> : null}
    </>
  );
}

export function Peers() {
  const api = useShell();
  const t = useT();
  const [showBrowserQr, setShowBrowserQr] = useState(false);
  const webAppUrl = api.platform.distribution === "nightly" ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp;
  const webAppHost = new URL(webAppUrl).hostname;
  const canCreateInvite = Boolean(api.host.client.deviceAccess);

  return (
    <>
      <PageHead title={t("set.peers")} lead={t("set.peers.lead")} />
      <PendingStepUpCodesCard />
      <StepUpUnlockCard />

      <section className="peers-scenarios" aria-label={t("peers.scenarioTitle")}>
        <article className="peers-scenario-card is-primary">
          <div className="peers-scenario-top">
            <span className="peers-scenario-ic" aria-hidden="true">
              <Icon name="phone" cls="sm" />
            </span>
            <span className="peers-scenario-badge">{t("peers.scenarioAppBadge")}</span>
          </div>
          <div className="peers-scenario-copy">
            <b>{t("peers.scenarioAppTitle")}</b>
            <p>{t("peers.scenarioAppDesc")}</p>
          </div>
          {canCreateInvite ? (
            <div className="peers-scenario-acts">
              <button
                type="button"
                className="btn sm primary"
                onClick={() => openCreateDeviceInviteDialog(api, { initialTarget: "phone" })}
              >
                <Icon name="plus" cls="xs" />
                <span>{t("peers.scenarioAppCta")}</span>
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => openCreateDeviceInviteDialog(api, { initialTarget: "desktop" })}
              >
                <Icon name="monitor" cls="xs" />
                <span>{t("host.invite.targetDesktop")}</span>
              </button>
            </div>
          ) : null}
        </article>

        <article className="peers-scenario-card">
          <div className="peers-scenario-top">
            <span className="peers-scenario-ic" aria-hidden="true">
              <Icon name="globe" cls="sm" />
            </span>
            <span className="peers-scenario-badge is-soft">{t("peers.scenarioWebBadge")}</span>
          </div>
          <div className="peers-scenario-copy">
            <b>{t("peers.scenarioWebTitle")}</b>
            <p>{t("peers.scenarioWebDesc")}</p>
          </div>
          <div className="peers-scenario-acts">
            <button
              type="button"
              className="btn sm"
              aria-expanded={showBrowserQr}
              onClick={() => setShowBrowserQr((v) => !v)}
            >
              <Icon name="link" cls="xs" />
              <span>{t(showBrowserQr ? "peers.scenarioWebCtaHide" : "peers.scenarioWebCtaShow")}</span>
            </button>
            {typeof window === "undefined" || !isOfficialWebAppHost(window.location?.hostname) ? (
              <button
                type="button"
                className="btn sm ghost"
                title={t("about.webAppSub", { host: webAppHost })}
                onClick={() => openExternalUrl(webAppUrl, api.platform)}
              >
                <Icon name="globe" cls="xs" />
                <span>{t("about.webAppOpen", { host: webAppHost })}</span>
              </button>
            ) : null}
          </div>
        </article>
      </section>

      {showBrowserQr ? <WebLanQrPairCard /> : null}
      <AuthorizedDevices />
      <BrowserSessionsSection />
      <CloudSessionsSection asSetSection />
    </>
  );
}
