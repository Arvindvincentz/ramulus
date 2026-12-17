// First-time Consumer-Grade 4-Step Live Co-Presence Guided Setup Wizard (.dlg.wiz):
// Step 1: How Live fits your day (Guide me on screen vs Co-pilot hands-on Act + voice barge-in)
// Step 2: Privacy Shield (permissions readiness, protected sensitive apps, Exclude+Mask vs Mask only)
// Step 3: Live Engine — Play Now Without Keys (Standard mode ready hero + optional collapsed Realtime API upgrade)
// Step 4: 3-Second Kill-Switch Rehearsal (interactive Esc x 2 + concise summary + Enable Live Co-Presence CTA)
import "./computer.css";
import type { ComputerStatus } from "@ramulus/client";
import {
  type ComputerBlackoutMode,
  type ComputerLiveCredentialsStatus,
  type ComputerLiveCredentialsUpdateRequest,
  type ComputerLiveRunnerProvider,
  type ComputerLiveSubMode,
  type ComputerSettings,
  DEFAULT_COMPUTER_SETTINGS,
} from "@ramulus/core";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon, Kbd } from "../icons.tsx";
import { Row, Seg } from "../settings/controls.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import {
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";

const DOUBLE_ESC_WINDOW_MS = 650;
const LAST_STEP_INDEX = 3;

interface ComputerLiveCredentialsClientExt {
  getLiveCredentials?: (signal?: AbortSignal) => Promise<ComputerLiveCredentialsStatus>;
  updateLiveCredentials?: (
    patch: ComputerLiveCredentialsUpdateRequest,
    signal?: AbortSignal,
  ) => Promise<ComputerLiveCredentialsStatus>;
}

const DEFAULT_CREDENTIALS_STATUS: ComputerLiveCredentialsStatus = {
  preferredProvider: "auto",
  standardFallbackReady: true,
  openai: {
    configured: false,
    primaryMasked: null,
    fallbackConfigured: false,
    fallbackMasked: null,
    baseUrl: null,
    realtimeUrl: null,
    source: "none",
  },
  gemini: {
    configured: false,
    primaryMasked: null,
    source: "none",
  },
  openVlm: {
    configured: false,
    endpointUrl: null,
  },
};

export interface ComputerLiveWizardProps {
  close(): void;
  settings: ComputerSettings;
  onConfirm(nextSettings: ComputerSettings): Promise<void> | void;
}

export function openComputerLiveWizard(
  api: ShellApi,
  opts: {
    settings: ComputerSettings;
    onConfirm(nextSettings: ComputerSettings): Promise<void> | void;
  },
) {
  return api.overlays.dialog(
    (close) => <ComputerLiveWizard close={close} settings={opts.settings} onConfirm={opts.onConfirm} />,
    { title: api.t("computer.liveWizard.title"), cls: "wiz" },
  );
}

export function formatShortcutForKbd(shortcut: string): string {
  // Kbd adapts canonical shortcut glyphs to the current platform.
  return shortcut
    .replace(/(?:CommandOrControl|CmdOrCtrl|Command|Cmd)\+/gi, "⌘")
    .replace(/(?:Control|Ctrl)\+/gi, "⌃")
    .replace(/(?:Alt|Option)\+/gi, "⌥")
    .replace(/Shift\+/gi, "⇧");
}

