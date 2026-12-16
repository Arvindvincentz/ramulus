import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { ComputerRoutes, type ComputerSession, ComputerSettings, type ComputerTarget } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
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

const cleanups: Array<() => Promise<void> | void> = [];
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
        captureTsUs: 1_700_000_000_000 + this.frameSeq * 1000,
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

describe("ComputerLiveRunnerManager & Coordinator Integration", () => {
  it("runs zero-key standard_agent fallback with frame deduplication, transcripts, annotations, and barge-in pause", async () => {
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

    await vi.waitFor(() => {
      const st = coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR);
      expect(st.framesSent).toBe(1);
      expect(st.lastFrameSeq).toBe(50);
    });

    // Wait an extra frame interval with unchanged frameSeq -> must NOT re-count duplicate frame!
    await new Promise((r) => setTimeout(r, 120));
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).framesSent).toBe(1);

    // Advance frameSeq -> pumps next unique frame!
    ipc.frameSeq = 51;
    await vi.waitFor(() => {
      expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).framesSent).toBe(2);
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
    expect(status.audioChunksSent).toBe(1);
    expect(status.lastTranscript).toBe("Highlight the export button");
    expect(status.actionsExecuted).toBe(1);

    // Barge-in transitions to paused
    await coordinator.triggerBargeIn(session.id, "vad_speech_onset", HUMAN_ACTOR);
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
    expect(rt.toolResults.find((r) => r.callId === "call-act-ok")?.isError).toBe(false);
    expect(ipc.rpcCalls.some((c) => c.method === "input.pointer")).toBe(true);

    // 4. Barge-in interrupts realtime session immediately -> paused
    await coordinator.triggerBargeIn(session.id, "vad_speech_onset", HUMAN_ACTOR);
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
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("paused");

    // Resume and test model-initiated computer_handoff_bg automatically stops loop
    coordinator.resumeSession(session.id, HUMAN_ACTOR);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-handoff-bg",
      toolName: "computer_handoff_bg",
      args: { reason: "Long background task" },
    });
    await vi.waitFor(() => expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).running).toBe(false));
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

  it("enforces human-only PUT /live-credentials, masks GET /live-credentials, scopes Agent access, and pipes /api/voice/stream audio", async () => {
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

    // 5. Connect /api/voice/stream WebSocket bound to computerSessionId -> pipes PCM16 chunks into liveRunner!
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
    // Send quiet binary PCM16 chunk (below speech onset so it doesn't trigger barge-in, verifies audio pipe!)
    ws.send(Buffer.alloc(640, 0));
    await vi.waitFor(async () => {
      const res = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStatus(opened.id)}`, { headers: operatorHeaders });
      const body = (await res.json()) as { audioChunksSent: number };
      expect(body.audioChunksSent).toBeGreaterThanOrEqual(1);
    });

    const agentStop = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStop(opened.id)}`, {
      method: "POST",
      headers: autoAgentHeaders,
    });
    expect(agentStop.status).toBe(200);
    expect(await agentStop.json()).toMatchObject({ running: false, state: "idle" });
  });
});
