// @vitest-environment happy-dom
import { createHostStore, type HostClient, type HostDirectory, type HostSourceSummary } from "@ramulus/client";
import type { LocalVoiceStatus } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { Composer } from "./Composer.tsx";
import { workbenchDest } from "./index.tsx";
import { primeVoiceConfig } from "./voice-player.ts";
import {
  invalidateCachedVoiceStatus,
  notifyVoiceStatusUpdated,
  peekCachedVoiceStatus,
  peekVoiceDictationPlan,
  primeHostVoiceStatus,
  resolveVoiceDictationPlan,
} from "./voice-stt-router.ts";

function makeVoiceStatus(overrides: Partial<LocalVoiceStatus> = {}): LocalVoiceStatus {
  return {
    config: {
      sttProvider: "auto",
      activeModelId: "sensevoice-small-int8",
      language: "zh",
      mirror: "official",
      ttsEnabled: true,
      ttsProvider: "edge_neural",
      ttsRate: 1.0,
      ttsEdgeVoice: "auto",
      ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
      ttsLocalSpeakerId: 3,
      ttsVoice: null,
    },
    models: [
      {
        id: "sensevoice-small-int8",
        engine: "sherpa_onnx",
        modelKind: "sense_voice",
        tier: "zh_en",
        fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
        dirName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
        sizeMb: 158,
        languages: ["zh", "en"],
        officialUrl: "https://example.com/sensevoice.tar.bz2",
        cnMirrorUrl: "https://example.com/sensevoice.tar.bz2",
        sha256: null,
        recommended: true,
        installed: true,
        active: true,
        downloading: false,
        progressPercent: 100,
        downloadedBytes: 100,
        totalBytes: 100,
        localPath: "/models/sensevoice",
        error: null,
      },
    ],
    ttsModels: [],
    sherpaRuntime: {
      installed: true,
      installing: false,
      managed: true,
      version: "2.0.3",
      asrPath: "/models/_runtime/sherpa-onnx/bin/sherpa-onnx-offline",
      ttsPath: "/models/_runtime/sherpa-onnx/bin/sherpa-onnx-offline-tts",
      progressPercent: 100,
      error: null,
    },
    whisperCliAvailable: false,
    whisperCliPath: null,
    sherpaAvailable: true,
    sherpaTtsAvailable: true,
    modelsDir: "/models",
    ...overrides,
  };
}

