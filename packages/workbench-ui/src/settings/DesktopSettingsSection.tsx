// Settings › General › Desktop App: tray residency, launch at login, and global Quick Entry shortcut.
import { useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { DesktopShellPreferences } from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { isMacPlatform } from "../state/shortcuts.ts";
import { Row, SetSection } from "./controls.tsx";

const DEFAULT_DESKTOP_PREFS: DesktopShellPreferences = {
  closeToTray: true,
  launchAtLogin: false,
  quickEntryShortcut: isMacPlatform() ? "Option+Space" : "Ctrl+Alt+Space",
  updateChannel: "stable",
  showTrayCount: true,
  autoUpgradeLocalHost: true,
};

const DESKTOP_PREFS_CACHE = new WeakMap<object, DesktopShellPreferences>();

export function DesktopSettingsSection() {
  const api = useShell();
  const t = useT();
  const desktop = api.platform.desktop;
  const cachedPrefs = desktop ? DESKTOP_PREFS_CACHE.get(desktop) : undefined;

  const [prefs, setPrefs] = useState<DesktopShellPreferences>(cachedPrefs ?? DEFAULT_DESKTOP_PREFS);
  const [loaded, setLoaded] = useState(Boolean(cachedPrefs));
  const [shortcutDraft, setShortcutDraft] = useState((cachedPrefs ?? DEFAULT_DESKTOP_PREFS).quickEntryShortcut);
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const flashSaved = (key: string) => {
    setSavedKey(key);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setSavedKey(null);
    }, 1600);
  };

  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    void desktop
      .getPreferences()
      .then((initial) => {
        if (!alive) return;
        DESKTOP_PREFS_CACHE.set(desktop, initial);
        setPrefs(initial);
        setShortcutDraft(initial.quickEntryShortcut);
        setLoaded(true);
      })
      .catch(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [desktop]);

  if (!desktop) return null;

  const patchPreferences = async (patch: Partial<DesktopShellPreferences>, key: string) => {
    if (savingKey) return;
    setSavingKey(key);
    if (key === "shortcut") setShortcutError(null);
    try {
      const res = await desktop.setPreferences(patch);
      if (!mountedRef.current) return;
      DESKTOP_PREFS_CACHE.set(desktop, res.prefs);
      setPrefs(res.prefs);
      if (patch.quickEntryShortcut !== undefined) {
        setShortcutDraft(res.prefs.quickEntryShortcut);
      }
      if (res.shortcutRegistered === false || res.shortcutError) {
        setShortcutError(res.shortcutError || t("err.generic"));
      } else {
        if (key === "shortcut") {
          setShortcutError(null);
          api.overlays.toast(t("set.desktop.shortcutSaved"), { kind: "ok" });
        }
        triggerHaptic(api.platform, api.ui, "selection");
        flashSaved(key);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserError(err, t);
      if (key === "shortcut") setShortcutError(msg);
      else api.overlays.toast(msg, { kind: "err" });
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const applyShortcut = () => {
    const trimmed = shortcutDraft.trim();
    if (!trimmed) return;
    void patchPreferences({ quickEntryShortcut: trimmed }, "shortcut");
  };

  return (
    <SetSection setting="set.desktop.section" title={t("set.desktop.section")}>
      <Row
        setting="set.desktop.closeToTray"
        title={t("set.desktop.closeToTray")}
        sub={t("set.desktop.closeToTraySub")}
        saved={savedKey === "tray"}
      >
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={prefs.closeToTray}
          aria-label={t("set.desktop.closeToTray")}
          disabled={!loaded || savingKey !== null}
          onClick={() => void patchPreferences({ closeToTray: !prefs.closeToTray }, "tray")}
        />
      </Row>
      <Row
        setting="set.desktop.launchAtLogin"
        title={t("set.desktop.launchAtLogin")}
        sub={t("set.desktop.launchAtLoginSub")}
        saved={savedKey === "login"}
      >
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={prefs.launchAtLogin}
          aria-label={t("set.desktop.launchAtLogin")}
          disabled={!loaded || savingKey !== null}
          onClick={() => void patchPreferences({ launchAtLogin: !prefs.launchAtLogin }, "login")}
        />
      </Row>

      <Row
        setting="set.desktop.quickEntryShortcut"
        title={t("set.desktop.quickEntryShortcut")}
        sub={t("set.desktop.quickEntryShortcutSub", { shortcut: DEFAULT_DESKTOP_PREFS.quickEntryShortcut })}
        saved={savedKey === "shortcut"}
        extra={
          shortcutError ? (
            <div className="set-note warn desk-shortcut-warn" role="alert">
              <Icon name="info" cls="sm" />
              <span>{t("set.desktop.shortcutConflict", { message: shortcutError })}</span>
            </div>
          ) : null
        }
      >
        <div className="desk-shortcut-ctl">
          <input
            type="text"
            className="input mono desk-shortcut-input"
            value={shortcutDraft}
            placeholder={t("set.desktop.quickEntryPlaceholder", { shortcut: DEFAULT_DESKTOP_PREFS.quickEntryShortcut })}
            aria-label={t("set.desktop.quickEntryShortcut")}
            disabled={!loaded || savingKey === "shortcut"}
            onChange={(e) => {
              setShortcutDraft(e.currentTarget.value);
              if (shortcutError) setShortcutError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                applyShortcut();
              }
            }}
          />
          <button
            type="button"
            className="btn sm primary"
            disabled={!loaded || savingKey !== null || !shortcutDraft.trim()}
            onClick={applyShortcut}
          >
            {savingKey === "shortcut" ? <span className="spin" aria-hidden="true" /> : null}
            <span>{t("set.desktop.applyShortcut")}</span>
          </button>
          <button type="button" className="btn sm ghost" onClick={() => void desktop.openQuickEntry().catch(() => {})}>
            <Icon name="sparkles" cls="xs" />
            <span>{t("set.desktop.testQuickEntry")}</span>
          </button>
        </div>
      </Row>
    </SetSection>
  );
}