export function ComputerLiveWizard({ close, settings, onConfirm }: ComputerLiveWizardProps) {
  const api = useShell();
  const t = useT();
  const baseLive = settings.live ?? DEFAULT_COMPUTER_SETTINGS.live;

  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(0);
  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [credentials, setCredentials] = useState<ComputerLiveCredentialsStatus>(DEFAULT_CREDENTIALS_STATUS);
  const [defaultSubMode, setDefaultSubMode] = useState<ComputerLiveSubMode>(baseLive.defaultSubMode ?? "guide");
  const [voiceBargeIn, setVoiceBargeIn] = useState<boolean>(baseLive.voiceBargeIn ?? true);
  const [blackoutMode, setBlackoutMode] = useState<Extract<ComputerBlackoutMode, "exclude_and_mask" | "mask_only">>(
    baseLive.blackoutMode === "mask_only" ? "mask_only" : "exclude_and_mask",
  );
  const [providerDraft, setProviderDraft] = useState<ComputerLiveRunnerProvider>("auto");
  const [providerDirty, setProviderDirty] = useState(false);
  const [openaiKeyDraft, setOpenaiKeyDraft] = useState("");
  const [geminiKeyDraft, setGeminiKeyDraft] = useState("");
  const [rehearsed, setRehearsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lastEscAtRef = useRef<number>(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    const computer = api.host.client.computer as typeof api.host.client.computer & ComputerLiveCredentialsClientExt;
    void computer
      .status(ctrl.signal)
      .then((st) => {
        if (mountedRef.current && !ctrl.signal.aborted) setStatus(st);
      })
      .catch(() => {});
    if (typeof computer.getLiveCredentials === "function") {
      void computer
        .getLiveCredentials(ctrl.signal)
        .then((creds) => {
          if (!mountedRef.current || ctrl.signal.aborted) return;
          setCredentials(creds);
          setProviderDraft(creds.preferredProvider);
        })
        .catch(() => {});
    }
    return () => {
      mountedRef.current = false;
      ctrl.abort();
    };
  }, [api.host.client.computer]);

  // Step 4 interactive double-Esc kill-switch rehearsal (captures Escape twice before completing rehearsal).
  useEffect(() => {
    if (step !== LAST_STEP_INDEX || rehearsed) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      const now = Date.now();
      if (now - lastEscAtRef.current <= DOUBLE_ESC_WINDOW_MS) {
        lastEscAtRef.current = 0;
        setRehearsed(true);
      } else {
        lastEscAtRef.current = now;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [rehearsed, step]);

  const steps = useMemo(
    () => [
      { id: "workflow", label: t("computer.liveWizard.stepWorkflow") },
      { id: "privacy", label: t("computer.liveWizard.stepPrivacy") },
      { id: "engine", label: t("computer.liveWizard.stepEngine") },
      { id: "safety", label: t("computer.liveWizard.stepSafety") },
    ],
    [t],
  );

  const goStep = (next: number) => {
    setError("");
    setStep(next);
    setHighest((prev) => Math.max(prev, next));
  };

  const hasDetectedRealtime = Boolean(
    credentials.openai.configured || credentials.gemini.configured || credentials.openVlm.configured,
  );
  const willHaveRealtime =
    providerDraft !== "standard_agent" &&
    (hasDetectedRealtime || Boolean(openaiKeyDraft.trim()) || Boolean(geminiKeyDraft.trim()));

  const resolvedEngineFact = useMemo(() => {
    if (!willHaveRealtime) return t("computer.liveWizard.factEngineStandard");
    if (
      providerDraft === "gemini_live" ||
      (!credentials.openai.configured && (credentials.gemini.configured || geminiKeyDraft.trim()))
    ) {
      return t("computer.liveWizard.factEngineRealtime", {
        provider: t("computer.settings.liveEngine.provider.gemini_live"),
      });
    }
    if (
      providerDraft === "open_vlm" ||
      (!credentials.openai.configured && !credentials.gemini.configured && credentials.openVlm.configured)
    ) {
      return t("computer.liveWizard.factEngineRealtime", {
        provider: t("computer.settings.liveEngine.provider.open_vlm"),
      });
    }
    return t("computer.liveWizard.factEngineRealtime", {
      provider: t("computer.settings.liveEngine.provider.openai_realtime"),
    });
  }, [
    credentials.gemini.configured,
    credentials.openVlm.configured,
    credentials.openai.configured,
    geminiKeyDraft,
    providerDraft,
    t,
    willHaveRealtime,
  ]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (step < LAST_STEP_INDEX) {
      goStep(step + 1);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const computer = api.host.client.computer as typeof api.host.client.computer & ComputerLiveCredentialsClientExt;
      const trimmedOpenai = openaiKeyDraft.trim();
      const trimmedGemini = geminiKeyDraft.trim();
      if (
        typeof computer.updateLiveCredentials === "function" &&
        (providerDirty || trimmedOpenai.length > 0 || trimmedGemini.length > 0)
      ) {
        const patch: ComputerLiveCredentialsUpdateRequest = {
          ...(providerDirty ? { preferredProvider: providerDraft } : {}),
          ...(trimmedOpenai ? { openaiPrimaryKey: trimmedOpenai } : {}),
          ...(trimmedGemini ? { geminiApiKey: trimmedGemini } : {}),
        };
        await computer.updateLiveCredentials(patch);
      }
      const nextSettings: ComputerSettings = {
        ...settings,
        live: {
          ...baseLive,
          enabled: true,
          blackoutMode,
          defaultSubMode,
          voiceBargeIn,
          doubleEscEmergencyStop: true,
        },
      };
      await onConfirm(nextSettings);
      if (mountedRef.current) close();
    } catch (err) {
      if (mountedRef.current) setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const permsReady = status ? Boolean(status.ready) : null;
  const blocklist = settings.safety.sensitiveAppBlocklist;
  const shortcutKbd = formatShortcutForKbd(baseLive.globalEmergencyShortcut || "CommandOrControl+Shift+.");

  return (
    <form className="wiz-form" data-testid="computer-live-wizard" onSubmit={(e) => void handleSubmit(e)}>
      <WizardRail steps={steps} current={step} highest={highest} disabled={busy} onSelect={goStep} />

      {step === 0 ? (
        <WizardStep stepKey="workflow">
          <WizardHead title={t("computer.liveWizard.workflowHead")} sub={t("computer.liveWizard.workflowSub")} />

          <WizardOptionGroup mode="radio" layout="grid" label={t("computer.settings.live.defaultSubMode")}>
            <WizardOptionCard
              mode="radio"
              compact
              icon="read"
              title={t("computer.settings.live.subMode.guide")}
              badge={t("computer.liveWizard.recommended")}
              description={t("computer.settings.live.subMode.guideDesc")}
              selected={defaultSubMode === "guide"}
              onSelect={() => setDefaultSubMode("guide")}
            />
            <WizardOptionCard
              mode="radio"
              compact
              icon="cursor"
              title={t("computer.settings.live.subMode.act")}
              description={t("computer.settings.live.subMode.actDesc")}
              selected={defaultSubMode === "act"}
              onSelect={() => setDefaultSubMode("act")}
            />
          </WizardOptionGroup>

          <WizardToggleList>
            <WizardToggleRow
              icon="mic"
              title={t("computer.settings.live.voiceBargeIn")}
              description={t("computer.settings.live.voiceBargeInDesc")}
              checked={voiceBargeIn}
              onChange={setVoiceBargeIn}
            />
          </WizardToggleList>
        </WizardStep>
      ) : step === 1 ? (
        <WizardStep stepKey="privacy">
          <WizardHead title={t("computer.liveWizard.privacyHead")} sub={t("computer.liveWizard.privacySub")} />

          <div className="wiz-scroll">
            <div
              className="comp-perm-card"
              data-ok={permsReady === true ? "true" : "false"}
              data-state={permsReady === null ? "checking" : permsReady ? "ok" : "missing"}
            >
              <span className="comp-perm-light" aria-hidden="true" />
              <div className="comp-perm-copy">
                <b>{t("computer.liveWizard.permsLabel")}</b>
                <span>
                  {permsReady === null
                    ? t("computer.wizard.permChecking")
                    : t(permsReady ? "computer.liveWizard.permsReady" : "computer.liveWizard.permsMissing")}
                </span>
              </div>
              {permsReady === false && api.platform.systemPermissions ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => {
                    close();
                    api.openSettings("systemPermissions");
                  }}
                >
                  <Icon name="lock" cls="xs" />
                  <span>{t("computer.liveWizard.openSystemPerms")}</span>
                </button>
              ) : null}
            </div>

            <WizardSection title={t("computer.liveWizard.blackoutAppsLabel")}>
              {blocklist.length > 0 ? (
                <div className="comp-blocklist-chips">
                  {blocklist.map((app) => (
                    <span key={app} className="tag">
                      {app}
                    </span>
                  ))}
                </div>
              ) : (
                <span className="comp-live-muted">{t("computer.liveWizard.blackoutAppsEmpty")}</span>
              )}
            </WizardSection>

            <WizardOptionGroup mode="radio" label={t("computer.liveWizard.blackoutModeLabel")}>
              <WizardOptionCard
                mode="radio"
                compact
                icon="shield"
                title={t("computer.settings.live.blackout.exclude_and_mask")}
                badge={t("computer.liveWizard.recommended")}
                description={t("computer.liveWizard.blackoutExcludeDesc")}
                selected={blackoutMode === "exclude_and_mask"}
                onSelect={() => setBlackoutMode("exclude_and_mask")}
              />
              <WizardOptionCard
                mode="radio"
                compact
                icon="lock"
                title={t("computer.settings.live.blackout.mask_only")}
                description={t("computer.liveWizard.blackoutMaskDesc")}
                selected={blackoutMode === "mask_only"}
                onSelect={() => setBlackoutMode("mask_only")}
              />
            </WizardOptionGroup>
          </div>
        </WizardStep>
      ) : step === 2 ? (
        <WizardStep stepKey="engine">
          <WizardHead title={t("computer.liveWizard.engineHead")} sub={t("computer.liveWizard.engineSub")} />

          <div className="wiz-scroll">
            <div
              className="comp-live-engine-hero"
              data-tier={hasDetectedRealtime ? "realtime" : "standard"}
              data-testid="live-wizard-engine-ready"
            >
              <span className="comp-live-engine-hero-ic" aria-hidden="true">
                <Icon name={hasDetectedRealtime ? "bolt" : "sparkles"} cls="sm" />
              </span>
              <div className="comp-live-engine-hero-copy">
                <b>
                  {t(
                    hasDetectedRealtime
                      ? "computer.liveWizard.engineRealtimeTitle"
                      : "computer.liveWizard.engineStandardTitle",
                  )}
                </b>
                <span>
                  {t(
                    hasDetectedRealtime
                      ? "computer.liveWizard.engineRealtimeDesc"
                      : "computer.liveWizard.engineStandardDesc",
                  )}
                </span>
                {hasDetectedRealtime ? (
                  <div className="comp-live-key-chips">
                    {credentials.openai.configured && credentials.openai.primaryMasked ? (
                      <span className="tag ok mono">{`OpenAI · ${credentials.openai.primaryMasked}`}</span>
                    ) : null}
                    {credentials.openai.fallbackConfigured && credentials.openai.fallbackMasked ? (
                      <span className="tag mono">
                        {`${t("computer.settings.liveEngine.fallbackReady")} · ${credentials.openai.fallbackMasked}`}
                      </span>
                    ) : null}
                    {credentials.gemini.configured && credentials.gemini.primaryMasked ? (
                      <span className="tag ok mono">{`Gemini · ${credentials.gemini.primaryMasked}`}</span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            <Disclosure variant="card" summary={t("computer.liveWizard.engineOptionalToggle")}>
              <div className="comp-live-engine-fields">
                <Row title={t("computer.settings.liveEngine.providerLabel")}>
                  <Seg
                    label={t("computer.settings.liveEngine.providerLabel")}
                    value={providerDraft === "open_vlm" ? "auto" : providerDraft}
                    options={[
                      ["auto", t("computer.settings.liveEngine.provider.auto")],
                      ["standard_agent", t("computer.settings.liveEngine.provider.standard_agent")],
                      ["openai_realtime", t("computer.settings.liveEngine.provider.openai_realtime")],
                      ["gemini_live", t("computer.settings.liveEngine.provider.gemini_live")],
                    ]}
                    onChange={(next) => {
                      setProviderDraft(next);
                      setProviderDirty(true);
                    }}
                  />
                </Row>

                {providerDraft === "openai_realtime" || providerDraft === "auto" ? (
                  <label className="comp-live-field">
                    <span>{t("computer.settings.liveEngine.openaiPrimary")}</span>
                    <input
                      type="password"
                      className="input"
                      autoComplete="off"
                      value={openaiKeyDraft}
                      placeholder={
                        credentials.openai.primaryMasked
                          ? t("computer.settings.liveEngine.keySavedPlaceholder", {
                              masked: credentials.openai.primaryMasked,
                            })
                          : t("computer.settings.liveEngine.keyEmptyPlaceholder")
                      }
                      onChange={(e) => setOpenaiKeyDraft(e.currentTarget.value)}
                    />
                  </label>
                ) : null}

                {providerDraft === "gemini_live" ? (
                  <label className="comp-live-field">
                    <span>{t("computer.settings.liveEngine.geminiKey")}</span>
                    <input
                      type="password"
                      className="input"
                      autoComplete="off"
                      value={geminiKeyDraft}
                      placeholder={
                        credentials.gemini.primaryMasked
                          ? t("computer.settings.liveEngine.keySavedPlaceholder", {
                              masked: credentials.gemini.primaryMasked,
                            })
                          : t("computer.settings.liveEngine.keyEmptyPlaceholder")
                      }
                      onChange={(e) => setGeminiKeyDraft(e.currentTarget.value)}
                    />
                  </label>
                ) : null}
              </div>
            </Disclosure>
          </div>
        </WizardStep>
      ) : (
        <WizardStep stepKey="safety">
          <WizardHead title={t("computer.liveWizard.safetyHead")} sub={t("computer.liveWizard.safetySub")} />

          <div
            className="comp-live-rehearsal"
            data-verified={rehearsed ? "true" : "false"}
            role="status"
            aria-live="polite"
          >
            <span className="comp-live-rehearsal-ic" aria-hidden="true">
              <Icon name={rehearsed ? "check" : "stop"} cls="sm" />
            </span>
            <div className="comp-live-rehearsal-copy">
              <b>{t(rehearsed ? "computer.liveWizard.rehearsalDone" : "computer.liveWizard.rehearsalPrompt")}</b>
              <span className="comp-live-rehearsal-kbd">
                <Kbd k="Esc" size="sm" /> <Kbd k="Esc" size="sm" />
              </span>
            </div>
            {!rehearsed ? (
              <button type="button" className="btn xs" onClick={() => setRehearsed(true)}>
                {t("computer.liveWizard.rehearsalBtn")}
              </button>
            ) : null}
          </div>

          <WizardFacts
            items={[
              {
                label: t("computer.settings.live.defaultSubMode"),
                value: t(`computer.settings.live.subMode.${defaultSubMode}`),
              },
              {
                label: t("computer.settings.live.blackoutMode"),
                value: t(`computer.settings.live.blackout.${blackoutMode}`),
              },
              {
                label: t("computer.liveWizard.factEngine"),
                value: resolvedEngineFact,
              },
              {
                label: t("computer.settings.live.emergencyShortcut"),
                value: <Kbd k={shortcutKbd} size="sm" />,
              },
            ]}
          />
        </WizardStep>
      )}

      {error ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}

      <WizardFooter
        onBack={step > 0 ? () => goStep(step - 1) : undefined}
        backDisabled={busy}
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={step < LAST_STEP_INDEX ? t("wizard.next") : t("computer.liveWizard.enableAction")}
        primaryArrow={step < LAST_STEP_INDEX}
        primaryDisabled={busy}
      />
    </form>
  );
}