function renderComposer(client: HostClient, opts: { locale?: "en" | "zh-CN"; workspaceId?: string } = {}) {
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const ui = createUiStore(null);
  const i18n = createI18n(opts.locale ?? "zh-CN");
  let capturedApi!: ShellApi;

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: webPlatform(),
      dests: {
        workbench: workbenchDest(),
      } as unknown as ShellApi["dests"],
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    capturedApi = api;
    return (
      <ShellContext.Provider value={api}>
        <Composer
          target="agent:a1"
          workspaceId={opts.workspaceId ?? "w-main"}
          fixedExecutor="codex"
          running={false}
          blocked={null}
          prepareSend={(r, commandId) => ({
            type: "agent.send",
            commandId,
            agentId: "a1",
            text: r.text,
            mentions: r.mentions,
            mode: r.how,
          })}
        />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const rendered = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  return {
    ...rendered,
    ui,
    store,
    api: capturedApi,
    dispose: () => {
      rendered.unmount();
      store.stop();
    },
  };
}

describe("Remote & Multi-Host Voice Dictation", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  });

  it("shares voice status across read-aloud and dictation without extending the original freshness window", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const status = makeVoiceStatus();
    const probe = vi.spyOn(client, "getVoiceStatus").mockResolvedValue(status);
    vi.useFakeTimers();
    try {
      await Promise.all([primeVoiceConfig(client), primeHostVoiceStatus(client)]);
      expect(probe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(16_000);
      await primeHostVoiceStatus(client);
      expect(probe).toHaveBeenCalledTimes(1);
      await primeVoiceConfig(client);
      expect(probe).toHaveBeenCalledTimes(2);
      await primeHostVoiceStatus(client, { force: true });
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("never restores a superseded voice response after a settings update or invalidation", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const stale = makeVoiceStatus();
    const latest = makeVoiceStatus({ models: [] });
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(stale);
    try {
      const beforeSave = primeHostVoiceStatus(client);
      notifyVoiceStatusUpdated(client, latest);
      expect(await beforeSave).toBe(latest);
      expect(peekCachedVoiceStatus(client)).toBe(latest);
      const beforeReset = primeHostVoiceStatus(client, { force: true });
      invalidateCachedVoiceStatus(client);
      expect(await beforeReset).toBeNull();
      expect(peekCachedVoiceStatus(client)).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("starts with a ready local model while a backup is pending, but waits for the owner's preference", async () => {
    const local = createFixtureClient({ script: false, latencyMs: 0 });
    const remote = createFixtureClient({ script: false, latencyMs: 0 });
    const sources = [
      { key: "local", local: true, enabled: true, connection: "live" },
      { key: "remote", local: false, enabled: true, connection: "live" },
    ];
    const hostStore = {
      client: local,
      directory: {
        clientForHost: (key: string) => (key === "local" ? local : remote),
        sourceForWorkspace: () => sources[1],
      },
      getState: () => ({ connection: "live", hostSources: sources }),
    } as unknown as ReturnType<typeof createHostStore>;
    const input = { hostStore, hasBrowserSpeech: true };
    const owned = { ...input, workspaceId: "remote~w1" };
    const status = makeVoiceStatus();
    const getLocal = vi.spyOn(local, "getVoiceStatus").mockResolvedValue(status);
    let finishRemote!: (value: LocalVoiceStatus) => void;
    const getRemote = vi.spyOn(remote, "getVoiceStatus").mockReturnValue(
      new Promise((resolve) => {
        finishRemote = resolve;
      }),
    );
    try {
      notifyVoiceStatusUpdated(local, status);
      expect(peekVoiceDictationPlan(input)).toMatchObject({ kind: "host_model", candidate: { key: "local" } });
      expect(peekVoiceDictationPlan(owned)).toBeNull();
      invalidateCachedVoiceStatus(local);
      const ownerPlan = resolveVoiceDictationPlan(owned);
      await expect(resolveVoiceDictationPlan(input)).resolves.toMatchObject({
        kind: "host_model",
        candidate: { key: "local" },
      });
      expect(getLocal).toHaveBeenCalledTimes(1);
      expect(getRemote).toHaveBeenCalledTimes(1);
      finishRemote({ ...status, config: { ...status.config, sttProvider: "os_dictation", language: "ja" } });
      await expect(ownerPlan).resolves.toMatchObject({ kind: "os_dictation", language: "ja" });
      invalidateCachedVoiceStatus(local);
      expect(peekVoiceDictationPlan(owned)).toMatchObject({ kind: "os_dictation", language: "ja" });
      expect(peekVoiceDictationPlan(input)).toBeNull();
    } finally {
      finishRemote(status);
      local.dispose();
      remote.dispose();
    }
  });

  it("routes STT automatically to a connected Remote Host when Local Host has no model installed", async () => {
    const localClient = createFixtureClient({ script: false, latencyMs: 0 });
    const remoteClient = createFixtureClient({ script: false, latencyMs: 0 });
    invalidateCachedVoiceStatus(localClient);
    invalidateCachedVoiceStatus(remoteClient);

    vi.spyOn(localClient, "getVoiceStatus").mockResolvedValue(
      makeVoiceStatus({
        models: makeVoiceStatus().models.map((m) => ({ ...m, installed: false, active: false })),
      }),
    );
    vi.spyOn(remoteClient, "getVoiceStatus").mockResolvedValue(makeVoiceStatus());

    const localSource: HostSourceSummary = {
      key: "local",
      name: "This Mac",
      alias: null,
      local: true,
      enabled: true,
      connection: "live",
      host: { id: "h-local", name: "This Mac" } as never,
    } as unknown as HostSourceSummary;
    const remoteSource: HostSourceSummary = {
      key: "remote-studio",
      name: "Mac Studio",
      alias: null,
      local: false,
      enabled: true,
      connection: "live",
      host: { id: "h-remote", name: "Mac Studio" } as never,
    } as unknown as HostSourceSummary;

    const fakeDirectory: Partial<HostDirectory> = {
      clientForHost: (key) => (key === "local" ? localClient : key === "remote-studio" ? remoteClient : undefined),
      sourceForWorkspace: (wsId) => (wsId === "remote-studio~w1" ? remoteSource : localSource),
    };
    const fakeStore = {
      client: localClient,
      directory: fakeDirectory as HostDirectory,
      getState: () => ({
        connection: "live" as const,
        hostSources: [localSource, remoteSource],
      }),
    };

    const plan = await resolveVoiceDictationPlan({
      hostStore: fakeStore as never,
      workspaceId: "remote-studio~w1",
      hasBrowserSpeech: false,
    });
    expect(plan.kind).toBe("host_model");
    if (plan.kind === "host_model") {
      expect(plan.candidate.key).toBe("remote-studio");
      expect(plan.candidate.local).toBe(false);
      expect(plan.candidate.label).toBe("Mac Studio");
    }

    localClient.dispose();
    remoteClient.dispose();
  });

  it("retains the recorded audio on remote transcription error and retries cleanly with binary audioBlob", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    invalidateCachedVoiceStatus(client);
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(makeVoiceStatus());
    const transcribeSpy = vi
      .spyOn(client, "transcribeVoiceAudio")
      .mockRejectedValueOnce(new Error("Relay channel timed out"))
      .mockResolvedValueOnce({
        text: "重试后成功转写",
        language: "zh",
        durationMs: 140,
        engine: "sherpa_onnx",
        modelId: "sensevoice-small-int8",
      });

    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      },
      configurable: true,
    });

    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["recorded-audio"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    const { ui, dispose } = renderComposer(client, { locale: "zh-CN" });
    try {
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      await waitFor(() => expect(screen.getByText("正在录音…")).toBeTruthy());

      // Finish via explicit "完成" button in the recording dock
      fireEvent.click(screen.getByRole("button", { name: "完成" }));

      // Error recovery dock appears with Retry button and retains audio
      await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
      const retryBtn = screen.getByRole("button", { name: "重试" });
      fireEvent.click(retryBtn);

      await waitFor(() => expect(ui.getState().drafts["agent:a1"]).toContain("重试后成功转写"));
      expect(transcribeSpy).toHaveBeenCalledTimes(2);
      const firstArg = transcribeSpy.mock.calls[0]?.[0];
      expect(firstArg && "audioBlob" in firstArg && firstArg.audioBlob instanceof Blob).toBe(true);
    } finally {
      dispose();
      client.dispose();
    }
  });

  it("cancels active recording cleanly with Escape without uploading audio", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    invalidateCachedVoiceStatus(client);
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(makeVoiceStatus());
    const transcribeSpy = vi.spyOn(client, "transcribeVoiceAudio");
    const stopTrack = vi.fn();

    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })),
      },
      configurable: true,
    });
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
      }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    const { dispose } = renderComposer(client, { locale: "zh-CN" });
    try {
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      await waitFor(() => expect(screen.getByText("正在录音…")).toBeTruthy());

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });

      await waitFor(() => expect(screen.queryByText("正在录音…")).toBeNull());
      expect(stopTrack).toHaveBeenCalled();
      expect(transcribeSpy).not.toHaveBeenCalled();
    } finally {
      dispose();
      client.dispose();
    }
  });

  it("diagnoses non-HTTPS remote HTTP origins and offers working audio-file transcription fallback", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    invalidateCachedVoiceStatus(client);
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(makeVoiceStatus());
    const transcribeSpy = vi.spyOn(client, "transcribeVoiceAudio").mockResolvedValue({
      text: "从音频文件转写成功",
      language: "zh",
      durationMs: 110,
      engine: "sherpa_onnx",
      modelId: "sensevoice-small-int8",
    });

    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });

    const { container, ui, dispose } = renderComposer(client, { locale: "zh-CN" });
    try {
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      await waitFor(() => expect(screen.getByText(/非 HTTPS 远程地址/)).toBeTruthy());
      expect(screen.getByRole("button", { name: "音频转写" })).toBeTruthy();

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"][accept="audio/*"]');
      expect(fileInput).not.toBeNull();
      const clip = new File([new Uint8Array(128)], "memo.wav", { type: "audio/wav" });
      fireEvent.change(fileInput!, { target: { files: [clip] } });

      await waitFor(() => expect(ui.getState().drafts["agent:a1"]).toContain("从音频文件转写成功"));
      expect(transcribeSpy).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      client.dispose();
    }
  });

  it("auto-resumes browser speech dictation across natural pauses instead of cutting off mid-sentence", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    invalidateCachedVoiceStatus(client);
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(
      makeVoiceStatus({
        config: { ...makeVoiceStatus().config, sttProvider: "os_dictation" },
      }),
    );

    const instances: FakeSpeechRec[] = [];
    class FakeSpeechRec {
      continuous = false;
      interimResults = false;
      lang = "";
      onresult:
        | ((ev: {
            resultIndex?: number;
            results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }>;
          }) => void)
        | null = null;
      onerror: ((ev: { error?: string }) => void) | null = null;
      onend: (() => void) | null = null;
      started = 0;
      stopped = 0;
      constructor() {
        instances.push(this);
      }
      start() {
        this.started += 1;
      }
      stop() {
        this.stopped += 1;
      }
    }
    vi.stubGlobal("SpeechRecognition", FakeSpeechRec);

    const { container, ui, dispose } = renderComposer(client, { locale: "zh-CN" });
    try {
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      await waitFor(() => expect(instances).toHaveLength(1));

      // Speak partial phrase, then browser fires unexpected onend during a pause.
      act(() => {
        instances[0]?.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: false, 0: { transcript: "前半句话" } }],
        });
        instances[0]?.onend?.();
      });

      // Partial words are preserved and recognition automatically spins up a fresh segment.
      await waitFor(() => expect(instances).toHaveLength(2));
      expect(ui.getState().drafts["agent:a1"]).toContain("前半句话");
      expect(screen.getByRole("status")).toBeTruthy();

      // Continue speaking after the pause, then explicitly tap Stop.
      act(() => {
        instances[1]?.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: "后半句话" } }],
        });
      });
      const doneBtn = container.querySelector<HTMLButtonElement>(".voice-dock-done");
      expect(doneBtn).not.toBeNull();
      fireEvent.click(doneBtn!);
      expect(ui.getState().drafts["agent:a1"]).toContain("后半句话");
    } finally {
      dispose();
      client.dispose();
    }
  });

  it("ignores Escape when a foreground overlay is open and preserves audio when mic track ends unexpectedly", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    invalidateCachedVoiceStatus(client);
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(makeVoiceStatus());
    const transcribeSpy = vi.spyOn(client, "transcribeVoiceAudio").mockResolvedValue({
      text: "意外中断前已保留的语音",
      language: "zh",
      durationMs: 120,
      engine: "sherpa_onnx",
      modelId: "sensevoice-small-int8",
    });

    const endedListeners = new Set<() => void>();
    const fakeTrack = {
      stop: vi.fn(),
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === "ended") endedListeners.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        if (ev === "ended") endedListeners.delete(fn);
      },
    };
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [fakeTrack] })),
      },
      configurable: true,
    });
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["saved-audio"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    const { container, ui, dispose } = renderComposer(client, { locale: "zh-CN" });
    const fakePopup = document.createElement("div");
    fakePopup.className = "pop";
    document.body.appendChild(fakePopup);
    try {
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      await waitFor(() => expect(screen.getByText("正在录音…")).toBeTruthy());

      // Pressing Escape while a popover is open must NOT cancel recording.
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(screen.getByText("正在录音…")).toBeTruthy();

      // Accidental immediate re-tap on the Mic button (< 550ms) must NOT cut off recording either.
      const micBtn = container.querySelector<HTMLButtonElement>(".voice-btn");
      expect(micBtn).not.toBeNull();
      fireEvent.click(micBtn!);
      expect(screen.getByText("正在录音…")).toBeTruthy();

      // OS / Bluetooth ending the mic track preserves and transcribes captured audio cleanly.
      act(() => {
        for (const fn of endedListeners) fn();
      });
      await waitFor(() => expect(ui.getState().drafts["agent:a1"]).toContain("意外中断前已保留的语音"));
      expect(transcribeSpy).toHaveBeenCalledTimes(1);
    } finally {
      fakePopup.remove();
      dispose();
      client.dispose();
    }
  });

  it("exposes the voice-dictate shortcut chord on the mic button and reflects custom bindings", () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    invalidateCachedVoiceStatus(client);
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(makeVoiceStatus());

    const { ui, dispose } = renderComposer(client, { locale: "zh-CN" });
    try {
      const btn = screen.getByRole("button", { name: "语音输入" });
      expect(btn.getAttribute("data-kbd")).toBe("⌥⌘V");
      expect(btn.getAttribute("aria-keyshortcuts")).toBeTruthy();

      act(() => {
        ui.getState().set((s) => ({
          prefs: {
            ...s.prefs,
            shortcuts: { ...s.prefs.shortcuts, bindings: { ...s.prefs.shortcuts.bindings, "voice-dictate": ["⇧⌘M"] } },
          },
        }));
      });
      expect(btn.getAttribute("data-kbd")).toBe("⇧⌘M");
    } finally {
      dispose();
      client.dispose();
    }
  });
});
