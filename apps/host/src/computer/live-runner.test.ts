import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { ComputerRoutes, type ComputerSession, ComputerSettings, type ComputerTarget } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { attachServerUpgrade, createApp } from "../server.ts";
import { type ComputerActor, ComputerCoordinator } from "./coordinator.ts";
import type { PersistentIpcClient } from "./ipc-client.ts";
import { ComputerLiveCredentialsStore, maskSecretKey } from "./live-credentials.ts";
import type {
  LiveRealtimeAdapterFactory,
  LiveRealtimeAudioChunk,
  LiveRealtimeInterruptReason,
  LiveRealtimeOutputEvent,
  LiveRealtimeProviderKind,
  LiveRealtimeSession,
  LiveRealtimeSessionConfig,
  LiveRealtimeToolResultInput,
  LiveRealtimeVideoFrame,
} from "./live-runner.ts";
import { createDefaultLiveRealtimeAdapter } from "./live-runner.ts";
import { LiveTimingWindow } from "./telemetry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

const SAMPLE_TARGET: ComputerTarget = {
  id: "display:1",
  kind: "display",
  label: "Primary Display",
  detail: "1920x1080",
  appName: null,
  pid: null,
  windowId: null,
  displayId: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  pixelScale: 2,
  spaceId: null,
  onCurrentSpace: true,
  backgroundCapable: true,
  geometryEpoch: 4,
};

const HUMAN_ACTOR: ComputerActor = { kind: "local-operator", actorId: "operator-1" };

interface MockRealtimeHandle {
  readonly config: LiveRealtimeSessionConfig;
  readonly session: LiveRealtimeSession;
  readonly frames: LiveRealtimeVideoFrame[];
  readonly audioChunks: LiveRealtimeAudioChunk[];
  readonly toolResults: LiveRealtimeToolResultInput[];
  readonly interrupts: LiveRealtimeInterruptReason[];
  readonly closedReasons: string[];
  emit(ev: LiveRealtimeOutputEvent): void;
}

function createMockRealtimeSession(config: LiveRealtimeSessionConfig): MockRealtimeHandle {
  const listeners = new Set<(ev: LiveRealtimeOutputEvent) => void>();
  const frames: LiveRealtimeVideoFrame[] = [];
  const audioChunks: LiveRealtimeAudioChunk[] = [];
  const toolResults: LiveRealtimeToolResultInput[] = [];
  const interrupts: LiveRealtimeInterruptReason[] = [];
  const closedReasons: string[] = [];
  let state: LiveRealtimeSession["state"] = "open";

  const emit = (ev: LiveRealtimeOutputEvent) => {
    for (const fn of [...listeners]) fn(ev);
  };

  const session: LiveRealtimeSession = {
    provider: config.provider,
    model: config.model,
    get state() {
      return state;
    },
    async sendVideoFrame(frame) {
      frames.push(frame);
    },
    async sendAudioChunk(chunk) {
      audioChunks.push(chunk);
    },
    async sendText() {},
    async sendToolResult(result) {
      toolResults.push(result);
    },
    async interrupt(reason) {
      interrupts.push(reason);
      emit({ type: "interrupted", reason, source: "client" });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close(reason = "close") {
      if (state === "closed") return;
      state = "closed";
      closedReasons.push(reason);
      emit({ type: "closed", code: 1000, reason });
      listeners.clear();
    },
  };

  return { config, session, frames, audioChunks, toolResults, interrupts, closedReasons, emit };
}

class FakeIpcClient extends EventEmitter {
  connected = true;
  frameSeq = 100;
  advanceFrameEachCall = true;
  readonly rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly overlayUpserts: unknown[] = [];
  readonly overlayClears: unknown[] = [];

  isConnected() {
    return this.connected;
  }
  helloInfo() {
    return { version: "2.0.0", encoders: ["h264"], capabilities: { liveAnnotations: true, aiVisionTap: true } };
  }
  async connect() {
    this.connected = true;
    return true;
  }
  async close() {
    this.connected = false;
  }
  async listTargets() {
    return { targets: [SAMPLE_TARGET], geometryEpoch: SAMPLE_TARGET.geometryEpoch };
  }
  async subscribeTargets() {
    return { targets: [SAMPLE_TARGET], geometryEpoch: SAMPLE_TARGET.geometryEpoch };
  }
  async configure() {
    return { ok: true };
  }
  async privacyBlackoutSync() {
    return { ok: true };
  }
  async permissionsStatus() {
    return { accessibility: true, screen_recording: true };
  }
  async overlayAnnotationsUpsert(params: Record<string, unknown>) {
    this.overlayUpserts.push(params);
    return { ok: true };
  }
  async overlayAnnotationsClear(params: Record<string, unknown>) {
    this.overlayClears.push(params);
    return { ok: true };
  }
  async aiVisionFrame(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "ai.vision.frame", params });
    if (this.advanceFrameEachCall) this.frameSeq += 1;
    return {
      frameBase64: Buffer.from(`masked-jpeg-${this.frameSeq}`).toString("base64"),
      mimeType: "image/jpeg",
      width: 1024,
      height: 576,
      anchor: {
        frameSeq: this.frameSeq,
        captureTsUs: Date.now() * 1000,
        geometryEpoch: SAMPLE_TARGET.geometryEpoch,
        displayId: 1,
        cursorNx: 0.5,
        cursorNy: 0.5,
      },
    };
  }
  async inputPointer(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "input.pointer", params });
    return { effect: "confirmed" };
  }
  async cursorHitTest() {
    return { role: "AXButton", isPassword: false, label: "Preview" };
  }
  async inputKey(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "input.key", params });
    return { effect: "confirmed" };
  }
  async inputText(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "input.text", params });
    return { effect: "confirmed" };
  }
  async agentToolCall(name: string, args: Record<string, unknown>) {
    this.rpcCalls.push({ method: `tool.${name}`, params: args });
    return { structuredContent: { ok: true }, content: [{ type: "text", text: "ok" }] };
  }
  async closeStream() {
    return { ok: true };
  }
}

