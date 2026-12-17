// Shared Ramulus Voice Dictation UI primitives:
// - `VoiceDictationButton`: circular composer mic button with starting/listening/transcribing states
// - `VoiceDictationBar`: concentric recording, live waveform, transcribing, and error-recovery dock
//   shared by Workbench Composer, Companion Composer, and Settings › Voice live test.
import { useLayoutEffect, useRef } from "react";
import { useT } from "../i18n.tsx";
import { Icon, Kbd } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { formatChordText } from "../state/shortcuts.ts";
import { useShortcutChord } from "../state/ui-store.ts";
import { formatDictationDuration, useVoiceLevels, type VoiceDictationController } from "./use-voice-dictation.ts";

const BAR_SLOTS = [
  { id: "w0", weight: 0.42 },
  { id: "w1", weight: 0.58 },
  { id: "w2", weight: 0.74 },
  { id: "w3", weight: 0.88 },
  { id: "w4", weight: 0.96 },
  { id: "w5", weight: 1.0 },
  { id: "w6", weight: 0.95 },
  { id: "w7", weight: 1.0 },
  { id: "w8", weight: 0.95 },
  { id: "w9", weight: 1.0 },
  { id: "w10", weight: 0.94 },
  { id: "w11", weight: 0.86 },
  { id: "w12", weight: 0.72 },
  { id: "w13", weight: 0.56 },
  { id: "w14", weight: 0.42 },
] as const;

export function VoiceDictationButton({
  voice,
  disabled,
}: {
  voice: VoiceDictationController;
  disabled?: boolean | undefined;
}) {
  const t = useT();
  const env = useDeviceEnvironment();
  const voiceKbd = useShortcutChord("voice-dictate");
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const listening = voice.phase === "listening";
  const busy = voice.phase === "starting" || voice.phase === "transcribing";
  const label = listening
    ? t("chat.dictateStop")
    : voice.phase === "transcribing"
      ? t("chat.dictateTranscribing")
      : voice.phase === "starting"
        ? t("chat.dictateStarting")
        : t("chat.dictateStart");

  return (
    <button
      type="button"
      className={`chip icon voice-btn${listening ? " on is-listening" : busy ? " is-transcribing" : voice.phase === "error" ? " is-error" : ""}`}
      data-voice-state={voice.phase}
      disabled={listening ? false : disabled || busy}
      aria-pressed={listening}
      aria-busy={busy || undefined}
      aria-label={label}
      aria-keyshortcuts={voiceKbd ? formatChordText(voiceKbd) : undefined}
      data-tip={listening ? undefined : label}
      data-kbd={isVirtualKb ? undefined : voiceKbd}
      onMouseDown={(e) => e.preventDefault()}
      onClick={voice.toggle}
    >
      {busy ? <span className="spin" aria-hidden="true" /> : <Icon name={listening ? "stop" : "mic"} />}
    </button>
  );
}

