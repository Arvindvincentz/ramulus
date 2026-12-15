// Settings › About & updates: app version, Desktop auto-updater, changelog highlights, and help resources.
import { isOfficialWebAppHost, RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { BRAND_MARK_BRANCH_PATH } from "../brand-mark.ts";
import { formatUserError } from "../errors.ts";
import { useLocale, useT } from "../i18n.tsx";
import { BrandMark, Icon } from "../icons.tsx";
import type { DesktopShellPreferences, DesktopUpdateMode, DesktopUpdateStatus } from "../platform.ts";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { ReleaseNotes, UpdateNotice, useWebUpdate } from "../shell/UpdateNotice.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardFooter, WizardHead, WizardStep } from "../ui/Wizard.tsx";
import { PageHead, Row, Seg, SetSection } from "./controls.tsx";
import type { SettingPageId } from "./registry.ts";

const ABOUT_PREFS_CACHE = new WeakMap<object, DesktopShellPreferences>();
const ABOUT_UPDATE_STATUS_CACHE = new WeakMap<object, DesktopUpdateStatus>();
const PAUSE_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function isAlreadyOnOfficialWebApp(): boolean {
  if (typeof window === "undefined") return false;
  return isOfficialWebAppHost(window.location?.hostname);
}

// A small landscape echoes the branch on the installed app icon. All colors
// come from the active palette, including the change from daylight to dusk.
function ReleaseLandscape() {
  return (
    <svg className="about-landscape" aria-hidden="true" viewBox="0 0 340 116" preserveAspectRatio="xMaxYMax meet">
      <circle className="release-sun" cx="205" cy="44" r="21" />
      <g className="release-moon" fill="currentColor">
        <path d="M209 23a21 21 0 1 0 16 31 22 22 0 0 1-16-31Z" />
        <path d="M248 14q0 5 5 5-5 0-5 5 0-5-5-5 5 0 5-5M165 33q0 4 4 4-4 0-4 4 0-4-4-4 4 0 4-4" />
        <circle cx="226" cy="33" r="1.6" />
        <circle cx="301" cy="19" r="1.2" />
      </g>
      <g fill="currentColor">
        <path opacity=".1" d="M0 116C49 112 68 54 136 74S263 37 340 44V116Z" />
        <path opacity=".17" d="M0 116C65 116 94 42 182 78S294 99 340 65V116Z" />
        <path opacity=".24" d="M54 116C138 115 166 94 212 80S288 58 340 83V116Z" />
        <path opacity=".26" d="M119 116C170 89 199 91 243 98S310 99 340 91V116Z" />
        <path transform="translate(250 23.5) scale(.56)" opacity=".82" d={BRAND_MARK_BRANCH_PATH} />
        <path transform="translate(305 52) rotate(13) scale(.29)" opacity=".66" d={BRAND_MARK_BRANCH_PATH} />
      </g>
    </svg>
  );
}

export function AboutPage({
  onNavigate,
}: {
  onNavigate?: ((id: SettingPageId, key?: string) => void) | undefined;
} = {}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const desktop = api.platform.desktop;
  const web = useWebUpdate();
  const onOfficialWebApp = api.platform.kind === "web" && isAlreadyOnOfficialWebApp();
  const websiteUrl = ramulusSiteUrl("/", locale);
  const docsUrl = ramulusSiteUrl("/docs/", locale);
  const cloudUrl = ramulusSiteUrl("/cloud/", locale);
  const securityUrl = ramulusSiteUrl("/security/", locale);
  const privacyUrl = ramulusSiteUrl("/privacy/", locale);
  const termsUrl = ramulusSiteUrl("/terms/", locale);
  const cachedPrefs = desktop ? ABOUT_PREFS_CACHE.get(desktop) : undefined;
  const cachedStatus = desktop ? (ABOUT_UPDATE_STATUS_CACHE.get(desktop) ?? null) : null;

  const [updatePrefs, setUpdatePrefs] = useState(cachedPrefs);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [savedSetting, setSavedSetting] = useState<string>();
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(cachedStatus);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const mountedRef = useRef(true);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    let receivedStatus = false;
    void desktop
      .getPreferences()
      .then((initial) => {
        if (!alive) return;
        ABOUT_PREFS_CACHE.set(desktop, initial);
        setUpdatePrefs(initial);
      })
      .catch(() => {});
    void desktop.updater
      .status()
      .then((st) => {
        if (alive && !receivedStatus) {
          ABOUT_UPDATE_STATUS_CACHE.set(desktop, st);
          setUpdateStatus(st);
        }
      })
      .catch(() => {});
    const unsub = desktop.updater.onStatus((next) => {
      receivedStatus = true;
      if (alive) {
        ABOUT_UPDATE_STATUS_CACHE.set(desktop, next);
        setUpdateStatus(next);
      }
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [desktop]);

  const saveUpdatePreference = async (key: string, patch: Partial<DesktopShellPreferences>) => {
    if (!desktop || savingPrefs) return;
    setSavingPrefs(true);
    try {
      const res = await desktop.setPreferences(patch);
      if (!mountedRef.current) return;
      ABOUT_PREFS_CACHE.set(desktop, res.prefs);
      setUpdatePrefs(res.prefs);
      triggerHaptic(api.platform, api.ui, "selection");
      setSavedSetting(key);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setSavedSetting(undefined), 1600);
    } catch (err) {
      if (mountedRef.current) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      }
    } finally {
      if (mountedRef.current) setSavingPrefs(false);
    }
  };

  const handleCheckUpdates = async () => {
    if (!desktop || checkingUpdate || updateStatus?.state === "checking" || updateStatus?.state === "downloading") {
      return;
    }
    setCheckingUpdate(true);
    try {
      const next = await desktop.updater.check();
      if (mountedRef.current) setUpdateStatus(next);
    } catch (err) {
      if (mountedRef.current) {
        api.overlays.toast(t("updater.error", { message: formatUserError(err, t) }), { kind: "err" });
      }
    } finally {
      if (mountedRef.current) setCheckingUpdate(false);
    }
  };

  const currentVersion = (updateStatus?.currentVersion ?? "").replace(/^v/i, "");
  const hosted = api.platform.webRelease;
  const version = currentVersion || hosted?.version || import.meta.env?.VITE_RAMULUS_RELEASE_VERSION || "0.1.0";
  const buildSha =
    typeof import.meta.env?.VITE_RAMULUS_BUILD_SHA === "string" ? import.meta.env.VITE_RAMULUS_BUILD_SHA.trim() : "";
  const versionLabel = !hosted && buildSha && buildSha !== "dev" ? `v${version} · ${buildSha}` : `v${version}`;

  const updState = updateStatus?.state ?? "idle";
  const paused = (updatePrefs?.updatePausedUntil ?? 0) > Date.now();
  const prefsDisabled = !updatePrefs || savingPrefs || updState === "unsupported";
  const pending =
    Boolean(web?.release) || updState === "downloaded" || updState === "available" || updState === "downloading";
  const checking = web?.state === "checking" || updState === "checking" || checkingUpdate;
  const checkFailed = web?.state === "checkFailed" || updState === "error";
  const upToDate = web?.state === "current" || updState === "not_available";
  const mode = updatePrefs?.updateMode ?? "notify";
  const pauseEnd = updatePrefs?.updatePausedUntil;
  const statusText = (() => {
    if (web?.state === "checking") return t("updater.checking");
    if (web?.state === "checkFailed") return t("updater.errorGeneric");
    if (web?.state === "current") return t("updater.upToDate");
    switch (updState) {
      case "checking":
        return t("updater.checking");
      case "not_available":
        return t("updater.upToDate");
      case "unsupported":
        return updateStatus?.message || t("updater.unsupported");
      case "error":
        return t("updater.errorGeneric");
      default:
        return null;
    }
  })();

  const checkedAt = updateStatus?.checkedAt;
  const checkedLabel = checkedAt
    ? t("updater.lastChecked", {
        date: new Intl.DateTimeFormat(locale, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }).format(checkedAt),
      })
    : null;

  const openChangelog = () => {
    api.overlays.dialog(
      (close) => (
        <div className="wiz-form">
          <WizardStep stepKey="changelog">
            <WizardHead title={t("about.changelogDialogTitle")} sub={`v${version}`} />
            <ul className="about-changelog-list">
              {hosted ? (
                hosted.notes.map((note) => <li key={note.en}>{note[locale.startsWith("zh") ? "zh-CN" : "en"]}</li>)
              ) : (
                <>
                  <li>{t("about.changelogItem1")}</li>
                  <li>{t("about.changelogItem2")}</li>
                  <li>{t("about.changelogItem4")}</li>
                </>
              )}
            </ul>
            <ReleaseNotes version={version} hosted={hosted} />
          </WizardStep>
          <WizardFooter primaryLabel={t("wizard.done")} primaryType="button" onPrimary={close} />
        </div>
      ),
      { title: t("about.changelogTitle"), cls: "wiz" },
    );
  };

  return (
    <>
      <PageHead title={t("set.about")} />
      <section className="about-release" data-setting="about.versionSection" aria-label={t("about.versionSection")}>
        <div className="about-installed" data-setting="about.version" tabIndex={-1}>
          <ReleaseLandscape />
          <BrandMark size={54} />
          <div className="about-build">
            <strong>
              Ramulus <span className="num">{versionLabel}</span>
            </strong>
            <div className="about-build-meta">
              <span>
                {t(`about.platform.${api.platform.kind}`)}
                {hosted && ` · ${hosted.revision.slice(0, 8)}`}
              </span>
              {(!hosted || hosted.notes.length > 0) && (
                <button
                  type="button"
                  className="about-highlights"
                  data-setting="about.changelogTitle"
                  onClick={openChangelog}
                >
                  {t("about.changelogOpen")}
                  <Icon name="chev" cls="xs" />
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="about-update" data-setting="set.desktop.updates" tabIndex={-1}>
          {pending ? (
            <UpdateNotice
              placement="settings"
              desktopStatus={updateStatus}
              checkAgain={
                updState === "available" ? (
                  <button
                    type="button"
                    className="update-recheck"
                    aria-label={t("updater.check")}
                    data-tip={t("updater.check")}
                    disabled={checking}
                    onClick={handleCheckUpdates}
                  >
                    {checkedLabel && <span>{checkedLabel}</span>}
                    <Icon name="reload" cls="sm" />
                  </button>
                ) : undefined
              }
            />
          ) : (
            <div
              className="about-update-row"
              data-error={checkFailed || undefined}
              data-current={upToDate || undefined}
            >
              <div className="about-update-info">
                {statusText && (
                  <div className="about-update-status" role="status">
                    {checking ? <span className="spin" /> : <Icon name={upToDate ? "check" : "info"} cls="sm" />}
                    <span>{statusText}</span>
                  </div>
                )}
                {checkedLabel && !checking && <span className="about-checked">{checkedLabel}</span>}
                {checkFailed && updateStatus?.message && (
                  <Disclosure summary={t("error.details")}>{updateStatus.message}</Disclosure>
                )}
                {!statusText && !checkedLabel && <ReleaseNotes version={version} hosted={hosted} />}
              </div>
              {(web || desktop) && updState !== "unsupported" && (
                <button
                  type="button"
                  className="btn"
                  disabled={checking}
                  aria-busy={checking || undefined}
                  onClick={web ? api.platform.webUpdates?.check : handleCheckUpdates}
                >
                  <Icon name="reload" cls="xs" />
                  {t(checkFailed ? "common.retry" : "updater.check")}
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      {desktop && updState !== "unsupported" ? (
        <SetSection setting="about.updatePreferences" title={t("set.desktop.updates")}>
          <Row
            setting="set.desktop.updateMode"
            title={t("set.desktop.updateMode")}
            sub={t(
              mode === "manual" ? "updater.manualHint" : mode === "notify" ? "updater.notifyHint" : "updater.autoHint",
            )}
            saved={savedSetting === "mode"}
          >
            <Seg<DesktopUpdateMode>
              label={t("set.desktop.updateMode")}
              value={mode}
              disabled={prefsDisabled}
              options={[
                ["auto", t("set.desktop.updateAuto")],
                ["notify", t("set.desktop.updateNotify")],
                ["manual", t("set.desktop.updateManual")],
              ]}
              onChange={(updateMode) => void saveUpdatePreference("mode", { updateMode })}
            />
          </Row>
          <Row
            setting="set.desktop.updateChannel"
            title={t("set.desktop.updateChannel")}
            sub={t(updatePrefs?.updateChannel === "beta" ? "updater.betaHint" : "updater.stableHint")}
            saved={savedSetting === "channel"}
          >
            <Seg<DesktopShellPreferences["updateChannel"]>
              label={t("set.desktop.updateChannel")}
              value={updatePrefs?.updateChannel ?? "stable"}
              disabled={prefsDisabled}
              options={[
                ["stable", t("set.desktop.channelStable")],
                ["beta", t("set.desktop.channelBeta")],
              ]}
              onChange={(updateChannel) => void saveUpdatePreference("channel", { updateChannel })}
            />
          </Row>
          {paused || updatePrefs?.updateMode !== "manual" ? (
            <Row
              title={t("set.desktop.updatePause")}
              sub={
                paused && pauseEnd
                  ? t("updater.pausedUntil", {
                      date: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
                        pauseEnd,
                      ),
                    })
                  : null
              }
              saved={savedSetting === "pause"}
            >
              <button
                type="button"
                className="btn sm"
                disabled={prefsDisabled}
                onClick={() =>
                  void saveUpdatePreference("pause", {
                    updatePausedUntil: paused ? 0 : Date.now() + PAUSE_DURATION_MS,
                  })
                }
              >
                {t(paused ? "set.desktop.updateResume" : "set.desktop.updatePauseWeek")}
              </button>
            </Row>
          ) : null}
        </SetSection>
      ) : null}

      <SetSection setting="about.helpSection" title={t("about.helpSection")}>
        <Row setting="about.shortcutsTitle" title={t("about.shortcutsTitle")} sub={t("about.shortcutsSub")}>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              api.ui.getState().set(() => ({ settings: null, settingsTarget: null }));
              api.openCheatsheet();
            }}
          >
            <Icon name="keyboard" cls="xs" />
            {t("about.shortcutsOpen")}
          </button>
        </Row>

        <Row setting="about.diagnosticsTitle" title={t("about.diagnosticsTitle")} sub={t("about.diagnosticsSub")}>
          <button type="button" className="btn sm" onClick={() => onNavigate?.("system", "sys.diag.section")}>
            <Icon name="checks" cls="xs" />
            {t("about.diagnosticsOpen")}
          </button>
        </Row>

        {api.platform.kind !== "mobile" ? (
          <Row setting="about.cliTitle" title={t("about.cliTitle")} sub={t("about.cliSub")}>
            <button type="button" className="btn sm" onClick={() => onNavigate?.("system", "sys.cli.section")}>
              <Icon name="term" cls="xs" />
              {t("about.cliOpen")}
            </button>
          </Row>
        ) : null}
      </SetSection>

      <SetSection setting="about.officialSection" title={t("about.officialSection")}>
        <div className="about-resources-grid">
          <button
            type="button"
            className="about-resource-card"
            data-setting="about.websiteTitle"
            onClick={() => openExternalUrl(websiteUrl, api.platform)}
          >
            <span className="about-resource-ic" aria-hidden="true">
              <Icon name="globe" cls="sm" />
            </span>
            <span className="about-resource-copy">
              <span className="about-resource-head">
                <b>{t("about.websiteTitle")}</b>
                <span className="about-resource-host">ramulus.dev</span>
              </span>
              <small>{t("about.websiteSub")}</small>
            </span>
            <Icon name="externalLink" cls="xs about-resource-ext" />
          </button>

          <button
            type="button"
            className="about-resource-card"
            data-setting="about.docsTitle"
            onClick={() => openExternalUrl(docsUrl, api.platform)}
          >
            <span className="about-resource-ic" aria-hidden="true">
              <Icon name="wiki" cls="sm" />
            </span>
            <span className="about-resource-copy">
              <span className="about-resource-head">
                <b>{t("about.docsTitle")}</b>
                <span className="about-resource-host">ramulus.dev/docs</span>
              </span>
              <small>{t("about.docsSub")}</small>
            </span>
            <Icon name="externalLink" cls="xs about-resource-ext" />
          </button>

          <button
            type="button"
            className="about-resource-card"
            data-setting="about.cloudTitle"
            onClick={() => openExternalUrl(cloudUrl, api.platform)}
          >
            <span className="about-resource-ic" aria-hidden="true">
              <Icon name="sparkles" cls="sm" />
            </span>
            <span className="about-resource-copy">
              <span className="about-resource-head">
                <b>{t("about.cloudTitle")}</b>
                <span className="about-resource-host">ramulus.dev/cloud</span>
              </span>
              <small>{t("about.cloudSub")}</small>
            </span>
            <Icon name="externalLink" cls="xs about-resource-ext" />
          </button>

          {!onOfficialWebApp ? (
            <button
              type="button"
              className="about-resource-card"
              data-setting="about.webAppTitle"
              onClick={() => openExternalUrl(RAMULUS_URLS.webApp, api.platform)}
            >
              <span className="about-resource-ic" aria-hidden="true">
                <Icon name="monitor" cls="sm" />
              </span>
              <span className="about-resource-copy">
                <span className="about-resource-head">
                  <b>{t("about.webAppTitle")}</b>
                  <span className="about-resource-host">ramulus.app</span>
                </span>
                <small>{t("about.webAppSub")}</small>
              </span>
              <Icon name="externalLink" cls="xs about-resource-ext" />
            </button>
          ) : null}

          <button
            type="button"
            className="about-resource-card"
            data-setting="about.sourceTitle"
            onClick={() => openExternalUrl(RAMULUS_URLS.github, api.platform)}
          >
            <span className="about-resource-ic" aria-hidden="true">
              <Icon name="code" cls="sm" />
            </span>
            <span className="about-resource-copy">
              <span className="about-resource-head">
                <b>{t("about.githubOpen")}</b>
                <span className="about-resource-host">github.com</span>
              </span>
              <small>{t("about.sourceSub")}</small>
            </span>
            <Icon name="externalLink" cls="xs about-resource-ext" />
          </button>

          <button
            type="button"
            className="about-resource-card"
            onClick={() => openExternalUrl(RAMULUS_URLS.githubIssues, api.platform)}
          >
            <span className="about-resource-ic" aria-hidden="true">
              <Icon name="comment" cls="sm" />
            </span>
            <span className="about-resource-copy">
              <span className="about-resource-head">
                <b>{t("about.issueOpen")}</b>
                <span className="about-resource-host">Issues</span>
              </span>
              <small>{t("about.issueSub")}</small>
            </span>
            <Icon name="externalLink" cls="xs about-resource-ext" />
          </button>
        </div>

        <Row cls="is-remote-stack" setting="about.legalTitle" title={t("about.legalTitle")} sub={t("about.legalSub")}>
          <div className="desk-upd-ctl">
            <button type="button" className="btn sm ghost" onClick={() => openExternalUrl(securityUrl, api.platform)}>
              <Icon name="shield" cls="xs" />
              <span>{t("about.security")}</span>
            </button>
            <button type="button" className="btn sm ghost" onClick={() => openExternalUrl(privacyUrl, api.platform)}>
              <Icon name="lock" cls="xs" />
              <span>{t("cloudAccount.privacy")}</span>
            </button>
            <button type="button" className="btn sm ghost" onClick={() => openExternalUrl(termsUrl, api.platform)}>
              <Icon name="file" cls="xs" />
              <span>{t("cloudAccount.terms")}</span>
            </button>
          </div>
        </Row>
      </SetSection>
    </>
  );
}
