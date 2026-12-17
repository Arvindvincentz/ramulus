import type { RemoteAccessStatus } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { useFullscreenAction, useWebAppInstallation } from "../shell/window-actions.ts";
import { Row } from "./controls.tsx";
import { openHttpsSetupDialog, resolveHttpsAddress } from "./HttpsSetupDialog.tsx";
import {
  REMOTE_ACCESS_RESOURCE_KEY,
  REMOTE_ACCESS_RESOURCE_TAGS,
  REMOTE_ACCESS_STALE_MS,
} from "./host/remote-access-resource.ts";

export function FullscreenSetting() {
  const { platform } = useShell();
  const t = useT();
  const fullscreen = useFullscreenAction();
  if (!fullscreen && platform.kind !== "web") return null;
  return (
    <Row
      setting="fullscreen.title"
      title={t("fullscreen.title")}
      sub={fullscreen ? undefined : t("fullscreen.unavailable")}
    >
      {fullscreen ? (
        <button type="button" className="btn sm" onClick={fullscreen.run}>
          <Icon name={fullscreen.icon} cls="xs" />
          {fullscreen.label}
        </button>
      ) : null}
    </Row>
  );
}

function ConnectWebApp({ connect }: { connect: () => Promise<void> }) {
  const api = useShell();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const open = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const confirmed = await api.overlays.confirm({
        title: t("webApp.connectTitle"),
        body: t("webApp.connectReview"),
        ok: t("webApp.connectContinue"),
      });
      if (confirmed) await connect();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      title={t("webApp.connectTitle")}
      sub={t("webApp.connectHint")}
      extra={
        failed ? (
          <span role="alert" className="set-sub">
            {t("webApp.connectError")}
          </span>
        ) : undefined
      }
    >
      <button type="button" className="btn sm" data-act="connect-web-app" disabled={busy} onClick={() => void open()}>
        {busy ? <span className="spin" /> : <Icon name="link" cls="xs" />}
        {t(failed ? "common.retry" : "webApp.connectAction")}
      </button>
    </Row>
  );
}

export function WebAppInstallSetting() {
  const api = useShell();
  const env = useDeviceEnvironment();
  const t = useT();
  const installation = useWebAppInstallation();
  const checkHttps = installation.state === "insecure" && !api.platform.remoteHosts && api.host.client.getRemoteAccess;
  const connection = useHostResource<RemoteAccessStatus>(
    api.host,
    checkHttps ? REMOTE_ACCESS_RESOURCE_KEY : null,
    (signal) => {
      const client = api.host.client;
      if (!client.getRemoteAccess) throw new Error("Remote access status is unavailable");
      return client.getRemoteAccess(signal, { fresh: true });
    },
    { staleTimeMs: REMOTE_ACCESS_STALE_MS, tags: REMOTE_ACCESS_RESOURCE_TAGS, enabled: Boolean(checkHttps) },
  );
  if (!installation.state) return null;

  const address = resolveHttpsAddress(connection.data);
  const isAppleMobile = env.os === "ios" || env.os === "ipados";
  const isMacSafari = env.os === "macos" && navigator.vendor === "Apple Computer, Inc.";
  let description: string;
  switch (installation.state) {
    case "insecure":
      description = address
        ? t("webApp.httpsFound")
        : connection.loading
          ? t("webApp.checkingHttps")
          : t(connection.error ? "webApp.httpsCheckFailed" : "webApp.httpsSetup");
      break;
    case "ready":
      description = t("webApp.installReady");
      break;
    case "prompting":
      description = t("webApp.installing");
      break;
    case "installed":
      description = t(env.runtime === "pwa-standalone" ? "webApp.standalone" : "webApp.installed");
      break;
    case "manual":
      description = t(
        isAppleMobile ? "webApp.installApple" : isMacSafari ? "webApp.installMacSafari" : "webApp.installManual",
      );
      break;
  }

  const showAddress = installation.state === "insecure" && address;
  const connect = api.platform.webApp?.connectToWebApp;
  return (
    <>
      <Row
        setting="webApp.install"
        title={t(
          installation.state === "installed"
            ? "webApp.app"
            : api.platform.distribution === "nightly"
              ? "webApp.installNightly"
              : "webApp.install",
        )}
        sub={description}
        extra={showAddress ? <bdi className="set-sub web-app-address">{address}</bdi> : undefined}
      >
        {installation.state === "ready" ? (
          <button type="button" className="btn sm primary" onClick={installation.install}>
            <Icon name="download" cls="xs" />
            {t("webApp.installAction")}
          </button>
        ) : showAddress ? (
          <div className="web-app-https-acts">
            <a className="btn sm primary" href={address} target="_blank" rel="noreferrer">
              <Icon name="globe" cls="xs" />
              {t("webApp.openHttps")}
            </a>
            <button
              type="button"
              className="btn sm"
              onClick={() => openHttpsSetupDialog(api, { initialStatus: connection.data })}
            >
              {t("webApp.httpsSetupBtn")}
            </button>
          </div>
        ) : installation.state === "insecure" && !api.platform.remoteHosts ? (
          <div className="web-app-https-acts">
            <button
              type="button"
              className="btn sm primary"
              onClick={() => openHttpsSetupDialog(api, { initialStatus: connection.data })}
            >
              <Icon name="shield" cls="xs" />
              {t("webApp.httpsSetupBtn")}
            </button>
            {checkHttps && !connection.loading ? (
              <button
                type="button"
                className="btn sm"
                disabled={connection.refreshing}
                onClick={() => void connection.refresh(true)}
              >
                {t("webApp.checkHttps")}
              </button>
            ) : null}
          </div>
        ) : null}
      </Row>
      {connect && !api.platform.remoteHosts ? <ConnectWebApp connect={connect} /> : null}
    </>
  );
}
