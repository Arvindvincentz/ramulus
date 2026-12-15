// L2 Settings › Host › Ramulus Computer (5 visual groups + Adaptive Cursor live preview)
// and collapsed L3 Advanced & Performance Tuning drawer with live telemetry & Reset to Defaults.
import { type ComputerSettings, type ComputerVirtualDisplayPlacement, DEFAULT_COMPUTER_SETTINGS } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Row, Seg, SetSection } from "../settings/controls.tsx";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import type { ComputerStreamTelemetry } from "./ComputerCanvas.tsx";
import { getLatestComputerTelemetry, subscribeComputerTelemetry } from "./ComputerTabView.tsx";
import { openComputerWizard } from "./ComputerWizard.tsx";
import { cursorHotspotOffset, VectorCursorSvg } from "./GestureCursorEngine.tsx";

const SLIDER_SAVE_DEBOUNCE_MS = 200;

export function ComputerSettingsSection({ connected }: { connected: boolean }) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const storeSettings = useHostTree((s) => s.computerSettings ?? DEFAULT_COMPUTER_SETTINGS);
  const [settings, setSettings] = useState<ComputerSettings>(storeSettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [savedFlash, setSavedFlash] = useState(false);
  const [newBlockedApp, setNewBlockedApp] = useState("");
  const [telemetry, setTelemetry] = useState<ComputerStreamTelemetry | null>(() => getLatestComputerTelemetry());
  const [previewCursor, setPreviewCursor] = useState({ x: 0.56, y: 0.48, rot: 0, clicked: false });
  const prevPreviewXRef = useRef(0.56);
  const mountedRef = useRef(true);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewTiltTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveSeqRef = useRef(0);
  const inFlightCountRef = useRef(0);
  const pendingDebouncedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      if (previewClickTimerRef.current) clearTimeout(previewClickTimerRef.current);
      if (previewTiltTimerRef.current) clearTimeout(previewTiltTimerRef.current);
    };
  }, []);

  useEffect(() => {
    // Avoid overwriting active slider drags or newer local edits while a save is pending/in-flight.
    if (pendingDebouncedRef.current || inFlightCountRef.current > 0) return;
    setSettings(storeSettings);
  }, [storeSettings]);

  useEffect(() => subscribeComputerTelemetry(setTelemetry), []);

  const persistNow = (next: ComputerSettings, seq: number) => {
    if (!connected) return;
    inFlightCountRef.current += 1;
    void api.host.client.computer
      .updateSettings(next)
      .then((persisted) => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setSettings(persisted);
        setSavedFlash(true);
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          if (mountedRef.current) setSavedFlash(false);
        }, 1600);
      })
      .catch((err) => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        settingsRef.current = storeSettings;
        setSettings(storeSettings);
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      })
      .finally(() => {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
      });
  };

  const commit = (next: ComputerSettings, opts?: { debounce?: boolean }) => {
    settingsRef.current = next;
    setSettings(next);
    const seq = ++saveSeqRef.current;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (!connected) {
      pendingDebouncedRef.current = false;
      return;
    }
    if (opts?.debounce) {
      pendingDebouncedRef.current = true;
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        pendingDebouncedRef.current = false;
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        persistNow(settingsRef.current, seq);
      }, SLIDER_SAVE_DEBOUNCE_MS);
      return;
    }
    pendingDebouncedRef.current = false;
    persistNow(next, seq);
  };

  const patchIsolation = (p: Partial<ComputerSettings["isolation"]>) =>
    commit({ ...settingsRef.current, isolation: { ...settingsRef.current.isolation, ...p } });
  const patchStreaming = (p: Partial<ComputerSettings["streaming"]>, opts?: { debounce?: boolean }) =>
    commit({ ...settingsRef.current, streaming: { ...settingsRef.current.streaming, ...p } }, opts);
  const patchMobile = (p: Partial<ComputerSettings["mobile"]>, opts?: { debounce?: boolean }) =>
    commit({ ...settingsRef.current, mobile: { ...settingsRef.current.mobile, ...p } }, opts);
  const patchSafety = (p: Partial<ComputerSettings["safety"]>, opts?: { debounce?: boolean }) =>
    commit({ ...settingsRef.current, safety: { ...settingsRef.current.safety, ...p } }, opts);
  const patchCursor = (p: Partial<ComputerSettings["cursor"]>) =>
    commit({ ...settingsRef.current, cursor: { ...settingsRef.current.cursor, ...p } });
  const patchAdvanced = (p: Partial<ComputerSettings["advanced"]>, opts?: { debounce?: boolean }) =>
    commit({ ...settingsRef.current, advanced: { ...settingsRef.current.advanced, ...p } }, opts);

  return (
    <SetSection
      setting="computer.settings.title"
      title={t("computer.settings.title")}
      actions={
        <div className="comp-set-head-acts">
          {savedFlash ? (
            <span className="set-save" role="status" aria-live="polite">
              {t("computer.settings.saved")}
            </span>
          ) : null}
          <button
            type="button"
            className="btn sm primary"
            disabled={!connected}
            onClick={() => openComputerWizard(api)}
          >
            <Icon name="monitor" cls="xs" />
            <span>{t("computer.settings.launchWizard")}</span>
          </button>
        </div>
      }
    >
      {!connected ? <div className="set-empty-card">{t("computer.offline")}</div> : null}

      {/* 1. Isolation & Virtual Display */}
      <div className="comp-set-block" data-setting="computer.settings.isolation">
        <h4 className="comp-set-subhead">{t("computer.settings.isolation")}</h4>
        <WizardOptionGroup mode="radio" layout="grid" label={t("computer.settings.isolation.mode")}>
          {(["smart", "virtual_display", "background_only", "allow_foreground"] as const).map((mode) => (
            <WizardOptionCard
              key={mode}
              mode="radio"
              compact
              icon={
                mode === "virtual_display"
                  ? "deck"
                  : mode === "smart"
                    ? "sparkles"
                    : mode === "background_only"
                      ? "shield"
                      : "monitor"
              }
              title={t(`computer.settings.isolation.${mode}`)}
              description={t(`computer.settings.isolation.${mode}Desc`)}
              selected={settings.isolation.mode === mode}
              onSelect={() => patchIsolation({ mode })}
            />
          ))}
        </WizardOptionGroup>

        <Row title={t("computer.settings.isolation.res")}>
          <Seg
            label={t("computer.settings.isolation.res")}
            value={settings.isolation.virtualDisplayResolution}
            options={[
              ["match_pane", t("computer.res.match_pane")],
              ["1440x900", "1440×900"],
              ["1920x1080", "1920×1080"],
              ["2560x1440", "2560×1440"],
            ]}
            onChange={(virtualDisplayResolution) => patchIsolation({ virtualDisplayResolution })}
          />
        </Row>

        <Row title={t("computer.settings.isolation.scale")}>
          <Seg
            label={t("computer.settings.isolation.scale")}
            value={settings.isolation.virtualDisplayScale ?? 2}
            options={[
              [2, t("computer.settings.isolation.scale2x")],
              [1, t("computer.settings.isolation.scale1x")],
            ]}
            onChange={(virtualDisplayScale) => patchIsolation({ virtualDisplayScale })}
          />
        </Row>

        <Row title={t("computer.settings.isolation.placement")}>
          <Seg
            label={t("computer.settings.isolation.placement")}
            value={settings.isolation.virtualDisplayPlacement}
            options={
              [
                ["auto", t("computer.settings.isolation.placement.auto")],
                ["bottom_right", t("computer.settings.isolation.placement.bottom_right")],
                ["bottom_left", t("computer.settings.isolation.placement.bottom_left")],
                ["top_right", t("computer.settings.isolation.placement.top_right")],
                ["top_left", t("computer.settings.isolation.placement.top_left")],
              ] as [ComputerVirtualDisplayPlacement, string][]
            }
            onChange={(virtualDisplayPlacement) => patchIsolation({ virtualDisplayPlacement })}
          />
        </Row>

        {/* Live visual preview of physical displays + corner-parked virtual display + Cursor Guard */}
        <div
          className="comp-display-map"
          data-placement={
            settings.isolation.virtualDisplayPlacement === "auto"
              ? "bottom_right"
              : settings.isolation.virtualDisplayPlacement
          }
          data-guard={settings.isolation.cursorGuard ? "on" : "off"}
          aria-hidden="true"
        >
          <div className="comp-display-map-canvas">
            <div className="comp-display-map-phys-group">
              <div className="comp-display-map-screen is-primary">
                <span className="comp-display-map-bar" />
                <span className="comp-display-map-label">{t("computer.settings.isolation.previewPhysical")}</span>
              </div>
              <div className="comp-display-map-screen is-external">
                <span className="comp-display-map-bar" />
              </div>
              <div className="comp-display-map-virtual">
                <span className="comp-display-map-guard-seam" />
                <Icon name="deck" cls="xs" />
                <span>{t("computer.settings.isolation.previewVirtual")}</span>
              </div>
            </div>
          </div>
          <div className="comp-display-map-meta">
            <span className={`comp-status-dot is-${settings.isolation.cursorGuard ? "run" : "muted"}`} />
            <span>
              {t(
                settings.isolation.cursorGuard
                  ? "computer.settings.isolation.previewGuardOn"
                  : "computer.settings.isolation.previewGuardOff",
              )}
            </span>
          </div>
        </div>

        <WizardToggleList>
          <WizardToggleRow
            icon="shield"
            title={t("computer.settings.isolation.cursorGuard")}
            description={t("computer.settings.isolation.cursorGuardDesc")}
            checked={settings.isolation.cursorGuard}
            onChange={(cursorGuard) => patchIsolation({ cursorGuard })}
          />
          <WizardToggleRow
            icon="panels"
            title={t("computer.settings.isolation.dynamicResize")}
            checked={settings.isolation.dynamicResize}
            onChange={(dynamicResize) => patchIsolation({ dynamicResize })}
          />
          <WizardToggleRow
            icon="reset"
            title={t("computer.settings.isolation.autoRestore")}
            checked={settings.isolation.autoRestoreWindows}
            onChange={(autoRestoreWindows) => patchIsolation({ autoRestoreWindows })}
          />
        </WizardToggleList>
      </div>

      {/* 2. Streaming & Transport */}
      <div className="comp-set-block" data-setting="computer.settings.streaming">
        <h4 className="comp-set-subhead">{t("computer.settings.streaming")}</h4>
        <Row title={t("computer.settings.streaming.quality")}>
          <Seg
            label={t("computer.settings.streaming.quality")}
            value={settings.streaming.qualityPreset}
            options={[
              ["auto", t("computer.quality.auto")],
              ["sharp", t("computer.quality.sharp")],
              ["smooth", t("computer.quality.smooth")],
              ["saver", t("computer.quality.saver")],
            ]}
            onChange={(qualityPreset) => patchStreaming({ qualityPreset })}
          />
        </Row>
        <Row title={t("computer.settings.streaming.maxFps")}>
          <Seg
            label={t("computer.settings.streaming.maxFps")}
            value={settings.streaming.maxFps}
            options={[
              [30, "30 FPS"],
              [60, "60 FPS"],
              [120, "120 FPS"],
            ]}
            onChange={(maxFps) => patchStreaming({ maxFps })}
          />
        </Row>
        <Row title={t("computer.settings.streaming.encoder")}>
          <Seg
            label={t("computer.settings.streaming.encoder")}
            value={settings.streaming.encoderPreference}
            options={[
              ["auto", t("computer.quality.auto")],
              ["hevc", "HEVC"],
              ["h264", "H.264"],
            ]}
            onChange={(encoderPreference) => patchStreaming({ encoderPreference })}
          />
        </Row>
        <Row title={t("computer.settings.streaming.remoteAccess")}>
          <Seg
            className="comp-stream-scope"
            label={t("computer.settings.streaming.remoteAccess")}
            value={settings.streaming.remoteAccess}
            options={[
              ["local_only", t("computer.settings.streaming.remote.local_only")],
              ["lan_tailscale", t("computer.settings.streaming.remote.lan_tailscale")],
              ["relay", t("computer.settings.streaming.remote.relay")],
            ]}
            onChange={(remoteAccess) =>
              patchStreaming({
                remoteAccess,
                ...(remoteAccess !== "relay" && { allowPublicDirect: false, allowManagedTurn: false }),
              })
            }
          />
        </Row>
        <WizardToggleList>
          <WizardToggleRow
            icon="shield"
            title={t("computer.direct.allow")}
            description={t("computer.direct.description")}
            checked={settings.streaming.remoteAccess === "relay" && settings.streaming.allowPublicDirect}
            disabled={!connected || settings.streaming.remoteAccess !== "relay"}
            onChange={(allowPublicDirect) => patchStreaming({ allowPublicDirect })}
          />
          <WizardToggleRow
            icon="shield"
            title={t("computer.turn.allow")}
            description={t("computer.turn.confirm")}
            checked={settings.streaming.remoteAccess === "relay" && settings.streaming.allowManagedTurn}
            disabled={!connected || settings.streaming.remoteAccess !== "relay"}
            onChange={(allowManagedTurn) => patchStreaming({ allowManagedTurn })}
          />
          <WizardToggleRow
            icon="sparkles"
            title={t("computer.settings.streaming.sharpText")}
            description={t("computer.settings.streaming.sharpTextDesc")}
            checked={settings.streaming.sharpTextMode ?? true}
            onChange={(sharpTextMode) => patchStreaming({ sharpTextMode })}
          />
          <WizardToggleRow
            icon="sparkles"
            title={t("computer.settings.streaming.lossless")}
            checked={settings.streaming.losslessRefreshEnabled}
            onChange={(losslessRefreshEnabled) => patchStreaming({ losslessRefreshEnabled })}
          />
        </WizardToggleList>
        {settings.streaming.losslessRefreshEnabled ? (
          <Row title={t("computer.settings.streaming.losslessDelay")}>
            <RangeSlider
              label={t("computer.settings.streaming.losslessDelay")}
              min={100}
              max={2000}
              step={50}
              value={settings.streaming.losslessDelayMs}
              defaultValue={650}
              unit="ms"
              onChange={(losslessDelayMs) => patchStreaming({ losslessDelayMs }, { debounce: true })}
            />
          </Row>
        ) : null}
      </div>

      {/* 3. Mobile & Touch Gestures (collapsed on desktop, open by default on touch clients) */}
      <div className="comp-set-block" data-setting="computer.settings.mobile">
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          summary={t("computer.settings.mobile")}
          open={env.touchClient ? true : undefined}
        >
          <Row title={t("computer.settings.mobile.defaultMode")}>
            <Seg
              label={t("computer.settings.mobile.defaultMode")}
              value={settings.mobile.defaultMode}
              options={[
                ["touchpad", t("computer.gesture.mode.touchpad")],
                ["direct", t("computer.gesture.mode.direct")],
                ["pan_zoom", t("computer.gesture.mode.pan_zoom")],
              ]}
              onChange={(defaultMode) => patchMobile({ defaultMode })}
            />
          </Row>
          <Row title={t("computer.settings.mobile.sensitivity")}>
            <RangeSlider
              label={t("computer.settings.mobile.sensitivity")}
              min={0.5}
              max={2.5}
              step={0.1}
              value={settings.mobile.sensitivity}
              defaultValue={1.0}
              formatValue={(v) => `${v.toFixed(1)}×`}
              onChange={(sensitivity) => patchMobile({ sensitivity }, { debounce: true })}
            />
          </Row>
          <Row title={t("computer.settings.mobile.longPress")}>
            <Seg
              label={t("computer.settings.mobile.longPress")}
              value={settings.mobile.longPressAction}
              options={[
                ["loupe", t("computer.settings.mobile.longPress.loupe")],
                ["right_click", t("computer.settings.mobile.longPress.right_click")],
              ]}
              onChange={(longPressAction) => patchMobile({ longPressAction })}
            />
          </Row>
          <Row title={t("computer.settings.mobile.haptics")}>
            <Seg
              label={t("computer.settings.mobile.haptics")}
              value={settings.mobile.haptics}
              options={[
                ["medium", t("computer.settings.mobile.haptics.medium")],
                ["light", t("computer.settings.mobile.haptics.light")],
                ["off", t("computer.settings.mobile.haptics.off")],
              ]}
              onChange={(haptics) => patchMobile({ haptics })}
            />
          </Row>
          <Row title={t("computer.settings.mobile.threeTap")}>
            <Seg
              label={t("computer.settings.mobile.threeTap")}
              value={settings.mobile.threeFingerTap}
              options={[
                ["middle_click", t("computer.settings.mobile.threeTap.middle_click")],
                ["keyboard", t("computer.settings.mobile.threeTap.keyboard")],
                ["toggle_mode", t("computer.settings.mobile.threeTap.toggle_mode")],
              ]}
              onChange={(threeFingerTap) => patchMobile({ threeFingerTap })}
            />
          </Row>
          <Row title={t("computer.settings.mobile.threeSwipe")}>
            <Seg
              label={t("computer.settings.mobile.threeSwipe")}
              value={settings.mobile.threeFingerSwipeX}
              options={[
                ["history", t("computer.settings.mobile.threeSwipe.history")],
                ["tabs", t("computer.settings.mobile.threeSwipe.tabs")],
                ["none", t("computer.settings.mobile.threeSwipe.none")],
              ]}
              onChange={(threeFingerSwipeX) => patchMobile({ threeFingerSwipeX })}
            />
          </Row>
          <WizardToggleList>
            <WizardToggleRow
              icon="cursor"
              title={t("computer.settings.mobile.ballistics")}
              checked={settings.mobile.ballistics}
              onChange={(ballistics) => patchMobile({ ballistics })}
            />
            <WizardToggleRow
              icon="arrowDown"
              title={t("computer.settings.mobile.naturalScroll")}
              checked={settings.mobile.naturalScroll}
              onChange={(naturalScroll) => patchMobile({ naturalScroll })}
            />
            <WizardToggleRow
              icon="bolt"
              title={t("computer.settings.mobile.inertialScroll")}
              checked={settings.mobile.inertialScroll}
              onChange={(inertialScroll) => patchMobile({ inertialScroll })}
            />
            <WizardToggleRow
              icon="target"
              title={t("computer.settings.mobile.magnetism")}
              checked={settings.mobile.targetMagnetism}
              onChange={(targetMagnetism) => patchMobile({ targetMagnetism })}
            />
            <WizardToggleRow
              icon="shield"
              title={t("computer.settings.mobile.leftEdgeGuard")}
              checked={settings.mobile.leftEdgeGuard}
              onChange={(leftEdgeGuard) => patchMobile({ leftEdgeGuard })}
            />
            <WizardToggleRow
              icon="panels"
              title={t("computer.settings.mobile.edgePanning")}
              checked={settings.mobile.edgePanning}
              onChange={(edgePanning) => patchMobile({ edgePanning })}
            />
            <WizardToggleRow
              icon="keyboard"
              title={t("computer.settings.mobile.keyboardPan")}
              checked={settings.mobile.keyboardAwarePan}
              onChange={(keyboardAwarePan) => patchMobile({ keyboardAwarePan })}
            />
            <WizardToggleRow
              icon="read"
              title={t("computer.settings.mobile.followCamera")}
              checked={settings.mobile.followAgentCamera}
              onChange={(followAgentCamera) => patchMobile({ followAgentCamera })}
            />
            <WizardToggleRow
              icon="target"
              title={t("computer.settings.mobile.smartFocusZoom")}
              description={t("computer.settings.mobile.smartFocusZoomDesc")}
              checked={settings.mobile.smartFocusZoom ?? true}
              onChange={(smartFocusZoom) => patchMobile({ smartFocusZoom })}
            />
            <WizardToggleRow
              icon="sparkles"
              title={t("computer.settings.mobile.touchHalo")}
              checked={settings.mobile.touchHalo}
              onChange={(touchHalo) => patchMobile({ touchHalo })}
            />
            <WizardToggleRow
              icon="play"
              title={t("computer.settings.mobile.clickRipple")}
              checked={settings.mobile.clickRipple}
              onChange={(clickRipple) => patchMobile({ clickRipple })}
            />
          </WizardToggleList>
        </Disclosure>
      </div>

      {/* 4. Agent Automation & Safety Fence */}
      <div className="comp-set-block" data-setting="computer.settings.safety">
        <h4 className="comp-set-subhead">{t("computer.settings.safety")}</h4>
        <Row title={t("computer.settings.safety.scopeMode")}>
          <Seg
            label={t("computer.settings.safety.scopeMode")}
            value={settings.safety.scopeMode}
            options={[
              ["smart", t("computer.settings.safety.scope.smart")],
              ["allowlist_only", t("computer.settings.safety.scope.allowlist_only")],
              ["virtual_display_only", t("computer.settings.safety.scope.virtual_display_only")],
            ]}
            onChange={(scopeMode) => patchSafety({ scopeMode })}
          />
        </Row>
        <Row title={t("computer.settings.safety.rateLimit")}>
          <RangeSlider
            label={t("computer.settings.safety.rateLimit")}
            min={20}
            max={300}
            step={10}
            value={settings.safety.maxActionsPerMinute}
            defaultValue={120}
            onChange={(maxActionsPerMinute) => patchSafety({ maxActionsPerMinute }, { debounce: true })}
          />
        </Row>
        <div className="comp-blocklist-box">
          <div className="comp-blocklist-head">
            <span>{t("computer.settings.safety.blocklist")}</span>
          </div>
          <div className="comp-blocklist-chips">
            {settings.safety.sensitiveAppBlocklist.map((app) => (
              <span key={app} className="tag comp-app-chip">
                <span>{app}</span>
                <button
                  type="button"
                  aria-label={`${t("common.delete")} ${app}`}
                  onClick={() =>
                    patchSafety({
                      sensitiveAppBlocklist: settings.safety.sensitiveAppBlocklist.filter((a) => a !== app),
                    })
                  }
                >
                  <Icon name="x" cls="xs" />
                </button>
              </span>
            ))}
          </div>
          <form
            className="comp-blocklist-add"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = newBlockedApp.trim();
              if (!trimmed || settings.safety.sensitiveAppBlocklist.includes(trimmed)) return;
              patchSafety({ sensitiveAppBlocklist: [...settings.safety.sensitiveAppBlocklist, trimmed] });
              setNewBlockedApp("");
            }}
          >
            <input
              type="text"
              className="input"
              value={newBlockedApp}
              placeholder={t("computer.settings.safety.blocklistPlaceholder")}
              onChange={(e) => setNewBlockedApp(e.currentTarget.value)}
            />
            <button type="submit" className="btn sm" disabled={!newBlockedApp.trim()}>
              {t("computer.settings.safety.blocklistAdd")}
            </button>
          </form>
        </div>
        <WizardToggleList>
          <WizardToggleRow
            icon="code"
            title={t("computer.settings.safety.allowScript")}
            checked={settings.safety.allowQuickJsScript}
            onChange={(allowQuickJsScript) => patchSafety({ allowQuickJsScript })}
          />
          <WizardToggleRow
            icon="hand"
            title={t("computer.settings.safety.autoHandoff")}
            checked={settings.safety.autoHandoffOnSensitive}
            onChange={(autoHandoffOnSensitive) => patchSafety({ autoHandoffOnSensitive })}
          />
          <WizardToggleRow
            icon="shield"
            title={t("computer.settings.safety.confirmHighRisk")}
            description={t("computer.settings.safety.confirmHighRiskDesc")}
            checked={settings.safety.confirmHighRiskActions ?? false}
            onChange={(confirmHighRiskActions) => patchSafety({ confirmHighRiskActions })}
          />
          <WizardToggleRow
            icon="lock"
            title={t("computer.settings.safety.privacyCurtain")}
            description={t("computer.settings.safety.privacyCurtainDesc")}
            checked={settings.safety.privacyCurtainOnPhysical ?? false}
            onChange={(privacyCurtainOnPhysical) => patchSafety({ privacyCurtainOnPhysical })}
          />
          <WizardToggleRow
            icon="film"
            title={t("computer.settings.safety.autoRecord")}
            checked={settings.safety.autoRecordAgentSessions}
            onChange={(autoRecordAgentSessions) => patchSafety({ autoRecordAgentSessions })}
          />
        </WizardToggleList>
      </div>

      {/* 5. Adaptive Cursor (ramulus.adaptive) + Live Interactive Preview Box */}
      <div className="comp-set-block" data-setting="computer.settings.cursor">
        <h4 className="comp-set-subhead">{t("computer.settings.cursor")}</h4>

        <section
          className="comp-cursor-preview"
          aria-label={t("computer.settings.cursor.previewTitle")}
          onPointerMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const nx = Math.max(0.08, Math.min(0.92, (e.clientX - r.left) / Math.max(1, r.width)));
            const ny = Math.max(0.15, Math.min(0.85, (e.clientY - r.top) / Math.max(1, r.height)));
            const dx = nx - prevPreviewXRef.current;
            prevPreviewXRef.current = nx;
            const nextRot = settings.cursor.rotate ? Math.max(-0.08, Math.min(0.08, dx * 0.9)) : 0;
            setPreviewCursor((prev) => ({
              ...prev,
              x: nx,
              y: ny,
              rot: nextRot,
            }));
            if (previewTiltTimerRef.current) {
              clearTimeout(previewTiltTimerRef.current);
              previewTiltTimerRef.current = null;
            }
            if (nextRot !== 0) {
              previewTiltTimerRef.current = setTimeout(() => {
                previewTiltTimerRef.current = null;
                if (mountedRef.current) setPreviewCursor((prev) => (prev.rot === 0 ? prev : { ...prev, rot: 0 }));
              }, 120);
            }
          }}
          onPointerDown={() => {
            setPreviewCursor((prev) => ({ ...prev, clicked: true }));
            if (previewClickTimerRef.current) clearTimeout(previewClickTimerRef.current);
            previewClickTimerRef.current = setTimeout(() => {
              previewClickTimerRef.current = null;
              if (mountedRef.current) setPreviewCursor((prev) => ({ ...prev, clicked: false }));
            }, 280);
          }}
        >
          <div className="comp-cursor-preview-copy">
            <b>{t("computer.settings.cursor.previewTitle")}</b>
            <span>{t("computer.settings.cursor.previewHint")}</span>
          </div>
          <div
            className={`comp-agent-cursor is-preview${settings.cursor.float ? " has-float" : ""}${settings.cursor.halo ? " has-halo" : ""}${previewCursor.clicked ? " is-clicking" : ""}`}
            style={{
              left: `${previewCursor.x * 100}%`,
              top: `${previewCursor.y * 100}%`,
              transform: `translate(-${cursorHotspotOffset("default").x}px, -${cursorHotspotOffset("default").y}px)`,
            }}
          >
            {settings.cursor.halo ? (
              <span
                className="comp-agent-halo"
                style={{
                  left: `${cursorHotspotOffset("default").x}px`,
                  top: `${cursorHotspotOffset("default").y}px`,
                  ["--comp-agent-halo-color" as string]: "var(--comp-agent-accent, #2f6b55)",
                }}
              />
            ) : null}
            <span
              className="comp-agent-arrow"
              style={{
                transformOrigin: `${cursorHotspotOffset("default").x}px ${cursorHotspotOffset("default").y}px`,
                transform: `rotate(${settings.cursor.rotate ? previewCursor.rot : 0}rad) scale(${previewCursor.clicked ? 0.88 : 1})`,
              }}
            >
              <VectorCursorSvg shape="default" color="var(--comp-agent-accent, #2f6b55)" variant="agent" />
            </span>
            {settings.cursor.badge !== "hidden" ? (
              <span className="comp-agent-badge" style={{ background: "var(--comp-agent-accent, #2f6b55)" }}>
                {settings.cursor.badge === "detailed" ? t("computer.badge.agentMove") : t("computer.badge.agent")}
              </span>
            ) : null}
          </div>
        </section>

        <Row title={t("computer.settings.cursor.colorMode")}>
          <Seg
            label={t("computer.settings.cursor.colorMode")}
            value={settings.cursor.colorMode}
            options={[
              ["theme_adaptive", t("computer.settings.cursor.color.theme_adaptive")],
              ["multi_agent", t("computer.settings.cursor.color.multi_agent")],
            ]}
            onChange={(colorMode) => patchCursor({ colorMode })}
          />
        </Row>
        <Row title={t("computer.settings.cursor.motionStyle")}>
          <Seg
            label={t("computer.settings.cursor.motionStyle")}
            value={settings.cursor.motionStyle}
            options={[
              ["signature_arc", t("computer.settings.cursor.motion.signature_arc")],
              ["snappy", t("computer.settings.cursor.motion.snappy")],
              ["soft_spring", t("computer.settings.cursor.motion.soft_spring")],
              ["quiet", t("computer.settings.cursor.motion.quiet")],
            ]}
            onChange={(motionStyle) => patchCursor({ motionStyle })}
          />
        </Row>
        <Row title={t("computer.settings.cursor.badge")}>
          <Seg
            label={t("computer.settings.cursor.badge")}
            value={settings.cursor.badge}
            options={[
              ["compact", t("computer.settings.cursor.badge.compact")],
              ["detailed", t("computer.settings.cursor.badge.detailed")],
              ["hidden", t("computer.settings.cursor.badge.hidden")],
            ]}
            onChange={(badge) => patchCursor({ badge })}
          />
        </Row>
        <WizardToggleList>
          <WizardToggleRow
            icon="sparkles"
            title={t("computer.settings.cursor.float")}
            checked={settings.cursor.float}
            onChange={(float) => patchCursor({ float })}
          />
          <WizardToggleRow
            icon="target"
            title={t("computer.settings.cursor.halo")}
            checked={settings.cursor.halo}
            onChange={(halo) => patchCursor({ halo })}
          />
          <WizardToggleRow
            icon="rotate"
            title={t("computer.settings.cursor.rotate")}
            checked={settings.cursor.rotate}
            onChange={(rotate) => patchCursor({ rotate })}
          />
          <WizardToggleRow
            icon="read"
            title={t("computer.settings.cursor.captureExclusion")}
            checked={settings.cursor.captureExclusion}
            onChange={(captureExclusion) => patchCursor({ captureExclusion })}
          />
        </WizardToggleList>
      </div>

      {/* L3 Collapsed Advanced & Performance Tuning Drawer */}
      <div className="comp-set-block" data-setting="computer.settings.advanced">
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          summary={
            <span className="comp-adv-toggle-copy">
              <b>{t("computer.settings.advanced")}</b>
              <span>{t("computer.settings.advanced.lead")}</span>
            </span>
          }
        >
          <div className="comp-adv-body">
            {/* Live Stream Telemetry & Full-Stage Diagnostics HUD */}
            <div className="comp-telemetry-card" data-testid="computer-diagnostics-hud">
              <div className="comp-telemetry-head">
                <span>{t("computer.settings.advanced.telemetry")}</span>
                <button type="button" className="btn xs" onClick={() => commit(DEFAULT_COMPUTER_SETTINGS)}>
                  <Icon name="reset" cls="xs" />
                  <span>{t("computer.settings.advanced.reset")}</span>
                </button>
              </div>
              <div className="comp-diag-badges">
                <span className="comp-diag-pill">
                  <small>{t("computer.diagnostics.transport")}</small>
                  <b>
                    {telemetry?.transport === "local_ws" || telemetry?.transport === "direct_ws"
                      ? t("computer.transport.localWs")
                      : telemetry?.transport === "relay_http" ||
                          telemetry?.transport === "relay_ws" ||
                          telemetry?.transport === "relay_abr"
                        ? t("computer.transport.relayAbr")
                        : telemetry?.transport === "webrtc_p2p"
                          ? "WebRTC P2P"
                          : telemetry?.transport === "webrtc_turn"
                            ? "WebRTC TURN"
                            : telemetry?.transport === "webrtc"
                              ? "WebRTC"
                              : (telemetry?.transport ?? "—")}
                  </b>
                </span>
                <span className="comp-diag-pill">
                  <small>{t("computer.diagnostics.render")}</small>
                  <b>{telemetry?.renderMode ? t(`computer.diagnostics.render.${telemetry.renderMode}`) : "—"}</b>
                </span>
                <span className="comp-diag-pill">
                  <small>{t("computer.diagnostics.resolution")}</small>
                  <b className="num">
                    {telemetry && telemetry.width > 0 && telemetry.height > 0
                      ? `${telemetry.width} × ${telemetry.height}`
                      : "—"}
                  </b>
                </span>
              </div>
              <div className="comp-telemetry-grid num">
                <div>
                  <small>FPS</small>
                  <b>{telemetry?.fps ?? 0}</b>
                </div>
                <div>
                  <small>{t("computer.direct.capture")}</small>
                  <b>
                    {telemetry?.pipeline
                      ? `${Math.round(telemetry.pipeline.captureFps)} / ${Math.round(telemetry.pipeline.encodedFps)}`
                      : "—"}
                  </b>
                </div>
                <div>
                  <small>{t("computer.direct.queue")}</small>
                  <b>{telemetry?.bufferFrames ?? "—"}</b>
                </div>
                <div>
                  <small>{t("computer.telemetry.decode")}</small>
                  <b>{telemetry ? `${telemetry.decodeMs} ms` : "—"}</b>
                </div>
                <div>
                  <small>{t("computer.telemetry.codec")}</small>
                  <b>{telemetry?.codec ?? t("computer.quality.auto")}</b>
                </div>
                <div>
                  <small>{t("computer.telemetry.bitrate")}</small>
                  <b>{telemetry ? `${(telemetry.bitrateBps / 1_000_000).toFixed(1)} Mbps` : "—"}</b>
                </div>
                <div>
                  <small>{t("computer.telemetry.dropped")}</small>
                  <b>{telemetry?.droppedFrames ?? 0}</b>
                </div>
                <div>
                  <small>RTT</small>
                  <b>{telemetry?.rttMs != null ? `${Math.round(telemetry.rttMs)} ms` : "—"}</b>
                </div>
              </div>
              <div className="comp-diag-stages">
                <div className="comp-diag-stages-head">
                  <span>{t("computer.diagnostics.stages")}</span>
                  <span className="comp-diag-limiter">
                    <small>{t("computer.diagnostics.limiter")}:</small>{" "}
                    <b>{t(`computer.diagnostics.limiter.${telemetry?.limiterReason ?? "none"}`)}</b>
                  </span>
                </div>
                {(
                  [
                    ["capture", telemetry?.stageMs?.captureMs ?? 0],
                    ["encode", telemetry?.stageMs?.encodeMs ?? 0],
                    ["queue", telemetry?.stageMs?.queueMs ?? 0],
                    ["network", telemetry?.stageMs?.networkMs ?? 0],
                    ["decode", telemetry?.stageMs?.decodeMs ?? telemetry?.decodeMs ?? 0],
                    ["present", telemetry?.stageMs?.presentMs ?? 0],
                  ] as const
                ).map(([stageKey, ms]) => {
                  const pct = Math.min(100, Math.round((ms / 50) * 100));
                  return (
                    <div key={stageKey} className="comp-diag-row">
                      <span>{t(`computer.diagnostics.stage.${stageKey}`)}</span>
                      <div className="comp-diag-bar" aria-hidden="true">
                        <i style={{ width: `${pct}%` }} data-warn={ms >= 20 ? "true" : undefined} />
                      </div>
                      <span className="num">{`${ms.toFixed(1)} ms`}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            <Row title={t("computer.settings.advanced.transportLock")}>
              <Seg
                label={t("computer.settings.advanced.transportLock")}
                value={settings.advanced.transportLock}
                options={[
                  ["auto", t("computer.quality.auto")],
                  ["local_ws", t("computer.transport.localWs")],
                  ["webrtc", "WebRTC"],
                  ["relay_abr", t("computer.transport.relayAbr")],
                ]}
                onChange={(transportLock) => patchAdvanced({ transportLock })}
              />
            </Row>
            <Row title={t("computer.settings.advanced.queueDepth")}>
              <Seg
                label={t("computer.settings.advanced.queueDepth")}
                value={settings.advanced.queueDepth}
                options={[
                  [2, "2"],
                  [3, "3"],
                  [4, "4"],
                ]}
                onChange={(queueDepth) => patchAdvanced({ queueDepth })}
              />
            </Row>
            <Row title={t("computer.settings.advanced.fastPath")}>
              <Seg
                label={t("computer.settings.advanced.fastPath")}
                value={settings.advanced.fastPath}
                options={[
                  ["on", "On"],
                  ["guard", "Guard"],
                  ["shadow", "Shadow"],
                  ["off", "Off"],
                ]}
                onChange={(fastPath) => patchAdvanced({ fastPath })}
              />
            </Row>
            <Row title={t("computer.settings.advanced.screenshotFmt")}>
              <Seg
                label={t("computer.settings.advanced.screenshotFmt")}
                value={settings.advanced.agentScreenshotFormat}
                options={[
                  ["jpeg", "JPEG"],
                  ["png", "PNG"],
                ]}
                onChange={(agentScreenshotFormat) => patchAdvanced({ agentScreenshotFormat })}
              />
            </Row>
            <Row title={t("computer.settings.advanced.maxBitrate")}>
              <RangeSlider
                label={t("computer.settings.advanced.maxBitrate")}
                min={1}
                max={60}
                step={1}
                value={settings.advanced.maxBitrateMbps}
                defaultValue={20}
                unit=" Mbps"
                onChange={(maxBitrateMbps) => patchAdvanced({ maxBitrateMbps }, { debounce: true })}
              />
            </Row>
            <Row title={t("computer.settings.advanced.axMaxElements")}>
              <RangeSlider
                label={t("computer.settings.advanced.axMaxElements")}
                min={50}
                max={2000}
                step={50}
                value={settings.advanced.axMaxElements}
                defaultValue={400}
                onChange={(axMaxElements) => patchAdvanced({ axMaxElements }, { debounce: true })}
              />
            </Row>
            <Row title={t("computer.settings.advanced.idleRelease")}>
              <RangeSlider
                label={t("computer.settings.advanced.idleRelease")}
                min={5}
                max={180}
                step={5}
                value={settings.advanced.idleEncoderReleaseS}
                defaultValue={30}
                unit="s"
                onChange={(idleEncoderReleaseS) => patchAdvanced({ idleEncoderReleaseS }, { debounce: true })}
              />
            </Row>
          </div>
        </Disclosure>
      </div>
    </SetSection>
  );
}
