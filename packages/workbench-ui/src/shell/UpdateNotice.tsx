import { RAMULUS_URLS } from "@ramulus/core";
import { formatNumber, type Locale } from "@ramulus/i18n/runtime";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { DesktopUpdateStatus, HostedWebRelease, MobileUpdateStatus, WebUpdateStatus } from "../platform.ts";
import { openExternalUrl } from "../platform-io.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { hasAnyDirtyFileSession, useAnyDirtyFileSession } from "../workbench/model/file-sessions.ts";
import { useShell } from "./context.ts";

const noSubscription = () => () => {};
const noStatus = () => null;
const noAttention = () => false;

export function hasWebUpdateAttention(web: WebUpdateStatus | null | undefined): boolean {
  return Boolean(web?.release && web.release.hosted?.level !== "quiet" && !web.deferred);
}

export function hasMobileUpdateAttention(mobile: MobileUpdateStatus | null | undefined): boolean {
  return mobile?.state === "available" && !mobile.deferred;
}

function formatSize(value: number, locale: Locale, rate = false) {
  const [unit, divisor] =
    value >= 1e9
      ? (["gigabyte", 1e9] as const)
      : value >= 1e6
        ? (["megabyte", 1e6] as const)
        : value >= 1e3
          ? (["kilobyte", 1e3] as const)
          : (["byte", 1] as const);
  return formatNumber(value / divisor, locale, {
    style: "unit",
    unit: rate ? `${unit}-per-second` : unit,
    maximumFractionDigits: 1,
  });
}

export function useWebUpdate() {
  const updates = useShell().platform.webUpdates;
  return useSyncExternalStore(updates?.subscribe ?? noSubscription, updates?.getState ?? noStatus, noStatus);
}

export function useUpdateAttention() {
  const { webUpdates, mobileUpdates } = useShell().platform;
  const web = useSyncExternalStore(
    webUpdates?.subscribe ?? noSubscription,
    webUpdates ? () => hasWebUpdateAttention(webUpdates.getState()) : noAttention,
    noAttention,
  );
  const mobile = useSyncExternalStore(
    mobileUpdates?.subscribe ?? noSubscription,
    mobileUpdates ? () => hasMobileUpdateAttention(mobileUpdates.getState()) : noAttention,
    noAttention,
  );
  return web || mobile;
}

export function useMobileUpdate() {
  const updates = useShell().platform.mobileUpdates;
  return useSyncExternalStore(updates?.subscribe ?? noSubscription, updates?.getState ?? noStatus, noStatus);
}

export function OpenDownloads() {
  const api = useShell();
  const t = useT();
  const show = api.platform.mobileUpdates?.showDownloads;
  if (!show) return null;
  return (
    <button
      type="button"
      className="release-notes"
      onClick={() => void show().catch(() => api.overlays.toast(t("updater.findApk"), { kind: "err" }))}
    >
      {t("updater.openDownloads")} <Icon name="externalLink" cls="xs" />
    </button>
  );
}

export function ReleaseNotes({
  version,
  hosted,
  nightly,
  currentSha,
  targetSha,
}: {
  version?: string;
  hosted?: HostedWebRelease | undefined;
  nightly?: boolean;
  currentSha?: string | undefined;
  targetSha?: string | undefined;
}) {
  const api = useShell();
  const t = useT();
  const tag = version && /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version) && !version.startsWith("0.0.0") ? version : "";
  let url: string;
  if (hosted) {
    url =
      hosted.previous === hosted.revision
        ? `${RAMULUS_URLS.github}/commit/${hosted.revision}`
        : `${RAMULUS_URLS.github}/compare/${hosted.previous}...${hosted.revision}`;
  } else if (nightly) {
    const safeSha = (value: string | undefined) =>
      value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : null;
    const to = safeSha(targetSha);
    const from = safeSha(currentSha);
    if (!to) return null;
    url =
      !from || from === to ? `${RAMULUS_URLS.github}/commit/${to}` : `${RAMULUS_URLS.github}/compare/${from}...${to}`;
  } else {
    url = RAMULUS_URLS.githubReleases + (tag ? `/tag/v${tag}` : "");
  }
  return (
    <button type="button" className="release-notes" onClick={() => openExternalUrl(url, api.platform)}>
      {t(hosted ? "wb.viewChanges" : "updater.notes")}
      <Icon name="externalLink" cls="xs" />
    </button>
  );
}

