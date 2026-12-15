// Unified voice dictation hook shared by Workbench Composer, Companion Composer, and Settings › Voice live test.
// Fixes remote STT end-to-end:
// - Pre-warms Host voice status so tapping Mic stays synchronously inside Safari/iOS/mobile user gestures
// - Unlocks AudioContext synchronously before any async call
// - Routes across Local / Owning / Connected Hosts automatically via voice-stt-router
// - Uploads compact binary multipart WAV (zero 33% Base64 bloat) with abortable requests
// - Retains recorded audio on failure for 1-click retry without re-speaking
// - Diagnoses insecure HTTP, missing model/engine, denied mic, and Chrome cloud `network` errors cleanly
// - Offers audio-file upload/capture fallback even when plain HTTP blocks live getUserMedia
import type { VoiceTranscribeResult } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import {
  closeAudioContextQuietly,
  createUnlockedAudioContext,
  startStreamLevelMeter,
  startWavRecorder,
  type WavRecorderHandle,
} from "./audio-wav.ts";
import {
  invalidateCachedVoiceStatus,
  peekVoiceDictationPlan,
  prewarmVoiceHosts,
  type ResolvedVoicePlan,
  resolveVoiceDictationPlan,
  type VoiceHostCandidate,
} from "./voice-stt-router.ts";

export type VoiceDictationPhase = "idle" | "starting" | "listening" | "transcribing" | "error";

export type VoiceDictationErrorCode =
  | "insecure_context"
  | "no_model"
  | "no_engine"
  | "mic_denied"
  | "host_offline"
  | "empty_audio"
  | "empty_transcript"
  | "browser_network"
  | "transcribe_failed";

export interface VoiceDictationErrorState {
  code: VoiceDictationErrorCode;
  message: string;
  canRetry: boolean;
  canUploadFile: boolean;
  canOpenSettings: boolean;
  canOpenMicPermission: boolean;
  targetHostKey?: string;
}

export interface VoiceDictationOptions {
  /** Resets active recording when switching composer target (e.g. switching conversation tabs). */
  targetKey?: string;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  /** Pin transcription to a specific Host key (e.g. Settings › Voice live mic test). */
  hostKey?: string | undefined;
  disabled?: boolean | undefined;
  /** Whether to pre-warm Host voice status on mount (defaults to true while enabled). */
  prewarm?: boolean | undefined;
  onCommitText: (text: string, meta?: VoiceTranscribeResult | { engine: "os_dictation" }) => void;
}

export interface VoiceDictationController {
  phase: VoiceDictationPhase;
  mode: "host_model" | "os_dictation" | null;
  targetHostName: string | null;
  targetModelLabel: string | null;
  isRemoteTarget: boolean;
  elapsedMs: number;
  levels: readonly number[];
  interimText: string;
  silenceWarning: boolean;
  error: VoiceDictationErrorState | null;
  toggle: () => void;
  finish: () => void;
  cancel: () => void;
  retry: () => void;
  dismissError: () => void;
  transcribeFile: (file: File) => void;
}

const WAVE_BAR_COUNT = 15;
const IDLE_LEVELS: readonly number[] = Object.freeze(new Array<number>(WAVE_BAR_COUNT).fill(0));
const SILENCE_HINT_AFTER_MS = 4_500;
const TOGGLE_DOUBLE_TAP_GUARD_MS = 550;
const OS_RESTART_DELAY_MS = 120;
const OS_RAPID_END_WINDOW_MS = 3_000;
const OS_RAPID_END_MAX = 5;

interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
}

interface OsRecognitionSession {
  active: boolean;
  Ctor: SpeechRecognitionCtor;
  prefLang: string;
  sessionId: number;
  lastInterim: string;
  rapidEnds: number[];
  restartTimer: number | null;
}

const OPEN_OVERLAY_SELECTOR = '.hcard, .pop, .menu, .dlg, .sheet, [role="dialog"], [role="menu"], [aria-modal="true"]';

interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean;
  readonly 0?: { readonly transcript?: string };
}

interface SpeechRecognitionEventLike {
  readonly resultIndex?: number;
  readonly results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface RetainedRecording {
  blob: Blob;
  mime: string;
  fileName: string;
  language: string;
  candidate: VoiceHostCandidate;
  modelLabel: string | null;
}

function isElectronDesktop(platformKind?: string): boolean {
  if (platformKind === "desktop") return true;
  return typeof navigator !== "undefined" && /\bElectron\b/i.test(navigator.userAgent ?? "");
}

function isInsecureContext(): boolean {
  return typeof window !== "undefined" && window.isSecureContext === false;
}

export function getBrowserSpeechRecognitionCtor(platformKind?: string): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  if (isInsecureContext()) return null;
  // Electron's Chromium lacks Google's private Speech API keys, so webkitSpeechRecognition always fails with `network`.
  if (isElectronDesktop(platformKind)) return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function isMicPermissionDenied(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err ? String((err as { name?: unknown }).name ?? "") : "";
  return name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError";
}

function resolveSpeechLang(prefLang?: string | null): string {
  const map: Record<string, string> = {
    zh: "zh-CN",
    en: "en-US",
    ja: "ja-JP",
    ko: "ko-KR",
    es: "es-ES",
    fr: "fr-FR",
    de: "de-DE",
  };
  if (prefLang && prefLang !== "auto") {
    return map[prefLang] ?? prefLang;
  }
  if (typeof document !== "undefined" && document.documentElement.lang) {
    return document.documentElement.lang;
  }
  if (typeof navigator !== "undefined" && navigator.language) {
    return navigator.language;
  }
  return "en-US";
}

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "audio/webm";
  }
  for (const candidate of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "";
}

