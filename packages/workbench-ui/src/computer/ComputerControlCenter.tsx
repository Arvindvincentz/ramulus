import type { ComputerQualityPreset, ComputerTouchMode } from "@ramulus/core";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ComputerScaleModePref } from "../state/ui-store.ts";

const TOUCH_MODES: readonly ComputerTouchMode[] = ["direct", "touchpad", "pan_zoom"];
const QUALITY_PRESETS: readonly ComputerQualityPreset[] = ["auto", "sharp", "smooth", "saver"];
const SCALE_MODES: readonly ComputerScaleModePref[] = ["fit", "fill", "actual"];

export interface ComputerControlCenterProps {
  open: boolean;
  canControl: boolean;
  interactive: boolean;
  busyRecord: boolean;
  targetLabel: string;
  touchMode: ComputerTouchMode;
  pointerLocked: boolean;
  audioEnabled: boolean;
  recording: boolean;
  clipboardSync: boolean;
  quality: ComputerQualityPreset;
  scaleMode: ComputerScaleModePref;
  immersive: boolean;
  onClose(): void;
  onOpenTarget(): void;
  onToggleImmersive(): void;
  onToggleAudio(): void;
  onTogglePointerLock(): void;
  onToggleClipboard(): void;
  onOpenKeyboard(): void;
  onOpenAnnotate(): void;
  onToggleRecord(): void;
  onToggleCoPilot(): void;
  onSetTouchMode(mode: ComputerTouchMode): void;
  onSetQuality(quality: ComputerQualityPreset): void;
  onSetScaleMode(mode: ComputerScaleModePref): void;
  onEmergencyStop(): void;
}

export function ComputerControlCenter(p: ComputerControlCenterProps) {
  const t = useT();
  if (!p.open) return null;

  return (
    <div
      className="comp-center-layer"
      data-computer-swipe-lock="true"
      onPointerDown={(e) => e.target === e.currentTarget && p.onClose()}
    >
      <aside className="comp-center-panel" role="dialog" aria-modal="true" aria-label={t("computer.hud.moreControls")}>
        <header className="comp-center-head">
          <div>
            <span className="comp-center-eyebrow">{t("computer.dest.title")}</span>
            <strong>{t("computer.hud.moreControls")}</strong>
          </div>
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={p.onClose}>
            <Icon name="x" cls="xs" />
          </button>
        </header>

        <div className="comp-center-content">
          <div className="comp-center-quick" role="toolbar" aria-label={t("computer.hud.moreControls")}>
            <button type="button" className="comp-center-quick-btn" onClick={p.onOpenTarget}>
              <Icon name="monitor" cls="sm" />
              <span className="ell">{p.targetLabel}</span>
            </button>
            <button type="button" className="comp-center-quick-btn" onClick={p.onToggleImmersive}>
              <Icon name={p.immersive ? "fullscreenExit" : "fullscreen"} cls="sm" />
              <span>{t(p.immersive ? "computer.hud.immersiveExit" : "computer.hud.immersiveEnter")}</span>
            </button>
            <button
              type="button"
              className={`comp-center-quick-btn${p.audioEnabled ? " is-on" : ""}`}
              onClick={p.onToggleAudio}
            >
              <Icon name={p.audioEnabled ? "volume" : "mute"} cls="sm" />
              <span>{t(p.audioEnabled ? "computer.audio.mute" : "computer.audio.unmute")}</span>
            </button>
          </div>

          <section className="comp-center-section">
            <h3>{t("computer.gesture.touchMode")}</h3>
            <fieldset className="comp-center-segmented" aria-label={t("computer.gesture.touchMode")}>
              {TOUCH_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={mode === p.touchMode ? "is-selected" : ""}
                  onClick={() => p.onSetTouchMode(mode)}
                >
                  <Icon name={mode === "touchpad" ? "cursor" : mode === "direct" ? "hand" : "search"} cls="xs" />
                  <span>{t(`computer.gesture.mode.${mode}`)}</span>
                </button>
              ))}
            </fieldset>
            <button
              type="button"
              className={`comp-center-row${p.pointerLocked ? " is-on" : ""}`}
              disabled={!p.interactive}
              onClick={p.onTogglePointerLock}
            >
              <Icon name="cursor" cls="sm" />
              <span>{t("computer.keys.pointerLock")}</span>
              <span
                className="comp-center-row-state"
                data-active={p.pointerLocked ? "true" : "false"}
                aria-hidden="true"
              />
            </button>
          </section>

          <section className="comp-center-section">
            <h3>{t("computer.keys.title")}</h3>
            <div className="comp-center-tool-grid">
              <button type="button" disabled={!p.interactive} onClick={p.onOpenKeyboard}>
                <Icon name="keyboard" cls="sm" />
                <span>{t("computer.gesture.keyboard")}</span>
              </button>
              <button type="button" onClick={p.onOpenAnnotate}>
                <Icon name="pen" cls="sm" />
                <span>{t("computer.annotate")}</span>
              </button>
              <button
                type="button"
                className={p.clipboardSync ? "is-on" : ""}
                disabled={!p.canControl}
                onClick={p.onToggleClipboard}
              >
                <Icon name="copy" cls="sm" />
                <span>{t("computer.clipboardSync")}</span>
              </button>
              <button
                type="button"
                className={p.recording ? "is-on is-recording" : ""}
                disabled={!p.canControl || p.busyRecord}
                onClick={p.onToggleRecord}
              >
                <Icon name={p.recording ? "stop" : "film"} cls="sm" />
                <span>{t(p.recording ? "computer.recordStop" : "computer.recordStart")}</span>
              </button>
              <button type="button" onClick={p.onToggleCoPilot}>
                <Icon name="sparkles" cls="sm" />
                <span>{t("computer.copilot.title")}</span>
              </button>
            </div>
          </section>

          <section className="comp-center-section">
            <h3>{t("computer.settings.streaming.quality")}</h3>
            <fieldset className="comp-center-segmented" aria-label={t("computer.settings.streaming.quality")}>
              {QUALITY_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={preset === p.quality ? "is-selected" : ""}
                  onClick={() => p.onSetQuality(preset)}
                >
                  {t(`computer.quality.${preset}`)}
                </button>
              ))}
            </fieldset>
            <fieldset className="comp-center-segmented" aria-label={t("computer.scale.title")}>
              {SCALE_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={mode === p.scaleMode ? "is-selected" : ""}
                  onClick={() => p.onSetScaleMode(mode)}
                >
                  {t(`computer.scale.${mode}`)}
                </button>
              ))}
            </fieldset>
          </section>
        </div>
        <button type="button" className="comp-center-stop" disabled={!p.canControl} onClick={p.onEmergencyStop}>
          <Icon name="stop" cls="xs" />
          <span>{t("computer.mode.emergencyStop")}</span>
        </button>
      </aside>
    </div>
  );
}
