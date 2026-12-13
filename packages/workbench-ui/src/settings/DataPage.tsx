// Settings › Sync & data: unified home for cross-device preference sync,
// local preference snapshot export/import/reset, ChatGPT/Claude import, encrypted Host backups, and scheduled backups.
import { getLocaleMeta } from "@ramulus/i18n/runtime";
import { type ChangeEvent, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { isCloudE2eePreferencesActive, useCloudAccountState } from "../model/use-cloud-account.ts";
import { resolvePreferencesSyncTarget, syncPreferencesNow } from "../model/use-prefs-sync.ts";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { defaultPrefs, exportPreferencesBundle, type Prefs, parsePreferencesBundle, useUi } from "../state/ui-store.ts";
import { CloudSyncCard } from "./CloudSyncCard.tsx";
import { PageHead, Row, Seg, SetSection, useSavedFlash } from "./controls.tsx";
import { DataSettingsSection } from "./DataSettingsSection.tsx";

export function DataPage() {
  const api = useShell();
  const t = useT();
  const prefs = useUi((s) => s.prefs);
  const [saved, markSaved] = useSavedFlash();
  const connection = useHostTree((s) => s.connection);
  const hostInfo = useHostTree((s) => s.host);
  const hostSources = useHostTree((s) => s.hostSources);
  const cloudAcct = useCloudAccountState();
  const e2eePrefsManaged = cloudAcct.syncState === "unlocked" && isCloudE2eePreferencesActive();
  const syncTarget = resolvePreferencesSyncTarget({ connection, host: hostInfo, hostSources }, prefs.syncHostId);
  const live = syncTarget.live;
  const syncHostLabel = syncTarget.hostName ?? "Host";
  const remoteSyncCandidates =
    hostSources && !hostSources.some((s) => s.local) ? hostSources.filter((s) => s.enabled) : [];
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const hasLocalHost = !isRemoteOnly && (!hostSources || hostSources.some((s) => s.local));
  const importInputRef = useRef<HTMLInputElement>(null);
  const [syncing, setSyncing] = useState(false);

  const setPrefs = (patch: Partial<Prefs>) => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...patch } }));

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await syncPreferencesNow(api.host, api.ui);
      api.overlays.toast(t("set.sync.done"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(t("set.sync.failed", { message: err instanceof Error ? err.message : String(err) }), {
        kind: "err",
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleExport = () => {
    const bundle = exportPreferencesBundle(api.ui.getState().prefs, api.ui.getState().browserData.settings);
    const json = JSON.stringify(bundle, null, 2);
    const stamp = new Date().toISOString().slice(0, 10);
    void saveClientFile(
      {
        filename: `ramulus-preferences-${stamp}.json`,
        text: json,
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("set.backup.exportDone"), { kind: "ok" });
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const text = await file.text().catch(() => "");
    const parsed = parsePreferencesBundle(text, api.ui.getState().prefs);
    if (!parsed) {
      api.overlays.toast(t("set.backup.importInvalid"), { kind: "err" });
      return;
    }
    const importedLangLabel =
      parsed.summary.locale === "system" ? t("locale.system") : getLocaleMeta(parsed.summary.locale).autonym;
    const details = [
      `${t("set.general.language")}: ${importedLangLabel}`,
      `${t("appearance.theme")}: ${t(`appearance.palette.${parsed.summary.theme}`)}${
        parsed.summary.darkTheme ? ` / ${t(`appearance.palette.${parsed.summary.darkTheme}`)}` : ""
      }`,
      parsed.summary.customThemesCount > 0
        ? `${t("set.appearance.customThemes")}: ${parsed.summary.customThemesCount}`
        : null,
      parsed.summary.customShortcutsCount > 0 ? `${t("set.keys")}: ${parsed.summary.customShortcutsCount}` : null,
      parsed.summary.hasAccent ? t("set.appearance.accent") : null,
      parsed.summary.hasRailCustomization ? t("set.rail.section") : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const ok = await api.overlays.confirm({
      title: t("set.backup.importTitle"),
      body: details || t("set.backup.importSub"),
      ok: t("set.backup.importConfirm"),
    });
    if (!ok) return;
    api.ui.getState().set((s) => ({
      prefs: parsed.prefs,
      ...(parsed.browserSettings ? { browserData: { ...s.browserData, settings: parsed.browserSettings } } : {}),
    }));
    api.overlays.toast(t("set.backup.importDone"), { kind: "ok" });
  };

  const handleResetAll = async () => {
    const ok = await api.overlays.confirm({
      title: t("set.backup.resetAllTitle"),
      body: t("set.backup.resetAllBody"),
      ok: t("set.backup.resetAll"),
      danger: true,
    });
    if (!ok) return;
    api.ui.getState().set(() => ({ prefs: { ...defaultPrefs(), prefsUpdatedAt: Date.now() } }));
    api.overlays.toast(t("set.backup.resetAllDone"), { kind: "ok" });
  };

  return (
    <>
      <PageHead title={t("set.data")} lead={t("set.data.lead")} />

      <div className="set-section">
        <CloudSyncCard />
      </div>

      <SetSection setting="set.sync.section" title={t("set.sync.section")}>
        {e2eePrefsManaged ? (
          <Row setting="set.sync.enable" title={t("set.sync.enable")} sub={t("set.sync.managedByCloudSub")}>
            <span className="set-status ok">{t("cloudSync.unlockedBadge")}</span>
          </Row>
        ) : (
          <>
            <Row
              setting="set.sync.enable"
              title={t("set.sync.enable")}
              sub={
                prefs.syncEnabled
                  ? `${t("set.sync.enableSub")} · ${
                      live
                        ? t("set.sync.statusLive", { host: syncHostLabel })
                        : t("set.sync.statusLocal", { host: syncHostLabel })
                    }`
                  : t("set.sync.enableSub")
              }
              saved={saved === "sync"}
            >
              {prefs.syncEnabled ? (
                <button
                  type="button"
                  className="btn xs"
                  disabled={
                    !live || syncing || (!api.host.client.patchPreferences && !api.host.client.updatePreferences)
                  }
                  onClick={() => void handleSyncNow()}
                >
                  <Icon name="reload" cls="xs" />
                  {t("set.sync.now")}
                </button>
              ) : null}
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={prefs.syncEnabled}
                aria-label={t("set.sync.enable")}
                onClick={() => {
                  const nextEnabled = !prefs.syncEnabled;
                  setPrefs({
                    syncEnabled: nextEnabled,
                    ...(nextEnabled && !prefs.syncHostId && syncTarget.shouldPinHostId
                      ? { syncHostId: syncTarget.shouldPinHostId }
                      : {}),
                  });
                  markSaved("sync");
                }}
              />
            </Row>
            {prefs.syncEnabled && remoteSyncCandidates.length > 1 ? (
              <Row
                setting="set.sync.host"
                title={t("set.sync.host")}
                sub={t("set.sync.hostSub")}
                saved={saved === "syncHost"}
              >
                <Seg<string>
                  label={t("set.sync.host")}
                  value={syncTarget.hostId ?? ""}
                  options={remoteSyncCandidates.map((src) => [
                    src.host?.id ?? src.key,
                    src.alias ?? src.name ?? src.host?.name ?? src.key,
                  ])}
                  onChange={(hostId) => {
                    setPrefs({ syncHostId: hostId, prefsSyncRevision: 0, prefsSyncHostId: null });
                    markSaved("syncHost");
                  }}
                />
              </Row>
            ) : null}
          </>
        )}
      </SetSection>

      <SetSection setting="set.backup.localTools" title={t("set.backup.localTools")}>
        <Row setting="set.backup.export" title={t("set.backup.export")} sub={t("set.backup.exportSub")}>
          <button type="button" className="btn sm" onClick={handleExport}>
            <Icon name="download" cls="xs" />
            {t("set.backup.exportBtn")}
          </button>
        </Row>
        <Row setting="set.backup.import" title={t("set.backup.import")} sub={t("set.backup.importSub")}>
          <button type="button" className="btn sm" onClick={() => importInputRef.current?.click()}>
            <Icon name="importData" cls="xs" />
            {t("set.backup.importBtn")}
          </button>
        </Row>
        <Row setting="set.backup.resetAll" title={t("set.backup.resetAll")} sub={t("set.backup.resetAllSub")}>
          <button type="button" className="btn sm danger" onClick={() => void handleResetAll()}>
            <Icon name="reset" cls="xs" />
            {t("set.backup.resetAll")}
          </button>
        </Row>
      </SetSection>
      <input
        ref={importInputRef}
        type="file"
        accept=".json,application/json"
        style={{ display: "none" }}
        onChange={(e) => void handleImportFile(e)}
      />

      {hasLocalHost ? (
        <DataSettingsSection />
      ) : (
        <div className="set-note" role="note">
          <Icon name="info" cls="sm" />
          <span>{t("set.data.remoteOnlyNote")}</span>
        </div>
      )}
    </>
  );
}