export function VoiceDictationBar({
  voice,
  compact = false,
  hideSettingsAction = false,
}: {
  voice: VoiceDictationController;
  compact?: boolean | undefined;
  /** Hide the "Voice" settings jump button when already mounted inside Settings › Voice. */
  hideSettingsAction?: boolean | undefined;
}) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const voiceKbd = useShortcutChord("voice-dictate");
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const audioFileInputRef = useRef<HTMLInputElement>(null);

  const captionRef = useRef<HTMLSpanElement>(null);
  const levels = useVoiceLevels(voice);
  useLayoutEffect(() => {
    const caption = captionRef.current;
    if (!caption || !voice.interimText) return;
    if (!compact) caption.scrollLeft = caption.scrollWidth;
    caption.scrollTop = caption.scrollHeight;
  }, [voice.interimText, compact]);

  if (voice.phase === "idle") return null;

  const isListening = voice.phase === "listening";
  const isStarting = voice.phase === "starting";
  const isTranscribing = voice.phase === "transcribing";
  const isError = voice.phase === "error";

  const targetBadge =
    voice.isRemoteTarget && voice.targetHostName
      ? voice.targetModelLabel
        ? `${voice.targetHostName} · ${voice.targetModelLabel}`
        : voice.targetHostName
      : voice.targetModelLabel;

  const statusText = isStarting
    ? t("chat.dictateStarting")
    : isTranscribing
      ? voice.isRemoteTarget && voice.targetHostName
        ? t("chat.dictateTranscribingHost", { host: voice.targetHostName })
        : t("chat.dictateTranscribing")
      : isListening
        ? voice.interimText || (voice.silenceWarning ? t("chat.dictateSilenceHint") : t("chat.dictating"))
        : (voice.error?.message ?? "");

  const doneLabel = voice.mode === "os_dictation" ? t("chat.dictateStop") : t("chat.dictateDone");

  const waveNode = (
    <span className="voice-wave" aria-hidden="true">
      {BAR_SLOTS.map((slot, idx) => {
        const lvl = levels[idx] ?? 0;
        const scaled = Math.max(0.18, Math.min(1, 0.18 + lvl * slot.weight * 0.92));
        return (
          <span
            key={slot.id}
            className="voice-wave-bar"
            style={{ "--bar-level": scaled.toFixed(3) } as React.CSSProperties}
          />
        );
      })}
    </span>
  );

  // Mobile / compact active dictation: dedicated single-row acoustic capsule with Cancel on the far left,
  // live waveform + timer centered, and primary Done pill on the far right (zero accidental cross-taps).
  if (compact && !isError) {
    const showCaption = isListening && Boolean(voice.interimText || voice.silenceWarning);
    return (
      <div
        className="composer-voice-status voice-dock is-compact is-mobile-stage"
        data-state={voice.phase}
        data-silence={voice.silenceWarning ? "true" : undefined}
        role="status"
        aria-live="polite"
      >
        {showCaption ? (
          <div className={`voice-dock-caption${voice.interimText ? " is-interim" : ""}`}>
            <span ref={captionRef} className="voice-dock-caption-text">
              {statusText}
            </span>
          </div>
        ) : null}
        <div className="voice-dock-row">
          <button
            type="button"
            className="voice-dock-cancel"
            aria-label={t("chat.dictateCancel")}
            data-tip={t("chat.dictateCancel")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={voice.cancel}
          >
            <Icon name="x" cls="sm" />
          </button>

          <div className="voice-dock-stage">
            {isListening ? (
              <>
                <span className="voice-pulse-dot" aria-hidden="true" />
                {waveNode}
                <span className="voice-dock-timer num">{formatDictationDuration(voice.elapsedMs)}</span>
                <span className="sr-only">{statusText}</span>
              </>
            ) : (
              <>
                <span className="spin voice-dock-spin" aria-hidden="true" />
                <span className="voice-dock-text">{statusText}</span>
                {isTranscribing && voice.elapsedMs >= 1000 ? (
                  <span className="voice-dock-timer num">{formatDictationDuration(voice.elapsedMs)}</span>
                ) : null}
              </>
            )}
          </div>

          {isListening ? (
            <button
              type="button"
              className="btn xs primary voice-dock-done"
              aria-label={doneLabel}
              onMouseDown={(e) => e.preventDefault()}
              onClick={voice.finish}
            >
              <Icon name="check" cls="xs" />
              <span>{doneLabel}</span>
            </button>
          ) : (
            <span className="voice-dock-spacer" aria-hidden="true" />
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`composer-voice-status voice-dock${compact ? " is-compact" : ""}`}
      data-state={voice.phase}
      data-silence={voice.silenceWarning ? "true" : undefined}
      role={isError ? "alert" : "status"}
      aria-live="polite"
    >
      <input
        ref={audioFileInputRef}
        type="file"
        accept="audio/*"
        hidden
        style={{ display: "none" }}
        tabIndex={-1}
        aria-hidden="true"
        onChange={(ev) => {
          const file = ev.currentTarget.files?.[0];
          ev.currentTarget.value = "";
          if (file) voice.transcribeFile(file);
        }}
      />

      <div className="voice-dock-lead">
        {isListening ? (
          <>
            <span className="voice-pulse-dot" aria-hidden="true" />
            {waveNode}
            <span className="voice-dock-timer num">{formatDictationDuration(voice.elapsedMs)}</span>
          </>
        ) : isStarting || isTranscribing ? (
          <>
            <span className="spin voice-dock-spin" aria-hidden="true" />
            {isTranscribing && voice.elapsedMs >= 1000 ? (
              <span className="voice-dock-timer num">{formatDictationDuration(voice.elapsedMs)}</span>
            ) : null}
          </>
        ) : (
          <span className="voice-dock-err-icon" aria-hidden="true">
            <Icon name="info" cls="xs" />
          </span>
        )}
      </div>

      <span ref={captionRef} className={`voice-dock-text${isListening && voice.interimText ? " is-interim" : ""}`}>
        {statusText}
      </span>

      {!isError && targetBadge ? (
        <span className="voice-dock-target" title={targetBadge}>
          {voice.isRemoteTarget ? <Icon name="server" cls="xs" /> : null}
          <span className="ell">{targetBadge}</span>
        </span>
      ) : null}

      <div className="voice-dock-acts">
        {isListening ? (
          <>
            <button
              type="button"
              className="voice-dock-cancel"
              aria-label={t("chat.dictateCancel")}
              data-tip={t("chat.dictateCancel")}
              data-kbd={isVirtualKb ? undefined : "Esc"}
              onMouseDown={(e) => e.preventDefault()}
              onClick={voice.cancel}
            >
              <Icon name="x" cls="xs" />
            </button>
            <button
              type="button"
              className="btn xs primary voice-dock-done"
              aria-label={doneLabel}
              aria-keyshortcuts={voiceKbd ? formatChordText(voiceKbd) : undefined}
              data-tip={doneLabel}
              data-kbd={isVirtualKb ? undefined : voiceKbd}
              onMouseDown={(e) => e.preventDefault()}
              onClick={voice.finish}
            >
              <Icon name="check" cls="xs" />
              <span>{doneLabel}</span>
              {!compact && !isVirtualKb && voiceKbd ? (
                <span aria-hidden="true">
                  <Kbd k={voiceKbd} size="sm" />
                </span>
              ) : null}
            </button>
          </>
        ) : isStarting || isTranscribing ? (
          <button
            type="button"
            className="voice-dock-cancel"
            aria-label={t("chat.dictateCancel")}
            data-tip={t("chat.dictateCancel")}
            data-kbd={isVirtualKb ? undefined : "Esc"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={voice.cancel}
          >
            <Icon name="x" cls="xs" />
          </button>
        ) : isError && voice.error ? (
          <>
            {voice.error.canRetry ? (
              <button
                type="button"
                className="btn xs primary voice-dock-action"
                onMouseDown={(e) => e.preventDefault()}
                onClick={voice.retry}
              >
                <Icon name="reload" cls="xs" />
                <span>{t("common.retry")}</span>
              </button>
            ) : null}
            {voice.error.canUploadFile ? (
              <button
                type="button"
                className={voice.error.canRetry ? "btn xs voice-dock-action" : "btn xs primary voice-dock-action"}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => audioFileInputRef.current?.click()}
              >
                <Icon name="clip" cls="xs" />
                <span>{t("chat.dictateUploadAudio")}</span>
              </button>
            ) : null}
            {voice.error.canOpenMicPermission ? (
              <button
                type="button"
                className="btn xs voice-dock-action"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  voice.dismissError();
                  api.openSettings("systemPermissions", "sysPerm.microphone");
                }}
              >
                <Icon name="lock" cls="xs" />
                <span>{t("voice.micPermissionLink")}</span>
              </button>
            ) : null}
            {voice.error.canOpenSettings && !hideSettingsAction ? (
              <button
                type="button"
                className="btn xs voice-dock-action"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  voice.dismissError();
                  api.openSettings("voice", "voice.sttSection");
                }}
              >
                <Icon name="sliders" cls="xs" />
                <span>{t("voice.title")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="voice-dock-cancel"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={voice.dismissError}
            >
              <Icon name="x" cls="xs" />
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