function shortModelName(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  if (modelId === "sensevoice-small-int8") return "SenseVoice";
  if (modelId === "whisper-tiny") return "Whisper Tiny";
  if (modelId === "whisper-base") return "Whisper Base";
  if (modelId === "whisper-turbo") return "Whisper Turbo";
  return modelId;
}

function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const tr of stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      // ignore
    }
  }
}

export function formatDictationDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function useVoiceDictation(options: VoiceDictationOptions): VoiceDictationController {
  const { targetKey, workspaceId, hostId, hostKey, disabled = false, prewarm = true, onCommitText } = options;
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();

  const [phase, setPhase] = useState<VoiceDictationPhase>("idle");
  const [mode, setMode] = useState<"host_model" | "os_dictation" | null>(null);
  const [targetHostName, setTargetHostName] = useState<string | null>(null);
  const [targetModelLabel, setTargetModelLabel] = useState<string | null>(null);
  const [isRemoteTarget, setIsRemoteTarget] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<readonly number[]>(IDLE_LEVELS);
  const [interimText, setInterimText] = useState("");
  const [silenceWarning, setSilenceWarning] = useState(false);
  const [error, setError] = useState<VoiceDictationErrorState | null>(null);

  const mountedRef = useRef(true);
  const phaseRef = useRef<VoiceDictationPhase>(phase);
  phaseRef.current = phase;
  const onCommitRef = useRef(onCommitText);
  onCommitRef.current = onCommitText;

  const sessionSeqRef = useRef(0);
  const wavRecorderRef = useRef<WavRecorderHandle | null>(null);
  const wavMetaRef = useRef<{ candidate: VoiceHostCandidate; language: string; modelLabel: string | null } | null>(
    null,
  );
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const trackEndedCleanupRef = useRef<(() => void) | null>(null);
  const levelMeterStopRef = useRef<(() => void) | null>(null);
  const speechRecRef = useRef<SpeechRecognitionLike | null>(null);
  const osSessionRef = useRef<OsRecognitionSession | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const retainedRef = useRef<RetainedRecording | null>(null);
  const startedAtRef = useRef<number>(0);
  const listeningSinceRef = useRef<number>(0);
  const hadVoiceActivityRef = useRef(false);
  const hasRealMeterRef = useRef(false);
  const levelRingRef = useRef<number[]>(new Array<number>(WAVE_BAR_COUNT).fill(0));
  const finishRef = useRef<() => void>(() => {});

  const releaseWakeLock = useCallback(() => {
    const lock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (lock) {
      try {
        void lock.release().catch(() => {});
      } catch {
        // ignore
      }
    }
  }, []);

  const acquireWakeLock = useCallback(() => {
    if (typeof navigator === "undefined") return;
    const wl = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
    if (!wl || typeof wl.request !== "function") return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    void wl
      .request("screen")
      .then((sentinel) => {
        if (!mountedRef.current || phaseRef.current !== "listening") {
          void sentinel.release().catch(() => {});
          return;
        }
        wakeLockRef.current = sentinel;
      })
      .catch(() => {
        // WakeLock is best-effort (unsupported or blocked in background/low-power mode).
      });
  }, []);

  const detachTrackEndedGuard = useCallback(() => {
    const detach = trackEndedCleanupRef.current;
    trackEndedCleanupRef.current = null;
    if (detach) {
      try {
        detach();
      } catch {
        // ignore
      }
    }
  }, []);

  const attachTrackEndedGuard = useCallback(
    (stream: MediaStream, sessionId: number) => {
      detachTrackEndedGuard();
      const tracks = typeof stream.getTracks === "function" ? stream.getTracks() : [];
      const cleanups: Array<() => void> = [];
      for (const tr of tracks) {
        if (typeof tr.addEventListener !== "function") continue;
        const onEnded = () => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId || phaseRef.current !== "listening") return;
          // Preserve whatever audio was already recorded when OS / Bluetooth / call forces the mic track closed.
          finishRef.current();
        };
        tr.addEventListener("ended", onEnded);
        cleanups.push(() => tr.removeEventListener?.("ended", onEnded));
      }
      if (cleanups.length > 0) {
        trackEndedCleanupRef.current = () => {
          for (const fn of cleanups) {
            try {
              fn();
            } catch {
              // ignore
            }
          }
        };
      }
    },
    [detachTrackEndedGuard],
  );

  const cleanupHardware = useCallback(
    (abortActive: boolean) => {
      releaseWakeLock();
      detachTrackEndedGuard();

      const osSess = osSessionRef.current;
      osSessionRef.current = null;
      if (osSess) {
        osSess.active = false;
        if (osSess.restartTimer !== null) {
          window.clearTimeout(osSess.restartTimer);
          osSess.restartTimer = null;
        }
      }

      const rec = speechRecRef.current;
      speechRecRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          if (abortActive && typeof rec.abort === "function") rec.abort();
          else rec.stop();
        } catch {
          // ignore
        }
      }

      const stopMeter = levelMeterStopRef.current;
      levelMeterStopRef.current = null;
      if (stopMeter) {
        try {
          stopMeter();
        } catch {
          // ignore
        }
      }

      const wav = wavRecorderRef.current;
      wavRecorderRef.current = null;
      wavMetaRef.current = null;
      if (wav) {
        try {
          wav.abort();
        } catch {
          // ignore
        }
      }

      const mr = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (mr) {
        if (abortActive) {
          mr.ondataavailable = null;
          mr.onstop = null;
          mr.onerror = null;
        }
        try {
          if (mr.state !== "inactive") mr.stop();
        } catch {
          // ignore
        }
      }

      const stream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      stopMediaStream(stream);

      const abortCtrl = transcribeAbortRef.current;
      transcribeAbortRef.current = null;
      if (abortActive && abortCtrl) {
        try {
          abortCtrl.abort();
        } catch {
          // ignore
        }
      }
    },
    [detachTrackEndedGuard, releaseWakeLock],
  );

  const resetVisuals = useCallback(() => {
    levelRingRef.current = new Array<number>(WAVE_BAR_COUNT).fill(0);
    setLevels(IDLE_LEVELS);
    setInterimText("");
    setSilenceWarning(false);
  }, []);

  // Pre-warm Host voice status so clicking Mic starts synchronously inside user activation (critical for Safari/iOS/remote).
  useEffect(() => {
    if (!prewarm || disabled) return;
    prewarmVoiceHosts({ hostStore, workspaceId, hostId, hostKey });
  }, [disabled, hostId, hostKey, hostStore, prewarm, workspaceId]);

  // Clean up on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionSeqRef.current += 1;
      cleanupHardware(true);
    };
  }, [cleanupHardware]);

  // Reset active session when switching composer target tab.
  const prevTargetKeyRef = useRef(targetKey);
  useEffect(() => {
    if (prevTargetKeyRef.current === targetKey) return;
    prevTargetKeyRef.current = targetKey;
    sessionSeqRef.current += 1;
    cleanupHardware(true);
    retainedRef.current = null;
    setPhase("idle");
    setMode(null);
    setTargetHostName(null);
    setTargetModelLabel(null);
    setIsRemoteTarget(false);
    setElapsedMs(0);
    setError(null);
    resetVisuals();
  }, [cleanupHardware, resetVisuals, targetKey]);

  // Tick elapsed timer & silence detection while listening, and keep Screen Wake Lock alive.
  useEffect(() => {
    if (phase !== "listening") {
      releaseWakeLock();
      return;
    }
    acquireWakeLock();
    const onVisibility = () => {
      if (document.visibilityState === "visible" && phaseRef.current === "listening") {
        acquireWakeLock();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    const id = window.setInterval(() => {
      if (!mountedRef.current) return;
      const elapsed = Math.max(0, Date.now() - startedAtRef.current);
      setElapsedMs(elapsed);
      if (hasRealMeterRef.current && !hadVoiceActivityRef.current && elapsed >= SILENCE_HINT_AFTER_MS) {
        setSilenceWarning(true);
      }
    }, 250);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(id);
      releaseWakeLock();
    };
  }, [acquireWakeLock, phase, releaseWakeLock]);

  const pushAudioLevel = useCallback((rawLevel: number) => {
    if (!mountedRef.current) return;
    if (rawLevel > 0.045) {
      hadVoiceActivityRef.current = true;
      setSilenceWarning((prev) => (prev ? false : prev));
    }
    const prev = levelRingRef.current;
    const next = prev.slice(1);
    next.push(rawLevel);
    levelRingRef.current = next;
    setLevels(next);
  }, []);

  const failWith = useCallback((errState: VoiceDictationErrorState) => {
    if (!mountedRef.current) return;
    setError(errState);
    setPhase("error");
    setSilenceWarning(false);
  }, []);

  const submitRecording = useCallback(
    (rec: RetainedRecording, sessionId: number) => {
      const transcribe = rec.candidate.client.transcribeVoiceAudio;
      if (!transcribe) {
        failWith({
          code: "host_offline",
          message: t("chat.dictateHostOffline"),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: true,
          canOpenMicPermission: false,
          targetHostKey: rec.candidate.key,
        });
        return;
      }

      retainedRef.current = rec;
      const ctrl = new AbortController();
      transcribeAbortRef.current = ctrl;
      setError(null);
      setSilenceWarning(false);
      setTargetHostName(rec.candidate.label || null);
      setTargetModelLabel(rec.modelLabel);
      setIsRemoteTarget(!rec.candidate.local);
      setMode("host_model");
      setPhase("transcribing");

      void transcribe(
        {
          audioBlob: rec.blob,
          mime: rec.mime,
          fileName: rec.fileName,
          ...(rec.language && rec.language !== "auto" ? { language: rec.language } : {}),
        },
        ctrl.signal,
      )
        .then((res) => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          transcribeAbortRef.current = null;
          const text = res?.text?.trim() ?? "";
          if (!text) {
            failWith({
              code: "empty_transcript",
              message: t("chat.dictateEmptyTranscript"),
              canRetry: true,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
              targetHostKey: rec.candidate.key,
            });
            return;
          }
          retainedRef.current = null;
          onCommitRef.current(text, res);
          triggerHaptic(api.platform, api.ui, "light");
          setPhase("idle");
          setMode(null);
          setElapsedMs(0);
          resetVisuals();
        })
        .catch((err) => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          transcribeAbortRef.current = null;
          if (ctrl.signal.aborted) {
            setPhase("idle");
            setMode(null);
            resetVisuals();
            return;
          }
          // Invalidate cached status on model/engine errors so the next attempt picks fresh state.
          const code = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
          if (code === "stt_model_not_installed" || code === "stt_binary_unavailable") {
            invalidateCachedVoiceStatus(rec.candidate.client);
          }
          failWith({
            code: "transcribe_failed",
            message: t("chat.dictateFailed", { message: formatUserError(err, t) }),
            canRetry: true,
            canUploadFile: false,
            canOpenSettings: code === "stt_model_not_installed" || code === "stt_binary_unavailable",
            canOpenMicPermission: false,
            targetHostKey: rec.candidate.key,
          });
        });
    },
    [api.platform, api.ui, failWith, resetVisuals, t],
  );

  const startBrowserRecognition = useCallback(
    (Ctor: SpeechRecognitionCtor, prefLang: string, sessionId: number): boolean => {
      const osSession: OsRecognitionSession = {
        active: true,
        Ctor,
        prefLang,
        sessionId,
        lastInterim: "",
        rapidEnds: [],
        restartTimer: null,
      };
      osSessionRef.current = osSession;

      const launchSegment = (isRestart: boolean): boolean => {
        if (!osSession.active || !mountedRef.current || sessionSeqRef.current !== sessionId) return false;
        try {
          const rec = new Ctor();
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang = resolveSpeechLang(prefLang);
          let committedCount = 0;

          rec.onresult = (ev) => {
            if (!mountedRef.current || sessionSeqRef.current !== sessionId || !osSession.active) return;
            osSession.rapidEnds = [];
            let interim = "";
            const finals: string[] = [];
            const startIdx = Math.min(committedCount, ev.resultIndex ?? 0);
            for (let i = startIdx; i < ev.results.length; i++) {
              const item = ev.results[i];
              const transcript = item?.[0]?.transcript?.trim() ?? "";
              if (!transcript) continue;
              if (item?.isFinal !== false) {
                if (i >= committedCount) {
                  finals.push(transcript);
                  committedCount = i + 1;
                }
              } else {
                interim += (interim ? " " : "") + transcript;
              }
            }
            if (finals.length > 0) {
              hadVoiceActivityRef.current = true;
              onCommitRef.current(finals.join(" "), { engine: "os_dictation" });
            }
            osSession.lastInterim = interim;
            setInterimText(interim);
          };

          rec.onerror = (ev) => {
            if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
            const code = ev.error ?? "";
            // Transient silence / aborted segment errors are normal during pauses; let onend auto-resume cleanly.
            if (!code || code === "aborted" || code === "no-speech") return;
            osSession.active = false;
            speechRecRef.current = null;
            if (code === "not-allowed" || code === "service-not-allowed") {
              failWith({
                code: "mic_denied",
                message: t("chat.dictateMicDenied"),
                canRetry: false,
                canUploadFile: false,
                canOpenSettings: false,
                canOpenMicPermission: Boolean(api.platform.systemPermissions),
              });
              return;
            }
            if (code === "network") {
              failWith({
                code: "browser_network",
                message: t("chat.dictateBrowserNetwork"),
                canRetry: false,
                canUploadFile: false,
                canOpenSettings: true,
                canOpenMicPermission: false,
              });
              return;
            }
            failWith({
              code: "transcribe_failed",
              message: t("chat.dictateFailed", { message: code }),
              canRetry: false,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
            });
          };

          rec.onend = () => {
            if (speechRecRef.current !== rec) return;
            speechRecRef.current = null;
            if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;

            // Preserve any uncommitted interim phrase before restarting or ending.
            if (osSession.lastInterim) {
              const trailing = osSession.lastInterim.trim();
              osSession.lastInterim = "";
              setInterimText("");
              if (trailing) {
                hadVoiceActivityRef.current = true;
                onCommitRef.current(trailing, { engine: "os_dictation" });
              }
            }

            // Browsers (especially Safari/iOS/mobile Chrome) fire `onend` after natural pauses even when
            // `continuous = true`. Keep dictation seamlessly alive until the user explicitly finishes or cancels.
            if (osSession.active && phaseRef.current === "listening") {
              const now = Date.now();
              osSession.rapidEnds = osSession.rapidEnds.filter((ts) => now - ts < OS_RAPID_END_WINDOW_MS);
              osSession.rapidEnds.push(now);
              if (osSession.rapidEnds.length < OS_RAPID_END_MAX) {
                osSession.restartTimer = window.setTimeout(() => {
                  osSession.restartTimer = null;
                  if (osSession.active && mountedRef.current && sessionSeqRef.current === sessionId) {
                    launchSegment(true);
                  }
                }, OS_RESTART_DELAY_MS);
                return;
              }
            }

            osSession.active = false;
            if (osSessionRef.current === osSession) osSessionRef.current = null;
            setPhase("idle");
            setMode(null);
            resetVisuals();
          };

          speechRecRef.current = rec;
          if (!isRestart) {
            startedAtRef.current = Date.now();
            listeningSinceRef.current = Date.now();
            hadVoiceActivityRef.current = false;
            hasRealMeterRef.current = false;
            setError(null);
            setElapsedMs(0);
            setMode("os_dictation");
            setTargetHostName(null);
            setTargetModelLabel(t("voice.mode.os_dictation"));
            setIsRemoteTarget(false);
            setPhase("listening");
          }
          rec.start();
          if (!isRestart) triggerHaptic(api.platform, api.ui, "selection");
          return true;
        } catch (err) {
          speechRecRef.current = null;
          osSession.active = false;
          if (osSessionRef.current === osSession) osSessionRef.current = null;
          if (mountedRef.current && sessionSeqRef.current === sessionId) {
            if (isRestart) {
              setPhase("idle");
              setMode(null);
              resetVisuals();
            } else {
              failWith({
                code: isMicPermissionDenied(err) ? "mic_denied" : "transcribe_failed",
                message: isMicPermissionDenied(err)
                  ? t("chat.dictateMicDenied")
                  : t("chat.dictateFailed", { message: formatUserError(err, t) }),
                canRetry: false,
                canUploadFile: false,
                canOpenSettings: false,
                canOpenMicPermission: isMicPermissionDenied(err) && Boolean(api.platform.systemPermissions),
              });
            }
          }
          return false;
        }
      };

      return launchSegment(false);
    },
    [api.platform, api.ui, failWith, resetVisuals, t],
  );

  const startHostAudioCapture = useCallback(
    async (
      plan: Extract<ResolvedVoicePlan, { kind: "host_model" }>,
      preAudioCtx: AudioContext | null,
      sessionId: number,
    ) => {
      const hasMicApi = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
      if (!hasMicApi) {
        closeAudioContextQuietly(preAudioCtx);
        if (isInsecureContext()) {
          failWith({
            code: "insecure_context",
            message: t("chat.dictateInsecureContext"),
            canRetry: false,
            canUploadFile: true,
            canOpenSettings: false,
            canOpenMicPermission: false,
            targetHostKey: plan.candidate.key,
          });
          return;
        }
        failWith({
          code: "transcribe_failed",
          message: t("chat.dictateNoMicDevice"),
          canRetry: false,
          canUploadFile: true,
          canOpenSettings: false,
          canOpenMicPermission: false,
          targetHostKey: plan.candidate.key,
        });
        return;
      }

      const modelLabel = shortModelName(plan.readiness.activeModel?.id);
      const language = plan.readiness.language || "auto";
      setTargetHostName(plan.candidate.label || null);
      setTargetModelLabel(modelLabel);
      setIsRemoteTarget(!plan.candidate.local);
      setMode("host_model");

      let stream: MediaStream;
      try {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
          });
        } catch (constraintErr) {
          if (isMicPermissionDenied(constraintErr)) throw constraintErr;
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      } catch (err) {
        closeAudioContextQuietly(preAudioCtx);
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
        const speechCtor = getBrowserSpeechRecognitionCtor(api.platform.kind);
        if (plan.readiness.provider === "auto" && speechCtor && !isMicPermissionDenied(err)) {
          startBrowserRecognition(speechCtor, language, sessionId);
          return;
        }
        failWith({
          code: isMicPermissionDenied(err) ? "mic_denied" : "transcribe_failed",
          message: isMicPermissionDenied(err)
            ? t("chat.dictateMicDenied")
            : t("chat.dictateFailed", { message: formatUserError(err, t) }),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: false,
          canOpenMicPermission: isMicPermissionDenied(err) && Boolean(api.platform.systemPermissions),
          targetHostKey: plan.candidate.key,
        });
        return;
      }

      if (!mountedRef.current || sessionSeqRef.current !== sessionId) {
        stopMediaStream(stream);
        closeAudioContextQuietly(preAudioCtx);
        return;
      }

      mediaStreamRef.current = stream;
      startedAtRef.current = Date.now();
      hadVoiceActivityRef.current = false;
      levelRingRef.current = new Array<number>(WAVE_BAR_COUNT).fill(0);
      setLevels(IDLE_LEVELS);
      setElapsedMs(0);
      setSilenceWarning(false);
      setError(null);

      // Over Relay, prefer compressed MediaRecorder (webm/opus, ~10x smaller than raw PCM16 WAV) when available.
      const preferCompressedForRelay =
        plan.candidate.client.getRouteKind?.() === "relay" && typeof MediaRecorder !== "undefined";
      // Prefer direct 16kHz PCM16 WAV capture (zero ffmpeg dependency on Host) on local/LAN/Tailscale when Web Audio is running.
      let ctxForWav = preAudioCtx;
      if (ctxForWav && ctxForWav.state === "suspended" && typeof ctxForWav.resume === "function") {
        await ctxForWav.resume().catch(() => {});
      }
      const canUseWav = !preferCompressedForRelay && (!ctxForWav || ctxForWav.state === "running");
      const wavRec = canUseWav
        ? startWavRecorder(stream, {
            audioContext: ctxForWav,
            onLevel: pushAudioLevel,
            onMaxDuration: () => finishRef.current(),
          })
        : null;

      if (wavRec) {
        hasRealMeterRef.current = true;
        wavRecorderRef.current = wavRec;
        wavMetaRef.current = { candidate: plan.candidate, language, modelLabel };
        listeningSinceRef.current = Date.now();
        attachTrackEndedGuard(stream, sessionId);
        setPhase("listening");
        triggerHaptic(api.platform, api.ui, "selection");
        return;
      }

      // Close unused AudioContext if WAV path wasn't viable, or reuse a fresh analyser for MediaRecorder.
      if (ctxForWav && ctxForWav.state !== "running") {
        closeAudioContextQuietly(ctxForWav);
        ctxForWav = null;
      }

      if (typeof MediaRecorder === "undefined") {
        stopMediaStream(stream);
        mediaStreamRef.current = null;
        closeAudioContextQuietly(ctxForWav);
        failWith({
          code: "transcribe_failed",
          message: t("chat.dictateNoMicDevice"),
          canRetry: false,
          canUploadFile: true,
          canOpenSettings: false,
          canOpenMicPermission: false,
          targetHostKey: plan.candidate.key,
        });
        return;
      }

      try {
        const preferredMime = pickRecorderMimeType();
        const recorder = preferredMime
          ? new MediaRecorder(stream, { mimeType: preferredMime })
          : new MediaRecorder(stream);
        const chunks: Blob[] = [];
        mediaRecorderRef.current = recorder;

        const stopMeter = startStreamLevelMeter(stream, pushAudioLevel, ctxForWav);
        hasRealMeterRef.current = Boolean(stopMeter);
        levelMeterStopRef.current = stopMeter;

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onerror = () => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          cleanupHardware(true);
          failWith({
            code: "transcribe_failed",
            message: t("chat.dictateFailed", { message: t("err.generic") }),
            canRetry: false,
            canUploadFile: false,
            canOpenSettings: false,
            canOpenMicPermission: false,
            targetHostKey: plan.candidate.key,
          });
        };
        recorder.onstop = () => {
          const stoppedStream = mediaStreamRef.current;
          mediaStreamRef.current = null;
          mediaRecorderRef.current = null;
          const meterStop = levelMeterStopRef.current;
          levelMeterStopRef.current = null;
          meterStop?.();
          stopMediaStream(stoppedStream);

          const captured = chunks.slice();
          chunks.length = 0;
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          const effectiveMime = recorder.mimeType || preferredMime || "audio/webm";
          const audioBlob = new Blob(captured, { type: effectiveMime });
          if (audioBlob.size === 0) {
            failWith({
              code: "empty_audio",
              message: t("chat.dictateEmptyAudio"),
              canRetry: false,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
              targetHostKey: plan.candidate.key,
            });
            return;
          }
          const ext = effectiveMime.includes("mp4") ? "m4a" : effectiveMime.includes("ogg") ? "ogg" : "webm";
          submitRecording(
            {
              blob: audioBlob,
              mime: effectiveMime,
              fileName: `dictation.${ext}`,
              language,
              candidate: plan.candidate,
              modelLabel,
            },
            sessionId,
          );
        };

        listeningSinceRef.current = Date.now();
        attachTrackEndedGuard(stream, sessionId);
        setPhase("listening");
        recorder.start(250);
        triggerHaptic(api.platform, api.ui, "selection");
      } catch (err) {
        cleanupHardware(true);
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
        failWith({
          code: "transcribe_failed",
          message: t("chat.dictateFailed", { message: formatUserError(err, t) }),
          canRetry: false,
          canUploadFile: true,
          canOpenSettings: false,
          canOpenMicPermission: false,
          targetHostKey: plan.candidate.key,
        });
      }
    },
    [
      api.platform,
      api.ui,
      attachTrackEndedGuard,
      cleanupHardware,
      failWith,
      pushAudioLevel,
      startBrowserRecognition,
      submitRecording,
      t,
    ],
  );

  const reportUnavailablePlan = useCallback(
    (plan: Extract<ResolvedVoicePlan, { kind: "unavailable" }>) => {
      const hostLabel = plan.primary?.label;
      if (plan.reason === "host_offline") {
        failWith({
          code: "host_offline",
          message: t("chat.dictateHostOffline"),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: true,
          canOpenMicPermission: false,
          ...(plan.primary?.key ? { targetHostKey: plan.primary.key } : {}),
        });
        return;
      }
      if (plan.reason === "no_engine") {
        failWith({
          code: "no_engine",
          message: hostLabel ? t("chat.dictateNoEngineHost", { host: hostLabel }) : t("chat.dictateNoEngine"),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: true,
          canOpenMicPermission: false,
          ...(plan.primary?.key ? { targetHostKey: plan.primary.key } : {}),
        });
        return;
      }
      failWith({
        code: "no_model",
        message: t("chat.dictateUnavailable"),
        canRetry: false,
        canUploadFile: false,
        canOpenSettings: true,
        canOpenMicPermission: false,
        ...(plan.primary?.key ? { targetHostKey: plan.primary.key } : {}),
      });
    },
    [failWith, t],
  );

  const begin = useCallback(() => {
    if (disabled || phaseRef.current === "starting" || phaseRef.current === "transcribing") return;

    const sessionId = ++sessionSeqRef.current;
    cleanupHardware(true);
    retainedRef.current = null;
    setError(null);
    resetVisuals();

    const hasMicApi = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
    const speechCtor = getBrowserSpeechRecognitionCtor(api.platform.kind);

    // If plain HTTP remote browser blocks microphone access, diagnose immediately and offer file upload fallback.
    if (!hasMicApi && isInsecureContext() && !speechCtor) {
      failWith({
        code: "insecure_context",
        message: t("chat.dictateInsecureContext"),
        canRetry: false,
        canUploadFile: true,
        canOpenSettings: false,
        canOpenMicPermission: false,
      });
      return;
    }

    // Unlock AudioContext synchronously inside the click/tap gesture BEFORE any async network or permission await.
    const preAudioCtx = hasMicApi ? createUnlockedAudioContext() : null;

    // Fast path: if Host voice status is already warm in memory, launch synchronously inside the user gesture!
    const warmPlan = peekVoiceDictationPlan({
      hostStore,
      workspaceId,
      hostId,
      hostKey,
      hasBrowserSpeech: Boolean(speechCtor),
    });

    if (warmPlan?.kind === "os_dictation" && speechCtor) {
      closeAudioContextQuietly(preAudioCtx);
      startBrowserRecognition(speechCtor, warmPlan.language, sessionId);
      return;
    }

    if (warmPlan?.kind === "host_model") {
      setPhase("starting");
      void startHostAudioCapture(warmPlan, preAudioCtx, sessionId);
      return;
    }

    // Cold cache or previously unavailable: re-check live Host(s) so freshly downloaded models work immediately.
    setPhase("starting");
    void resolveVoiceDictationPlan({
      hostStore,
      workspaceId,
      hostId,
      hostKey,
      hasBrowserSpeech: Boolean(speechCtor),
      force: warmPlan?.kind === "unavailable",
    }).then((plan) => {
      if (!mountedRef.current || sessionSeqRef.current !== sessionId) {
        closeAudioContextQuietly(preAudioCtx);
        return;
      }
      if (plan.kind === "host_model") {
        void startHostAudioCapture(plan, preAudioCtx, sessionId);
        return;
      }
      closeAudioContextQuietly(preAudioCtx);
      if (plan.kind === "os_dictation" && speechCtor) {
        startBrowserRecognition(speechCtor, plan.language, sessionId);
        return;
      }
      if (plan.kind === "unavailable") {
        reportUnavailablePlan(plan);
      } else {
        failWith({
          code: "no_model",
          message: t("chat.dictateUnavailable"),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: true,
          canOpenMicPermission: false,
        });
      }
    });
  }, [
    api.platform.kind,
    cleanupHardware,
    disabled,
    failWith,
    hostId,
    hostKey,
    hostStore,
    reportUnavailablePlan,
    resetVisuals,
    startBrowserRecognition,
    startHostAudioCapture,
    t,
    workspaceId,
  ]);

  const finish = useCallback(() => {
    if (phaseRef.current !== "listening") return;
    const sessionId = sessionSeqRef.current;
    detachTrackEndedGuard();
    releaseWakeLock();

    if (wavRecorderRef.current) {
      const wavRec = wavRecorderRef.current;
      const meta = wavMetaRef.current;
      wavRecorderRef.current = null;
      wavMetaRef.current = null;
      const stoppedStream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      const stats = wavRec.getStats();
      setPhase("transcribing");
      void wavRec
        .stop()
        .then((wavBlob) => {
          stopMediaStream(stoppedStream);
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          if (wavBlob.size <= 44 || stats.sampleCount === 0 || !meta) {
            failWith({
              code: "empty_audio",
              message: t("chat.dictateEmptyAudio"),
              canRetry: false,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
              ...(meta?.candidate.key ? { targetHostKey: meta.candidate.key } : {}),
            });
            return;
          }
          submitRecording(
            {
              blob: wavBlob,
              mime: "audio/wav",
              fileName: "dictation.wav",
              language: meta.language,
              candidate: meta.candidate,
              modelLabel: meta.modelLabel,
            },
            sessionId,
          );
        })
        .catch((err) => {
          stopMediaStream(stoppedStream);
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          failWith({
            code: "transcribe_failed",
            message: t("chat.dictateFailed", { message: formatUserError(err, t) }),
            canRetry: false,
            canUploadFile: false,
            canOpenSettings: false,
            canOpenMicPermission: false,
          });
        });
      return;
    }

    if (mediaRecorderRef.current) {
      const mr = mediaRecorderRef.current;
      try {
        if (mr.state !== "inactive") {
          setPhase("transcribing");
          mr.stop();
          return;
        }
      } catch {
        // fall through to cleanup
      }
    }

    if (osSessionRef.current || speechRecRef.current) {
      const osSess = osSessionRef.current;
      osSessionRef.current = null;
      if (osSess) {
        osSess.active = false;
        if (osSess.restartTimer !== null) {
          window.clearTimeout(osSess.restartTimer);
          osSess.restartTimer = null;
        }
        const trailing = osSess.lastInterim.trim();
        osSess.lastInterim = "";
        if (trailing) {
          onCommitRef.current(trailing, { engine: "os_dictation" });
        }
      }
      const rec = speechRecRef.current;
      speechRecRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
      setPhase("idle");
      setMode(null);
      resetVisuals();
      return;
    }

    cleanupHardware(false);
    setPhase("idle");
    setMode(null);
    resetVisuals();
  }, [cleanupHardware, detachTrackEndedGuard, failWith, releaseWakeLock, resetVisuals, submitRecording, t]);
  finishRef.current = finish;

  const cancel = useCallback(() => {
    sessionSeqRef.current += 1;
    cleanupHardware(true);
    retainedRef.current = null;
    setError(null);
    setPhase("idle");
    setMode(null);
    setElapsedMs(0);
    resetVisuals();
  }, [cleanupHardware, resetVisuals]);

  const dismissError = useCallback(() => {
    retainedRef.current = null;
    setError(null);
    setPhase("idle");
    setMode(null);
    setElapsedMs(0);
    resetVisuals();
  }, [resetVisuals]);

  const retry = useCallback(() => {
    const saved = retainedRef.current;
    if (!saved) {
      begin();
      return;
    }
    const sessionId = ++sessionSeqRef.current;
    submitRecording(saved, sessionId);
  }, [begin, submitRecording]);

  const toggle = useCallback(() => {
    const cur = phaseRef.current;
    if (cur === "listening") {
      // Prevent accidental rapid double-tap on Mic from immediately stopping a recording that just started.
      if (Date.now() - listeningSinceRef.current < TOGGLE_DOUBLE_TAP_GUARD_MS) return;
      finish();
      return;
    }
    // Ignore impatient re-taps during mic/Host warmup so startup isn't accidentally aborted; explicit Cancel still works.
    if (cur === "starting" || cur === "transcribing" || disabled) return;
    begin();
  }, [begin, disabled, finish]);

  const transcribeFile = useCallback(
    (file: File) => {
      if (disabled || !file || file.size === 0) return;
      const sessionId = ++sessionSeqRef.current;
      cleanupHardware(true);
      setError(null);
      resetVisuals();
      setPhase("starting");

      void resolveVoiceDictationPlan({
        hostStore,
        workspaceId,
        hostId,
        hostKey,
        hasBrowserSpeech: false,
      }).then((plan) => {
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
        if (plan.kind !== "host_model") {
          if (plan.kind === "unavailable") reportUnavailablePlan(plan);
          return;
        }
        submitRecording(
          {
            blob: file,
            mime: file.type || "audio/wav",
            fileName: file.name || "recording.wav",
            language: plan.readiness.language || "auto",
            candidate: plan.candidate,
            modelLabel: shortModelName(plan.readiness.activeModel?.id),
          },
          sessionId,
        );
      });
    },
    [
      cleanupHardware,
      disabled,
      hostId,
      hostKey,
      hostStore,
      reportUnavailablePlan,
      resetVisuals,
      submitRecording,
      workspaceId,
    ],
  );

  // Escape cancels active recording/transcription or dismisses inline error banner cleanly,
  // unless an IME composition or foreground overlay (menu, popover, dialog, HoverCard) should consume Escape first.
  useEffect(() => {
    if (phase === "idle") return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing) return;
      if (
        phaseRef.current !== "error" &&
        typeof document !== "undefined" &&
        document.querySelector(OPEN_OVERLAY_SELECTOR)
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      if (phaseRef.current === "error") dismissError();
      else cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancel, dismissError, phase]);

  return {
    phase,
    mode,
    targetHostName,
    targetModelLabel,
    isRemoteTarget,
    elapsedMs,
    levels,
    interimText,
    silenceWarning,
    error,
    toggle,
    finish,
    cancel,
    retry,
    dismissError,
    transcribeFile,
  };
}
