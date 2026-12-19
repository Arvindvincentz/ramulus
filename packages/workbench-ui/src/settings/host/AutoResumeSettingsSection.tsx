// Settings › Host › Auto-Resume after Disconnect:
// Visual policy cards (`WizardOptionCard`), trigger switches (`WizardToggleList`), and timing controls.
import {
  type AutoResumeMode,
  type AutoResumeSettings,
  DEFAULT_AUTO_RESUME_SETTINGS,
  sanitizeAutoResumeSettings,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { Row, Seg, SetSection } from "../controls.tsx";

const GRACE_OPTIONS: readonly { ms: number; labelKey: "instant" | "seconds"; n?: number }[] = [
  { ms: 0, labelKey: "instant" },
  { ms: 4_000, labelKey: "seconds", n: 4 },
  { ms: 10_000, labelKey: "seconds", n: 10 },
];

const FRESHNESS_OPTIONS: readonly { ms: number; key: "window30m" | "window2h" | "window12h" | "window24h" }[] = [
  { ms: 30 * 60_000, key: "window30m" },
  { ms: 2 * 3_600_000, key: "window2h" },
  { ms: 12 * 3_600_000, key: "window12h" },
  { ms: 24 * 3_600_000, key: "window24h" },
];

export function AutoResumeSettingsSection({
  connected,
  hostKey,
}: {
  connected: boolean;
  isPrimary?: boolean;
  hostKey?: string;
}) {
  const api = useShell();
  const t = useT();
  const hostAutoResume = useHostTree((s) =>
    hostKey && s.autoResumeSettingsByHost ? s.autoResumeSettingsByHost[hostKey] : s.autoResumeSettings,
  );
  const resolved = hostAutoResume ? sanitizeAutoResumeSettings(hostAutoResume) : { ...DEFAULT_AUTO_RESUME_SETTINGS };
  const [settings, setSettings] = useState<AutoResumeSettings>(resolved);
  const [savedFlash, setSavedFlash] = useState(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  const {
    mode,
    onHostRestart,
    onLiveDisconnect,
    freshnessWindowMs,
    graceDelayMs,
    maxAttempts,
    crashLoopWindowMs,
    maxConcurrent,
    allowExpiredContextCarry,
  } = resolved;

  useEffect(() => {
    setSettings({
      mode,
      onHostRestart,
      onLiveDisconnect,
      freshnessWindowMs,
      graceDelayMs,
      maxAttempts,
      crashLoopWindowMs,
      maxConcurrent,
      allowExpiredContextCarry,
    });
  }, [
    mode,
    onHostRestart,
    onLiveDisconnect,
    freshnessWindowMs,
    graceDelayMs,
    maxAttempts,
    crashLoopWindowMs,
    maxConcurrent,
    allowExpiredContextCarry,
  ]);

  const commit = (patch: Partial<AutoResumeSettings>) => {
    const next: AutoResumeSettings = { ...settings, ...patch };
    setSettings(next);
    if (!connected || !api.host.client.updateAutoResumeSettings) return;
    const seq = ++saveSeqRef.current;
    void api.host.client
      .updateAutoResumeSettings(next, undefined, hostKey ? { hostKey } : undefined)
      .then(() => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setSavedFlash(true);
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          if (mountedRef.current) setSavedFlash(false);
        }, 1600);
      })
      .catch((err) => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setSettings(resolved);
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      });
  };

  const setMode = (mode: AutoResumeMode) => commit({ mode });

  const modeDesc =
    settings.mode === "aggressive"
      ? t("set.host.autoResume.modeAggressiveDesc")
      : settings.mode === "safe"
        ? t("set.host.autoResume.modeSafeDesc")
        : t("set.host.autoResume.modeOffDesc");

  return (
    <SetSection
      setting="set.host.autoResume"
      title={t("set.host.autoResume")}
      actions={savedFlash ? <span className="set-status ok">{t("set.host.autoResume.saved")}</span> : undefined}
    >
      <Row title={t("set.host.autoResume.mode")} sub={modeDesc}>
        <Seg<AutoResumeMode>
          label={t("set.host.autoResume.mode")}
          value={settings.mode}
          disabled={!connected}
          options={[
            ["aggressive", t("set.host.autoResume.modeAggressive")],
            ["safe", t("set.host.autoResume.modeSafe")],
            ["off", t("set.host.autoResume.modeOff")],
          ]}
          onChange={(next) => setMode(next)}
        />
      </Row>

      {settings.mode !== "off" ? (
        <Disclosure variant="section" className="set-disc-in-group" summary={t("set.host.autoResume.advanced")}>
          <Row title={t("set.host.autoResume.onHostRestart")} sub={t("set.host.autoResume.onHostRestartDesc")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={settings.onHostRestart}
              aria-label={t("set.host.autoResume.onHostRestart")}
              disabled={!connected}
              onClick={() => commit({ onHostRestart: !settings.onHostRestart })}
            />
          </Row>
          <Row title={t("set.host.autoResume.onLiveDisconnect")} sub={t("set.host.autoResume.onLiveDisconnectDesc")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={settings.onLiveDisconnect}
              aria-label={t("set.host.autoResume.onLiveDisconnect")}
              disabled={!connected}
              onClick={() => commit({ onLiveDisconnect: !settings.onLiveDisconnect })}
            />
          </Row>
          <Row title={t("set.host.autoResume.expiredCarry")} sub={t("set.host.autoResume.expiredCarryDesc")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={settings.allowExpiredContextCarry}
              aria-label={t("set.host.autoResume.expiredCarry")}
              disabled={!connected}
              onClick={() => commit({ allowExpiredContextCarry: !settings.allowExpiredContextCarry })}
            />
          </Row>
          <Row title={t("set.host.autoResume.graceDelay")} sub={t("set.host.autoResume.graceDelaySub")}>
            <Seg<number>
              label={t("set.host.autoResume.graceDelay")}
              value={settings.graceDelayMs}
              disabled={!connected}
              options={GRACE_OPTIONS.map((opt) => [
                opt.ms,
                opt.labelKey === "instant"
                  ? t("set.host.autoResume.instant")
                  : t("set.host.autoResume.seconds", { n: opt.n ?? 0 }),
              ])}
              onChange={(ms) => commit({ graceDelayMs: ms })}
            />
          </Row>
          <Row title={t("set.host.autoResume.freshness")} sub={t("set.host.autoResume.freshnessSub")}>
            <Seg<number>
              label={t("set.host.autoResume.freshness")}
              value={settings.freshnessWindowMs}
              disabled={!connected}
              options={FRESHNESS_OPTIONS.map((opt) => [opt.ms, t(`set.host.autoResume.${opt.key}`)])}
              onChange={(ms) => commit({ freshnessWindowMs: ms })}
            />
          </Row>
          {settings.maxAttempts !== DEFAULT_AUTO_RESUME_SETTINGS.maxAttempts ? (
            <Row
              title={t("set.host.autoResume.maxAttempts")}
              sub={t("set.host.autoResume.times", { n: settings.maxAttempts })}
            >
              <button
                type="button"
                className="btn sm"
                disabled={!connected}
                onClick={() => commit({ maxAttempts: DEFAULT_AUTO_RESUME_SETTINGS.maxAttempts })}
              >
                {t("set.appearance.reset")}
              </button>
            </Row>
          ) : null}
        </Disclosure>
      ) : null}
    </SetSection>
  );
}
