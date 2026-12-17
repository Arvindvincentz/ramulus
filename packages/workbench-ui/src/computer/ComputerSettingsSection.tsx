// Computer settings keep everyday sharing and privacy controls above optional tuning.
import {
  type ComputerLiveCredentialsStatus,
  type ComputerLiveCredentialsUpdateRequest,
  type ComputerLiveRunnerProvider,
  type ComputerLiveSubMode,
  type ComputerSettings,
  DEFAULT_COMPUTER_SETTINGS,
} from "@ramulus/core";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, Kbd } from "../icons.tsx";
import { Row, Seg, SetSection } from "../settings/controls.tsx";
import { useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import type { ComputerStreamTelemetry } from "./ComputerCanvas.tsx";
import { formatShortcutForKbd, openComputerLiveWizard } from "./ComputerLiveWizard.tsx";
import { getLatestComputerTelemetry, subscribeComputerTelemetry } from "./ComputerTabView.tsx";
import { ComputerTelemetryDrawer } from "./ComputerTelemetryDrawer.tsx";
import { openComputerWizard } from "./ComputerWizard.tsx";
import { cursorHotspotOffset, VectorCursorSvg } from "./GestureCursorEngine.tsx";
import { liveNotesKey } from "./live-notes.ts";

const SLIDER_SAVE_DEBOUNCE_MS = 200;

interface ComputerLiveCredentialsClientExt {
  getLiveCredentials?: (signal?: AbortSignal) => Promise<ComputerLiveCredentialsStatus>;
  updateLiveCredentials?: (
    patch: ComputerLiveCredentialsUpdateRequest,
    signal?: AbortSignal,
  ) => Promise<ComputerLiveCredentialsStatus>;
}

const DEFAULT_LIVE_CREDENTIALS: ComputerLiveCredentialsStatus = {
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

function LiveWorkspaceNotes() {
  const api = useShell();
  const t = useT();
  const active = useUi((s) => s.ws);
  const [picked, setPicked] = useState<string | null>(null);
  const workspaces = useHostTree((s) => s.workspaces);
  const workspace = workspaces.find((w) => w.id === (picked ?? active) && !w.archived);
  const key = useHostTree(() => liveNotesKey(api.host, workspace?.id));
  const notes = useUi((s) => (key ? s.computerPrefs.liveNotes?.[key] : null));
  const save = (patch: Partial<{ instructions: string; memory: string }>) => {
    if (!key || key !== liveNotesKey(api.host, workspace?.id)) return;
    api.ui.getState().set((s) => {
      const liveNotes = { ...s.computerPrefs.liveNotes };
      const next = { instructions: "", memory: "", ...liveNotes[key], ...patch };
      if (next.instructions || next.memory) liveNotes[key] = next;
      else delete liveNotes[key];
      return { computerPrefs: { ...s.computerPrefs, liveNotes } };
    });
  };
  return (
    <Disclosure variant="card" className="comp-live-upgrade-disc" summary={t("computer.livePrefs.notes")}>
      <div className="comp-live-engine-fields">
        <button
          type="button"
          className="pill"
          aria-haspopup="menu"
          onClick={(e) => {
            api.overlays.menu(
              e.currentTarget,
              workspaces
                .filter((w) => !w.archived && w.role !== "companion")
                .map((w) => ({
                  label: w.name,
                  checked: w.id === workspace?.id,
                  run: () => setPicked(w.id),
                })),
              { align: "start" },
            );
          }}
        >
          <Icon name="folder" cls="xs" />
          <span className="ell">{workspace?.name ?? t("computer.livePrefs.workspace")}</span>
          <Icon name="down" cls="xs" />
        </button>
        <p className="comp-live-engine-desc">{t("computer.livePrefs.notice")}</p>
        <div className="comp-live-field-grid">
          {(["instructions", "memory"] as const).map((kind) => (
            <label key={kind} className="comp-live-field">
              <span>{t(`computer.livePrefs.${kind}`)}</span>
              <textarea
                className="input"
                rows={3}
                maxLength={1600}
                autoComplete="off"
                disabled={!key}
                value={notes?.[kind] ?? ""}
                onChange={(e) => save({ [kind]: e.currentTarget.value })}
              />
            </label>
          ))}
        </div>
        <button className="btn sm ghost" type="button" disabled={!notes?.memory} onClick={() => save({ memory: "" })}>
          {t("computer.livePrefs.clear")}
        </button>
      </div>
    </Disclosure>
  );
}

export function ComputerSettingsSection({ connected }: { connected: boolean }) {
  const api = useShell();
  const t = useT();
  const storeSettings = useHostTree((s) => s.computerSettings ?? DEFAULT_COMPUTER_SETTINGS);
  const [settings, setSettings] = useState<ComputerSettings>(storeSettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [savedFlash, setSavedFlash] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [newBlockedApp, setNewBlockedApp] = useState("");
  const [telemetry, setTelemetry] = useState<ComputerStreamTelemetry | null>(() => getLatestComputerTelemetry());
  const [previewCursor, setPreviewCursor] = useState({ x: 0.56, y: 0.48, rot: 0, clicked: false });
  const [liveCreds, setLiveCreds] = useState<ComputerLiveCredentialsStatus>(DEFAULT_LIVE_CREDENTIALS);
  const [credProvider, setCredProvider] = useState<ComputerLiveRunnerProvider>("auto");
  const [openaiPrimaryDraft, setOpenaiPrimaryDraft] = useState("");
  const [openaiFallbackDraft, setOpenaiFallbackDraft] = useState("");
  const [openaiBaseUrlDraft, setOpenaiBaseUrlDraft] = useState("");
  const [openaiRealtimeUrlDraft, setOpenaiRealtimeUrlDraft] = useState("");
  const [geminiKeyDraft, setGeminiKeyDraft] = useState("");
  const [openVlmUrlDraft, setOpenVlmUrlDraft] = useState("");
  const [openVlmKeyDraft, setOpenVlmKeyDraft] = useState("");
  const [savingCreds, setSavingCreds] = useState(false);
  const [registeredShortcut, setRegisteredShortcut] = useState<string | null>(null);
  const [launchShortcut, setLaunchShortcut] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api.platform.computerLive
      ?.getLaunchShortcut?.()
      .then((key) => {
        if (active) setLaunchShortcut(key);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [api.platform.computerLive]);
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

  useEffect(() => {
    if (!advancedOpen) return;
    setTelemetry(getLatestComputerTelemetry());
    return subscribeComputerTelemetry(setTelemetry);
  }, [advancedOpen]);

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
  const patchLive = (p: Partial<ComputerSettings["live"]>, opts?: { debounce?: boolean }) =>
    commit(
      {
        ...settingsRef.current,
        live: { ...(settingsRef.current.live ?? DEFAULT_COMPUTER_SETTINGS.live), ...p },
      },
      opts,
    );
  const patchAdvanced = (p: Partial<ComputerSettings["advanced"]>, opts?: { debounce?: boolean }) =>
    commit({ ...settingsRef.current, advanced: { ...settingsRef.current.advanced, ...p } }, opts);

  const live = settings.live ?? DEFAULT_COMPUTER_SETTINGS.live;

  // Keep Desktop's OS-level global emergency shortcut synced with Host ComputerSettings on load & update.
  useEffect(() => {
    const shortcut = live.globalEmergencyShortcut?.trim();
    const setEmergencyShortcut = api.platform.computerLive?.setEmergencyShortcut;
    setRegisteredShortcut(null);
    if (!connected || !shortcut || typeof setEmergencyShortcut !== "function") return;
    let current = true;
    void setEmergencyShortcut(shortcut)
      .then((result) => {
        if (current && result.registered) setRegisteredShortcut(result.accelerator);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [api.platform.computerLive, connected, live.globalEmergencyShortcut]);

  // Load masked Live Realtime credentials status (zero raw secrets ever returned by Host).
  useEffect(() => {
    if (!connected) return;
    const client = api.host.client.computer as typeof api.host.client.computer & ComputerLiveCredentialsClientExt;
    if (typeof client.getLiveCredentials !== "function") return;
    const ctrl = new AbortController();
    void client
      .getLiveCredentials(ctrl.signal)
      .then((status) => {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        setLiveCreds(status);
        setCredProvider(status.preferredProvider);
        setOpenaiBaseUrlDraft(status.openai.baseUrl ?? "");
        setOpenaiRealtimeUrlDraft(status.openai.realtimeUrl ?? "");
        setOpenVlmUrlDraft(status.openVlm.endpointUrl ?? "");
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [api.host.client.computer, connected]);

  const openLiveSetupWizard = () => {
    openComputerLiveWizard(api, {
      settings: settingsRef.current,
      onConfirm: (next) => {
        commit(next);
        const client = api.host.client.computer as typeof api.host.client.computer & ComputerLiveCredentialsClientExt;
        if (typeof client.getLiveCredentials === "function") {
          void client
            .getLiveCredentials()
            .then((status) => {
              if (!mountedRef.current) return;
              setLiveCreds(status);
              setCredProvider(status.preferredProvider);
            })
            .catch(() => {});
        }
      },
    });
  };

  const quickLaunchLive = (liveSubMode: ComputerLiveSubMode) => {
    if (connected) openComputerWizard(api, { liveSubMode, workspaceId: api.ui.getState().ws ?? null });
  };

  const handleSaveCredentials = async (e: FormEvent) => {
    e.preventDefault();
    if (!connected || savingCreds) return;
    const client = api.host.client.computer as typeof api.host.client.computer & ComputerLiveCredentialsClientExt;
    if (typeof client.updateLiveCredentials !== "function") return;
    setSavingCreds(true);
    try {
      const patch: ComputerLiveCredentialsUpdateRequest = {
        preferredProvider: credProvider,
      };
      if (openaiPrimaryDraft.trim()) patch.openaiPrimaryKey = openaiPrimaryDraft.trim();
      if (openaiFallbackDraft.trim()) patch.openaiFallbackKey = openaiFallbackDraft.trim();
      if (openaiBaseUrlDraft.trim() !== (liveCreds.openai.baseUrl ?? "")) {
        patch.openaiBaseUrl = openaiBaseUrlDraft.trim() || null;
      }
      if (openaiRealtimeUrlDraft.trim() !== (liveCreds.openai.realtimeUrl ?? "")) {
        patch.openaiRealtimeUrl = openaiRealtimeUrlDraft.trim() || null;
      }
      if (geminiKeyDraft.trim()) patch.geminiApiKey = geminiKeyDraft.trim();
      if (openVlmUrlDraft.trim() !== (liveCreds.openVlm.endpointUrl ?? "")) {
        patch.openVlmEndpointUrl = openVlmUrlDraft.trim() || null;
      }
      if (openVlmKeyDraft.trim()) patch.openVlmApiKey = openVlmKeyDraft.trim();

      const updated = await client.updateLiveCredentials(patch);
      if (!mountedRef.current) return;
      setLiveCreds(updated);
      setCredProvider(updated.preferredProvider);
      setOpenaiPrimaryDraft("");
      setOpenaiFallbackDraft("");
      setOpenaiBaseUrlDraft(updated.openai.baseUrl ?? "");
      setOpenaiRealtimeUrlDraft(updated.openai.realtimeUrl ?? "");
      setGeminiKeyDraft("");
      setOpenVlmUrlDraft(updated.openVlm.endpointUrl ?? "");
      setOpenVlmKeyDraft("");
      api.overlays.toast(t("computer.settings.liveEngine.savedToast"), { kind: "ok" });
    } catch (err) {
      if (mountedRef.current) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (mountedRef.current) setSavingCreds(false);
    }
  };

  const handleClearCredentials = async () => {
    if (!connected || savingCreds) return;
    const client = api.host.client.computer as typeof api.host.client.computer & ComputerLiveCredentialsClientExt;
    if (typeof client.updateLiveCredentials !== "function") return;
    setSavingCreds(true);
    try {
      const updated = await client.updateLiveCredentials({
        preferredProvider: "auto",
        openaiPrimaryKey: null,
        openaiFallbackKey: null,
        openaiBaseUrl: null,
        openaiRealtimeUrl: null,
        geminiApiKey: null,
        openVlmEndpointUrl: null,
        openVlmApiKey: null,
      });
      if (!mountedRef.current) return;
      setLiveCreds(updated);
      setCredProvider(updated.preferredProvider);
      setOpenaiPrimaryDraft("");
      setOpenaiFallbackDraft("");
      setOpenaiBaseUrlDraft("");
      setOpenaiRealtimeUrlDraft("");
      setGeminiKeyDraft("");
      setOpenVlmUrlDraft("");
      setOpenVlmKeyDraft("");
      api.overlays.toast(t("computer.settings.liveEngine.clearedToast"), { kind: "ok" });
    } catch (err) {
      if (mountedRef.current) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (mountedRef.current) setSavingCreds(false);
    }
  };

  const handleToggleLive = () => {
    if (connected) patchLive({ enabled: !live.enabled });
  };
  const hasRealtimeKey = Boolean(
    liveCreds.openai.configured || liveCreds.gemini.configured || liveCreds.openVlm.configured,
  );
  const emergencyKbd = formatShortcutForKbd(live.globalEmergencyShortcut);

  return (
    <SetSection
      setting="computer.settings.title"
      title={t("computer.settings.dualMode")}
      actions={
        <div className="comp-set-head-acts">
          {savedFlash ? (
            <span className="set-save" role="status" aria-live="polite">
              {t("computer.settings.saved")}
            </span>
          ) : null}
          <button type="button" className="btn sm ghost" disabled={!connected} onClick={openLiveSetupWizard}>
            <Icon name="sliders" cls="xs" />
            <span>{t("computer.settings.mode.live.setup")}</span>
          </button>
        </div>
      }
    >
      {!connected ? <div className="set-empty-card">{t("computer.offline")}</div> : null}

      <div className="comp-set-block" data-setting="computer.settings.dualMode">
        <div
          className="comp-dual-grid"
          data-setting="computer.settings.playbook"
          data-testid="computer-workflow-playbook"
        >
          <div className={live.enabled ? "comp-dual-card is-active" : "comp-dual-card"} data-mode="live">
            <div className="comp-dual-head">
              <span className="comp-dual-ic is-live" aria-hidden="true">
                <Icon name="sparkles" cls="sm" />
              </span>
              <b>{t("computer.settings.mode.live.title")}</b>
              {launchShortcut ? <Kbd k={formatShortcutForKbd(launchShortcut)} size="sm" /> : null}
              <button
                type="button"
                role="switch"
                className="switch"
                aria-checked={live.enabled}
                aria-label={t("computer.settings.mode.live.toggle")}
                disabled={!connected}
                onClick={handleToggleLive}
              />
            </div>
            <p className="comp-dual-desc">{t("computer.settings.mode.live.desc")}</p>
            <div className="comp-dual-foot">
              <button
                type="button"
                className="btn sm primary"
                disabled={!connected}
                onClick={() => quickLaunchLive("guide")}
              >
                <Icon name="target" cls="xs" />
                <span>
                  {t(live.enabled ? "computer.settings.playbook.guideCta" : "computer.settings.playbook.guideSetupCta")}
                </span>
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => quickLaunchLive("act")}>
                <Icon name="sparkles" cls="xs" />
                <span>
                  {t(live.enabled ? "computer.settings.playbook.actCta" : "computer.settings.playbook.actSetupCta")}
                </span>
              </button>
            </div>
          </div>
          <div className="comp-dual-card" data-mode="background">
            <div className="comp-dual-head">
              <span className="comp-dual-ic" aria-hidden="true">
                <Icon name="monitor" cls="sm" />
              </span>
              <b>{t("computer.settings.mode.background.title")}</b>
            </div>
            <p className="comp-dual-desc">{t("computer.settings.mode.background.desc")}</p>
            <div className="comp-dual-foot">
              <button type="button" className="btn sm" disabled={!connected} onClick={() => openComputerWizard(api)}>
                <Icon name="panels" cls="xs" />
                <span>{t("computer.settings.playbook.bgCta")}</span>
              </button>
            </div>
          </div>
        </div>

        {registeredShortcut || live.doubleEscEmergencyStop ? (
          <div className="comp-safety-strip" data-testid="computer-safety-defaults-strip">
            <Icon name="shield" cls="xs" />
            <span>{t("computer.mode.emergencyStop")}</span>
            {registeredShortcut ? <Kbd k={formatShortcutForKbd(registeredShortcut)} size="sm" /> : null}
            {live.doubleEscEmergencyStop ? (
              <span className="comp-live-rehearsal-kbd">
                <Kbd k="Esc" size="sm" /> <Kbd k="Esc" size="sm" />
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div
        className="comp-set-block"
        data-setting="computer.settings.liveEngine"
        data-testid="computer-live-engine-card"
      >
        <h4 className="comp-set-subhead">{t("computer.settings.liveEngine.title")}</h4>
        <Row title={t("computer.livePrefs.speed")}>
          <Seg
            label={t("computer.livePrefs.speed")}
            value={live.actionSpeed ?? "normal"}
            options={[
              ["slow", t("computer.livePrefs.slow")],
              ["normal", t("computer.livePrefs.normal")],
              ["fast", t("computer.livePrefs.fast")],
            ]}
            disabled={!connected}
            onChange={(actionSpeed) => patchLive({ actionSpeed })}
          />
        </Row>
        <LiveWorkspaceNotes />
        <div className="comp-live-engine-card" data-tier={hasRealtimeKey ? "realtime" : "standard"}>
          <div className="comp-live-engine-status">
            <span className="comp-live-engine-hero-ic" aria-hidden="true">
              <Icon name={hasRealtimeKey ? "bolt" : "sparkles"} cls="sm" />
            </span>
            <div className="comp-live-engine-hero-copy">
              <div className="comp-live-engine-head-row">
                <span
                  className="tag ok"
                  data-testid={hasRealtimeKey ? "computer-live-realtime-ready" : "computer-live-standard-ready"}
                >
                  {t(
                    hasRealtimeKey
                      ? "computer.settings.liveEngine.realtimeBadge"
                      : "computer.settings.liveEngine.standardBadge",
                  )}
                </span>
              </div>
              <p className="comp-live-engine-desc">
                {t(
                  hasRealtimeKey
                    ? "computer.settings.liveEngine.realtimeDesc"
                    : "computer.settings.liveEngine.standardDesc",
                )}
              </p>
              {hasRealtimeKey ? (
                <div className="comp-live-key-chips" data-testid="computer-live-masked-keys">
                  {liveCreds.openai.configured && liveCreds.openai.primaryMasked ? (
                    <span className="tag ok mono">{`OpenAI · ${liveCreds.openai.primaryMasked}`}</span>
                  ) : null}
                  {liveCreds.openai.fallbackConfigured && liveCreds.openai.fallbackMasked ? (
                    <span className="tag mono">
                      {`${t("computer.settings.liveEngine.fallbackReady")} · ${liveCreds.openai.fallbackMasked}`}
                    </span>
                  ) : null}
                  {liveCreds.gemini.configured && liveCreds.gemini.primaryMasked ? (
                    <span className="tag ok mono">{`Gemini · ${liveCreds.gemini.primaryMasked}`}</span>
                  ) : null}
                  {liveCreds.openVlm.configured && liveCreds.openVlm.endpointUrl ? (
                    <span className="tag mono">{`VLM · ${liveCreds.openVlm.endpointUrl}`}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <Disclosure
            variant="card"
            className="comp-live-upgrade-disc"
            summary={t("computer.settings.liveEngine.upgradeDisclosure")}
          >
            <form
              className="comp-live-engine-form"
              data-testid="computer-live-engine-form"
              onSubmit={(e) => void handleSaveCredentials(e)}
            >
              <div className="comp-live-engine-fields">
                <div className="comp-live-field-grid">
                  <label className="comp-live-field">
                    <span>{t("computer.settings.liveEngine.openaiPrimary")}</span>
                    <input
                      type="password"
                      className="input"
                      autoComplete="off"
                      disabled={!connected || savingCreds}
                      value={openaiPrimaryDraft}
                      placeholder={
                        liveCreds.openai.primaryMasked
                          ? t("computer.settings.liveEngine.keySavedPlaceholder", {
                              masked: liveCreds.openai.primaryMasked,
                            })
                          : t("computer.settings.liveEngine.keyEmptyPlaceholder")
                      }
                      onChange={(e) => setOpenaiPrimaryDraft(e.currentTarget.value)}
                    />
                  </label>
                  <label className="comp-live-field">
                    <span>{t("computer.settings.liveEngine.openaiFallback")}</span>
                    <input
                      type="password"
                      className="input"
                      autoComplete="off"
                      disabled={!connected || savingCreds}
                      value={openaiFallbackDraft}
                      placeholder={
                        liveCreds.openai.fallbackMasked
                          ? t("computer.settings.liveEngine.keySavedPlaceholder", {
                              masked: liveCreds.openai.fallbackMasked,
                            })
                          : t("computer.settings.liveEngine.keyEmptyPlaceholder")
                      }
                      onChange={(e) => setOpenaiFallbackDraft(e.currentTarget.value)}
                    />
                  </label>
                </div>

                <label className="comp-live-field">
                  <span>{t("computer.settings.liveEngine.geminiKey")}</span>
                  <input
                    type="password"
                    className="input"
                    autoComplete="off"
                    disabled={!connected || savingCreds}
                    value={geminiKeyDraft}
                    placeholder={
                      liveCreds.gemini.primaryMasked
                        ? t("computer.settings.liveEngine.keySavedPlaceholder", {
                            masked: liveCreds.gemini.primaryMasked,
                          })
                        : t("computer.settings.liveEngine.keyEmptyPlaceholder")
                    }
                    onChange={(e) => setGeminiKeyDraft(e.currentTarget.value)}
                  />
                </label>
              </div>

              <Disclosure
                variant="pill"
                className="comp-live-custom-disc"
                summary={t("computer.settings.liveEngine.customUrls")}
              >
                <div className="comp-live-engine-fields">
                  <Row title={t("computer.settings.liveEngine.providerLabel")}>
                    <Seg
                      className="comp-live-provider-seg"
                      label={t("computer.settings.liveEngine.providerLabel")}
                      value={credProvider}
                      options={[
                        ["auto", t("computer.settings.liveEngine.provider.auto")],
                        ["standard_agent", t("computer.settings.liveEngine.provider.standard_agent")],
                        ["openai_realtime", t("computer.settings.liveEngine.provider.openai_realtime")],
                        ["gemini_live", t("computer.settings.liveEngine.provider.gemini_live")],
                        ["open_vlm", t("computer.settings.liveEngine.provider.open_vlm")],
                      ]}
                      onChange={setCredProvider}
                    />
                  </Row>

                  {credProvider === "standard_agent" ? (
                    <p className="comp-live-muted">{t("computer.settings.liveEngine.standardOnlyHint")}</p>
                  ) : null}

                  {credProvider === "auto" ? (
                    <p className="comp-live-muted">{t("computer.settings.liveEngine.autoHint")}</p>
                  ) : null}

                  <div className="comp-live-field-grid">
                    <label className="comp-live-field">
                      <span>{t("computer.settings.liveEngine.openaiBaseUrl")}</span>
                      <input
                        type="url"
                        className="input"
                        autoComplete="off"
                        disabled={!connected || savingCreds}
                        value={openaiBaseUrlDraft}
                        placeholder="https://api.openai.com/v1"
                        onChange={(e) => setOpenaiBaseUrlDraft(e.currentTarget.value)}
                      />
                    </label>
                    <label className="comp-live-field">
                      <span>{t("computer.settings.liveEngine.openaiRealtimeUrl")}</span>
                      <input
                        type="url"
                        className="input"
                        autoComplete="off"
                        disabled={!connected || savingCreds}
                        value={openaiRealtimeUrlDraft}
                        placeholder="wss://api.openai.com/v1/realtime"
                        onChange={(e) => setOpenaiRealtimeUrlDraft(e.currentTarget.value)}
                      />
                    </label>
                  </div>

                  <div className="comp-live-field-grid">
                    <label className="comp-live-field">
                      <span>{t("computer.settings.liveEngine.openVlmUrl")}</span>
                      <input
                        type="url"
                        className="input"
                        autoComplete="off"
                        disabled={!connected || savingCreds}
                        value={openVlmUrlDraft}
                        placeholder="http://127.0.0.1:8000/v1"
                        onChange={(e) => setOpenVlmUrlDraft(e.currentTarget.value)}
                      />
                    </label>
                    <label className="comp-live-field">
                      <span>{t("computer.settings.liveEngine.openVlmKey")}</span>
                      <input
                        type="password"
                        className="input"
                        autoComplete="off"
                        disabled={!connected || savingCreds}
                        value={openVlmKeyDraft}
                        placeholder={t("computer.settings.liveEngine.keyEmptyPlaceholder")}
                        onChange={(e) => setOpenVlmKeyDraft(e.currentTarget.value)}
                      />
                    </label>
                  </div>
                </div>
              </Disclosure>

              <div className="comp-live-engine-acts">
                <button type="submit" className="btn sm primary" disabled={!connected || savingCreds}>
                  {savingCreds ? <span className="spin" aria-hidden="true" /> : <Icon name="check" cls="xs" />}
                  <span>{t("computer.settings.liveEngine.save")}</span>
                </button>
                {hasRealtimeKey ? (
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!connected || savingCreds}
                    onClick={() => void handleClearCredentials()}
                  >
                    <Icon name="trash" cls="xs" />
                    <span>{t("computer.settings.liveEngine.clearKeys")}</span>
                  </button>
                ) : null}
              </div>
            </form>
          </Disclosure>
        </div>
      </div>

      {/* Card 3 — Sensitive Apps Blackout List (clean privacy blocklist at top level) */}
      <div className="comp-set-block" data-setting="computer.settings.safety">
        <h4 className="comp-set-subhead">{t("computer.settings.safety.blocklist")}</h4>
        <div className="comp-blocklist-box">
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
      </div>

      {/* Drawer 1 — Display & Remote Streaming */}
      <div className="comp-set-block comp-set-drawer" data-setting="computer.settings.streaming">
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          summary={t("computer.settings.group.displayAndStream")}
        >
          <div className="comp-adv-body">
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
        </Disclosure>
      </div>

      {/* Drawer 2 — Cursor Appearance & Mobile Touch Gestures */}
      <div className="comp-set-block comp-set-drawer" data-setting="computer.settings.cursor">
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          summary={t("computer.settings.group.cursorAndTouch")}
        >
          <div className="comp-adv-body">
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

            <div className="comp-adv-group" data-setting="computer.settings.mobile">
              <h5 className="comp-adv-subhead">{t("computer.settings.mobile")}</h5>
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
            </div>
          </div>
        </Disclosure>
      </div>

      {/* Drawer 3 — Collapsed L3 Advanced, Live Overrides, Isolation & Performance Telemetry */}
      <div className="comp-set-block comp-set-drawer" data-setting="computer.settings.advanced">
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          onToggle={setAdvancedOpen}
          summary={
            <span className="comp-adv-toggle-copy">
              <b>{t("computer.settings.advanced")}</b>
              <span>{t("computer.settings.advanced.lead")}</span>
            </span>
          }
        >
          <div className="comp-adv-body">
            {/* Live Co-Presence overrides & vision tuning */}
            <div
              className="comp-adv-group"
              data-setting="computer.settings.live"
              data-live-enabled={live.enabled ? "true" : "false"}
            >
              <h5 className="comp-adv-subhead">{t("computer.settings.live")}</h5>
              <Row title={t("computer.settings.live.defaultSubMode")}>
                <Seg
                  label={t("computer.settings.live.defaultSubMode")}
                  value={live.defaultSubMode}
                  options={[
                    ["guide", t("computer.settings.live.subMode.guide")],
                    ["act", t("computer.settings.live.subMode.act")],
                  ]}
                  onChange={(defaultSubMode) => patchLive({ defaultSubMode })}
                />
              </Row>
              <Row title={t("computer.settings.live.blackoutMode")}>
                <Seg
                  className="comp-stream-scope"
                  label={t("computer.settings.live.blackoutMode")}
                  value={live.blackoutMode}
                  options={[
                    ["exclude_and_mask", t("computer.settings.live.blackout.exclude_and_mask")],
                    ["mask_only", t("computer.settings.live.blackout.mask_only")],
                    ["off", t("computer.settings.live.blackout.off")],
                  ]}
                  onChange={(blackoutMode) => patchLive({ blackoutMode })}
                />
              </Row>
              {live.blackoutMode === "off" ? (
                <div className="notice comp-live-warn" role="alert" data-testid="computer-blackout-off-warning">
                  <Icon name="shield" cls="sm" />
                  <span>{t("computer.settings.live.blackoutOffWarning")}</span>
                </div>
              ) : null}
              <Row title={t("computer.settings.live.emergencyShortcut")}>
                <Kbd k={emergencyKbd} size="sm" />
              </Row>
              <WizardToggleList>
                <WizardToggleRow
                  icon="stop"
                  title={t("computer.settings.live.doubleEsc")}
                  description={t("computer.settings.live.doubleEscDesc")}
                  checked={live.doubleEscEmergencyStop}
                  disabled={!connected}
                  onChange={(doubleEscEmergencyStop) => patchLive({ doubleEscEmergencyStop })}
                />
                <WizardToggleRow
                  icon="mic"
                  title={t("computer.settings.live.voiceBargeIn")}
                  description={t("computer.settings.live.voiceBargeInDesc")}
                  checked={live.voiceBargeIn}
                  disabled={!connected}
                  onChange={(voiceBargeIn) => patchLive({ voiceBargeIn })}
                />
                <WizardToggleRow
                  icon="bolt"
                  title={t("computer.settings.live.realtimeDirect")}
                  description={t("computer.settings.live.realtimeDirectDesc")}
                  checked={live.allowRealtimeModelDirect}
                  disabled={!connected}
                  onChange={(allowRealtimeModelDirect) => patchLive({ allowRealtimeModelDirect })}
                />
              </WizardToggleList>
              <Row title={t("computer.settings.live.clickPacing")}>
                <Seg
                  label={t("computer.settings.live.clickPacing")}
                  value={live.clickPacing}
                  options={[
                    ["instant", t("computer.settings.live.clickPacing.instant")],
                    ["confirm", t("computer.settings.live.clickPacing.confirm")],
                  ]}
                  onChange={(clickPacing) => patchLive({ clickPacing })}
                />
              </Row>
              <Row title={t("computer.settings.live.preemptPx")}>
                <RangeSlider
                  label={t("computer.settings.live.preemptPx")}
                  min={4}
                  max={128}
                  step={4}
                  value={live.physicalPreemptThresholdPx}
                  defaultValue={16}
                  unit=" px"
                  onChange={(physicalPreemptThresholdPx) =>
                    patchLive({ physicalPreemptThresholdPx }, { debounce: true })
                  }
                />
              </Row>
              <Row title={t("computer.settings.live.aiVisionMaxFps")}>
                <RangeSlider
                  label={t("computer.settings.live.aiVisionMaxFps")}
                  min={1}
                  max={15}
                  step={1}
                  value={live.aiVisionMaxFps}
                  defaultValue={5}
                  unit=" FPS"
                  onChange={(aiVisionMaxFps) => patchLive({ aiVisionMaxFps }, { debounce: true })}
                />
              </Row>
              <Row title={t("computer.settings.live.aiVisionMaxEdge")}>
                <Seg
                  label={t("computer.settings.live.aiVisionMaxEdge")}
                  value={live.aiVisionMaxEdge}
                  options={[
                    [768, "768px"],
                    [1024, "1024px"],
                    [1280, "1280px"],
                  ]}
                  onChange={(aiVisionMaxEdge) => patchLive({ aiVisionMaxEdge })}
                />
              </Row>
            </div>

            {/* Agent Isolation & Low-Level Automation Safety */}
            <div className="comp-adv-group" data-setting="computer.settings.isolation">
              <h5 className="comp-adv-subhead">{t("computer.settings.isolation")}</h5>
              <WizardOptionGroup mode="radio" layout="grid" label={t("computer.settings.isolation.mode")}>
                {(["background_only", "allow_foreground"] as const).map((mode) => (
                  <WizardOptionCard
                    key={mode}
                    mode="radio"
                    compact
                    icon={mode === "background_only" ? "shield" : "monitor"}
                    title={t(`computer.settings.isolation.${mode}`)}
                    description={t(`computer.settings.isolation.${mode}Desc`)}
                    selected={settings.isolation.mode === mode}
                    onSelect={() => patchIsolation({ mode })}
                  />
                ))}
              </WizardOptionGroup>
              <Row title={t("computer.settings.safety.scopeMode")}>
                <Seg
                  label={t("computer.settings.safety.scopeMode")}
                  value={settings.safety.scopeMode}
                  options={[
                    ["smart", t("computer.settings.safety.scope.smart")],
                    ["allowlist_only", t("computer.settings.safety.scope.allowlist_only")],
                    ["disabled", t("computer.settings.safety.scope.disabled")],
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

            {/* L3 AI-Computer Closed-Loop Latency Telemetry */}
            {advancedOpen ? <ComputerTelemetryDrawer connected={connected} /> : null}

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