function createFakeRepo(settingsOverrides?: Partial<ComputerSettings["live"]>) {
  const sessions = new Map<string, ComputerSession>();
  const audits: unknown[] = [];
  const listeners = new Set<(ev: unknown) => void>();
  let settings: ComputerSettings = ComputerSettings.parse({
    live: { enabled: true, defaultSubMode: "guide", aiVisionMaxFps: 15, ...settingsOverrides },
  });
  const emit = (ev: unknown) => {
    for (const fn of listeners) fn(ev);
  };
  return {
    sessions,
    audits,
    repo: {
      subscribe: (fn: (ev: unknown) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      computerSettings: () => settings,
      saveComputerSettings: (next: ComputerSettings) => {
        settings = next;
        emit({ type: "computer.settings.upserted", settings: next });
      },
      computerSessions: () => [...sessions.values()],
      computerSession: (id: string) => sessions.get(id),
      saveComputerSession: (s: ComputerSession) => {
        sessions.set(s.id, s);
        emit({ type: "computer.session.upserted", session: s });
      },
      deleteComputerSession: (id: string) => {
        sessions.delete(id);
        emit({ type: "computer.session.removed", sessionId: id });
      },
      saveComputerAuditEvent: (ev: unknown) => {
        audits.push(ev);
      },
      computerAuditEvents: () => audits,
      computerHandoffRequested: vi.fn(),
      write: <T>(fn: () => T) => fn(),
    },
  };
}

describe("ComputerLiveCredentialsStore", () => {
  it("enforces priority vault (0o600) > env_file > env, masks all secrets, supports clearing, and degrades cleanly to standard_agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-creds-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const envFilePath = join(dir, "live.env");
    writeFileSync(
      envFilePath,
      [
        "# private test env",
        'OPENAI_API_KEY="sk-envfile-primary-key-1111"',
        "OPENAI_API_KEY_FALLBACK=sk-envfile-fallback-key-2222",
        "OPENAI_BASE_URL=https://relay.example.test/v1",
        "GEMINI_API_KEY=AIzaSyEnvFileGeminiSecret3333",
        "OPEN_VLM_ENDPOINT_URL=ws://127.0.0.1:9001/v1/realtime",
      ].join("\n"),
      "utf8",
    );

    // 1. Zero keys -> auto degrades to standard_agent
    const emptyStore = new ComputerLiveCredentialsStore({ dataDir: dir, env: {}, envFilePath: null });
    const emptyStatus = emptyStore.getStatus();
    expect(emptyStatus.standardFallbackReady).toBe(true);
    expect(emptyStatus.openai.configured).toBe(false);
    expect(emptyStatus.openai.source).toBe("none");
    expect(emptyStore.resolveProviderCredentials("auto")).toMatchObject({
      requestedProvider: "auto",
      effectiveProvider: "standard_agent",
      degradedReason: "no_realtime_api_key_using_standard_mode",
      slots: [],
    });
    expect(emptyStore.resolveProviderCredentials("standard_agent")).toMatchObject({
      effectiveProvider: "standard_agent",
      degradedReason: null,
    });
    expect(emptyStore.resolveProviderCredentials("openai_realtime")).toMatchObject({
      effectiveProvider: "standard_agent",
      degradedReason: "openai_realtime_api_key_missing_using_standard_mode",
    });

    // 2. Process env only
    const envOnlyStore = new ComputerLiveCredentialsStore({
      dataDir: dir,
      env: { OPENAI_API_KEY: "sk-proc-env-key-9999" },
      envFilePath: null,
    });
    expect(envOnlyStore.getStatus().openai).toMatchObject({
      configured: true,
      primaryMasked: "sk-…9999",
      source: "env",
    });

    // 3. Env file overrides process env
    const envFileStore = new ComputerLiveCredentialsStore({
      dataDir: dir,
      env: {
        RAMULUS_COMPUTER_LIVE_ENV_FILE: envFilePath,
        OPENAI_API_KEY: "sk-proc-env-key-9999",
      },
    });
    const envFileStatus = envFileStore.getStatus();
    expect(envFileStatus.openai).toMatchObject({
      configured: true,
      primaryMasked: "sk-…1111",
      fallbackConfigured: true,
      fallbackMasked: "sk-…2222",
      baseUrl: "https://relay.example.test/v1",
      source: "env_file",
    });
    expect(envFileStatus.gemini).toMatchObject({
      configured: true,
      primaryMasked: "AIz…3333",
      source: "env_file",
    });
    expect(envFileStatus.openVlm).toMatchObject({
      configured: true,
      endpointUrl: "ws://127.0.0.1:9001/v1/realtime",
    });
    expect(JSON.stringify(envFileStatus)).not.toContain("envfile-primary");
    expect(JSON.stringify(envFileStatus)).not.toContain("AIzaSyEnvFile");

    // 4. Vault update overrides env_file & writes atomically with 0o600
    const updated = envFileStore.update({
      preferredProvider: "auto",
      openaiPrimaryKey: "sk-vault-secret-key-abcd",
      openaiFallbackKey: "short9",
    });
    expect(updated.openai).toMatchObject({
      configured: true,
      primaryMasked: "sk-…abcd",
      fallbackConfigured: true,
      fallbackMasked: "****",
      source: "vault",
    });
    expect(maskSecretKey("short9")).toBe("****");
    expect(maskSecretKey("sk-1234567890abcd")).toBe("sk-…abcd");
    expect(envFileStore.filePath).toBeTruthy();
    if (process.platform !== "win32") {
      const mode = statSync(envFileStore.filePath!).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const rawOnDisk = readFileSync(envFileStore.filePath!, "utf8");
    expect(rawOnDisk).toContain("sk-vault-secret-key-abcd");

    // 5. Clearing keys with null / "" reverts to env_file (or unconfigured when no env_file)
    const cleared = envFileStore.update({ openaiPrimaryKey: null, openaiFallbackKey: "" });
    expect(cleared.openai.primaryMasked).toBe("sk-…1111");
    expect(cleared.openai.source).toBe("env_file");
  });
});

describe("Live provider wire protocol on loopback", () => {
  it("keeps only the 64 most recent measured timings and does not fill absent stages with zeros", () => {
    const window = new LiveTimingWindow();
    expect(window.record("tool", NaN)).toEqual({});
    for (let i = 0; i <= 99; i++) window.record("capture", i);
    expect(window.record("feedback", 0)).toEqual({
      capture: { samples: 64, p50Ms: 67, p95Ms: 96 },
      feedback: { samples: 1, p50Ms: 0, p95Ms: 0 },
    });
  });
  async function receiver(kind: LiveRealtimeProviderKind) {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => {
      for (const peer of server.clients) peer.terminate();
      server.close();
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const received: Record<string, unknown>[] = [];
    const socket = deferred<WebSocket>();
    server.on("connection", (ws) => {
      ws.on("message", (raw) => received.push(JSON.parse(raw.toString())));
      socket.resolve(ws);
    });
    const signal = new AbortController();
    const endpointUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/test`;
    let ready = false;
    const connecting = createDefaultLiveRealtimeAdapter(kind)
      .connect({ provider: kind, model: "test-model", endpointUrl, signal: signal.signal })
      .then((client) => {
        ready = true;
        return client;
      });
    const peer = await socket.promise;
    await vi.waitFor(() => expect(received).toHaveLength(1));
    return {
      peer,
      received,
      connecting,
      signal,
      ready: () => ready,
      send: (msg: unknown) => peer.send(JSON.stringify(msg)),
    };
  }
  it("waits for the acknowledged OpenAI configuration, streams 24 kHz mono and ignores retired response IDs", async () => {
    const { send, connecting, received, ready } = await receiver("openai_realtime");
    expect(received[0]).toMatchObject({
      type: "session.update",
      session: { audio: { input: { format: { type: "audio/pcm", rate: 24000 } } } },
    });
    send({ type: "session.created", session: { id: "provider-session" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ready()).toBe(false);
    send({ type: "session.updated", session: { id: "provider-session" } });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    const samples = Int16Array.from({ length: 320 }, (_, i) => i * 30);
    for (const part of [samples.subarray(0, 101), samples.subarray(101)]) {
      await client.sendAudioChunk({
        pcm16Base64: Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString("base64"),
        channels: 1,
        sampleRateHz: 16000,
      });
    }
    await expect(client.sendAudioChunk({ opusBase64: "AQID", sampleRateHz: 48000, channels: 1 })).rejects.toThrow();
    await client.sendText("Check the chart");
    await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ type: "response.create" }));
    const pcm = Buffer.concat(
      received.filter((p) => p.type === "input_audio_buffer.append").map((p) => Buffer.from(String(p.audio), "base64")),
    );
    expect(pcm.byteLength).toBe(480 * 2);
    expect(pcm.readInt16LE(152 * 2) - pcm.readInt16LE(151 * 2)).toBe(20);
    send({ type: "response.created", response: { id: "old" } });
    send({ type: "response.output_audio.delta", response_id: "old", delta: "AAA=" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "audio_delta")).toBe(true));
    await client.interrupt("barge_in");
    send({ type: "response.output_audio.delta", response_id: "old", delta: "AgA=" });
    send({
      type: "response.function_call_arguments.done",
      response_id: "old",
      call_id: "late",
      name: "computer_act",
      arguments: "{}",
    });
    send({ type: "response.done", response: { id: "old", status: "cancelled" } });
    send({ type: "response.created", response: { id: "new" } });
    send({ type: "response.output_audio_transcript.delta", response_id: "new", delta: "Corrected" });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "transcript_delta", delta: "Corrected" }));
    expect(events.filter((e) => e.type === "audio_delta")).toHaveLength(1);
    expect(events.some((e) => e.type === "action")).toBe(false);
    expect(received.some((msg) => msg.type === "input_audio_buffer.clear")).toBe(false);
    await client.sendToolResult({ toolName: "computer_annotate", callId: "new-call", output: { ok: true } });
    await vi.waitFor(() =>
      expect(received.at(-2)).toMatchObject({ item: { type: "function_call_output", call_id: "new-call" } }),
    );
    await client.close();
  });

  it("carries only a fresh token across OpenAI create, deltas and completion", async () => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated", session: { id: "test-session" } });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    const requestId = "f0b8cf38-c38a-4fba-9eeb-c068ce329954";
    await client.sendText("Inspect the report", { requestId });
    await vi.waitFor(() =>
      expect(received.at(-1)).toEqual({
        type: "response.create",
        response: { metadata: { ramulus_request: requestId } },
      }),
    );
    const response = { id: "r1", metadata: { ramulus_request: requestId } };
    send({ type: "response.created", response });
    send({ type: "response.output_text.delta", response_id: "r1", delta: "one" });
    send({ type: "response.done", response: { id: "r1", status: "completed" } });
    send({ type: "response.done", response });
    send({ type: "response.output_text.delta", response_id: "r1", delta: "late" });
    send({ type: "response.output_text.delta", response_id: "r2", delta: "two" });
    send({ type: "response.done", response: { ...response, id: "r2" } });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "turn_complete", responseId: "r2" }));
    expect(events).toMatchObject([
      { type: "transcript_delta", responseId: "r1", requestId, delta: "one" },
      { type: "turn_complete", responseId: "r1", requestId },
      { type: "transcript_delta", responseId: "r2", delta: "two" },
      { type: "turn_complete", responseId: "r2", requestId },
    ]);
    await client.close();
  });

  it("waits for Gemini setup and keeps the image, mono PCM, captions and voice response in the negotiated format", async () => {
    const { send, connecting, received } = await receiver("gemini_live");
    expect(received[0]).toMatchObject({
      setup: {
        generationConfig: { responseModalities: ["AUDIO"] },
        outputAudioTranscription: {},
        inputAudioTranscription: {},
      },
    });
    send({ setupComplete: {} });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    await client.sendAudioChunk({ pcm16Base64: "AAA=", channels: 1, sampleRateHz: 16000 });
    await client.sendVideoFrame({ dataBase64: "AQID", mimeType: "image/jpeg", width: 1, height: 1 });
    await client.sendText("Explain");
    await vi.waitFor(() => expect(received).toHaveLength(4));
    expect(received[1]).toMatchObject({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AAA=" } } });
    expect(received[2]).toMatchObject({ realtimeInput: { video: { mimeType: "image/jpeg", data: "AQID" } } });
    expect(received[3]).toMatchObject({ clientContent: { turnComplete: true } });
    send({
      serverContent: {
        outputTranscription: { text: "A chart" },
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAA=" } }] },
        turnComplete: true,
      },
    });
    await vi.waitFor(() =>
      expect(events.map((e) => e.type)).toEqual(["transcript_delta", "audio_delta", "turn_complete"]),
    );
    await client.close();
  });
  it("does not treat a socket connection as a working model and aborts pending setup", async () => {
    const { connecting, signal } = await receiver("open_vlm");
    signal.abort();
    await expect(connecting).rejects.toThrow(/cancelled/);
  });
});

describe("ComputerLiveRunnerManager & Coordinator Integration", () => {
  it("reports missing macOS screen access before capture or model startup and recovers after a fresh grant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-perms-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ipc = new FakeIpcClient();
    const check = vi
      .spyOn(ipc, "permissionsStatus")
      .mockResolvedValue({ accessibility: true, screen_recording: false });
    const { repo } = createFakeRepo();
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: dir,
      platform: "darwin",
      liveCredentialsEnv: {},
      liveCredentialsEnvFilePath: null,
    });
    cleanups.push(() => coordinator.shutdown());
    const session = await coordinator.openSession({ targetId: SAMPLE_TARGET.id, mode: "live" }, HUMAN_ACTOR);
    const denied = { status: 403, code: "computer_permissions_required", detail: { screenRecording: false } };
    await expect(coordinator.getAiVisionFrame(session.id, {}, HUMAN_ACTOR)).rejects.toMatchObject(denied);
    await expect(coordinator.startLiveLoop(session.id, {}, HUMAN_ACTOR)).rejects.toMatchObject(denied);
    expect(ipc.rpcCalls.some((c) => c.method === "ai.vision.frame")).toBe(false);
    expect(check).toHaveBeenCalledTimes(1);
    check.mockResolvedValue({ accessibility: true, screen_recording: true });
    await coordinator.status(undefined, { fresh: true });
    expect((await coordinator.getAiVisionFrame(session.id, {}, HUMAN_ACTOR)).anchor.displayId).toBe(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  function liveHarness(
    factory?: LiveRealtimeAdapterFactory,
    env: NodeJS.ProcessEnv = { OPEN_VLM_ENDPOINT_URL: "ws://fake.invalid" },
  ) {
    const ipc = new FakeIpcClient();
    const { repo } = createFakeRepo();
    const handles: MockRealtimeHandle[] = [];
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: null,
      platform: "darwin",
      liveCredentialsEnv: env,
      liveCredentialsEnvFilePath: null,
      liveAdapterFactory:
        factory ??
        ((kind) => ({
          kind,
          label: "Fixture",
          async connect(config) {
            const handle = createMockRealtimeSession(config);
            handles.push(handle);
            return handle.session;
          },
        })),
    });
    cleanups.push(() => coordinator.shutdown());
    const enable = (enabled: boolean) => {
      const current = coordinator.getSettings();
      coordinator.updateSettings({ ...current, live: { ...current.live, enabled } }, HUMAN_ACTOR);
    };
    const open = () =>
      coordinator.openSession({ targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide" }, HUMAN_ACTOR);
    return { coordinator, ipc, handles, enable, open };
  }

  it("opts into the stream cache only with a target-aware daemon and never for an explicit fresh observation", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    coordinator.registerSessionStream(id, "viewer", { maxFps: 30, maxBitrateBps: 500000 }, "auto");
    const spy = vi.spyOn(ipc, "aiVisionFrame");
    await coordinator.getAiVisionFrame(id, {}, HUMAN_ACTOR);
    expect(spy.mock.calls.at(-1)?.[0]).not.toHaveProperty("streamId");
    const hello = ipc.helloInfo();
    vi.spyOn(ipc, "helloInfo").mockReturnValue({
      ...hello,
      capabilities: { ...hello.capabilities, ...{ scopedVisionFrames: true } },
    });
    await coordinator.getAiVisionFrame(id, {}, HUMAN_ACTOR);
    expect(spy.mock.calls.at(-1)?.[0]).toMatchObject({ streamId: "viewer", targetId: SAMPLE_TARGET.id });
    await coordinator.getAiVisionFrame(id, { forceFresh: true }, HUMAN_ACTOR);
    expect(spy.mock.calls.at(-1)?.[0]).not.toHaveProperty("streamId");
    coordinator.unregisterSessionStream(id);
  });

  describe("realtime frame cadence", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("spends capture and send time inside the period, skipping missed ticks after a stall", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, handles, open } = liveHarness();
      const { id } = await open();
      const start = performance.now();
      const times: number[] = [];
      const original = ipc.aiVisionFrame.bind(ipc);
      vi.spyOn(ipc, "aiVisionFrame").mockImplementation(async (params) => {
        times.push(performance.now() - start);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return original(params);
      });
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      const write = vi.spyOn(handles[0]!.session, "sendVideoFrame").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, times.length === 2 ? 420 : 20));
      });
      await vi.advanceTimersByTimeAsync(670);
      expect(times).toEqual([0, 200]);
      await vi.advanceTimersByTimeAsync(205);
      expect(times).toEqual([0, 200, 671, 871]);
      expect(write).toHaveBeenCalledTimes(3);
      await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(1000);
      expect(times).toHaveLength(4);
      expect(write).toHaveBeenCalledTimes(3);
    });

    it.each(["resume", "restart"])("waits for a retired capture before %s and discards its pixels", async (mode) => {
      vi.useFakeTimers();
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      const gate = deferred<void>();
      const original = coordinator.getAiVisionFrame.bind(coordinator);
      const capture = vi.spyOn(coordinator, "getAiVisionFrame").mockImplementationOnce(async (...args) => {
        const frame = await original(...args);
        await gate.promise;
        return frame;
      });
      const start = () => coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      await start();
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "restart") await start();
      else {
        for (let i = 0; i < 3; i++) {
          await coordinator.liveRunner.interrupt(id);
          coordinator.liveRunner.resume(id);
        }
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0]?.[3]?.aborted).toBe(true);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(200);
      expect(capture).toHaveBeenCalledTimes(3);
      expect(handles.flatMap((handle) => handle.frames.map((frame) => frame.anchor?.frameSeq))).toEqual([102, 103]);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({ framesCaptured: 2, captureFailures: 0 });
    });

    it("ignores a retired socket error, preserves the static heartbeat and stays idle in standard mode", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, handles, open } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      const gate = deferred<void>();
      const capture = vi.spyOn(ipc, "aiVisionFrame");
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      const write = vi.spyOn(handles[0]!.session, "sendVideoFrame").mockImplementationOnce(async () => {
        await gate.promise;
        throw new Error("retired");
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(write).toHaveBeenCalledOnce();
      await coordinator.liveRunner.interrupt(id);
      coordinator.liveRunner.resume(id);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(2999);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({ framesSent: 1, sendFailures: 0 });
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).framesSent).toBe(2);
      await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
      capture.mockClear();
      await vi.advanceTimersByTimeAsync(5000);
      expect(capture).not.toHaveBeenCalled();
    });
  });

  it("suppresses unchanged pixels despite advancing frame IDs and shuts down on a permission denial", async () => {
    const { coordinator, ipc, handles, open } = liveHarness();
    const { id } = await open();
    const original = ipc.aiVisionFrame.bind(ipc);
    const spy = vi
      .spyOn(ipc, "aiVisionFrame")
      .mockImplementation(async (params) => ({ ...(await original(params)), frameBase64: "AQID" }));
    await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
    await vi.waitFor(() => expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).framesDropped).toBeGreaterThan(0));
    const rt = handles[0]!;
    expect(rt.frames).toHaveLength(1);
    spy.mockRestore();
    await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThan(1));
    const failure = vi
      .spyOn(coordinator, "getAiVisionFrame")
      .mockRejectedValue(Object.assign(new Error("Denied"), { status: 403, code: "computer_permissions_required" }));
    await vi.waitFor(() =>
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({
        state: "error",
        running: false,
        captureFailures: 1,
        lastError: "computer_permissions_required",
      }),
    );
    expect(failure).toHaveBeenCalledTimes(1);
    expect(rt.closedReasons).toHaveLength(1);
    expect(coordinator.liveRunner.getLatestFrame(id)).toBeNull();
    expect(coordinator.pushLiveAudioChunk(id, { sampleRateHz: 16000, pcm16Base64: "AAA=" })).toBe(false);
  });

  it("reports setup fallback and never replays audio or text after a closed provider socket", async () => {
    const failed = liveHarness((kind) => ({
      kind,
      label: "Unavailable",
      async connect() {
        throw new Error("Connection timed out");
      },
    }));
    const { id } = await failed.open();
    const fallback = await failed.coordinator.startLiveLoop(id, { provider: "auto" }, HUMAN_ACTOR);
    expect(fallback).toMatchObject({
      running: true,
      effectiveProvider: "standard_agent",
      model: null,
      degradedReason: "realtime_connect_failed_using_standard_mode",
      framesSent: 0,
    });
    const unavailable = await failed.coordinator.startLiveLoop(id, { provider: "open_vlm" }, HUMAN_ACTOR);
    expect(unavailable).toMatchObject({ running: false, state: "error", framesSent: 0 });
    const active = liveHarness();
    const session = await active.open();
    const first = await active.coordinator.startLiveLoop(session.id, {}, HUMAN_ACTOR);
    active.handles[0]!.emit({ type: "closed", code: 1006 });
    expect(active.coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR)).toMatchObject({
      running: false,
      state: "error",
      lastError: "live_connection_lost",
    });
    expect(active.coordinator.pushLiveAudioChunk(session.id, { pcm16Base64: "AAA=", sampleRateHz: 16000 })).toBe(false);
    const next = await active.coordinator.startLiveLoop(session.id, {}, HUMAN_ACTOR);
    expect(next.liveRunId).not.toEqual(first.liveRunId);
    expect(active.handles[1]!.audioChunks).toHaveLength(0);
    await expect(
      active.coordinator.sendLiveInstruction(
        session.id,
        { liveRunId: first.liveRunId!, commandId: "stale-command", text: "Do not send" },
        HUMAN_ACTOR,
      ),
    ).rejects.toMatchObject({ code: "live_loop_not_running" });
  });

  it("requires the current privacy policy before opening a model connection and retires the run on revocation", async () => {
    const { coordinator, ipc, handles, open } = liveHarness();
    const { id } = await open();
    const policy = deferred<{ ok: boolean }>();
    const sync = vi.spyOn(ipc, "privacyBlackoutSync").mockReturnValueOnce(policy.promise);
    const waiting = coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    expect(handles).toHaveLength(0);
    policy.resolve({ ok: false });
    await expect(waiting).rejects.toMatchObject({ code: "privacy_sync_failed" });
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(handles[0]?.frames.length).toBeGreaterThan(0));
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, blackoutMode: "mask_only" } }, HUMAN_ACTOR);
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    ipc.emit("permissions.changed", { screen_recording: false, accessibility: true });
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    ipc.emit("permissions.changed", { screen_recording: true, accessibility: true });
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    ipc.emit("disconnected");
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    ipc.emit("connected");
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    expect(handles.every((rt) => rt.closedReasons.length === 1)).toBe(true);
  });

  it("revokes running streams synchronously and drops late frames, tool events and transcripts after re-enabling", async () => {
    const { coordinator, ipc, handles, enable, open } = liveHarness();
    const { id } = await open();
    const first = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    expect(first.effectiveProvider).toBe("open_vlm");
    const rt = handles[0]!;
    await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThanOrEqual(1));
    const capture = deferred<Awaited<ReturnType<typeof ipc.aiVisionFrame>>>();
    const frame = await ipc.aiVisionFrame({});
    const spy = vi.spyOn(ipc, "aiVisionFrame").mockReturnValueOnce(capture.promise);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    const count = rt.frames.length;
    enable(false);
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).running).toBe(false);
    expect(coordinator.liveRunner.getLatestFrame(id)).toBeNull();
    expect(coordinator.pushLiveAudioChunk(id, { pcm16Base64: "AAA=", sampleRateHz: 16000 })).toBe(false);
    expect(coordinator.pushLiveTranscript(id, { text: "discarded", final: true })).toBe(false);
    expect(rt.closedReasons).toHaveLength(1);
    await expect(coordinator.startLiveLoop(id, {}, HUMAN_ACTOR)).rejects.toMatchObject({
      code: "computer_live_disabled",
    });
    enable(true);
    capture.resolve(frame);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "stale",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.5, ny: 0.5 },
    });
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(rt.frames).toHaveLength(count);
    expect(ipc.overlayUpserts).toHaveLength(0);
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    expect(coordinator.liveRunner.getLatestFrame(id)).toBeNull();
    await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
    expect(rt.closedReasons).toHaveLength(1);
  });

  it("rejects a concurrent start and retires a late provider connection without reviving it or killing the new generation", async () => {
    const late = deferred<LiveRealtimeSession>();
    const handles: MockRealtimeHandle[] = [];
    const { coordinator, enable, open } = liveHarness((kind) => ({
      kind,
      label: "Delayed",
      async connect(config) {
        const handle = createMockRealtimeSession(config);
        handles.push(handle);
        return handles.length === 1 ? late.promise : handle.session;
      },
    }));
    const { id } = await open();
    const starting = coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(handles).toHaveLength(1));
    await expect(coordinator.startLiveLoop(id, {}, HUMAN_ACTOR)).rejects.toMatchObject({ code: "live_start_pending" });
    enable(false);
    enable(true);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    late.resolve(handles[0]!.session);
    await expect(starting).rejects.toMatchObject({ code: "live_start_cancelled" });
    expect(handles[0]!.closedReasons).toHaveLength(1);
    expect(handles[0]!.frames).toHaveLength(0);
    expect(coordinator.liveRunner.isRunning(id)).toBe(true);
    await vi.waitFor(() => expect(handles[1]!.frames.length).toBeGreaterThan(0));
  });

  it("forwards the first utterance, cancels only the old turn on speech and keeps physical takeover latched", async () => {
    const { coordinator, handles, ipc, open } = liveHarness();
    const { id } = await open();
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const rt = handles[0]!;
    const audio = () => coordinator.pushLiveAudioChunk(id, { sampleRateHz: 16000, pcm16Base64: "AAA=" });
    for (let i = 0; i < 5; i++) {
      expect(audio()).toBe(true);
      if (!i) await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
    }
    expect(rt.audioChunks).toHaveLength(5);
    expect(rt.interrupts).toEqual([]);
    rt.emit({ type: "action", phase: "begin", callId: "old", toolName: "computer_annotate" });
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "queued",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.3, ny: 0.4 },
    });
    await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "old",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.8, ny: 0.4 },
    });
    expect(audio()).toBe(true);
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).state).toBe("listening");
    expect(rt.interrupts).toEqual(["barge_in"]);
    expect(ipc.overlayUpserts).toHaveLength(0);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "new",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.7, ny: 0.5 },
    });
    await vi.waitFor(() => expect(ipc.overlayUpserts).toHaveLength(1));
    await coordinator.triggerBargeIn(id, "physical_preempt", HUMAN_ACTOR);
    rt.emit({ type: "interrupted", source: "server", reason: "barge_in" });
    await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
    expect(audio()).toBe(false);
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).state).toBe("paused");
    await expect(coordinator.liveRunner.executeAction(id, "computer_annotate", {})).rejects.toMatchObject({
      code: "live_loop_not_running",
    });
  });

  it("isolates the microphone and playback by operator and run, preserves a correction and clears playback immediately", async () => {
    const { coordinator, handles, enable, open } = liveHarness();
    const { id } = await open();
    const liveRunId = (await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR)).liveRunId!;
    const send = vi.fn();
    const attach = (actor = HUMAN_ACTOR) => coordinator.openLiveAudio(id, liveRunId, "ch1", actor, send);
    expect(() => attach({ ...HUMAN_ACTOR, actorId: "other" })).toThrow();
    const voice = attach();
    expect(() => attach()).toThrow();
    const rt = handles[0]!;
    const samples = Int16Array.from({ length: 640 }, (_, i) => Math.sin((i * Math.PI) / 20) * 18000);
    const pcm = Buffer.from(samples.buffer).toString("base64");
    voice.push(0, pcm);
    voice.push(0, pcm);
    expect(rt.audioChunks).toHaveLength(1);
    expect(rt.interrupts).toHaveLength(0);
    for (let i = 1; i <= 24; i++) voice.push(i, Buffer.alloc(1280).toString("base64"));
    rt.emit({ type: "audio_delta", pcm16Base64: Buffer.alloc(6400).toString("base64"), sampleRateHz: 24000 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "live.audio.output", seq: 1, liveRunId, channelId: "ch1" }),
    );
    voice.push(25, pcm);
    voice.push(26, pcm);
    expect(rt.audioChunks).toHaveLength(27);
    expect(rt.interrupts).toEqual(["barge_in"]);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ state: "clear" }));
    enable(false);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ state: "closed" }));
    enable(true);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    voice.push(27, pcm);
    expect(handles[1]!.audioChunks).toHaveLength(0);
    expect(() => attach()).toThrow();
    voice.close();
  });

  it("enforces operator consent, protects secure fields and cancels approvals on Live revocation", async () => {
    const { coordinator, ipc, enable, open } = liveHarness();
    const { id } = await open();
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const act = (args: Record<string, unknown>) => coordinator.liveRunner.executeAction(id, "computer_act", args);
    const click = () => act({ kind: "click", nx: 0.4, ny: 0.3 });
    const pointer = () => ipc.rpcCalls.filter((c) => c.method === "input.pointer");
    await expect(click()).rejects.toMatchObject({ code: "live_guide_mode_only" });
    await expect(
      coordinator.liveRunner.executeAction(id, "computer_handoff_bg", { targetId: "different" }),
    ).rejects.toMatchObject({ code: "live_target_confirmation_required" });
    await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    await vi.waitFor(() => expect(coordinator.liveRunner.getLatestFrame(id)).toBeTruthy());
    await expect(act({ kind: "click", nx: 0.3, ny: 0.2, observedFrameSeq: 1000000 })).rejects.toMatchObject({
      code: "stale_frame_nack",
    });
    const lease = coordinator.takeControl(id, HUMAN_ACTOR);
    await expect(click()).rejects.toMatchObject({ code: "control_busy" });
    coordinator.releaseControl(id, lease.id, HUMAN_ACTOR);
    await click();
    expect(pointer()[0]?.params.actorKind).toBe("agent");
    expect(coordinator.getSession(id).controller.kind).toBe("agent");
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, clickPacing: "confirm" } }, HUMAN_ACTOR);
    const stale = expect(click()).rejects.toMatchObject({ code: "stale_frame_nack" });
    await vi.waitFor(() => expect(coordinator.getSession(id).pendingApproval).toBeTruthy());
    const pendingId = coordinator.getSession(id).pendingApproval!.approvalId;
    const beforeChange = coordinator.liveRunner.getLatestFrame(id)!.anchor.frameSeq;
    await vi.waitFor(() =>
      expect(coordinator.liveRunner.getLatestFrame(id)!.anchor.frameSeq).toBeGreaterThan(beforeChange),
    );
    coordinator.respondApproval(id, { approvalId: pendingId, decision: "approve" }, HUMAN_ACTOR);
    await stale;
    expect(pointer()).toHaveLength(1);

    // A stable image remains valid while the operator considers it.
    ipc.advanceFrameEachCall = false;
    const pending = click();
    await vi.waitFor(() => expect(coordinator.getSession(id).pendingApproval).toBeTruthy());
    const approvalId = coordinator.getSession(id).pendingApproval!.approvalId;
    expect(ipc.overlayUpserts.at(-1)).toMatchObject({ annotations: [{ kind: "confirm_ring", id: approvalId }] });
    expect(pointer()).toHaveLength(1);
    coordinator.respondApproval(id, { approvalId, decision: "approve" }, HUMAN_ACTOR);
    await pending;
    expect(pointer()).toHaveLength(2);
    const cancelled = expect(click()).rejects.toMatchObject({ code: "approval_denied" });
    await vi.waitFor(() => expect(coordinator.getSession(id).pendingApproval).toBeTruthy());
    enable(false);
    await cancelled;
    expect(coordinator.getSession(id).pendingApproval).toBeNull();
    expect(coordinator.getSession(id).controller.kind).toBe("none");
    expect(pointer()).toHaveLength(2);
    enable(true);
    await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(coordinator.liveRunner.getLatestFrame(id)).toBeTruthy());
    vi.spyOn(ipc, "cursorHitTest").mockResolvedValue({ role: "AXSecureTextField", isPassword: true, label: "" });
    await expect(click()).rejects.toMatchObject({ code: "sensitive_handoff_triggered" });
    expect(pointer()).toHaveLength(2);
  });

  it("applies the operator pace to consecutive automatic actions and cancels waiting input on takeover", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, actionSpeed: "slow" } }, HUMAN_ACTOR);
    await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const click = () => coordinator.liveRunner.executeAction(id, "computer_act", { kind: "click", nx: 0.3, ny: 0.5 });
    await vi.waitFor(() => expect(coordinator.liveRunner.getLatestFrame(id)).toBeTruthy());
    await click();
    const queued = click();
    await coordinator.triggerBargeIn(id, "physical_preempt", HUMAN_ACTOR);
    await expect(queued).rejects.toBeDefined();
    expect(ipc.rpcCalls.filter((x) => x.method === "input.pointer")).toHaveLength(1);
    expect(coordinator.getSession(id).preempted).toBe(true);
  });

  async function feedbackRun(keyed = false) {
    const { coordinator, handles, open } = liveHarness(undefined, keyed ? { OPENAI_API_KEY: "test-token" } : undefined);
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const rt = handles[0]!;
    const sent = vi.spyOn(rt.session, "sendText");
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const send = async (commandId: string) => {
      await coordinator.sendLiveInstruction(id, { liveRunId: liveRunId!, text: "Question", commandId }, HUMAN_ACTOR);
      return sent.mock.calls.at(-1)?.[1]?.requestId;
    };
    return { coordinator, id, rt, now, send, status: () => coordinator.getLiveLoopStatus(id, HUMAN_ACTOR) };
  }

  it.each([false, true])("correlates interleaved feedback once per request, reversed = %s", async (reversed) => {
    const { rt, now, send, status } = await feedbackRun(true);
    const a = await send("private-command-A");
    now.mockReturnValue(80);
    const b = await send("private-command-B");
    expect(a).toHaveLength(36);
    expect(b).not.toBe(a);
    expect(a).not.toContain("private-command");
    const first = { responseId: "one", requestId: reversed ? b : a };
    const second = { responseId: "two", requestId: reversed ? a : b };
    now.mockReturnValue(120);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "Yes", ...first });
    rt.emit({ type: "audio_delta", pcm16Base64: "AQA=", sampleRateHz: 24000, ...first });
    rt.emit({ type: "turn_complete", ...first });
    rt.emit({ type: "turn_complete", ...first });
    now.mockReturnValue(240);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "Second", responseId: second.responseId });
    now.mockReturnValue(500);
    rt.emit({ type: "turn_complete", ...second });
    expect(status()).toMatchObject({
      responsesReceived: 2,
      firstFeedbackMs: reversed ? 240 : 160,
      timings: { feedback: { samples: 2, p50Ms: reversed ? 40 : 120, p95Ms: reversed ? 240 : 160 } },
      feedbackCoverage: { matched: 2, estimated: 0, pending: 0, cancelled: 0, missing: 0 },
    });
    expect(JSON.stringify(status())).not.toContain(a);
    expect(JSON.stringify(status())).not.toContain("private-command");
  });

  it.each([false, true])("ignores previous response tails across the next input, tagged = %s", async (tagged) => {
    const { rt, now, send, status } = await feedbackRun(tagged);
    const a = await send("first");
    const first = tagged ? { requestId: a, responseId: "one" } : {};
    now.mockReturnValue(35);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "First", ...first });
    now.mockReturnValue(80);
    const b = await send("second");
    now.mockReturnValue(100);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: " tail", ...first });
    rt.emit({ type: "turn_complete", ...(tagged ? { responseId: "one" } : {}) });
    if (tagged) {
      rt.emit({ type: "turn_complete" });
      rt.emit({ type: "interrupted", source: "server", reason: "user_cancel", ...first });
      rt.emit({ type: "turn_complete", responseId: "unrelated" });
      rt.emit({ type: "transcript_delta", role: "assistant", delta: "unrelated" });
    }
    expect(status().feedbackCoverage).toMatchObject({ matched: 1, pending: 1, missing: 0, cancelled: 0 });
    now.mockReturnValue(230);
    rt.emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "Second",
      ...(tagged ? { requestId: b, responseId: "two" } : {}),
    });
    expect(status().timings?.feedback).toEqual({ samples: 2, p50Ms: 35, p95Ms: 150 });
  });

  it("waits for a transport boundary after a weak cancellation, then resumes serial measurement", async () => {
    const { coordinator, id, rt, now, send, status } = await feedbackRun();
    await send("first");
    await coordinator.liveRunner.interrupt(id, "physical_preempt");
    coordinator.liveRunner.resume(id);
    now.mockReturnValue(80);
    await send("second");
    now.mockReturnValue(120);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "stale" });
    rt.emit({ type: "turn_complete" });
    expect(status().feedbackCoverage).toMatchObject({ cancelled: 1, matched: 0, pending: 1 });
    now.mockReturnValue(240);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "fresh" });
    expect(status().timings?.feedback).toEqual({ samples: 1, p50Ms: 160, p95Ms: 160 });
  });

  it("bounds pending inputs and rejects an answer that lacks the echoed token", async () => {
    const { rt, send, status } = await feedbackRun(true);
    for (let i = 0; i < 66; i++) await send(`input-${i}`);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "unlabelled", responseId: "unknown" });
    rt.emit({ type: "turn_complete", responseId: "unknown" });
    expect(status().feedbackCoverage).toMatchObject({ matched: 0, missing: 2, pending: 64 });
    expect(status().timings?.feedback).toBeUndefined();
  });

  it("accepts only usable feedback and recovers after an ambiguous, merged weak turn", async () => {
    const { rt, now, send, status } = await feedbackRun();
    await send("one");
    now.mockReturnValue(80);
    await send("two");
    now.mockReturnValue(120);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "merged" });
    rt.emit({ type: "turn_complete" });
    rt.emit({ type: "turn_complete" });
    expect(status().responsesReceived).toBe(1);
    expect(status().feedbackCoverage).toMatchObject({ missing: 2, matched: 0, pending: 0 });
    expect(status().timings?.feedback).toBeUndefined();
    now.mockReturnValue(300);
    await send("three");
    now.mockReturnValue(350);
    rt.emit({ type: "action", phase: "begin", callId: "partial", toolName: "computer_annotate" });
    now.mockReturnValue(400);
    rt.emit({ type: "action", phase: "cancelled", callId: "partial", toolName: "computer_annotate" });
    rt.emit({ type: "action", phase: "ready", callId: "queued", toolName: "computer_annotate" });
    rt.emit({ type: "action", phase: "cancelled", callId: "queued", toolName: "computer_annotate" });
    await Promise.resolve();
    now.mockReturnValue(420);
    for (const pcm16Base64 of ["", "AQ==", "???"]) rt.emit({ type: "audio_delta", pcm16Base64, sampleRateHz: 24000 });
    rt.emit({ type: "transcript_delta", role: "assistant", delta: " " });
    rt.emit({ type: "transcript_delta", role: "user", delta: "user" });
    expect(status().firstFeedbackMs).toBeUndefined();
    now.mockReturnValue(520);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "visible" });
    rt.emit({ type: "turn_complete" });
    now.mockReturnValue(560);
    await send("four");
    now.mockReturnValue(680);
    rt.emit({ type: "audio_delta", pcm16Base64: "AQA=", sampleRateHz: 24000 });
    rt.emit({ type: "turn_complete" });
    expect(status()).toMatchObject({
      firstFeedbackMs: 120,
      timings: { feedback: { samples: 2, p50Ms: 120, p95Ms: 220 } },
      feedbackCoverage: { matched: 2, estimated: 2, missing: 2, pending: 0 },
    });
  });

  it("never attributes cancelled, expired or prior-generation replies to a fresh instruction", async () => {
    const { coordinator, id, rt, now, send, status } = await feedbackRun(true);
    const requestId = await send("aborted");
    await coordinator.liveRunner.interrupt(id, "physical_preempt");
    coordinator.liveRunner.resume(id);
    now.mockReturnValue(120);
    const expired = await send("expired");
    now.mockReturnValue(120_121);
    expect(status().feedbackCoverage).toMatchObject({ cancelled: 1, missing: 1, pending: 0 });
    const current = await send("current");
    now.mockReturnValue(120_151);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "a", responseId: "one", requestId });
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "b", responseId: "two", requestId: expired });
    expect(status().timings?.feedback).toBeUndefined();
    now.mockReturnValue(120_321);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "c", responseId: "three", requestId: current });
    expect(status().timings?.feedback).toEqual({ samples: 1, p50Ms: 200, p95Ms: 200 });
    await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    rt.emit({ type: "turn_complete", responseId: "three", requestId: current });
    expect(status()).toMatchObject({
      responsesReceived: 0,
      feedbackCoverage: { matched: 0, pending: 0, missing: 0, cancelled: 0 },
    });
    expect(status().firstFeedbackMs).toBeUndefined();
  });

  it("does not time a merged Standard steer against only the newest instruction", async () => {
    const { coordinator, open } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const input = async () => {
      const capture = await coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
      capture.accepted();
      return capture;
    };
    const a = await input();
    now.mockReturnValue(80);
    const b = await input();
    now.mockReturnValue(120);
    b.responded();
    a.responded();
    expect(coordinator.liveRunner.getStatus(id).firstFeedbackMs).toBeUndefined();
    now.mockReturnValue(160);
    const c = await input();
    now.mockReturnValue(320);
    c.responded();
    c.responded();
    expect(coordinator.liveRunner.getStatus(id)).toMatchObject({
      feedbackCoverage: { matched: 1, estimated: 1, missing: 2, pending: 0 },
      timings: { feedback: { samples: 1, p50Ms: 160, p95Ms: 160 } },
    });
  });

  it("accepts realtime text once for the initiating operator and run, including concurrent delivery retries", async () => {
    const { coordinator, handles, open } = liveHarness();
    const { id } = await open();
    const status = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const input = { liveRunId: status.liveRunId!, commandId: "live-text-1", text: "Move the legend to the right" };
    const sent = vi.spyOn(handles[0]!.session, "sendText");
    const send = () => coordinator.sendLiveInstruction(id, input, HUMAN_ACTOR);
    await expect(
      coordinator.sendLiveInstruction(id, input, { ...HUMAN_ACTOR, actorId: "someone-else" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await Promise.all([send(), send()]);
    expect(sent).toHaveBeenCalledExactlyOnceWith(input.text, { endOfTurn: true });
    await expect(
      coordinator.sendLiveInstruction(id, { ...input, text: "A different task" }, HUMAN_ACTOR),
    ).rejects.toMatchObject({ code: "command_conflict" });
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).instructionsSent).toBe(1);
    await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await expect(send()).rejects.toMatchObject({ code: "live_loop_not_running" });
  });

  it("runs zero-key standard_agent fallback on demand, with transcripts, annotations, and barge-in pause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-std-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const ipc = new FakeIpcClient();
    const { repo } = createFakeRepo();
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: dir,
      liveCredentialsEnv: {},
      liveCredentialsEnvFilePath: null,
    });
    cleanups.push(() => coordinator.shutdown());

    const session = await coordinator.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide" },
      HUMAN_ACTOR,
    );
    ipc.advanceFrameEachCall = false; // Constant frameSeq to test deduplication
    ipc.frameSeq = 50;

    const started = await coordinator.startLiveLoop(session.id, { provider: "auto", maxFps: 15 }, HUMAN_ACTOR);
    expect(started.running).toBe(true);
    expect(started.state).toBe("listening");
    expect(started.requestedProvider).toBe("auto");
    expect(started.effectiveProvider).toBe("standard_agent");
    expect(started.degradedReason).toBe("no_realtime_api_key_using_standard_mode");
    expect(started.activeKeySlot).toBe("none");

    // An idle standard conversation never polls or sends images.
    await new Promise((r) => setTimeout(r, 120));
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR)).toMatchObject({
      framesCaptured: 0,
      framesSent: 0,
      lastFrameSeq: null,
    });
    ipc.frameSeq = 51;
    const requested = await coordinator.liveRunner.prepareAgentFrame(
      session.id,
      started.liveRunId!,
      HUMAN_ACTOR.actorId,
    );
    expect(requested.frame.anchor.frameSeq).toBe(51);
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR)).toMatchObject({
      framesCaptured: 1,
      framesSent: 0,
      lastFrameSeq: 51,
    });

    // Audio chunks & transcripts update cleanly
    expect(
      coordinator.pushLiveAudioChunk(session.id, {
        pcm16Base64: Buffer.alloc(640).toString("base64"),
        sampleRateHz: 16_000,
      }),
    ).toBe(true);
    expect(coordinator.pushLiveTranscript(session.id, { text: "Highlight the export button", final: true })).toBe(true);

    // Execute annotate in guide mode through runner
    await coordinator.liveRunner.executeAction(session.id, "computer_annotate", {
      id: "guide-1",
      kind: "circle",
      nx: 0.7,
      ny: 0.2,
      label: "Export",
    });
    expect(ipc.overlayUpserts.length).toBe(1);

    const status = coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR);
    expect(status.audioChunksReceived).toBe(1);
    expect(status.audioChunksSent).toBe(0);
    expect(status.lastTranscript).toBe("Highlight the export button");
    expect(status.actionsExecuted).toBe(1);

    // Barge-in transitions to paused
    await coordinator.triggerBargeIn(session.id, "manual", HUMAN_ACTOR);
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("paused");

    const stopped = await coordinator.stopLiveLoop(session.id, HUMAN_ACTOR);
    expect(stopped.running).toBe(false);
    expect(stopped.state).toBe("idle");
  });

  it("fails over automatically from primary to fallback key on 401/429 and enforces Coordinator tools + barge-in/physical_preempt/emergencyStop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-rt-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const attemptedKeys: string[] = [];
    const createdHandles: MockRealtimeHandle[] = [];
    const adapterFactory: LiveRealtimeAdapterFactory = (kind: LiveRealtimeProviderKind) => ({
      kind,
      label: `Mock ${kind}`,
      async connect(config) {
        attemptedKeys.push(config.apiKey ?? "");
        if (config.apiKey === "dummy-primary-401") {
          throw Object.assign(new Error("401 Unauthorized: invalid_api_key"), { status: 401 });
        }
        if (config.apiKey === "dummy-primary-429") {
          throw Object.assign(new Error("429 insufficient_quota"), { status: 429 });
        }
        const handle = createMockRealtimeSession(config);
        createdHandles.push(handle);
        return handle.session;
      },
    });

    const ipc = new FakeIpcClient();
    const { repo } = createFakeRepo();
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: dir,
      liveAdapterFactory: adapterFactory,
      liveCredentialsEnv: {},
      liveCredentialsEnvFilePath: null,
    });
    cleanups.push(() => coordinator.shutdown());

    coordinator.updateLiveCredentials(
      {
        preferredProvider: "auto",
        openaiPrimaryKey: "dummy-primary-401",
        openaiFallbackKey: "dummy-fallback-ok",
      },
      HUMAN_ACTOR,
    );

    const session = await coordinator.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide" },
      HUMAN_ACTOR,
    );
    const started = await coordinator.startLiveLoop(session.id, { maxFps: 15 }, HUMAN_ACTOR);

    expect(attemptedKeys).toEqual(["dummy-primary-401", "dummy-fallback-ok"]);
    expect(started.running).toBe(true);
    expect(started.state).toBe("listening");
    expect(started.effectiveProvider).toBe("openai_realtime");
    expect(started.activeKeySlot).toBe("fallback");

    const rt = createdHandles[0]!;
    expect(rt.config.tools?.map((t) => t.name)).toEqual([
      "computer_annotate",
      "computer_clear_annotations",
      "computer_act",
      "computer_handoff_bg",
    ]);

    // Continuous frame + audio pump
    await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThanOrEqual(1));
    expect(rt.frames[0]?.anchor?.geometryEpoch).toBe(4);
    expect(
      coordinator.pushLiveAudioChunk(session.id, {
        pcm16Base64: Buffer.from([1, 2, 3, 4]).toString("base64"),
        sampleRateHz: 16_000,
      }),
    ).toBe(true);
    expect(rt.audioChunks).toHaveLength(1);

    // 1. Model calls computer_annotate -> succeeds via coordinator
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-ann-1",
      toolName: "computer_annotate",
      args: { id: "a1", kind: "arrow", nx: 0.2, ny: 0.2, toNx: 0.5, toNy: 0.5, label: "Click" },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-ann-1")).toBe(true));
    expect(rt.toolResults.find((r) => r.callId === "call-ann-1")?.isError).toBe(false);
    expect(ipc.overlayUpserts.length).toBe(1);

    // 2. Model calls computer_act in guide sub-mode -> MUST be rejected with live_guide_mode_only!
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-blocked",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.5, ny: 0.5 },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-act-blocked")).toBe(true));
    const blockedResult = rt.toolResults.find((r) => r.callId === "call-act-blocked")!;
    expect(blockedResult.isError).toBe(true);
    expect(blockedResult.output).toMatchObject({ code: "live_guide_mode_only" });

    // 3. Switch to act sub-mode -> stale geometryEpoch rejected with stale_frame_nack; valid click executes!
    ipc.advanceFrameEachCall = false;
    await coordinator.transferMode(session.id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-stale",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.5, ny: 0.5, expectedGeometryEpoch: 999 },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-act-stale")).toBe(true));
    expect(rt.toolResults.find((r) => r.callId === "call-act-stale")).toMatchObject({
      isError: true,
      output: { code: "stale_frame_nack" },
    });

    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-ok",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.5, ny: 0.5, expectedGeometryEpoch: 4 },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-act-ok")).toBe(true));
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-ok",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.2, ny: 0.3 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(rt.toolResults.find((r) => r.callId === "call-act-ok")).toMatchObject({ isError: false });
    expect(ipc.rpcCalls.filter((c) => c.method === "input.pointer")).toHaveLength(1);
    expect(ipc.rpcCalls.some((c) => c.method === "input.pointer")).toBe(true);

    // 4. Barge-in interrupts realtime session immediately -> paused
    await coordinator.triggerBargeIn(session.id, "manual", HUMAN_ACTOR);
    expect(rt.interrupts).toContain("barge_in");
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("paused");

    // Resume and test Rust physical.preempt notification
    coordinator.resumeSession(session.id, HUMAN_ACTOR);
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("listening");
    ipc.emit("physical.preempt", { sessionId: session.id, reason: "physical_preempt" });
    await vi.waitFor(() => expect(rt.interrupts).toContain("physical_preempt"));
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("paused");

    // Resume and test emergencyStop
    coordinator.resumeSession(session.id, HUMAN_ACTOR);
    await coordinator.emergencyStop(session.id, "user_kill_switch", HUMAN_ACTOR);
    expect(rt.interrupts).toContain("emergency_stop");
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).running).toBe(false);
    expect(coordinator.getSession(session.id, HUMAN_ACTOR).liveSubMode).toBe("guide");

    // Human resume only restores the desktop. Ignore model actions from the stopped run.
    coordinator.resumeSession(session.id, HUMAN_ACTOR);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-handoff-bg",
      toolName: "computer_handoff_bg",
      args: { reason: "Long background task" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).running).toBe(false);
    expect(coordinator.getSession(session.id, HUMAN_ACTOR).mode).toBe("live");
    await coordinator.transferMode(session.id, { mode: "background" }, HUMAN_ACTOR);
    expect(coordinator.getSession(session.id, HUMAN_ACTOR).mode).toBe("background");

    // 5. Verify 429 quota failover as well
    coordinator.updateLiveCredentials(
      { openaiPrimaryKey: "dummy-primary-429", openaiFallbackKey: "dummy-fallback-ok" },
      HUMAN_ACTOR,
    );
    const live2 = await coordinator.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide" },
      HUMAN_ACTOR,
    );
    const started2 = await coordinator.startLiveLoop(live2.id, {}, HUMAN_ACTOR);
    expect(started2.activeKeySlot).toBe("fallback");
    expect(started2.running).toBe(true);

    // Close session stops loop automatically
    await coordinator.closeSession(live2.id, HUMAN_ACTOR);
    expect(coordinator.liveRunner.getStatus(live2.id).running).toBe(false);
  });

  it("enforces operator-only credentials, scopes Agent access and keeps dictation separate from Live audio", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-live-http-"));
    const workspaceDir = join(home, "repo");
    mkdirSync(workspaceDir, { recursive: true });
    const ipc = new FakeIpcClient();
    const config: HostConfig = {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      webDist: null,
      port: 0,
      host: "127.0.0.1",
      hostName: "live-runner-test",
    };

    const host = createHost(config, {
      adapters: [],
      probeOnStart: false,
      computerIpc: ipc as unknown as PersistentIpcClient,
    });
    const app = createApp(host);
    const server = createHttpServer(getRequestListener(app.fetch));
    const detachUpgrade = attachServerUpgrade(server, host);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      detachUpgrade();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await host.close();
      rmSync(home, { recursive: true, force: true });
    });

    // Enable Computer Live mode as local operator
    const settings = host.computer.getSettings();
    host.computer.updateSettings({ ...settings, live: { ...settings.live, enabled: true } }, HUMAN_ACTOR);

    // Create project, workspace, normal agent, and read-only agent
    const now = Date.now();
    const project = { id: "p-live", name: "Live Project", personal: false, createdAt: now };
    const workspace = {
      id: "ws-live-1",
      projectId: project.id,
      hostId: host.hostId,
      name: "live-ws",
      path: workspaceDir,
      branch: null,
      primary: false,
      worktree: false,
      role: null,
      unavailable: null,
      archived: false,
      createdAt: now,
    };
    const wsId = workspace.id;
    host.repo.write(() => {
      host.repo.saveProject(project);
      host.repo.saveWorkspace(workspace);
    });

    const createAgent = (id: string, permissionMode: "auto" | "read-only") => {
      const ts = Date.now();
      host.repo.write(() => {
        host.repo.saveAgent({
          id,
          workspaceId: wsId,
          executor: "codex",
          title: id,
          state: "idle",
          permissionMode,
          createdAt: ts,
          updatedAt: ts,
          archived: false,
          pinned: false,
          unread: false,
          attention: null,
          forkOf: null,
          nativeRef: null,
          model: null,
          effort: null,
          parentId: null,
        });
      });
      const token = host.agentAccess.issueSessionToken(id);
      if (!token) throw new Error(`Failed to issue agent token for ${id}`);
      return token;
    };

    const autoAgentToken = createAgent("agent-auto", "auto");
    const roAgentToken = createAgent("agent-ro", "read-only");
    const operatorToken = readFileSync(join(config.dataDir, "token"), "utf8").trim();
    const operatorHeaders = { authorization: `Bearer ${operatorToken}`, "content-type": "application/json" };
    const autoAgentHeaders = { authorization: `Ramulus-Agent ${autoAgentToken}`, "content-type": "application/json" };
    const roAgentHeaders = { authorization: `Ramulus-Agent ${roAgentToken}`, "content-type": "application/json" };

    // 1. Human operator PUT /live-credentials succeeds; GET returns masked only (zero raw secret!)
    const rawSecret = "sk-super-secret-live-key-7890";
    const putHuman = await fetch(`${baseUrl}${ComputerRoutes.liveCredentials}`, {
      method: "PUT",
      headers: operatorHeaders,
      body: JSON.stringify({ preferredProvider: "standard_agent", openaiPrimaryKey: rawSecret }),
    });
    expect(putHuman.status).toBe(200);
    const putText = await putHuman.text();
    expect(putText).not.toContain(rawSecret);
    expect(JSON.parse(putText)).toMatchObject({
      preferredProvider: "standard_agent",
      standardFallbackReady: true,
      openai: { configured: true, primaryMasked: "sk-…7890", source: "vault" },
    });

    // 2. Agent PUT /live-credentials MUST be rejected with 403!
    const putAgent = await fetch(`${baseUrl}${ComputerRoutes.liveCredentials}`, {
      method: "PUT",
      headers: autoAgentHeaders,
      body: JSON.stringify({ openaiPrimaryKey: "sk-agent-injected-0000" }),
    });
    expect(putAgent.status).toBe(403);

    // 3. Agent GET /live-credentials succeeds with masked keys only
    const getAgentCreds = await fetch(`${baseUrl}${ComputerRoutes.liveCredentials}`, { headers: autoAgentHeaders });
    expect(getAgentCreds.status).toBe(200);
    const agentCredsText = await getAgentCreds.text();
    expect(agentCredsText).not.toContain(rawSecret);
    expect(JSON.parse(agentCredsText).openai.primaryMasked).toBe("sk-…7890");

    // 4. Open Live session, start/status/stop live loop as Agent; read-only Agent blocked from start
    const opened = await host.computer.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide", workspaceId: wsId, agentId: "agent-auto" },
      HUMAN_ACTOR,
    );

    const roStart = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStart(opened.id)}`, {
      method: "POST",
      headers: roAgentHeaders,
      body: JSON.stringify({ provider: "standard_agent" }),
    });
    expect(roStart.status).toBe(403);

    const agentStart = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStart(opened.id)}`, {
      method: "POST",
      headers: autoAgentHeaders,
      body: JSON.stringify({ provider: "standard_agent", maxFps: 10 }),
    });
    expect(agentStart.status).toBe(200);
    expect(await agentStart.json()).toMatchObject({
      sessionId: opened.id,
      running: true,
      state: "listening",
      effectiveProvider: "standard_agent",
    });

    const roStatus = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStatus(opened.id)}`, { headers: roAgentHeaders });
    expect(roStatus.status).toBe(200);
    expect((await roStatus.json()).running).toBe(true);

    // 5. Dictation metadata alone must not grant access to a Live audio channel.
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/voice/stream?computerSessionId=${encodeURIComponent(opened.id)}`,
    );
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    });
    const readyPromise = new Promise<void>((resolve, reject) => {
      ws.once("message", () => resolve());
      ws.once("error", reject);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await readyPromise;
    const pong = new Promise<void>((resolve) => ws.once("pong", () => resolve()));
    ws.send(Buffer.alloc(640, 0));
    ws.ping();
    await pong;
    {
      const res = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStatus(opened.id)}`, { headers: operatorHeaders });
      const body = (await res.json()) as { audioChunksReceived: number; audioChunksSent: number };
      expect(body.audioChunksReceived).toBe(0);
      expect(body.audioChunksSent).toBe(0);
    }

    const agentStop = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStop(opened.id)}`, {
      method: "POST",
      headers: autoAgentHeaders,
    });
    expect(agentStop.status).toBe(200);
    expect(await agentStop.json()).toMatchObject({ running: false, state: "idle" });
  });
});