export function UpdateNotice({
  placement,
  desktopStatus,
  checkAgain,
  slot,
  hidden = false,
}: {
  placement: "floating" | "settings";
  slot?: HTMLSpanElement | null;
  hidden?: boolean;
  desktopStatus?: DesktopUpdateStatus | null;
  checkAgain?: ReactNode;
}) {
  const api = useShell();
  const t = useT();
  const web = useWebUpdate();
  const mobile = useMobileUpdate();
  const hosted = web?.release?.hosted;
  const language = useLocale();
  const locale = language.startsWith("zh") ? "zh-CN" : "en";
  const updater = api.platform.desktop?.updater;
  const [notice, setDesktop] = useState<DesktopUpdateStatus | null>(null);
  const [deferredRelease, setDeferredRelease] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installFailed, setInstallFailed] = useState(false);
  const dirty = useAnyDirtyFileSession();
  const [minimized, minimize] = useState<string | WebUpdateStatus["release"] | null>(null);
  const card = useRef<HTMLElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  const settings = placement === "settings";

  useEffect(() => {
    if (!updater || settings) return;
    let initialPending = true;
    const unsubscribe = updater.onStatus((next) => {
      initialPending = false;
      setDesktop(next);
      if (next.state !== "downloaded") {
        setInstalling(false);
        setInstallFailed(false);
      }
    });
    void updater
      .status()
      .then((status) => {
        if (initialPending) setDesktop(status);
      })
      .catch(() => {});
    return () => {
      initialPending = false;
      unsubscribe();
    };
  }, [updater, settings]);

  const desktop = settings ? desktopStatus : notice;
  const offered = desktop?.state === "available";
  const downloading = desktop?.state === "downloading";
  const verifying = downloading && desktop.downloadPhase === "verifying";
  const retrying = downloading && desktop.downloadPhase === "retrying";
  const needsRecheck =
    offered && (desktop.downloadFailure === "verification" || desktop.downloadFailure === "unavailable");
  const saved = offered && !needsRecheck && desktop.channel === "nightly" ? desktop.transfer : null;
  const savedLabel =
    saved && saved.transferred > 0 && saved.transferred < saved.total
      ? t("updater.savedDownload", {
          saved: formatSize(saved.transferred, language),
          remaining: formatSize(saved.total - saved.transferred, language),
        })
      : null;
  const upgradeAttempt = desktop?.upgradeAttempt;
  const failedInstall = Boolean(
    !downloading &&
      !desktop?.downloadFailed &&
      upgradeAttempt &&
      ["unchanged", "unexpected", "unknown"].includes(upgradeAttempt.result),
  );
  const ready =
    (desktop?.state === "downloaded" || offered || downloading) && (settings || desktop.shouldNotify !== false);
  const mobileReady = mobile?.state === "available" && (settings || !mobile.deferred);
  const apk = mobileReady ? mobile.download : undefined;
  const active = apk?.phase === "downloading" ? apk : null;
  const downloaded = apk?.phase === "ready";
  const apkFailed = apk?.phase === "failed" || apk?.phase === "invalid";
  const mobileAction = () => {
    if (!mobileReady) return null;
    if (downloaded) return mobile.channel === "nightly" ? "updater.installUpdate" : "updater.openDownloads";
    if (apkFailed) return "common.retry";
    return mobile.source === "store" ? "updater.viewUpdate" : "common.download";
  };
  const progress = active
    ? Math.max(0, Math.min(99, Math.floor((100 * active.bytes) / active.total)))
    : Math.max(0, Math.min(100, Math.round(desktop?.progressPercent || 0)));
  const visible =
    ready || failedInstall || mobileReady || Boolean(web?.release && (settings || hasWebUpdateAttention(web)));
  const version = (
    web?.release?.version ||
    desktop?.availableVersion ||
    (mobileReady ? mobile.availableVersion : "") ||
    (failedInstall ? upgradeAttempt?.target.version : "") ||
    ""
  ).replace(/^v/i, "");
  const important = web?.release?.important || desktop?.urgency === "important";
  const summary =
    hosted?.notes[0]?.[locale] ||
    web?.release?.summary ||
    desktop?.releaseSummary ||
    (mobileReady ? mobile.releaseSummary : null);
  const busy = installing || downloading || !!active || web?.state === "applying";
  const failed = apkFailed || installFailed || web?.state === "applyFailed" || desktop?.downloadFailed || failedInstall;
  const canDefer =
    !failedInstall &&
    (mobileReady
      ? !mobile.deferred
      : web
        ? !web.deferred && hosted?.level !== "quiet"
        : desktop?.shouldNotify !== false);
  const downloadTitle = verifying
    ? t("maintenance.verifying")
    : retrying
      ? t("conn.reconnecting")
      : t("updater.transferring");
  const title = needsRecheck
    ? t("set.desktop.updates")
    : desktop?.downloadFailure === "network"
      ? t("error.network_error")
      : failedInstall
        ? t("updater.applyFailed")
        : downloading || active
          ? downloadTitle
          : important
            ? t("updater.important")
            : (mobileReady && !downloaded) || offered
              ? t("updater.newVersion")
              : t("updater.ready");
  const label = downloading && !desktop.downloadPhase ? t("updater.downloading", { percent: progress }) : title;
  const releaseKey = desktop ? `${desktop.channel}:${version}:${desktop.urgency}` : null;
  const release = web?.release ?? (mobileReady ? mobile.availableVersion : ready ? releaseKey : null);
  const collapsed = release && release === minimized;
  const deferredHere = settings && !web && (mobileReady ? mobile.skipped : deferredRelease === releaseKey && !canDefer);
  const warnDirty = dirty && !offered && !downloading && !mobileReady;
  const phase = failed
    ? "failed"
    : downloading || active
      ? "downloading"
      : offered || (mobileReady && !downloaded)
        ? "available"
        : "ready";
  const size = desktop?.downloadBytes ? formatSize(desktop.downloadBytes, language) : null;
  const transfer = downloading ? desktop.transfer : null;
  const effect = mobileReady
    ? t(mobile.source === "download" ? "updater.downloadHint" : "updater.mobileEffect")
    : web
      ? t("updater.webEffect")
      : desktop?.installOnQuit
        ? t("updater.onQuit")
        : offered || downloading
          ? t("updater.downloadHint")
          : t("updater.desktopEffect");

  // A routine reminder can shrink, but never disappear while it is being read, acted on, or hidden behind the keyboard.
  useEffect(() => {
    if (!visible || !release || hidden || settings || collapsed || important || busy || failed || dirty) return;
    let timer: ReturnType<typeof setTimeout>;
    const isKeyboardOpen = () => document.documentElement.getAttribute("data-kb-open") === "true";
    const schedule = () => {
      clearTimeout(timer);
      if (document.hidden || isKeyboardOpen()) return;
      timer = setTimeout(() => {
        if (document.hidden || isKeyboardOpen() || card.current?.matches(":hover, :focus-within")) schedule();
        else minimize(release);
      }, 20_000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-kb-open"] });
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
      observer?.disconnect();
    };
  }, [release, important, busy, failed, dirty, settings, hidden, visible, collapsed]);

  if (!visible || hidden) return null;
  if (collapsed && !settings && slot) {
    return createPortal(
      <button
        ref={expand}
        type="button"
        className="btn sm update-entry"
        aria-label={label}
        data-tip={label}
        aria-expanded={false}
        onClick={() => {
          minimize(null);
          requestAnimationFrame(() => card.current?.focus({ preventScroll: true }));
        }}
      >
        <Icon name={downloading || active ? "download" : failed ? "info" : "sparkles"} cls="sm" />
        <span className="ell">{label}</span>
      </button>,
      slot,
    );
  }

  const later = async () => {
    if (mobileReady) api.platform.mobileUpdates?.defer();
    else if (web) api.platform.webUpdates?.defer();
    else if (updater) {
      try {
        const next = await updater.dismiss?.();
        setDesktop(next ?? null);
      } catch {
        api.overlays.toast(t("updater.errorGeneric"), { kind: "err" });
        return;
      }
    }
    if (settings && !web) {
      setDeferredRelease(releaseKey);
      return;
    }
    if (settings) api.ui.getState().set(() => ({ settings: null, settingsTarget: null }));
    api.overlays.toast(t("updater.deferred"), {
      action: { label: t("set.about"), run: () => api.openSettings("about", "set.desktop.updates") },
    });
  };

  const skip = () => {
    api.platform.mobileUpdates?.skip?.();
    if (!settings)
      api.overlays.toast(t("updater.remindersOff"), {
        action: { label: t("set.about"), run: () => api.openSettings("about", "set.desktop.updates") },
      });
  };

  const apply = async () => {
    if (busy) return;
    if (updater && ((failedInstall && desktop?.state !== "downloaded" && !offered) || needsRecheck)) {
      setInstalling(true);
      const next = await updater.check().catch(() => null);
      setDesktop(next);
      setInstalling(false);
      if (!next) api.overlays.toast(t("updater.errorGeneric"), { kind: "err" });
      return;
    }
    if (offered && desktop.availableVersion && updater?.download) {
      try {
        await updater.download(desktop.channel, desktop.availableVersion);
      } catch {
        api.overlays.toast(t("updater.downloadFailed"), { kind: "err" });
      }
      return;
    }
    if (mobileReady) {
      setInstalling(true);
      try {
        if (downloaded && mobile.channel !== "nightly") await api.platform.mobileUpdates?.showDownloads?.();
        else await api.platform.mobileUpdates?.openUpdate();
      } catch {
        api.overlays.toast(t(downloaded ? "updater.findApk" : "updater.errorGeneric"), { kind: "err" });
      } finally {
        setInstalling(false);
      }
      return;
    }
    if (hasAnyDirtyFileSession()) return;
    if (web) {
      api.platform.webUpdates?.apply(() => !hasAnyDirtyFileSession());
    } else if (updater) {
      setInstalling(true);
      setInstallFailed(false);
      if (!(await updater.install().catch(() => false))) {
        setInstalling(false);
        setInstallFailed(true);
      }
    }
  };

  return (
    <section
      ref={card}
      tabIndex={-1}
      className={`update-notice is-${placement}`}
      data-phase={phase}
      data-important={important || undefined}
      data-update-version={version}
      aria-label={label}
    >
      <div className="update-copy">
        <div className="update-heading">
          <span className="update-mark" aria-hidden="true" key={phase}>
            {verifying || retrying ? (
              <span className="spin" />
            ) : (
              <Icon
                name={
                  failed
                    ? "info"
                    : downloading || active
                      ? "download"
                      : offered || (mobileReady && !downloaded)
                        ? "arrowUp"
                        : web
                          ? "sparkles"
                          : "check"
                }
              />
            )}
          </span>
          <span className="update-title">
            <strong role="status">{title}</strong>
            {version && !version.startsWith("0.0.0") ? <span className="num">v{version}</span> : null}
          </span>
          {!needsRecheck && !active && checkAgain}
          {!settings ? (
            <>
              <button
                type="button"
                className="ibtn"
                aria-label={t("set.about")}
                data-tip={t("set.about")}
                disabled={busy && !downloading && !active}
                onClick={() => api.openSettings("about", "set.desktop.updates")}
              >
                <Icon name="gear" cls="sm" />
              </button>
              <button
                type="button"
                className="ibtn"
                aria-label={t("updater.collapse")}
                data-tip={t("updater.collapse")}
                disabled={busy && !downloading && !active}
                onClick={() => {
                  minimize(release);
                  requestAnimationFrame(() => expand.current?.focus({ preventScroll: true }));
                }}
              >
                <Icon name="minus" cls="sm" />
              </button>
            </>
          ) : null}
        </div>
        {summary && !apk ? <p className="update-summary">{summary}</p> : null}
        {hosted && hosted.notes.length > 1 && (
          <Disclosure summary={t("updater.notes")}>
            {hosted.notes.slice(1).map((note) => (
              <p key={note.en}>{note[locale]}</p>
            ))}
          </Disclosure>
        )}
        {active ? (
          <p className="update-stats num">
            {formatSize(active.bytes, language)} / {formatSize(active.total, language)}
            {active.waiting || active.stalled ? (
              <span role="status">{t(active.waiting ? "updater.waiting" : "updater.stalled")}</span>
            ) : null}
          </p>
        ) : downloaded ? (
          <p className="update-summary">{t("updater.savedApk", { name: apk.name })}</p>
        ) : apkFailed ? (
          <p className="update-warning" role="alert">
            {t(apk.phase === "invalid" ? "maintenance.integrity" : "updater.downloadFailed")}
          </p>
        ) : savedLabel && !failedInstall ? (
          <p className={failed ? "update-warning" : "update-stats"} role={failed ? "alert" : "status"}>
            {savedLabel}
          </p>
        ) : warnDirty || failed ? (
          <p className="update-warning" role="alert">
            {failedInstall
              ? upgradeAttempt?.message || t("updater.applyFailed")
              : desktop?.downloadFailure === "unavailable"
                ? desktop.message || t("updater.downloadFailed")
                : needsRecheck
                  ? t("maintenance.integrity")
                  : t(offered ? "updater.downloadFailed" : warnDirty ? "updater.unsaved" : "updater.applyFailed")}
          </p>
        ) : deferredHere ? (
          <p role="status" className="update-muted">
            <Icon name="check" cls="xs" />
            {t("updater.remindersOff")}
          </p>
        ) : transfer ? (
          <p className="update-stats num">
            {formatSize(transfer.transferred, language)} / {formatSize(transfer.total, language)}
            {transfer.bytesPerSecond ? <span>{formatSize(transfer.bytesPerSecond, language, true)}</span> : null}
          </p>
        ) : verifying ? null : !summary || settings || (!offered && !downloading) || web ? (
          <p>{effect}</p>
        ) : null}
      </div>
      <div className="update-actions">
        {active ? (
          <button type="button" className="btn ghost" onClick={api.platform.mobileUpdates?.cancelDownload}>
            {t("common.cancel")}
          </button>
        ) : downloaded && mobileReady && mobile.channel === "nightly" ? (
          <OpenDownloads />
        ) : mobileReady ? (
          <button type="button" className="release-notes" onClick={api.platform.mobileUpdates?.openWebsite}>
            {t("updater.openDownload")} <Icon name="externalLink" cls="xs" />
          </button>
        ) : (
          <ReleaseNotes
            version={version}
            hosted={hosted}
            nightly={desktop?.channel === "nightly" || web?.release?.channel === "nightly"}
            currentSha={upgradeAttempt?.source.sha || api.platform.buildSha}
            targetSha={web?.release?.revision || desktop?.availableBuildSha || upgradeAttempt?.target.sha}
          />
        )}
        {verifying ? (
          <span className="update-percent num">{size}</span>
        ) : downloading || active ? (
          <div className="update-transfer">
            <div
              className="desk-upd-progress"
              role="progressbar"
              aria-label={t("set.desktop.updates")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
            >
              <span className="desk-upd-progress-fill" style={{ transform: `scaleX(${progress / 100})` }} />
            </div>
            <span className="update-percent num">{formatNumber(progress / 100, language, { style: "percent" })}</span>
          </div>
        ) : (
          <div className="update-choices">
            {mobileReady && !mobile.skipped && api.platform.mobileUpdates?.skip ? (
              <button type="button" className="btn ghost" disabled={busy} onClick={skip}>
                {t("updater.skipVersion")}
              </button>
            ) : null}
            {canDefer ? (
              <button type="button" className="btn ghost" disabled={busy} onClick={later}>
                {t("updater.later")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary"
              disabled={busy || (needsRecheck ? !updater : offered ? !updater?.download : !mobileReady && dirty)}
              aria-busy={busy || undefined}
              onClick={apply}
            >
              {busy ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <Icon
                  name={
                    mobileReady
                      ? downloaded || (mobile.source === "store" && !apkFailed)
                        ? "externalLink"
                        : "download"
                      : offered && !needsRecheck
                        ? "download"
                        : "reload"
                  }
                  cls="xs"
                />
              )}
              {t(
                mobileAction() ??
                  (busy
                    ? "updater.applying"
                    : needsRecheck
                      ? "updater.check"
                      : savedLabel
                        ? "updater.resumeDownload"
                        : failed
                          ? "common.retry"
                          : offered
                            ? "common.download"
                            : web
                              ? "updater.refresh"
                              : "updater.restartToUpdate"),
              )}
              {offered && !needsRecheck && !savedLabel && size ? <span className="update-size num">{size}</span> : null}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
