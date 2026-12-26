import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createFakeAdapter, fakeText } from "@ramulus/agents";
import {
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_FRAME_HEADER_BYTES,
  COMPUTER_STREAM_PACKET_CONTROL,
  COMPUTER_STREAM_PACKET_CURSOR_POSE,
  COMPUTER_STREAM_PACKET_MEDIA,
  COMPUTER_WS_FLOW_PROTOCOL,
  Command,
  ComputerRoutes,
  type ComputerSession,
  ComputerSettings,
  type ComputerTarget,
  type DeviceGrant,
  decodeComputerFrameHeader,
  decodeComputerStreamPacket,
  decodeCursorPoseBinary,
  deviceProofPayload,
  encodeComputerFrameHeader,
  encodeComputerStreamPacket,
  type RedeemInvite,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { executeCommand } from "../application/commands.ts";
import type { HostConfig } from "../config.ts";
import { createHost, type HostInstance } from "../host.ts";
import { attachServerUpgrade, createApp } from "../server.ts";
import { encodeControlRpcFrame, PersistentIpcClient } from "./ipc-client.ts";
import { ComputerLoopTelemetryStore } from "./telemetry.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const SAMPLE_TARGET: ComputerTarget = {
  id: "win:100:200",
  kind: "window",
  label: "Notes",
  detail: "Notes App",
  appName: "Notes",
  pid: 100,
  windowId: 200,
  displayId: null,
  bounds: { x: 0, y: 0, width: 1280, height: 800 },
  spaceId: 1,
  onCurrentSpace: true,
  backgroundCapable: true,
  geometryEpoch: 1,
};

const SENSITIVE_TARGET: ComputerTarget = {
  ...SAMPLE_TARGET,
  id: "win:101:201",
  label: "1Password Vault",
  appName: "1Password",
  pid: 101,
  windowId: 201,
};

const FOREGROUND_ONLY_TARGET: ComputerTarget = {
  ...SAMPLE_TARGET,
  id: "win:102:202",
  label: "Foreground App",
  appName: "Notes",
  pid: 102,
  windowId: 202,
  backgroundCapable: false,
};

function buildRmc2Frame(
  seq: number,
  flags = COMPUTER_FRAME_FLAG_KEYFRAME,
  payload = Buffer.from([0, 0, 0, 1, 0x65]),
): Buffer {
  const hdr = Buffer.from(
    encodeComputerFrameHeader({
      codec: "h264_annexb",
      flags,
      frameSeq: seq,
      geometryEpoch: 1,
      width: 1280,
      height: 800,
      payloadLen: payload.byteLength,
      captureTsUs: 10_000 + seq * 16_666,
    }),
  );
  return Buffer.concat([hdr, payload]);
}

async function startFakeDaemon(
  options: {
    targets?: ComputerTarget[];
    onRpc?: (
      method: string,
      params: Record<string, unknown>,
      id: number | undefined,
      socket: Socket,
    ) => unknown | Promise<unknown>;
    delayMethods?: ReadonlySet<string>;
  } = {},
) {
  // Unix socket paths on macOS have a 103-byte limit, including the caller’s TMPDIR.
  const dir = mkdtempSync(join(tmpdir(), "ipc-"));
  const controlPath = join(dir, "c");
  const mediaPath = join(dir, "m");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

  const rpcCalls: Array<{ method: string; params: Record<string, unknown>; id: number | undefined }> = [];
  const controlSockets = new Set<Socket>();
  const mediaSockets = new Map<string, Set<Socket>>();
  let targets = options.targets ?? [SAMPLE_TARGET, SENSITIVE_TARGET, FOREGROUND_ONLY_TARGET];

  const controlServer = createNetServer((sock) => {
    controlSockets.add(sock);
    sock.on("error", () => {});
    let rx: Buffer = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => {
      rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);
      while (rx.length >= 4) {
        const len = rx.readUInt32BE(0);
        if (rx.length < 4 + len) break;
        const msg = JSON.parse(rx.subarray(4, 4 + len).toString("utf8")) as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };
        rx = rx.subarray(4 + len);
        rpcCalls.push({ method: msg.method, params: msg.params ?? {}, id: msg.id });

        if (msg.id === undefined) {
          if (options.onRpc) void options.onRpc(msg.method, msg.params ?? {}, undefined, sock);
          continue;
        }

        const reqId = msg.id;
        const respond = async () => {
          try {
            if (options.delayMethods?.has(msg.method)) {
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
            let result: unknown;
            if (options.onRpc) {
              const custom = await options.onRpc(msg.method, msg.params ?? {}, reqId, sock);
              if (custom !== undefined) {
                if (!sock.destroyed) sock.write(encodeControlRpcFrame({ jsonrpc: "2.0", id: reqId, result: custom }));
                return;
              }
            }
            switch (msg.method) {
              case "daemon.hello":
                result = {
                  version: "0.2.0",
                  protocolVersion: 2,
                  platform: "macos",
                  arch: "arm64",
                  encoders: ["videotoolbox", "h264", "hevc", "lossless"],
                  capabilities: {
                    virtualDisplay: true,
                    pointerShape: true,
                    backgroundInput: true,
                    media: {
                      rustWebrtc: true,
                      hevcWebrtc: true,
                      opusAudio: true,
                      directWs: false,
                      browserMedia: true,
                      inputFastPath: false,
                      relayMux: false,
                    },
                  },
                };
                break;
              case "media.rtc.offer":
                result = {
                  peerId: String(msg.params?.peerId ?? "peer-1"),
                  type: "answer",
                  sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=rust-str0m\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n",
                  candidates: [],
                  codec: "h264_annexb",
                };
                break;
              case "media.rtc.ice":
              case "media.rtc.close":
              case "media.rtc.send_control":
              case "media.session.revoke":
              case "media.device.revoke":
                result = { ok: true, closed: true, closedPeers: 0 };
                break;
              case "daemon.configure":
              case "stream.reconfigure":
              case "stream.request_idr":
              case "stream.close":
                result = { ok: true };
                break;
              case "permissions.status":
                result = { daemonRunning: true, accessibility: true, screenRecording: true };
                break;
              case "targets.list":
                result = targets;
                break;
              case "stream.open":
                result = { streamId: "stream-1", width: 1280, height: 800, codec: "h264_annexb", geometryEpoch: 1 };
                break;
              case "cursor.hit_test":
                result = { shape: "default", role: "AXButton", elementRect: null, interactive: true };
                break;
              case "input.pointer":
              case "input.key":
              case "input.text":
                result = { effect: "confirmed" };
                break;
              case "agent.tool": {
                const toolName = String(msg.params?.name ?? "");
                const toolArgs = (msg.params?.args ?? {}) as Record<string, unknown>;
                const forbidden = ["targetId", "geometryEpoch", "display_id", "code", "output_path"].filter(
                  (k) => k in toolArgs,
                );
                if (forbidden.length > 0) {
                  result = {
                    isError: true,
                    content: [{ type: "text", text: `unknown arguments: ${forbidden.join(", ")}` }],
                    structuredContent: { code: "invalid_arguments" },
                  };
                  break;
                }
                if (toolName === "get_window_state") {
                  result = {
                    isError: false,
                    content: [{ type: "text", text: "ok" }],
                    structuredContent: {
                      window_id: toolArgs.window_id,
                      pid: toolArgs.pid,
                      snapshot_id: "s00000001",
                      elements: [{ element_token: "s00000001:0", role: "AXButton", label: "OK" }],
                      tree_markdown: '[0] AXButton "OK"',
                    },
                  };
                } else if (toolName === "run_steps") {
                  const steps = Array.isArray(toolArgs.steps) ? toolArgs.steps : [];
                  result = {
                    isError: false,
                    content: [{ type: "text", text: `run_steps: ${steps.length}/${steps.length} steps ok` }],
                    structuredContent: {
                      ok: true,
                      total: steps.length,
                      executed: steps.length,
                      failed_step: null,
                      steps: steps.map(() => ({ ok: true })),
                    },
                  };
                } else if (toolName === "run_script") {
                  if (typeof toolArgs.script !== "string" || !toolArgs.script.trim()) {
                    result = {
                      isError: true,
                      content: [{ type: "text", text: "`script` must be a non-empty string" }],
                      structuredContent: { ok: false, code: "invalid_script" },
                    };
                  } else {
                    result = {
                      isError: false,
                      content: [{ type: "text", text: "run_script: ok" }],
                      structuredContent: {
                        ok: true,
                        value: { computed: 42 },
                        console: ["hi"],
                      },
                    };
                  }
                } else if (toolName === "start_recording" || toolName === "stop_recording") {
                  result = {
                    isError: false,
                    content: [{ type: "text", text: "ok" }],
                    structuredContent: {
                      recording: toolName === "start_recording",
                      output_dir: toolArgs.output_dir ?? "/tmp/rec",
                      last_video_path: "/tmp/rec/recording.mp4",
                    },
                  };
                } else {
                  result = {
                    isError: false,
                    content: [{ type: "text", text: "ok" }],
                    structuredContent: { effect: "confirmed", path: "ax" },
                  };
                }
                break;
              }
              default:
                result = { ok: true };
            }
            if (!sock.destroyed) sock.write(encodeControlRpcFrame({ jsonrpc: "2.0", id: reqId, result }));
          } catch (err) {
            const e = err as { code?: number; rpcCode?: string; message?: string };
            if (!sock.destroyed) {
              sock.write(
                encodeControlRpcFrame({
                  jsonrpc: "2.0",
                  id: reqId,
                  error: {
                    code: e.code ?? -32000,
                    message: e.message ?? "Error",
                    ...(e.rpcCode ? { data: { code: e.rpcCode } } : {}),
                  },
                }),
              );
            }
          }
        };
        void respond();
      }
    });
    sock.once("close", () => controlSockets.delete(sock));
  });

  const mediaServer = createNetServer((sock) => {
    let rx: Buffer = Buffer.alloc(0);
    let streamId: string | null = null;
    sock.on("data", (chunk: Buffer) => {
      rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);
      if (!streamId && rx.length >= 4) {
        const len = rx.readUInt32LE(0);
        if (rx.length >= 4 + len) {
          streamId = rx.subarray(4, 4 + len).toString("utf8");
          let set = mediaSockets.get(streamId);
          if (!set) {
            set = new Set();
            mediaSockets.set(streamId, set);
          }
          set.add(sock);
          sock.once("close", () => set?.delete(sock));
        }
      }
    });
  });

  const stop = async () => {
    for (const s of controlSockets) s.destroy();
    for (const set of mediaSockets.values()) for (const s of set) s.destroy();
    await Promise.all([
      new Promise<void>((r) => controlServer.close(() => r())),
      new Promise<void>((r) => mediaServer.close(() => r())),
    ]);
  };
  cleanup.push(stop);

  controlServer.listen(controlPath);
  mediaServer.listen(mediaPath);
  await Promise.all([once(controlServer, "listening"), once(mediaServer, "listening")]);

  return {
    controlPath,
    mediaPath,
    rpcCalls,
    setTargets(next: ComputerTarget[]) {
      targets = next;
    },
    pushNotify(method: string, params: unknown) {
      const frame = encodeControlRpcFrame({ jsonrpc: "2.0", method, params });
      for (const s of controlSockets) s.write(frame);
    },
    pushMedia(streamId: string, rmc2Frame: Buffer) {
      const set = mediaSockets.get(streamId);
      if (!set) return;
      for (const s of set) s.write(rmc2Frame);
    },
    dropControlConnections() {
      for (const s of controlSockets) s.destroy();
    },
    close: stop,
    mediaSockets,
  };
}

async function startHostServer(
  daemon: Awaited<ReturnType<typeof startFakeDaemon>>,
  options: { dir?: string; adapter?: ReturnType<typeof createFakeAdapter> } = {},
) {
  const home = options.dir ?? mkdtempSync(join(tmpdir(), "ramulus-cua-host-"));
  if (!options.dir) cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const config: HostConfig = {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Computer Test Host",
  };
  const ipc = new PersistentIpcClient({
    socketPath: daemon.controlPath,
    mediaSocketPath: daemon.mediaPath,
    autoConnect: false,
  });
  await ipc.connect();
  const host = createHost(config, {
    adapters: options.adapter ? [options.adapter] : [],
    probeOnStart: false,
    computerIpc: ipc,
    routes: [{ kind: "lan", origin: "https://lan.example" }],
  });
  const app = createApp(host);
  const http = createHttpServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  const detachUpgrade = attachServerUpgrade(http, host);
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const addr = http.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const origin = `http://127.0.0.1:${addr.port}`;

  const stop = async () => {
    detachUpgrade();
    http.close();
    http.closeAllConnections();
    await once(http, "close");
    await host.close();
  };
  cleanup.push(stop);

  return { home, config, host, ipc, origin, stop };
}

function createAgentSession(host: HostInstance, opts?: { permissionMode?: "read-only" | "ask" | "auto" | "full" }) {
  const wsDir = join(host.config.home, `ws-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(wsDir, { recursive: true });
  const project = { id: "p-cua", name: "CUA Project", personal: false, createdAt: Date.now() };
  const workspace = {
    id: `w-${Math.random().toString(36).slice(2, 8)}`,
    projectId: project.id,
    hostId: host.hostId,
    name: "CUA WS",
    path: wsDir,
    branch: null,
    primary: false,
    worktree: false,
    role: null,
    unavailable: null,
    archived: false,
    createdAt: Date.now(),
  };
  const agent = {
    id: `a-${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: workspace.id,
    title: "CUA Agent",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: opts?.permissionMode ?? ("auto" as const),
    parentId: null,
    forkOf: null,
    state: "idle" as const,
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  host.repo.write(() => {
    if (!host.repo.project(project.id)) host.repo.saveProject(project);
    host.repo.saveWorkspace(workspace);
    host.repo.saveAgent(agent);
  });
  const principal = host.agentAccess.principalForAgent(agent.id)!;
  const token = host.agentAccess.issueSessionToken(agent.id)!;
  return { agent, workspace, principal, token };
}

async function redeemDevice(host: HostInstance, capabilities: DeviceGrant["capabilities"], workspaceIds?: string[]) {
  const invite = host.devices.issue({
    scope: workspaceIds ? "selected_workspaces" : "all_workspaces",
    workspaceIds: workspaceIds ?? [],
    capabilities,
  })!;
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected keypair");
  const input: RedeemInvite = {
    id: invite.id,
    code: invite.code,
    name: "Test Phone",
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
    proof: "",
  };
  input.proof = Buffer.from(
    await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
  ).toString("base64url");
  const grant = host.devices.redeem(input, false)!;
  const headers = {
    authorization: `Ramulus-Device ${input.deviceToken}`,
    "x-ramulus-host": invite.hostId,
    "x-ramulus-epoch": invite.dataEpoch,
    "content-type": "application/json",
  };
  return { grant, headers };
}

describe("PersistentIpcClient", () => {
  it("pushes daemon.hello + daemon.configure, handles $/cancel on AbortSignal, receives media frames, and reconnects", async () => {
    const daemon = await startFakeDaemon({ delayMethods: new Set(["agent.tool"]) });
    const ipc = new PersistentIpcClient({
      socketPath: daemon.controlPath,
      mediaSocketPath: daemon.mediaPath,
      getSettings: () => ComputerSettings.parse({ streaming: { maxFps: 120 } }),
    });
    cleanup.push(() => ipc.close());

    expect(await ipc.connect()).toBe(true);
    expect(ipc.isConnected()).toBe(true);
    expect(ipc.helloInfo()?.encoders).toEqual(["videotoolbox", "h264", "hevc", "lossless"]);
    expect(daemon.rpcCalls.map((c) => c.method)).toEqual(["daemon.hello", "daemon.configure"]);
    expect(daemon.rpcCalls[1]?.params).toMatchObject({ maxFps: 120 });

    // AbortSignal forwards $/cancel
    const ac = new AbortController();
    const pending = ipc.agentTool({ name: "slow", args: {} }, ac.signal);
    await vi.waitFor(() => expect(daemon.rpcCalls.some((c) => c.method === "agent.tool")).toBe(true));
    ac.abort(new Error("user_aborted"));
    await expect(pending).rejects.toThrow("user_aborted");
    await vi.waitFor(() => expect(daemon.rpcCalls.some((c) => c.method === "$/cancel")).toBe(true));

    // Media Binary Pipe receives 32B RMC2 frames
    const receivedFrames: { seq: number; payload: Uint8Array }[] = [];
    const unsub = ipc.subscribeMedia("stream-1", (f) =>
      receivedFrames.push({ seq: f.meta.frameSeq, payload: f.payload }),
    );
    await vi.waitFor(() => expect(daemon.mediaSockets.get("stream-1")?.size).toBe(1));
    const largePayload = Buffer.alloc(80 * 1024, 47);
    const split = buildRmc2Frame(8, 0, largePayload);
    daemon.pushMedia("stream-1", Buffer.concat([buildRmc2Frame(7), split.subarray(0, 11)]));
    await vi.waitFor(() => expect(receivedFrames.map((f) => f.seq)).toEqual([7]));
    daemon.pushMedia("stream-1", split.subarray(11, 47));
    daemon.pushMedia("stream-1", Buffer.concat([split.subarray(47), buildRmc2Frame(9)]));
    await vi.waitFor(() => expect(receivedFrames.map((f) => f.seq)).toEqual([7, 8, 9]));
    expect(Buffer.from(receivedFrames[1]?.payload ?? [])).toEqual(largePayload);
    unsub();

    // Reconnects with backoff when control socket drops
    const reconnected = new Promise<void>((resolve) => ipc.once("connected", () => resolve()));
    daemon.dropControlConnections();
    await reconnected;
    expect(ipc.isConnected()).toBe(true);
  });
});

describe("Computer MP4 recording", () => {
  const actor = { kind: "local-operator", actorId: "local-operator" } as const;
  const primary: ComputerTarget = {
    ...SAMPLE_TARGET,
    id: "primary",
    kind: "display",
    pid: null,
    windowId: null,
    displayId: 17,
    appName: null,
    label: "Primary",
    pixelScale: 2,
  };
  const secondary: ComputerTarget = { ...primary, id: "display:42", displayId: 42, label: "External" };
  const options = { fps: 120, codec: "hevc", quality: "high" } as const;
  const stats = {
    width: 2560,
    height: 1600,
    targetFps: 120,
    codec: "hevc",
    quality: "high",
    targetBitrate: 68_812_800,
    sourceFrames: 218,
    frames: 217,
    averageFps: 108.5,
    droppedFrames: 1,
  };

  async function setup(failure?: "start" | "stop" | "mismatchedPath") {
    let mp4: string;
    const daemon = await startFakeDaemon({
      targets: [primary, secondary, SAMPLE_TARGET, { ...SAMPLE_TARGET, id: "window:777", pid: null }],
      onRpc(method, params) {
        if (method === "daemon.hello") {
          return {
            version: "0.2.0",
            protocolVersion: 2,
            platform: "macos",
            arch: "arm64",
            encoders: ["h264", "hevc"],
            capabilities: { targetedRecording: true, pointerShape: true, backgroundInput: true },
          };
        }
        if (method !== "agent.tool") return;
        if (params.name === "start_recording") {
          if (failure === "start") {
            failure = undefined;
            return { isError: true, content: [{ type: "text", text: "recording target unavailable" }] };
          }
          const args = params.args as { output_dir: string };
          mkdirSync(args.output_dir, { recursive: true });
          writeFileSync(join(args.output_dir, "session.json"), "{}");
          mp4 = join(args.output_dir, "recording.mp4");
          return { structuredContent: { recording: true, video_active: true, output_dir: args.output_dir } };
        }
        if (params.name === "stop_recording") {
          if (failure === "stop") {
            failure = undefined;
            return {
              isError: true,
              structuredContent: { recording: false },
              content: [{ type: "text", text: "writer failed" }],
            };
          }
          writeFileSync(mp4, "movie");
          return {
            structuredContent: {
              recording: false,
              last_video_path: failure === "mismatchedPath" ? `${mp4}.other` : mp4,
              durationMs: 2000,
              video: stats,
            },
          };
        }
      },
    });
    const server = await startHostServer(daemon);
    const calls = () => daemon.rpcCalls.filter((c) => c.method === "agent.tool").map((c) => c.params);
    return { ...server, calls, rpcCalls: daemon.rpcCalls };
  }

  it("binds the real primary, other displays and windows by session identity", async () => {
    const { host, home, calls } = await setup();
    const computer = host.computer;
    for (const [target, source] of [
      [primary, { kind: "display", display_id: 17 }],
      [secondary, { kind: "display", display_id: 42 }],
      [SAMPLE_TARGET, { kind: "window", window_id: 200, pid: 100 }],
    ] as const) {
      const session = await computer.openSession({ targetId: target.id }, actor);
      const outputPath = join(home, `${target.id}.mp4`);
      const start = await computer.record(session.id, { action: "start", outputPath, ...options }, actor);
      expect(computer.getSession(session.id).recordingPath).toBe(start.path);
      expect(calls().at(-1)).toMatchObject({
        name: "start_recording",
        session: session.id,
        args: { record_video: true, video_options: { target: source, ...options } },
      });
      const stopped = await computer.record(session.id, { action: "stop" }, actor);
      expect(stopped).toMatchObject({
        recording: false,
        path: outputPath,
        durationMs: 2000,
        sizeBytes: 5,
        video: stats,
      });
      expect(computer.getSession(session.id).recordingPath).toBeNull();
      expect(readFileSync(outputPath, "utf8")).toBe("movie");
      expect(existsSync(start.path)).toBe(false);
    }
  });

  it("retains the manifest for a selected directory without overwriting other files", async () => {
    const { host, home } = await setup();
    const session = await host.computer.openSession({ targetId: secondary.id }, actor);
    const outputPath = join(home, "capture");
    mkdirSync(outputPath);
    writeFileSync(join(outputPath, "note"), "keep");
    await host.computer.record(session.id, { action: "start", outputPath, ...options }, actor);
    const stopped = await host.computer.record(session.id, { action: "stop" }, actor);
    expect(stopped.path).toBe(join(outputPath, "recording.mp4"));
    expect(readFileSync(join(outputPath, "note"), "utf8")).toBe("keep");
    expect(existsSync(join(outputPath, "session.json"))).toBe(true);
  });

  it("serializes changes and never lets a different session stop or replace a recording", async () => {
    const { host, home, calls } = await setup();
    const computer = host.computer;
    const a = await computer.openSession({ targetId: secondary.id }, actor);
    const b = await computer.openSession({ targetId: primary.id }, actor);
    const path = join(home, "close.mp4");
    const active = computer.record(a.id, { action: "start", outputPath: path }, actor);
    await expect(computer.record(b.id, { action: "start" }, actor)).rejects.toMatchObject({ code: "recording_busy" });
    await active;
    expect(calls()[0]).toMatchObject({ args: { video_options: { fps: 30, quality: "standard", codec: "h264" } } });
    await expect(computer.record(b.id, { action: "stop" }, actor)).rejects.toMatchObject({
      code: "recording_not_active",
    });
    await expect(computer.record(a.id, { action: "start" }, actor)).rejects.toMatchObject({ code: "recording_busy" });
    await computer.closeSession(b.id, actor);
    expect(calls()).toHaveLength(1);
    await computer.closeSession(a.id, actor);
    expect(calls().at(-1)).toMatchObject({ name: "stop_recording", session: a.id });
    expect(readFileSync(path, "utf8")).toBe("movie");
  });

  it("finishes a pending start on close without resurrecting the session", async () => {
    const { host, home, calls } = await setup();
    const session = await host.computer.openSession({ targetId: primary.id }, actor);
    const outputPath = join(home, "pending.mp4");
    await Promise.all([
      host.computer.record(session.id, { action: "start", outputPath }, actor),
      host.computer.closeSession(session.id, actor),
    ]);
    expect(calls().map((c) => c.name)).toEqual(["start_recording", "stop_recording"]);
    expect(host.repo.computerSession(session.id)).toBeFalsy();
    expect(readFileSync(outputPath, "utf8")).toBe("movie");
  });

  it.each(["pending", "active"] as const)(
    "finishes a %s recording on the selected display before Host shutdown",
    async (state) => {
      const { host, home, calls, rpcCalls } = await setup();
      const { computer } = host;
      const session = await computer.openSession({ targetId: secondary.id }, actor);
      const outputPath = join(home, "shutdown.mp4");
      const start = computer.record(session.id, { action: "start", outputPath, ...options }, actor);
      if (state === "active") await start;
      const closing = computer.shutdown();
      await expect(computer.record(session.id, { action: "start" }, actor)).rejects.toMatchObject({
        code: "session_closed",
      });
      await Promise.all([start, closing]);
      expect(calls().map((c) => c.name)).toEqual(["start_recording", "stop_recording"]);
      expect(rpcCalls.some((call) => call.method.startsWith("display."))).toBe(false);
      expect(host.repo.computerSession(session.id)?.recordingPath).toBeNull();
      expect(readFileSync(outputPath, "utf8")).toBe("movie");
    },
  );

  it("reports unconfirmed when the recorder fails while the session stays stopped", async () => {
    const { host, home, calls } = await setup("stop");
    const session = await host.computer.openSession({ targetId: secondary.id }, actor);
    await host.computer.record(session.id, { action: "start", outputPath: join(home, "emergency-failure.mp4") }, actor);
    const receipt = await host.computer.emergencyStop(session.id, "test", actor, "stop-operator-1");
    expect(receipt).toEqual({
      stoppedCount: 1,
      requestId: "stop-operator-1",
      sessionId: session.id,
      state: "unconfirmed",
    });
    expect(host.computer.getSession(session.id).state).toBe("stopped");
    expect(calls().map((c) => c.name)).toEqual(["start_recording", "stop_recording"]);
  });

  it("finalizes the correct pending recording once on emergency stop", async () => {
    const { host, home, calls } = await setup();
    const { computer } = host;
    const session = await computer.openSession({ targetId: secondary.id }, actor);
    const unrelated = await computer.openSession({ targetId: primary.id }, actor);
    const outputPath = join(home, "emergency.mp4");
    const start = computer.record(session.id, { action: "start", outputPath }, actor);
    await computer.emergencyStop(unrelated.id, undefined, actor);
    const stopped = computer.emergencyStop("all", undefined, actor);
    await Promise.all([start, stopped, computer.emergencyStop(session.id, undefined, actor)]);
    expect(calls().map((call) => [call.name, call.session])).toEqual([
      ["start_recording", session.id],
      ["stop_recording", session.id],
    ]);
    expect(computer.getSession(session.id)).toMatchObject({ state: "stopped", recordingPath: null });
    expect(readFileSync(outputPath, "utf8")).toBe("movie");
  });

  it.each(["start", "stop", "mismatchedPath"] as const)("recovers from a confirmed %s failure", async (failure) => {
    const { host, home } = await setup(failure);
    const session = await host.computer.openSession({ targetId: secondary.id }, actor);
    const start = () =>
      host.computer.record(session.id, { action: "start", outputPath: join(home, "example.mp4") }, actor);
    if (failure === "start") await expect(start()).rejects.toThrow();
    else {
      await start();
      await expect(host.computer.record(session.id, { action: "stop" }, actor)).rejects.toThrow();
    }
    expect(host.computer.getSession(session.id).recordingPath).toBeNull();
    expect((await start()).recording).toBe(true);
    await host.computer.closeSession(session.id, actor);
  });

  it("rejects an unverified window and an old macOS driver before capture", async () => {
    const { host, calls } = await setup();
    const window = await host.computer.openSession({ targetId: "window:777" }, actor);
    await expect(host.computer.record(window.id, { action: "start" }, actor)).rejects.toMatchObject({
      code: "surface_identity_unproven",
    });
    expect(calls()).toHaveLength(0);
    const settings = host.computer.getSettings();
    host.computer.updateSettings(
      {
        ...settings,
        live: {
          ...settings.live,
          customRedactedRects: [{ id: "secret", displayId: null, nx: 0, ny: 0, nw: 0.2, nh: 0.2 }],
        },
      },
      actor,
    );
    const masked = await host.computer.openSession({ targetId: secondary.id }, actor);
    await expect(host.computer.record(masked.id, { action: "start" }, actor)).rejects.toMatchObject({
      code: "unsupported_recording_options",
    });
    expect(calls()).toHaveLength(0);
    const old = await startFakeDaemon({ targets: [secondary] });
    const { host: legacy } = await startHostServer(old);
    const other = await legacy.computer.openSession({ targetId: secondary.id }, actor);
    await expect(legacy.computer.record(other.id, { action: "start" }, actor)).rejects.toMatchObject({
      code: "unsupported_recording_options",
    });
    expect(old.rpcCalls.some((c) => c.method === "agent.tool")).toBe(false);
  });

  it.each(["linux", "windows"])(
    "preserves the default recorder on %s and refuses unsupported controls",
    async (platform) => {
      const daemon = await startFakeDaemon({
        targets: [primary],
        onRpc(method, params) {
          if (method === "daemon.hello") {
            return {
              version: "0.1.0",
              protocolVersion: 2,
              platform,
              arch: "x64",
              encoders: [],
              capabilities: { pointerShape: false, backgroundInput: true },
            };
          }
          if (method !== "agent.tool") return;
          if (params.name === "start_recording") {
            const { output_dir } = params.args as { output_dir: string };
            mkdirSync(output_dir, { recursive: true });
            writeFileSync(join(output_dir, "recording.mp4"), "legacy");
            return { structuredContent: { recording: true, video_active: true } };
          }
          if (params.name === "stop_recording") return { structuredContent: { recording: false } };
        },
      });
      const { host, home } = await startHostServer(daemon);
      const session = await host.computer.openSession({ targetId: primary.id }, actor);
      await expect(host.computer.record(session.id, { action: "start", ...options }, actor)).rejects.toMatchObject({
        code: "unsupported_recording_options",
      });
      const outputPath = join(home, "legacy.mp4");
      const start = await host.computer.record(session.id, { action: "start", outputPath }, actor);
      expect(daemon.rpcCalls.filter((call) => call.method === "agent.tool").map((call) => call.params.args)).toEqual([
        { output_dir: start.path, record_video: true },
      ]);
      const stopped = await host.computer.record(session.id, { action: "stop" }, actor);
      expect(stopped).toMatchObject({ path: outputPath, sizeBytes: 6, recording: false });
      expect(stopped).not.toHaveProperty("video");
    },
  );

  it("validates HTTP settings, enforces agent permissions and takes the target only from the session", async () => {
    const { host, origin, home, calls } = await setup();
    const { agent, principal, token } = createAgentSession(host);
    const owner = { kind: "agent", actorId: agent.id, agentPrincipal: principal } as const;
    const { token: readOnly } = createAgentSession(host, { permissionMode: "read-only" });
    const session = await host.computer.openSession({ targetId: secondary.id, agentId: agent.id }, owner);
    const record = (body: unknown, auth = token) =>
      fetch(`${origin}/api/computer/sessions/${session.id}/record`, {
        method: "POST",
        headers: { authorization: `Ramulus-Agent ${auth}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await record({ action: "startConfigured", fps: 50 })).status).toBe(400);
    expect((await record({ action: "startConfigured", ...options }, readOnly)).status).toBe(403);
    expect(calls()).toHaveLength(0);
    const result = await record({
      action: "startConfigured",
      ...options,
      outputPath: join(home, "sample.mp4"),
      target: { displayId: 17 },
    });
    expect(result.status).toBe(200);
    expect(calls().at(-1)).toMatchObject({ args: { video_options: { ...options, target: { display_id: 42 } } } });
    expect(await (await record({ action: "stop" })).json()).toMatchObject({ video: stats });
  });
});

describe("Computer emergency stop receipts", () => {
  const actor = { kind: "local-operator" as const, actorId: "local-operator" };
  async function setup() {
    const other = { ...SAMPLE_TARGET, id: "win:103:203", label: "Notes 2", pid: 103, windowId: 203 };
    const daemon = await startFakeDaemon({ targets: [SAMPLE_TARGET, other, FOREGROUND_ONLY_TARGET] });
    const { host, origin, ipc } = await startHostServer(daemon);
    const { workspace, token } = createAgentSession(host, { permissionMode: "read-only" });
    const unrelated = createAgentSession(host).workspace;
    const { computer } = host;
    computer.updateSettings(ComputerSettings.parse({ live: { enabled: true } }), actor);
    const a = await computer.openSession(
      { targetId: SAMPLE_TARGET.id, workspaceId: workspace.id, mode: "live" },
      actor,
    );
    const b = await computer.openSession({ targetId: other.id, workspaceId: unrelated.id, mode: "live" }, actor);
    const c = await computer.openSession({ targetId: FOREGROUND_ONLY_TARGET.id, workspaceId: workspace.id }, actor);
    const d = { ...c, id: "cs-previously-closed", state: "closed" as const };
    host.repo.write(() => host.repo.saveComputerSession(d));
    const states = () => [a, b, c, d].map(({ id }) => host.repo.computerSession(id)?.state);
    const request = (
      id: string,
      requestId?: string,
      headers: Record<string, string> = { authorization: `Bearer ${host.token}` },
    ) =>
      fetch(`${origin}${ComputerRoutes.emergencyStop(id)}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ reason: "test", requestId }),
      });
    return { host, computer, ipc, a, b, c, d, states, request, workspace, token };
  }

  it("binds the HTTP receipt to one window, keeps the original JSON shape for legacy clients, and excludes closed rows", async () => {
    const { host, computer, a, b, c, d, states, request } = await setup();
    await computer.startLiveLoop(a.id, { provider: "standard_agent" }, actor);
    await computer.startLiveLoop(b.id, { provider: "standard_agent" }, actor);
    const one = host.mediaBroker.issueStreamTicket(a.id, actor);
    const two = host.mediaBroker.issueStreamTicket(b.id, actor);
    const three = host.mediaBroker.issueStreamTicket(c.id, actor);
    computer.takeControl(c.id, actor);
    const before = states();
    for (const bad of ["", "x".repeat(129)]) {
      expect((await request(a.id, bad)).status).toBe(400);
    }
    expect((await request(d.id, "closed")).status).toBe(409);
    expect(states()).toEqual(before);
    const first = await request(a.id, "stop-a");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ stoppedCount: 1, sessionId: a.id, requestId: "stop-a", state: "stopped" });
    expect(states()).toEqual(["stopped", before[1], before[2], "closed"]);
    expect(computer.liveRunner.isRunning(a.id)).toBe(false);
    expect(computer.liveRunner.isRunning(b.id)).toBe(true);
    expect(host.mediaBroker.consumeStreamTicket(a.id, one.ticket)).toBeNull();
    expect(host.mediaBroker.consumeStreamTicket(b.id, two.ticket)).toBeTruthy();
    expect((await request(b.id, "stop-a")).status).toBe(409);
    const all = await request("all", "stop-local");
    expect(await all.json()).toEqual({ stoppedCount: 3, sessionId: "all", requestId: "stop-local", state: "stopped" });
    expect(states()).toEqual(["stopped", "stopped", "stopped", "closed"]);
    expect(host.mediaBroker.consumeStreamTicket(c.id, three.ticket)).toBeNull();
    expect(computer.getSession(c.id).controller.kind).toBe("none");
    expect(computer.liveRunner.isRunning(b.id)).toBe(false);
    expect(await (await request(b.id)).json()).toEqual({ stoppedCount: 1 });
    expect(host.repo.computerAuditEvents(d.id).some((entry) => entry.eventType === "emergency_stop")).toBe(false);
  });

  it("enforces human, device capability and selected workspace restrictions for both stop scopes", async () => {
    const { host, computer, a, b, states, request, workspace, token } = await setup();
    const { headers } = await redeemDevice(host, ["computer"], [workspace.id]);
    const reader = await redeemDevice(host, ["read"]);
    const before = states();
    expect((await request("all", "agent", { authorization: `Ramulus-Agent ${token}` })).status).toBe(403);
    expect((await request("all", "reader", reader.headers)).status).toBe(403);
    expect((await request(b.id, "wrong-session", headers)).status).toBe(403);
    await expect(
      computer.emergencyStop(
        "all",
        "foreign",
        { ...actor, liveModel: { sessionId: a.id, targetId: a.targetId, pid: 100, windowId: 200 } },
        "model",
      ),
    ).rejects.toMatchObject({ code: "human_only" });
    expect(states()).toEqual(before);
    const paired = await request("all", "stop-visible", headers);
    expect(await paired.json()).toEqual({
      stoppedCount: 2,
      sessionId: "all",
      requestId: "stop-visible",
      state: "stopped",
    });
    expect(states()).toEqual(["stopped", before[1], "stopped", "closed"]);
    expect(host.repo.computerAuditEvents(b.id).some((entry) => entry.eventType === "emergency_stop")).toBe(false);
  });

  it("coalesces repeats and never applies an old request to a manually resumed session", async () => {
    const { host, computer, a, b, c, states } = await setup();
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const close = vi.spyOn(host.mediaBroker, "closeSession").mockImplementationOnce(() => gate);
    const first = computer.emergencyStop("all", "test", actor, "repeat");
    const second = computer.emergencyStop("all", "test", actor, "repeat");
    expect(states()).toEqual(["stopped", "stopped", "stopped", "closed"]);
    expect(close.mock.calls.map(([id]) => id).sort()).toEqual([a.id, b.id, c.id].sort());
    await computer.resumeSession(a.id, actor);
    release(true);
    await expect(first).resolves.toMatchObject({ state: "unconfirmed" });
    await expect(second).resolves.toMatchObject({ state: "unconfirmed" });
    await expect(computer.emergencyStop("all", "test", actor, "repeat")).resolves.toMatchObject({
      state: "unconfirmed",
    });
    expect(close).toHaveBeenCalledTimes(3);
    expect(states()).toEqual(["observing", "stopped", "stopped", "closed"]);
    await expect(computer.emergencyStop(a.id, "test", actor, "fresh")).resolves.toMatchObject({ state: "stopped" });
  });

  it("rechecks a delayed fast-path human lease after revoking it and reports lost confirmation", async () => {
    const { computer, ipc, c } = await setup();
    const hello = ipc.helloInfo();
    if (!hello?.capabilities?.media) throw new Error("Missing fixture capabilities");
    vi.spyOn(ipc, "helloInfo").mockReturnValue({
      ...hello,
      capabilities: { ...hello.capabilities, media: { ...hello.capabilities.media, inputFastPath: true } },
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sync = vi.spyOn(ipc, "mediaLeaseSync").mockImplementationOnce(async ({ leaseId }) => {
      await gate;
      return { leaseId, synced: true };
    });
    const revoke = vi
      .spyOn(ipc, "mediaLeaseRevoke")
      .mockResolvedValueOnce({ revoked: false, revokedCount: 0 })
      .mockRejectedValueOnce(new Error("second revoke failed"));
    const previous = computer.takeControl(c.id, actor);
    expect(sync).toHaveBeenCalledOnce();
    const stopping = computer.emergencyStop(c.id, "test", actor, "pending-lease");
    expect(revoke).toHaveBeenCalledOnce();
    expect(computer.getSession(c.id).controller.kind).toBe("none");
    release();
    await expect(stopping).resolves.toMatchObject({ state: "unconfirmed" });
    expect(revoke.mock.calls[1]?.[0]).toEqual({ sessionId: c.id, leaseId: previous.id, reason: "emergency_stop" });
    expect(computer.getSession(c.id).state).toBe("stopped");
  });

  it("retains the local fence on IPC failure and does not let a stale handoff clear it", async () => {
    const { computer, ipc, a } = await setup();
    const handoff = computer.requestHandoff(a.id, { reason: "test" }, actor);
    vi.spyOn(ipc, "isConnected").mockReturnValueOnce(false);
    await expect(computer.emergencyStop(a.id, "test", actor, "missing-ipc")).resolves.toMatchObject({
      state: "unconfirmed",
    });
    expect(() => computer.requestHandoff(a.id, { reason: "again" }, actor)).toThrow();
    expect(() => computer.cancelHandoff(a.id, { handoffId: handoff.handoffId }, actor)).toThrow();
    expect(() => computer.resumeHandoff(a.id, { handoffId: handoff.handoffId }, actor)).toThrow();
    expect(() => computer.takeControl(a.id, actor)).toThrow();
    expect(computer.getSession(a.id).state).toBe("stopped");
  });
});

describe("ComputerCoordinator, MediaBroker & HTTP/WS/WebRTC", () => {
  it.each(["codex", "pi"])(
    "follows only the active %s Live turn across screen changes, Viewer input and corrections",
    async (executor) => {
      const adapter = createFakeAdapter({ id: executor, capabilities: { steer: true }, turns: [[{ kind: "hang" }]] });
      const still = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";
      const changed = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      let pixels = still;
      let seq = 0;
      const daemon = await startFakeDaemon({
        onRpc(method) {
          if (method === "ai.vision.frame")
            return {
              frameBase64: pixels,
              mimeType: "image/png",
              width: 1,
              height: 1,
              anchor: {
                frameSeq: ++seq,
                captureTsUs: Date.now() * 1000,
                geometryEpoch: SAMPLE_TARGET.geometryEpoch,
                displayId: null,
              },
            };
        },
      });
      const { host, origin } = await startHostServer(daemon, { adapter });
      await host.executors.refresh();
      const { workspace } = createAgentSession(host);
      const operator = { kind: "local-operator" as const, actorId: "local-operator" };
      const computer = host.computer;
      computer.updateSettings(ComputerSettings.parse({ live: { enabled: true } }), operator);
      const session = await computer.openSession(
        { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "act", workspaceId: workspace.id },
        operator,
      );
      const start = await computer.startLiveLoop(session.id, { provider: "standard_agent", maxFps: 12 }, operator);
      const command = async (data: Record<string, unknown>) => {
        const res = await fetch(`${origin}/api/commands`, {
          method: "POST",
          headers: { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" },
          body: JSON.stringify({
            computerSessionId: session.id,
            computerLiveRunId: start.liveRunId,
            computerLiveFollow: true,
            mentions: [],
            ...data,
          }),
        });
        return (await res.json()) as { status: string; result?: { agentId: string; turnId: string } };
      };
      const first = await command({
        type: "agent.create",
        commandId: "live-follow",
        workspaceId: workspace.id,
        executor,
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Find the chart",
        guidanceScenario: "computer_live",
      });
      expect(first).toMatchObject({ status: "accepted", result: { agentId: expect.any(String) } });
      const { agentId } = first.result!;
      await vi.waitFor(() => expect(seq).toBeGreaterThanOrEqual(3), { timeout: 3000 });
      const native = adapter.sessions[0]!;
      expect(native.observations).toHaveLength(0);
      expect(native.sent[0]?.text).toContain("protected observations");
      pixels = changed;
      await vi.waitFor(() => expect(native.observations).toHaveLength(1));
      expect(native.observations[0]).toMatchObject({
        image: { data: changed },
        text: expect.stringContaining(session.id),
      });
      const observed = seq;
      await vi.waitFor(() => expect(seq).toBeGreaterThan(observed));
      expect(native.observations).toHaveLength(1);
      const lease = computer.takeControl(session.id, operator, { liveGesture: true });
      await computer.dispatchInput(
        session.id,
        { leaseId: lease.id, action: { kind: "text", text: "PRIVATE-VALUE" } },
        operator,
      );
      computer.releaseControl(session.id, lease.id, operator);
      await vi.waitFor(() => expect(native.observations.some((o) => o.text.includes('"released"'))).toBe(true));
      expect(native.observations.some((o) => o.text.includes("input.text"))).toBe(true);
      expect(JSON.stringify(native.observations)).not.toContain("PRIVATE-VALUE");
      expect(host.repo.items(agentId).filter((item) => item.kind === "user_message")).toHaveLength(1);
      expect(native.sent).toHaveLength(1);
      expect(native.steered).toHaveLength(0);
      const correction = await command({
        type: "agent.send",
        agentId,
        commandId: "live-correct",
        text: "Find the legend",
        mode: "steer",
      });
      expect(correction).toMatchObject({ status: "accepted" });
      await vi.waitFor(() => expect(native.steered).toHaveLength(1));
      pixels = still;
      await vi.waitFor(() => expect(native.observations.at(-1)?.image.data).toBe(still));
      expect(computer.getLiveLoopStatus(session.id, operator)).toMatchObject({ instructionsSent: 2, running: true });
      const count = native.observations.length;
      await computer.stopLiveLoop(session.id, operator);
      pixels = changed;
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(native.observations).toHaveLength(count);
    },
  );

  it("attaches a protected frame on explicit Live instructions and binds the same native turn target with receipt replay", async () => {
    const adapter = createFakeAdapter({
      id: "codex",
      capabilities: { steer: true },
      generatedTitle: "Never send Live images to a separate title request",
      turns: [
        fakeText("m1", "Chart located"),
        fakeText("m2", "Legend located"),
        [{ kind: "sleep", ms: 650 }, ...fakeText("m3", "Chart updated")],
      ],
    });
    const image = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    let seq = 0;
    const daemon = await startFakeDaemon({
      onRpc(method) {
        if (method === "ai.vision.frame")
          return {
            frameBase64: image.toString("base64"),
            mimeType: "image/png",
            width: 1,
            height: 1,
            anchor: {
              frameSeq: ++seq,
              captureTsUs: seq * 1000,
              geometryEpoch: SAMPLE_TARGET.geometryEpoch,
              displayId: null,
            },
          };
      },
    });
    const { host, origin } = await startHostServer(daemon, { adapter });
    await host.executors.refresh();
    const { workspace, agent } = createAgentSession(host);
    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    host.computer.updateSettings(ComputerSettings.parse({ live: { enabled: true } }), operator);
    const session = await host.computer.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", workspaceId: workspace.id },
      operator,
    );
    const start = await host.computer.startLiveLoop(
      session.id,
      { provider: "standard_agent", instructions: "Keep the title unchanged." },
      operator,
    );
    const command = async (data: Record<string, unknown>) => {
      const res = await fetch(`${origin}/api/commands`, {
        method: "POST",
        headers: { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          computerSessionId: session.id,
          computerLiveRunId: start.liveRunId,
          mentions: [],
          ...data,
        }),
      });
      return (await res.json()) as {
        status: string;
        result?: { agentId: string; turnId: string };
        error?: { code: string };
      };
    };
    const create = {
      type: "agent.create",
      commandId: "test-live-1",
      workspaceId: workspace.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Find the chart",
      guidanceScenario: "computer_live",
    };
    const first = await command(create);
    expect(first).toMatchObject({ status: "accepted", result: { agentId: expect.any(String) } });
    const agentId = first.result!.agentId;
    await vi.waitFor(() => expect(adapter.sessions[0]?.sent.length).toBe(1));
    const item = adapter.sessions[0]!.sent[0]!;
    expect(item.text).toContain(session.id);
    expect(item.text).toContain("Keep the title unchanged.");
    expect(host.repo.items(agentId).find((item) => item.kind === "user_message")).toMatchObject({
      text: "Find the chart",
    });
    expect(item.attachments).toHaveLength(1);
    expect(item.attachments?.[0]).toMatchObject({ kind: "image", mime: "image/png" });
    expect(host.computer.getSession(session.id).agentId).toBe(agentId);
    await vi.waitFor(() => expect(host.repo.agent(agentId)?.state).toBe("idle"));
    expect(adapter.sessions[0]?.generatedTitlePrompts).toHaveLength(0);
    expect(await command(create)).toEqual(first);
    const follow = { type: "agent.send", commandId: "test-live-2", agentId, text: "And the legend?", mode: "steer" };
    expect(await command({ ...follow, agentId: agent.id, commandId: "wrong-agent" })).toMatchObject({
      status: "rejected",
      error: { code: "live_target_changed" },
    });
    expect(await command(follow)).toMatchObject({ status: "accepted" });
    await vi.waitFor(() => expect(adapter.sessions.flatMap((s) => s.sent)).toHaveLength(2));
    await vi.waitFor(() =>
      expect(host.computer.getLiveLoopStatus(session.id, operator)).toMatchObject({
        framesSent: 2,
        instructionsSent: 2,
        responsesReceived: 2,
        firstFeedbackMs: expect.any(Number),
      }),
    );
    await host.computer.stopLiveLoop(session.id, operator);
    expect(await command({ ...follow, commandId: "after-stop" })).toMatchObject({
      status: "rejected",
      error: { code: "live_loop_not_running" },
    });
    expect(await command(create)).toEqual(first);
    expect(adapter.sessions.flatMap((s) => s.sent)).toHaveLength(2);
    // A new session generation may transfer only its current native turn.
    await host.computer.transferMode(session.id, { mode: "live", liveSubMode: "act" }, operator);
    const restarted = await host.computer.startLiveLoop(session.id, { provider: "standard_agent" }, operator);
    const task = await command({
      ...follow,
      computerLiveRunId: restarted.liveRunId,
      commandId: "chart-update",
      text: "Move the legend",
    });
    expect(task.status).toBe("accepted");
    await vi.waitFor(() => expect(adapter.sessions.flatMap((s) => s.sent)).toHaveLength(3));
    const bg = {
      ...follow,
      commandId: "chart-continue",
      computerLiveRunId: undefined,
      computerBackgroundTurnId: task.result!.turnId,
      computerBackgroundTargetId: SAMPLE_TARGET.id,
      text: "Verify the remaining change in the background",
    };
    expect(await command({ ...bg, commandId: "not-yet-transferred" })).toMatchObject({
      status: "rejected",
      error: { code: "live_task_changed" },
    });
    await host.computer.transferMode(session.id, { mode: "background" }, operator);
    expect(await command({ ...bg, commandId: "wrong-turn", computerBackgroundTurnId: "old-turn-id" })).toMatchObject({
      status: "rejected",
      error: { code: "live_task_changed" },
    });
    const steered = await command(bg);
    expect(steered.status).toBe("accepted");
    expect(await command(bg)).toEqual(steered);
    const delivered = adapter.sessions.flatMap((s) => s.steered);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain("background_only");
    expect(delivered[0]!.attachments).toBeUndefined();
    await vi.waitFor(() => expect(host.repo.agent(agentId)?.state).toBe("idle"), { timeout: 3000 });
    expect(await command({ ...bg, commandId: "already-completed" })).toMatchObject({ status: "rejected" });
    expect(adapter.sessions.flatMap((s) => s.sent)).toHaveLength(3);

    // A successful Host admission is not evidence of image delivery. Revoke
    // while the adapter is starting and make sure the old input never leaves.
    const other = await host.computer.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", workspaceId: workspace.id },
      operator,
    );
    const fresh = await host.computer.startLiveLoop(other.id, { provider: "standard_agent" }, operator);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = adapter.start.bind(adapter);
    const startSpy = vi.spyOn(adapter, "start").mockImplementationOnce(async (opts) => {
      await gate;
      return original(opts);
    });
    let pendingAgent: string | undefined;
    try {
      const accepted = await command({
        ...create,
        commandId: "pending-attachment",
        computerSessionId: other.id,
        computerLiveRunId: fresh.liveRunId,
      });
      pendingAgent = accepted.result?.agentId;
      await vi.waitFor(() => expect(startSpy).toHaveBeenCalled());
      expect(host.computer.getLiveLoopStatus(other.id, operator)).toMatchObject({ framesCaptured: 1, framesSent: 0 });
      await host.computer.stopLiveLoop(other.id, operator);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(host.repo.agent(pendingAgent!)?.state).toBe("failed"), { timeout: 2500 });
    expect(adapter.sessions.flatMap((s) => s.sent)).toHaveLength(3);
  });
  it.each([
    { platform: "linux", mime: "image/png" },
    { platform: "macos", mime: "image/jpeg" },
  ])("uses the $platform window screenshot schema and reports $mime", async ({ platform, mime }) => {
    const daemon = await startFakeDaemon({
      onRpc(method, params) {
        if (method === "daemon.hello") {
          return {
            version: "0.2.0",
            protocolVersion: 2,
            platform,
            arch: "aarch64",
            encoders: ["lossless"],
            capabilities: { pointerShape: true, backgroundInput: true },
          };
        }
        if (method === "agent.tool" && params.name === "get_window_state") {
          expect(params.args).toMatchObject({
            pid: SAMPLE_TARGET.pid,
            window_id: SAMPLE_TARGET.windowId,
            include_screenshot: true,
          });
          if (platform === "macos") {
            expect(params.args).toMatchObject({ screenshot_format: "jpeg", screenshot_quality: expect.any(Number) });
          } else {
            expect(params.args).not.toHaveProperty("screenshot_format");
            expect(params.args).not.toHaveProperty("screenshot_quality");
          }
          return {
            structuredContent: {
              screenshot_b64: "mock-image-bytes",
              screenshot_mime_type: mime,
              screenshot_width: SAMPLE_TARGET.bounds.width,
              screenshot_height: SAMPLE_TARGET.bounds.height,
            },
          };
        }
      },
    });
    const { host } = await startHostServer(daemon);
    const actor = { kind: "local-operator", actorId: "local-operator" } as const;
    const session = await host.computer.openSession({ targetId: SAMPLE_TARGET.id }, actor);

    await expect(host.computer.inspect(session.id, { screenshot: "jpeg" }, actor)).resolves.toMatchObject({
      screenshotBase64: "mock-image-bytes",
      screenshotMime: mime,
      width: SAMPLE_TARGET.bounds.width,
      height: SAMPLE_TARGET.bounds.height,
    });
  });

  describe("window inspection baselines", () => {
    const operator = { kind: "local-operator", actorId: "local-operator" } as const;
    async function fixture(target = SAMPLE_TARGET) {
      const reads: Record<string, unknown>[] = [];
      const capture = vi.fn(
        async (args: Record<string, unknown>, snapshot_id: string): Promise<Record<string, unknown>> => ({
          snapshot_id,
          elements: [],
          ...(args.since ? { since_status: "no_change", tree_diff: "no change" } : {}),
        }),
      );
      const daemon = await startFakeDaemon({
        targets: [target, FOREGROUND_ONLY_TARGET],
        async onRpc(method, params) {
          if (method === "privacy.blackout.sync") return { ok: true };
          if (method === "ai.vision.frame")
            return {
              frameBase64: "AQID",
              width: 640,
              height: 400,
              mimeType: "image/jpeg",
              anchor: { frameSeq: 17, geometryEpoch: 1, captureTsUs: Date.now() * 1000 },
            };
          if (method !== "agent.tool" || params.name !== "get_window_state") return;
          const args = params.args as Record<string, unknown>;
          reads.push(args);
          return { structuredContent: await capture(args, `s${(40 + reads.length).toString(16).padStart(8, "0")}`) };
        },
      });
      const { host, ipc } = await startHostServer(daemon);
      const computer = host.computer;
      const { id } = await computer.openSession({ targetId: SAMPLE_TARGET.id }, operator);
      const lease = computer.takeControl(id, operator);
      const observe = (observedFrameSeq?: number) =>
        computer.dispatchInput(
          id,
          {
            leaseId: lease.id,
            action: { kind: "click", nx: 0.4, ny: 0.3, geometryEpoch: 1 },
            observeAfter: { mode: "ax_diff" },
            ...(observedFrameSeq !== undefined ? { observedFrameSeq } : {}),
          },
          operator,
        );
      return { computer, id, daemon, ipc, reads, capture, observe, lease };
    }

    it("returns native AX changes without minting a frame or replaying an acknowledged input", async () => {
      const { computer, id, daemon, reads, capture, observe } = await fixture({
        ...SAMPLE_TARGET,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      });
      const { anchor } = await computer.getAiVisionFrame(id, {}, operator);
      const rows = Array.from({ length: 80 }, (_, i) => ({
        element_token: `s00000029:${i}`,
        role: i ? "AXButton" : "AXWindow",
        label: i === 16 ? "Legend top" : `Chart row ${i}`,
        frame: { x: 5, y: 8 * i, width: 90, height: 7 },
      }));
      // The native elements view sends a textual tree_diff and only changed rows.
      const changed =
        'since s00000029: 0 added, 1 changed, 0 removed. Use element_tokens s0000002a:N for + and ~ rows and unchanged rows; - ids are from s00000029.\n~ [16] AXButton "Legend right" [id=row16]';
      const unchanged =
        "no change since s0000002a. Rows and indices are as before; use snapshot_id s0000002b in element_tokens (s0000002b:N).";
      capture
        .mockResolvedValueOnce({ snapshot_id: "s00000029", elements: rows })
        .mockResolvedValueOnce({
          snapshot_id: "s0000002a",
          since_status: "diff",
          tree_diff: changed,
          elements: [{ ...rows[16], element_token: "s0000002a:16", label: "Legend right" }],
        })
        .mockResolvedValueOnce({
          snapshot_id: "s0000002b",
          since_status: "no_change",
          tree_diff: unchanged,
          elements: [],
        })
        .mockRejectedValueOnce(new Error("capture failed"));
      const first = await observe(anchor.frameSeq);
      expect(first.observe).not.toHaveProperty("frameSeq");
      expect(first.observe).not.toHaveProperty("captureTsUs");
      expect(first.observe?.axDiff).toHaveLength(80);
      const update = await observe(anchor.frameSeq);
      const stable = await observe(anchor.frameSeq);
      expect(update.observe?.axDiff).toBe(changed);
      expect(stable.observe?.axDiff).toBe(unchanged);
      const bytes = [first, update, stable].map((r) => Buffer.byteLength(JSON.stringify(r.observe?.axDiff)));
      expect(bytes[1]).toBeLessThan(bytes[0]! / 40);
      expect(bytes[2]).toBeLessThan(bytes[0]! / 40);
      const failed = await observe(anchor.frameSeq);
      expect(failed.status).toBe("confirmed");
      expect(failed.observe).not.toHaveProperty("frameSeq");
      expect(failed.observe).not.toHaveProperty("axDiff");
      await observe(anchor.frameSeq);
      expect(reads.map((r) => r.since)).toEqual([undefined, "s00000029", "s0000002a", "s0000002b", undefined]);
      expect(daemon.rpcCalls.filter((r) => r.method === "input.pointer")).toHaveLength(5);
      expect(daemon.rpcCalls.filter((r) => r.method === "ai.vision.frame")).toHaveLength(1);
    });

    it("matches public revisions and native IDs only within the current actor, lease, scope and session", async () => {
      const { computer, id, reads, lease, capture } = await fixture();
      const view = { query: "chart", maxElements: 40, maxDepth: 6 };
      const first = await computer.inspect(id, view, operator);
      const second = await computer.inspect(id, { ...view, since: first.revision }, operator);
      expect(second.unchanged).toBe(true);
      await computer.inspect(id, { ...view, since: second.snapshotId! }, operator);
      await computer.inspect(id, { ...view, since: String(first.revision) }, operator);
      await computer.inspect(id, { ...view, since: "latest", maxDepth: 5 }, operator);
      await computer.inspect(id, { ...view, since: "latest", maxDepth: 5, maxElements: 39 }, operator);
      await computer.inspect(id, { ...view, since: "latest", maxDepth: 5, maxElements: 39, query: "title" }, operator);
      await computer.inspect(id, { since: "latest" }, operator);
      await computer.inspect(id, { since: "latest" }, { ...operator, actorId: "another" });
      await computer.inspect(id, { since: "latest" }, operator);
      computer.releaseControl(id, lease.id, operator);
      await computer.inspect(id, { since: "latest" }, operator);
      const other = await computer.openSession({ targetId: SAMPLE_TARGET.id }, operator);
      await computer.inspect(other.id, { since: "latest" }, operator);
      expect(reads.slice(0, 3).map((r) => r.since)).toEqual([undefined, first.snapshotId, second.snapshotId]);
      for (const request of reads.slice(3)) expect(request).not.toHaveProperty("since");
      capture.mockResolvedValueOnce({
        snapshot_id: "s000000aa",
        since_status: "expired",
        elements: [{ element_token: "s000000aa:1", role: "AXButton" }],
      });
      const full = await computer.inspect(id, { since: "latest" }, operator);
      expect(full.elements).toHaveLength(1);
      expect(full).not.toHaveProperty("diff");
      await computer.inspect(id, { since: String(full.revision) }, operator);
      expect(reads.at(-1)?.since).toBe("s000000aa");
    });

    it("ignores late reads and invalidates across geometry, permission, reconnect and privacy changes", async () => {
      const { computer, id, daemon, ipc, reads, capture } = await fixture();
      const read = () => computer.inspect(id, { since: "latest" }, operator);
      let finish!: (result: Record<string, unknown>) => void;
      capture.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const late = read();
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      const newer = await read();
      finish({ snapshot_id: "s00000029", elements: [] });
      await expect(late).rejects.toMatchObject({ code: "stale_snapshot" });
      await read();
      expect(reads.map((r) => r.since)).toEqual([undefined, undefined, newer.snapshotId]);
      daemon.setTargets([{ ...SAMPLE_TARGET, geometryEpoch: 2 }]);
      await computer.refreshSessionTarget(id);
      await read();
      ipc.emit("permissions.changed", { accessibility: true, screen_recording: true });
      await read();
      ipc.emit("connected", ipc.helloInfo()!);
      await read();
      const settings = computer.getSettings();
      const rect = { id: "secret", displayId: null, nx: 0, ny: 0, nw: 0.2, nh: 0.2 };
      computer.updateSettings({ ...settings, live: { ...settings.live, customRedactedRects: [rect] } }, operator);
      capture.mockResolvedValueOnce({ snapshot_id: "s000000bb", tree_diff: "private", elements: [] });
      expect(await read()).not.toHaveProperty("diff");
      computer.updateSettings(settings, operator);
      await computer.inspect(id, { since: "s000000bb" }, operator);
      for (const request of reads.slice(3)) expect(request).not.toHaveProperty("since");
    });

    it("never treats an empty image as a frame or a reason to bypass masked capture", async () => {
      const { computer, id, ipc, reads, observe } = await fixture();
      const real = await computer.getAiVisionFrame(id, {}, operator);
      vi.spyOn(ipc, "aiVisionFrame").mockResolvedValueOnce({
        ...real,
        frameBase64: "",
        anchor: { ...real.anchor, frameSeq: 999 },
      });
      await expect(computer.getAiVisionFrame(id, {}, operator)).rejects.toMatchObject({ code: "live_capture_failed" });
      expect(reads).toHaveLength(0);
      expect((await observe(real.anchor.frameSeq)).status).toBe("confirmed");
    });

    it("starts with a full view when switching windows or reconnecting", async () => {
      const { computer, id, ipc, reads } = await fixture();
      const read = () => computer.inspect(id, { since: "latest" }, operator);
      await read();
      await computer.transferMode(id, { mode: "background", targetId: FOREGROUND_ONLY_TARGET.id }, operator);
      await read();
      expect(reads[1]?.window_id).toBe(FOREGROUND_ONLY_TARGET.windowId);
      ipc.emit("disconnected", null);
      await read();
      for (const request of reads) expect(request).not.toHaveProperty("since");
    });

    it("does not reuse a background snapshot in Live or accept an unexpected window response", async () => {
      const { computer, id, reads, capture } = await fixture();
      const settings = computer.getSettings();
      computer.updateSettings({ ...settings, live: { ...settings.live, enabled: true } }, operator);
      const read = () => computer.inspect(id, { since: "latest" }, operator);
      await read();
      await computer.transferMode(id, { mode: "live" }, operator);
      const live = await read();
      expect(reads[1]).not.toHaveProperty("since");
      await read();
      expect(reads[2]?.since).toBe(live.snapshotId);
      capture.mockResolvedValueOnce({
        window_id: FOREGROUND_ONLY_TARGET.windowId,
        snapshot_id: "s00000044",
        elements: [],
      });
      await expect(read()).rejects.toMatchObject({ code: "stale_snapshot" });
      await read();
      expect(reads.at(-1)).not.toHaveProperty("since");
    });

    it("keeps password and review guards on full reads and skips incomplete baselines", async () => {
      const { computer, id, capture, reads } = await fixture();
      const read = () => computer.inspect(id, { since: "latest" }, operator);
      capture
        .mockResolvedValueOnce({
          snapshot_id: "s00000029",
          elements: [{ element_token: "s00000029:0", role: "AXSecureTextField", focused: true, value: "private" }],
        })
        .mockResolvedValueOnce({
          snapshot_id: "s0000002a",
          elements: [{ element_token: "s0000002a:0", role: "AXButton", label: "Delete" }],
        })
        .mockResolvedValueOnce({ snapshot_id: "s0000002b", elements: [], truncated: true })
        .mockResolvedValueOnce({ snapshot_id: "s0000002c", elements: [], degraded: true })
        .mockResolvedValueOnce({ elements: [] });
      expect(JSON.stringify(await read())).not.toContain("private");
      for (let n = 0; n < 5; n++) await read();
      for (const request of reads) expect(request).not.toHaveProperty("since");
    });
  });

  it("keeps obscured accessibility text out of inspect, waits and post-action reports", async () => {
    const secret = "TEST-BATCH-474";
    const button = { token: "visible", role: "AXButton", label: "Details", nx: 0.5, ny: 0.6, nw: 0.2, nh: 0.1 };
    const daemon = await startFakeDaemon({
      onRpc(method, params) {
        if (method === "privacy.blackout.sync") return { ok: true };
        if (method !== "agent.tool") return;
        if (params.name === "click") return { structuredContent: { effect: "confirmed" } };
        if (params.name === "get_window_state") {
          return {
            structuredContent: {
              elements: [
                button,
                { token: "document", role: "AXTextArea", label: secret, value: secret, frame: SAMPLE_TARGET.bounds },
                { token: "unknown", role: "AXGroup", title: secret },
                { token: "partial", role: "AXTextField", title: secret, nx: 0.2, ny: 0.2, nw: 0.4, nh: 0.1 },
              ],
              diff: { added: [secret] },
              observations: [{ text: secret }],
              tree_markdown: secret,
            },
          };
        }
      },
    });
    const { host } = await startHostServer(daemon);
    const operator = { kind: "local-operator", actorId: "local-operator" } as const;
    const { agent, principal } = createAgentSession(host);
    const actor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };
    const config = host.computer.getSettings();
    const rect = { id: "batch", displayId: null, nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 };
    host.computer.updateSettings({ ...config, live: { ...config.live, customRedactedRects: [rect] } }, operator);
    const { id } = await host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: agent.id }, actor);
    for (const reader of [operator, actor]) {
      const result = await host.computer.inspect(id, { screenshot: "none", since: 1 }, reader);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(result.elements).toMatchObject([button]);
      expect(result).not.toHaveProperty("diff");
      expect(result).not.toHaveProperty("observations");
    }
    await expect(host.computer.inspect(id, { screenshot: "none", query: secret }, actor)).resolves.toMatchObject({
      elements: [],
    });
    await expect(host.computer.wait(id, { until: "text", text: secret, timeoutMs: 100 }, actor)).resolves.toMatchObject(
      { matched: false },
    );
    await expect(
      host.computer.wait(id, { until: "text", text: "Details", timeoutMs: 100 }, actor),
    ).resolves.toMatchObject({ matched: true });
    const action = await host.computer.act(
      id,
      { token: button.token, op: "click", observeAfter: { mode: "ax_diff" } },
      actor,
    );
    expect(action.observe?.axDiff).toMatchObject([button]);
    expect(JSON.stringify(action)).not.toContain(secret);
    await expect(host.computer.batch(id, [{ op: "click", token: "visible" }], actor)).rejects.toMatchObject({
      code: "blackout_blocked",
    });
    await expect(host.computer.script(id, "return 42;", {}, actor)).rejects.toMatchObject({ code: "blackout_blocked" });
    host.computer.updateSettings(config, operator);
    const plain = await host.computer.inspect(id, { screenshot: "none" }, actor);
    expect(plain.diff).toEqual({ added: [secret] });
  });

  it("never substitutes the display when a window's owner cannot be verified", async () => {
    const unattributedWindow = { ...SAMPLE_TARGET, pid: null };
    const daemon = await startFakeDaemon({ targets: [unattributedWindow] });
    const { host } = await startHostServer(daemon);
    const actor = { kind: "local-operator", actorId: "local-operator" } as const;
    const session = await host.computer.openSession({ targetId: unattributedWindow.id }, actor);

    await expect(host.computer.inspect(session.id, { screenshot: "png" }, actor)).rejects.toMatchObject({
      code: "surface_identity_unproven",
    });
    expect(daemon.rpcCalls).not.toContainEqual(expect.objectContaining({ method: "agent.tool" }));
  });

  it("retires only the upgraded viewers on a closing HTTP listener", async () => {
    const daemon = await startFakeDaemon();
    const { host, origin } = await startHostServer(daemon);
    const actor = { kind: "local-operator", actorId: "local-operator" } as const;
    const session = await host.computer.openSession({ targetId: SAMPLE_TARGET.id }, actor);
    const listener = createHttpServer();
    const detach = attachServerUpgrade(listener, host);
    cleanup.push(() => {
      detach();
      if (listener.listening) listener.close();
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");

    const connect = async (base: string) => {
      const { ticket, wsPath } = host.mediaBroker.issueStreamTicket(session.id, actor);
      const socket = new WebSocket(base + wsPath, ["ramulus-computer-v2", `ramulus-stream-ticket.${ticket}`]);
      cleanup.push(() => socket.terminate());
      await once(socket, "open");
      return socket;
    };
    const retained = await connect(origin.replace("http://", "ws://"));
    const retired = await connect(`ws://127.0.0.1:${address.port}`);
    const listenerClosed = once(listener, "close");
    const viewerClosed = once(retired, "close");
    detach();
    listener.close();
    await Promise.all([listenerClosed, viewerClosed]);

    expect(retained.readyState).toBe(WebSocket.OPEN);
    await vi.waitFor(() => expect(daemon.mediaSockets.get("stream-1")?.size).toBe(1));
    const nextFrame = once(retained, "message");
    daemon.pushMedia("stream-1", buildRmc2Frame(42));
    const [packet] = await nextFrame;
    expect(decodeComputerStreamPacket(new Uint8Array(packet))?.packetType).toBe(COMPUTER_STREAM_PACKET_MEDIA);
  });

  it("authenticates Path A Binary WS via single-use 30s stream-ticket, checks Origin, streams binary packets, and revokes lease on disconnect", async () => {
    const daemon = await startFakeDaemon();
    const h = await startHostServer(daemon);
    const authHeaders = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };

    // Open session
    const openRes = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ targetId: SAMPLE_TARGET.id }),
    });
    expect(openRes.status).toBe(201);
    const session = (await openRes.json()) as ComputerSession;

    // Issue single-use stream ticket
    const ticketRes = await fetch(`${h.origin}/api/computer/sessions/${session.id}/stream-ticket`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(ticketRes.status).toBe(201);
    const { ticket, wsPath } = (await ticketRes.json()) as { ticket: string; wsPath: string };
    const wsUrl = h.origin.replace("http://", "ws://") + wsPath;

    // Untrusted Origin must be rejected
    await expect(
      new Promise((_, reject) => {
        const evil = new WebSocket(wsUrl, ["ramulus-computer-v2", `ramulus-stream-ticket.${ticket}`], {
          origin: "https://evil.example",
        });
        evil.on("unexpected-response", (_req, res) => reject(res.statusCode));
        evil.on("error", () => {});
      }),
    ).rejects.toBe(403);

    // Valid loopback origin consumes ticket
    const ws = new WebSocket(
      wsUrl,
      [COMPUTER_WS_FLOW_PROTOCOL, "ramulus-computer-v2", `ramulus-stream-ticket.${ticket}`],
      {
        origin: "http://127.0.0.1:5173",
      },
    );
    await once(ws, "open");
    expect(ws.protocol).toBe(COMPUTER_WS_FLOW_PROTOCOL);
    await vi.waitFor(() => expect(daemon.mediaSockets.get("stream-1")?.size).toBe(1));

    // Replaying the same single-use ticket must fail
    await expect(
      new Promise((_, reject) => {
        const replay = new WebSocket(wsUrl, ["ramulus-computer-v2", `ramulus-stream-ticket.${ticket}`]);
        replay.on("unexpected-response", (_req, res) => reject(res.statusCode));
        replay.on("error", () => {});
      }),
    ).rejects.toBe(401);

    // Verify 0x01 Media RMC2, 0x03 20B cursor.pose, and 0x02 stream.stats binary packets (zero Base64)
    const packets: Array<{ type: number; payload: Uint8Array }> = [];
    ws.on("message", (data: Buffer) => {
      const pkt = decodeComputerStreamPacket(data);
      if (pkt) packets.push({ type: pkt.packetType, payload: pkt.payload });
    });

    daemon.pushMedia("stream-1", buildRmc2Frame(11));
    daemon.pushNotify("cursor.pose", {
      sessionId: session.id,
      actorId: "agent-1",
      actorKind: "agent",
      nx: 0.4,
      ny: 0.6,
      rotationRad: 0.2,
      action: "move",
      seq: 55,
    });
    daemon.pushNotify("stream.stats", {
      streamId: "stream-1",
      fps: 60,
      encodeUs: 900,
      bitrateBps: 8_000_000,
      geometryEpoch: 1,
      droppedFrames: 0,
      idlePaused: false,
    });

    await vi.waitFor(() => expect(packets.length).toBeGreaterThanOrEqual(3));
    const mediaPkt = packets.find((p) => p.type === COMPUTER_STREAM_PACKET_MEDIA)!;
    expect(decodeComputerFrameHeader(mediaPkt.payload)?.frameSeq).toBe(11);
    expect(mediaPkt.payload.byteLength).toBe(COMPUTER_FRAME_HEADER_BYTES + 5);

    const posePkt = packets.find((p) => p.type === COMPUTER_STREAM_PACKET_CURSOR_POSE)!;
    expect(posePkt.payload.byteLength).toBe(20);
    expect(decodeCursorPoseBinary(posePkt.payload)?.seq).toBe(55);

    const statsPkt = packets.find(
      (p) =>
        p.type === COMPUTER_STREAM_PACKET_CONTROL &&
        JSON.parse(new TextDecoder().decode(p.payload)).type === "stream.stats",
    )!;
    expect(JSON.parse(new TextDecoder().decode(statsPkt.payload)).fps).toBe(60);

    const mediaSequences = () =>
      packets
        .filter((packet) => packet.type === COMPUTER_STREAM_PACKET_MEDIA)
        .map((packet) => decodeComputerFrameHeader(packet.payload)?.frameSeq);
    daemon.pushMedia("stream-1", Buffer.concat(Array.from({ length: 54 }, (_, i) => buildRmc2Frame(12 + i, 0))));
    await vi.waitFor(() => expect(mediaSequences()).toHaveLength(48));
    expect(mediaSequences().at(-1)).toBe(58);
    ws.send(
      encodeComputerStreamPacket(
        COMPUTER_STREAM_PACKET_CONTROL,
        new TextEncoder().encode(JSON.stringify({ type: "stream.frame_ack", frameSeq: 58 })),
      ),
    );
    await vi.waitFor(() => expect(daemon.rpcCalls.some((c) => c.method === "stream.request_idr")).toBe(true));
    daemon.pushMedia("stream-1", Buffer.concat([buildRmc2Frame(66, 0), buildRmc2Frame(67)]));
    await vi.waitFor(() => expect(mediaSequences().at(-1)).toBe(67));
    expect(mediaSequences()).toHaveLength(49);
    expect(mediaSequences()).not.toContain(66);

    // Take human control lease, then close WS -> lease revoked immediately on disconnect
    const leaseRes = await fetch(`${h.origin}/api/computer/sessions/${session.id}/lease`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(leaseRes.status).toBe(201);
    expect(h.host.computer.getSession(session.id).state).toBe("human_control");

    ws.close();
    await once(ws, "close");
    await vi.waitFor(() => expect(h.host.computer.getSession(session.id).controller.kind).toBe("none"));
    expect(h.host.computer.getSession(session.id).state).toBe("observing");
  });

  it("rejects unsupported continuous recipients before any protected capture", async () => {
    const adapter = createFakeAdapter({ id: "codex", capabilities: { steer: false }, turns: [] });
    const daemon = await startFakeDaemon();
    const { host, origin } = await startHostServer(daemon, { adapter });
    await host.executors.refresh();
    const { agent } = createAgentSession(host);
    const response = await fetch(`${origin}/api/commands`, {
      method: "POST",
      headers: { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "agent.send",
        agentId: agent.id,
        mode: "steer",
        mentions: [],
        text: "Read",
        commandId: "no-steering",
        computerSessionId: "cs-live",
        computerLiveRunId: "run-live",
        computerLiveFollow: true,
      }),
    });
    expect(await response.json()).toMatchObject({ status: "rejected", error: { code: "unsupported" } });
    expect(daemon.rpcCalls.some((r) => r.method === "ai.vision.frame")).toBe(false);
    expect(adapter.sessions).toHaveLength(0);
  });

  it("runs independent windows concurrently and yields an idle implicit window lease only between actions", async () => {
    const other = { ...SAMPLE_TARGET, id: "win:100:201", windowId: 201 };
    let seq = 0;
    const daemon = await startFakeDaemon({
      targets: [SAMPLE_TARGET, other],
      onRpc(method) {
        if (method === "ai.vision.frame")
          return {
            frameBase64: "AQID",
            mimeType: "image/png",
            width: 1,
            height: 1,
            anchor: {
              frameSeq: ++seq,
              captureTsUs: Date.now() * 1000,
              displayId: null,
              geometryEpoch: SAMPLE_TARGET.geometryEpoch,
            },
          };
      },
    });
    const { host, ipc } = await startHostServer(daemon);
    const { computer } = host;
    const actor = () => {
      const { agent, principal } = createAgentSession(host);
      return { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };
    };
    const a = actor(),
      b = actor();
    const open = (agent: typeof a, targetId = SAMPLE_TARGET.id) =>
      computer.openSession({ targetId, agentId: agent.actorId }, agent);
    const one = await open(a);
    const two = await open(b);
    const independent = await open(b, other.id);
    const peerView = await computer.getAiVisionFrame(two.id, {}, b);
    const independentView = await computer.getAiVisionFrame(independent.id, {}, b);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tool = vi.spyOn(ipc, "agentTool").mockImplementationOnce(async () => {
      await gate;
      return { structuredContent: { effect: "confirmed" } };
    });
    const click = (id: string, agent: typeof a) => computer.act(id, { token: "el_1", op: "click" }, agent);
    const first = click(one.id, a);
    try {
      await vi.waitFor(() => expect(tool).toHaveBeenCalledOnce());
      expect(tool.mock.calls[0]?.[0].args).toMatchObject({ delivery_mode: "background", foreground_fallback: false });
      await expect(click(two.id, b)).rejects.toMatchObject({ code: "control_busy" });
      await expect(
        computer.act(
          independent.id,
          { token: "el_1", op: "click", observedFrameSeq: independentView.anchor.frameSeq },
          b,
        ),
      ).resolves.toHaveProperty("status");
    } finally {
      release();
      await first;
    }
    await expect(
      computer.act(two.id, { token: "el_1", op: "click", observedFrameSeq: peerView.anchor.frameSeq }, b),
    ).rejects.toMatchObject({ code: "stale_frame_nack" });
    const fresh = await computer.getAiVisionFrame(two.id, {}, b);
    await expect(
      computer.act(two.id, { token: "el_1", op: "click", observedFrameSeq: fresh.anchor.frameSeq }, b),
    ).resolves.toHaveProperty("status");
    expect(computer.getSession(one.id).controller.kind).toBe("none");
    await computer.dispatchInput(two.id, { action: { kind: "key_down", key: "Shift" } }, b);
    await expect(click(one.id, a)).rejects.toMatchObject({ code: "control_busy" });
    await computer.dispatchInput(two.id, { action: { kind: "key_up", key: "Shift" } }, b);
    await expect(click(one.id, a)).resolves.toHaveProperty("status");
    const explicit = computer.takeControl(one.id, a);
    await click(one.id, a);
    await expect(click(two.id, b)).rejects.toMatchObject({ code: "control_busy" });
    computer.releaseControl(one.id, explicit.id, a);
    await expect(click(two.id, b)).resolves.toHaveProperty("status");
  });

  it("enforces single-writer lease, human preemption, and deterministic revocation on input_unknown", async () => {
    let forceUnknown = false;
    const daemon = await startFakeDaemon({
      delayMethods: new Set(["agent.tool"]),
      onRpc: (method) => {
        if (method === "input.pointer" && forceUnknown) {
          throw { code: -32001, rpcCode: "input_unknown", message: "Input outcome unknown" };
        }
        return undefined;
      },
    });
    const h = await startHostServer(daemon);
    const { agent, principal, token } = createAgentSession(h.host);
    const agentActor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };
    const humanActor = { kind: "local-operator" as const, actorId: "local-operator" };

    const session = await h.host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: agent.id }, agentActor);
    const agentLease = h.host.computer.takeControl(session.id, agentActor);
    expect(h.host.computer.getSession(session.id).state).toBe("agent_acting");
    expect(h.host.computer.agentCursor(session.id)?.label).toBe("Codex");
    h.host.repo.write(() => h.host.repo.saveAgent({ ...agent, title: "检查登录页", titleSource: "user" }));
    expect(h.host.computer.agentCursor(session.id)?.label).toBe("检查登录页");

    // Start an in-flight agent batch call and preempt with human takeControl
    const inFlightBatch = h.host.computer.batch(session.id, [{ op: "click", token: "btn" }], agentActor);
    const humanLease = h.host.computer.takeControl(session.id, humanActor);
    expect(humanLease.holderKind).toBe("human");
    expect(h.host.computer.getSession(session.id).controller.leaseId).toBe(humanLease.id);
    await expect(inFlightBatch).rejects.toMatchObject({ code: "cancelled" });
    expect(h.host.computer.agentCursor(session.id)).toBeUndefined();
    await vi.waitFor(() => {
      const commands = daemon.rpcCalls.filter((call) => call.method === "cursor.configure");
      expect(commands.map((call) => call.params.presentation)).toContainEqual({
        label: "检查登录页",
        badge: "compact",
        float: true,
        rotate: false,
        halo: true,
        idleHideMs: 30_000,
      });
      expect(commands.at(-1)?.params).toEqual({ sessionId: session.id, presentation: null });
    });

    // Agent cannot preempt human lease
    expect(() => h.host.computer.takeControl(session.id, agentActor)).toThrow(/Human operator holds active control/);

    // Raw input must present the current lease and come from its holder.
    const action = { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: 1 } as const;
    const rawInputCalls = () => daemon.rpcCalls.filter((entry) => entry.method === "input.pointer").length;
    const beforeDeniedInput = rawInputCalls();
    await expect(h.host.computer.dispatchInput(session.id, { action }, humanActor)).rejects.toMatchObject({
      status: 409,
      code: "lease_inactive",
    });
    await expect(
      h.host.computer.dispatchInput(
        session.id,
        { leaseId: humanLease.id, action },
        { ...humanActor, actorId: "another-operator" },
      ),
    ).rejects.toMatchObject({ status: 403, code: "lease_inactive" });
    expect(rawInputCalls()).toBe(beforeDeniedInput);

    // Deterministic lease revocation on input_unknown + audit log
    forceUnknown = true;
    await expect(
      h.host.computer.dispatchInput(
        session.id,
        { leaseId: humanLease.id, action: { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: 1 } },
        humanActor,
      ),
    ).rejects.toMatchObject({ code: "input_unknown" });

    expect(h.host.computer.getSession(session.id).controller.kind).toBe("none");
    const audits = h.host.repo.computerAuditEvents(session.id);
    expect(audits.some((a) => a.eventType === "input_unknown" && a.outcome === "unknown")).toBe(true);
    expect(audits.some((a) => a.eventType === "lease.preempted")).toBe(true);

    // Ensure old agent lease is inactive
    expect(agentLease.id).not.toBe(humanLease.id);
    expect(token).toBeTruthy();
  });

  it("enforces Agent safety fence (blocklist, allowlist, rate limit -> 403) and auto-handoff on password field", async () => {
    let hitRole = "AXButton";
    const daemon = await startFakeDaemon({
      onRpc: (method) => {
        if (method === "cursor.hit_test") {
          return { shape: "text", role: hitRole, elementRect: null, interactive: true };
        }
        return undefined;
      },
    });
    const h = await startHostServer(daemon);
    h.host.computer.updateSettings(ComputerSettings.parse({ safety: { maxActionsPerMinute: 2 } }), {
      kind: "local-operator",
      actorId: "local-operator",
    });
    const { agent, token } = createAgentSession(h.host);
    const agentHeaders = { authorization: `Ramulus-Agent ${token}`, "content-type": "application/json" };

    // 1. Blocked app -> 403
    const blockedRes = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ targetId: SENSITIVE_TARGET.id }),
    });
    expect(blockedRes.status).toBe(403);
    expect((await blockedRes.json()).error.code).toBe("sensitive_app_blocked");

    // 2. Open allowed app, trigger sliding-window rate limit after 2 actions -> 403
    const openRes = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ targetId: SAMPLE_TARGET.id, agentId: agent.id }),
    });
    expect(openRes.status).toBe(201);
    const session = (await openRes.json()) as ComputerSession;

    const actOnce = () =>
      fetch(`${h.origin}/api/computer/sessions/${session.id}/act`, {
        method: "POST",
        headers: agentHeaders,
        body: JSON.stringify({ token: "el-1", op: "click" }),
      });
    expect((await actOnce()).status).toBe(200);
    expect((await actOnce()).status).toBe(200);
    const rateLimited = await actOnce();
    expect(rateLimited.status).toBe(403);
    expect((await rateLimited.json()).error.code).toBe("rate_limit_exceeded");

    // 3. Password field triggers auto-handoff + computer.handoff.requested event
    // Close first session so single-writer target lease is free for s2
    await fetch(`${h.origin}/api/computer/sessions/${session.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${h.host.token}` },
    });
    const events: string[] = [];
    const unsub = h.host.repo.subscribe((ev) => {
      if ("seq" in ev) events.push(ev.type);
    });
    cleanup.push(unsub);

    const { agent: a2, token: t2 } = createAgentSession(h.host);
    const s2 = (await (
      await fetch(`${h.origin}/api/computer/sessions`, {
        method: "POST",
        headers: { authorization: `Ramulus-Agent ${t2}`, "content-type": "application/json" },
        body: JSON.stringify({ targetId: SAMPLE_TARGET.id, agentId: a2.id }),
      })
    ).json()) as ComputerSession;

    hitRole = "AXSecureTextField";
    const pwdInput = await fetch(`${h.origin}/api/computer/sessions/${s2.id}/input`, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${t2}`, "content-type": "application/json" },
      body: JSON.stringify({ action: { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: 1 } }),
    });
    expect(pwdInput.status).toBe(403);
    expect((await pwdInput.json()).error.code).toBe("sensitive_handoff_triggered");
    expect(h.host.computer.getSession(s2.id).state).toBe("handoff_waiting");
    expect(events).toContain("computer.handoff.requested");

    // 4. Human-only routes & commands refuse Ramulus-Agent with 403
    const resumeAttempt = await fetch(`${h.origin}/api/computer/sessions/${s2.id}/handoff/resume`, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${t2}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(resumeAttempt.status).toBe(403);

    const cmdAttempt = await fetch(`${h.origin}/api/commands`, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${t2}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "computer.emergencyStop",
        commandId: "c-agent-estop-1",
      }),
    });
    expect(cmdAttempt.status).toBe(403);
  });

  it("keeps a foreground-only window in place across emergency stop and Host restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cua-persist-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const daemon = await startFakeDaemon({ delayMethods: new Set(["run_script"]) });
    const h1 = await startHostServer(daemon, { dir });

    expect(h1.host.peers.localCapacity().platform.tags).toEqual(
      expect.arrayContaining(["computer:ready", "encoder:videotoolbox"]),
    );
    expect(h1.host.peers.localCapacity().platform.tags).not.toContain("display:virtual");
    expect((await h1.host.computer.status()).capabilities).not.toHaveProperty("virtualDisplay");

    const { agent, principal } = createAgentSession(h1.host);
    const actor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };

    const session = await h1.host.computer.openSession(
      { targetId: FOREGROUND_ONLY_TARGET.id, agentId: agent.id, lifecycle: "workspace" },
      actor,
    );
    expect(session.target).toEqual(FOREGROUND_ONLY_TARGET);
    expect(daemon.rpcCalls.some((call) => call.method.startsWith("display."))).toBe(false);

    // Emergency stop command revokes lease, cancels in-flight RPC, sets state to stopped, and audits
    h1.host.computer.takeControl(session.id, actor);
    const operator = { kind: "local-operator", actorId: "local-operator" } as const;
    const { ticket } = h1.host.mediaBroker.issueStreamTicket(session.id, operator);
    const estopReceipt = await executeCommand(h1.host, {
      type: "computer.emergencyStop",
      commandId: "c-estop-human-1",
      sessionId: session.id,
      reason: "test_stop",
    } as Command);
    expect(estopReceipt.status).toBe("accepted");
    expect(h1.host.computer.getSession(session.id).state).toBe("stopped");
    expect(h1.host.computer.getSession(session.id).controller.kind).toBe("none");
    expect(h1.host.mediaBroker.consumeStreamTicket(session.id, ticket)).toBeNull();
    const observationCalls = () =>
      daemon.rpcCalls.filter((call) => call.method === "agent.tool" || call.method === "ai.vision.frame");
    const observed = observationCalls().length;
    for (const reader of [operator, actor]) {
      expect(() => h1.host.mediaBroker.issueStreamTicket(session.id, reader)).toThrowError(
        expect.objectContaining({ code: "session_stopped" }),
      );
      await expect(h1.host.computer.inspect(session.id, { screenshot: "none" }, reader)).rejects.toMatchObject({
        code: "session_stopped",
      });
      await expect(h1.host.computer.getAiVisionFrame(session.id, {}, reader)).rejects.toMatchObject({
        code: "session_stopped",
      });
      await expect(h1.host.computer.wait(session.id, { until: "change" }, reader)).rejects.toMatchObject({
        code: "session_stopped",
      });
    }
    expect(observationCalls()).toHaveLength(observed);

    // Persist updated settings
    const nextSettings = ComputerSettings.parse({ streaming: { qualityPreset: "smooth", maxFps: 120 } });
    const settingsReceipt = await executeCommand(h1.host, {
      type: "computer.settings.update",
      commandId: "c-settings-1",
      settings: nextSettings,
    } as Command);
    expect(settingsReceipt.status).toBe("accepted");

    await h1.stop();

    // Restart Host on the same data directory and confirm SQLite state survived
    const h2 = await startHostServer(daemon, { dir });
    expect(h2.host.computer.getSession(session.id).state).toBe("stopped");
    expect(h2.host.computer.getSettings().streaming.qualityPreset).toBe("smooth");
    expect(h2.host.repo.computerAuditEvents(session.id).some((e) => e.eventType === "emergency_stop")).toBe(true);
    expect(daemon.rpcCalls.some((call) => call.method.startsWith("display."))).toBe(false);
  });

  it("enforces DeviceGrant computer capability, serves Path C Relay HTTP stream, and negotiates Path B WebRTC", async () => {
    const daemon = await startFakeDaemon();
    const h = await startHostServer(daemon);

    const noCompDevice = await redeemDevice(h.host, ["read", "operate"]);
    const ctrlDevice = await redeemDevice(h.host, ["read", "computer"]);

    // Device without computer capability cannot open session
    const openDenied = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: noCompDevice.headers,
      body: JSON.stringify({ targetId: SAMPLE_TARGET.id }),
    });
    expect(openDenied.status).toBe(403);

    // Computer-authorized device can open session via /api/commands
    const openCmdRes = await fetch(`${h.origin}/api/commands`, {
      method: "POST",
      headers: ctrlDevice.headers,
      body: JSON.stringify({
        type: "computer.session.open",
        commandId: "c-dev-open-1",
        targetId: SAMPLE_TARGET.id,
      }),
    });
    expect(openCmdRes.status).toBe(200);
    const openReceipt = (await openCmdRes.json()) as { status: string; result?: { sessionId: string } };
    expect(openReceipt.status).toBe("accepted");
    const sessionId = openReceipt.result!.sessionId;

    const probeUrl = `${h.origin}/api/computer/sessions/${sessionId}/control`;
    const probeBody = JSON.stringify({ type: "stream.ping", id: 4 });
    expect((await fetch(probeUrl, { method: "POST", headers: noCompDevice.headers, body: probeBody })).status).toBe(
      403,
    );
    const probe = await fetch(probeUrl, { method: "POST", headers: ctrlDevice.headers, body: probeBody });
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ type: "stream.pong", id: 4 });
    expect((await fetch(probeUrl, { method: "POST", body: probeBody })).status).toBe(401);

    // Device without computer capability is denied Path C Relay HTTP stream; computer device can open it
    expect(
      (await fetch(`${h.origin}/api/computer/sessions/${sessionId}/stream-http`, { headers: noCompDevice.headers }))
        .status,
    ).toBe(403);
    const httpAc = new AbortController();
    cleanup.push(() => httpAc.abort());
    const streamRes = await fetch(`${h.origin}/api/computer/sessions/${sessionId}/stream-http`, {
      headers: ctrlDevice.headers,
      signal: httpAc.signal,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe("application/octet-stream");

    await vi.waitFor(() => expect(daemon.mediaSockets.get("stream-1")?.size).toBe(1));
    daemon.pushMedia("stream-1", buildRmc2Frame(21));

    const reader = streamRes.body!.getReader();
    const { value } = await reader.read();
    expect(value).toBeDefined();
    const pkt = decodeComputerStreamPacket(value!);
    expect(pkt?.packetType).toBe(COMPUTER_STREAM_PACKET_MEDIA);
    expect(decodeComputerFrameHeader(pkt!.payload)?.frameSeq).toBe(21);
    httpAc.abort();

    // Path B WebRTC offer negotiation via native Rust `ramulus-media-rtc` (`str0m`)
    const previousOpenCount = daemon.rpcCalls.filter((call) => call.method === "stream.open").length;
    const webrtcRes = await fetch(`${h.origin}/api/computer/sessions/${sessionId}/webrtc/offer`, {
      method: "POST",
      headers: ctrlDevice.headers,
      body: JSON.stringify({
        type: "offer",
        sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n",
      }),
    });
    expect(webrtcRes.status).toBe(200);
    const answer = (await webrtcRes.json()) as { peerId: string; type: "answer"; sdp: string };
    expect(answer.type).toBe("answer");
    expect(answer.sdp).toContain("H264");
    expect(daemon.rpcCalls.filter((call) => call.method === "stream.open")).toHaveLength(previousOpenCount);
    expect(h.host.computer.getSession(sessionId).transport).not.toBe("webrtc");

    daemon.pushNotify("media.rtc.state", { peerId: answer.peerId, sessionId, state: "connected" });
    await vi.waitFor(() => expect(h.host.computer.getSession(sessionId).transport).toBe("webrtc"), {
      timeout: 4_000,
    });

    // Acquire lease for ctrlDevice, then verify closing Rust WebRTC peer revokes its lease
    h.host.computer.takeControl(sessionId, {
      kind: "device",
      actorId: ctrlDevice.grant.id,
      deviceGrant: ctrlDevice.grant,
    });
    expect(h.host.computer.getSession(sessionId).controller.kind).toBe("human");
    daemon.pushNotify("media.rtc.state", { peerId: answer.peerId, sessionId, state: "closed", reason: "peer_closed" });
    await vi.waitFor(() => expect(h.host.computer.getSession(sessionId).controller.kind).toBe("none"), {
      timeout: 4_000,
    });
  });

  it("enforces Gate 1/2 security & daemon contract guarantees (view-only blocks, observer WS multi-tab, fail-closed allowlist, isError surfacing, no automatic window moves)", async () => {
    let returnScriptError = false;
    const daemon = await startFakeDaemon({
      onRpc: (method, params) => {
        if (method === "agent.tool" && params.name === "run_script" && returnScriptError) {
          return {
            isError: true,
            content: [{ type: "text", text: "ReferenceError: boom is not defined" }],
            structuredContent: { ok: false, code: "script_error" },
          };
        }
        return undefined;
      },
    });
    const h = await startHostServer(daemon);
    const authHeaders = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };
    const viewDevice = await redeemDevice(h.host, ["read", "operate"]);
    const viewActor = { kind: "device" as const, actorId: viewDevice.grant.id, deviceGrant: viewDevice.grant };

    const { agent: isoAgent, principal: isoPrincipal } = createAgentSession(h.host);
    const isoActor = { kind: "agent" as const, actorId: isoAgent.id, agentPrincipal: isoPrincipal };
    const isoSession = await h.host.computer.openSession(
      { targetId: FOREGROUND_ONLY_TARGET.id, agentId: isoAgent.id },
      isoActor,
    );
    expect(isoSession.target).toEqual(FOREGROUND_ONLY_TARGET);
    expect(daemon.rpcCalls.some((call) => call.params.name === "set_window_frame")).toBe(false);

    // 2. Device without computer capability cannot releaseControl, requestHandoff, stream.reconfigure, cursor.pose, or notifyPose
    const humanActor = { kind: "local-operator" as const, actorId: "local-operator" };
    const sharedSession = await h.host.computer.openSession({ targetId: SAMPLE_TARGET.id }, humanActor);
    const lease = h.host.computer.takeControl(sharedSession.id, humanActor);
    expect(() => h.host.computer.releaseControl(sharedSession.id, lease.id, viewActor)).toThrow(/computer/);
    expect(() => h.host.computer.requestHandoff(sharedSession.id, { reason: "hijack" }, viewActor)).toThrow(/computer/);
    await expect(
      h.host.computer.dispatchControl(sharedSession.id, { type: "stream.reconfigure", maxFps: 15 }, viewActor),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.host.computer.dispatchControl(
        sharedSession.id,
        {
          type: "cursor.pose",
          actorId: "x",
          actorKind: "human",
          nx: 0.5,
          ny: 0.5,
          rotationRad: 0,
          action: "move",
          seq: 1,
        },
        viewActor,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(() =>
      h.host.computer.notifyPose(
        sharedSession.id,
        { nx: 0.5, ny: 0.5, rotationRad: 0, action: "move", seq: 1 },
        viewActor,
      ),
    ).toThrow(/computer/);

    // 3. Two local-operator WS tabs: closing observer tab keeps lease alive; closing last tab revokes it
    const t1 = (await (
      await fetch(`${h.origin}/api/computer/sessions/${sharedSession.id}/stream-ticket`, {
        method: "POST",
        headers: authHeaders,
      })
    ).json()) as { ticket: string; wsPath: string };
    const t2 = (await (
      await fetch(`${h.origin}/api/computer/sessions/${sharedSession.id}/stream-ticket`, {
        method: "POST",
        headers: authHeaders,
      })
    ).json()) as { ticket: string; wsPath: string };
    const wsUrl = h.origin.replace("http://", "ws://") + t1.wsPath;
    const ws1 = new WebSocket(wsUrl, ["ramulus-computer-v2", `ramulus-stream-ticket.${t1.ticket}`], {
      origin: "http://127.0.0.1:5173",
    });
    const ws2 = new WebSocket(wsUrl, ["ramulus-computer-v2", `ramulus-stream-ticket.${t2.ticket}`], {
      origin: "http://127.0.0.1:5173",
    });
    await Promise.all([once(ws1, "open"), once(ws2, "open")]);

    ws2.close();
    await once(ws2, "close");
    await new Promise((r) => setTimeout(r, 40));
    expect(h.host.computer.getSession(sharedSession.id).controller.leaseId).toBe(lease.id);

    ws1.close();
    await once(ws1, "close");
    await vi.waitFor(() => expect(h.host.computer.getSession(sharedSession.id).controller.kind).toBe("none"));
    await h.host.computer.closeSession(sharedSession.id, humanActor);

    // 4. Read-only mode blocks session open & settings scopeMode="allowlist_only" fails closed
    const { agent: roAgent, principal: roPrincipal } = createAgentSession(h.host, { permissionMode: "read-only" });
    const roActor = { kind: "agent" as const, actorId: roAgent.id, agentPrincipal: roPrincipal };
    await expect(
      h.host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: roAgent.id }, roActor),
    ).rejects.toMatchObject({ status: 403, code: "agent_scope_forbidden" });

    h.host.computer.updateSettings(
      ComputerSettings.parse({ safety: { scopeMode: "allowlist_only", allowQuickJsScript: true } }),
      humanActor,
    );
    const { agent: noScopeAgent, principal: noScopePrincipal } = createAgentSession(h.host);
    const noScopeActor = {
      kind: "agent" as const,
      actorId: noScopeAgent.id,
      agentPrincipal: noScopePrincipal,
    };
    await expect(
      h.host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: noScopeAgent.id }, noScopeActor),
    ).rejects.toMatchObject({ status: 403, code: "app_not_allowed" });

    // Restore default settings, test script structuredContent & isError surfacing
    h.host.computer.updateSettings(ComputerSettings.parse({ safety: { allowQuickJsScript: true } }), humanActor);
    const inspectOut = await h.host.computer.inspect(isoSession.id, { screenshot: "none" }, humanActor);
    expect(inspectOut.elements).toHaveLength(1);
    const scriptOut = await h.host.computer.script(isoSession.id, "return 42;", {}, isoActor);
    expect(scriptOut.result).toEqual({ computed: 42 });
    expect(scriptOut.logs).toEqual(["hi"]);

    returnScriptError = true;
    await expect(h.host.computer.script(isoSession.id, "boom()", {}, isoActor)).rejects.toMatchObject({
      code: "script_error",
    });
  });

  it.skipIf(process.platform !== "darwin")(
    "exposes per-permission accessibility and screenRecording booleans from /api/computer/status",
    async () => {
      const daemon = await startFakeDaemon({
        onRpc(method) {
          if (method === "permissions.status") {
            return { daemonRunning: true, accessibility: true, screen_recording: false };
          }
          return undefined;
        },
      });
      const h = await startHostServer(daemon);
      const res = await fetch(`${h.origin}/api/computer/status`, {
        headers: { authorization: `Bearer ${h.host.token}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ready: boolean;
        status: string;
        permissions?: { accessibility: boolean; screenRecording: boolean };
      };
      expect(body.ready).toBe(false);
      expect(body.status).toBe("permissions-required");
      expect(body.permissions).toEqual({ accessibility: true, screenRecording: false });
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "surfaces restartRequired when fresh macOS permissions are granted while daemon cache is stale",
    async () => {
      const daemon = await startFakeDaemon({
        onRpc(method) {
          if (method === "permissions.status") {
            return { daemonRunning: true, accessibility: true, screen_recording: true, restartRequired: true };
          }
          return undefined;
        },
      });
      const h = await startHostServer(daemon);
      const res = await fetch(`${h.origin}/api/computer/status?fresh=1`, {
        headers: { authorization: `Bearer ${h.host.token}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ready: boolean;
        status: string;
        permissions?: { accessibility: boolean; screenRecording: boolean; restartRequired?: boolean };
      };
      expect(body.ready).toBe(false);
      expect(body.status).toBe("permissions-required");
      expect(body.permissions).toEqual({ accessibility: true, screenRecording: true, restartRequired: true });
    },
  );

  it("supports bidirectional remote clipboard sync with concealed password-manager redaction and control gating", async () => {
    let clipboardText = "initial remote clipboard";
    let clipboardTypes = ["text/plain"];
    const daemon = await startFakeDaemon({
      onRpc(method, params) {
        if (method === "agent.tool" && params.name === "clipboard_read") {
          return {
            structuredContent: {
              supported: true,
              types: clipboardTypes,
              text: clipboardText,
              privacy_sensitive: true,
            },
          };
        }
        if (method === "agent.tool" && params.name === "clipboard_write") {
          const args = (params.args ?? {}) as { text?: string };
          clipboardText = args.text ?? "";
          clipboardTypes = ["text/plain"];
          return {
            structuredContent: {
              supported: true,
              written_type: "text",
              types: clipboardTypes,
              privacy_sensitive: true,
            },
          };
        }
        return undefined;
      },
    });
    const h = await startHostServer(daemon);
    const authHeaders = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };
    const humanActor = { kind: "local-operator" as const, actorId: "local-operator" };
    const sess = await h.host.computer.openSession({ targetId: SAMPLE_TARGET.id }, humanActor);

    // 1. Human writes & reads remote clipboard
    const writeRes = await fetch(`${h.origin}/api/computer/sessions/${sess.id}/clipboard`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "hello from remote Mac" }),
    });
    expect(writeRes.status).toBe(200);
    const readRes = await fetch(`${h.origin}/api/computer/sessions/${sess.id}/clipboard`, {
      headers: authHeaders,
    });
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toMatchObject({
      supported: true,
      text: "hello from remote Mac",
      concealed: false,
    });

    // 2. Password manager ConcealedType is redacted and never leaks text
    clipboardText = "super-secret-password";
    clipboardTypes = ["text/plain", "org.nspasteboard.ConcealedType"];
    const concealedRes = await fetch(`${h.origin}/api/computer/sessions/${sess.id}/clipboard`, {
      headers: authHeaders,
    });
    expect(concealedRes.status).toBe(200);
    expect(await concealedRes.json()).toMatchObject({
      supported: true,
      text: null,
      concealed: true,
    });

    // 3. Paired device without computer capability is denied remote clipboard read & write (403)
    const viewDevice = await redeemDevice(h.host, ["read", "operate"]);
    const viewRead = await fetch(`${h.origin}/api/computer/sessions/${sess.id}/clipboard`, {
      headers: viewDevice.headers,
    });
    expect(viewRead.status).toBe(403);
    const viewWrite = await fetch(`${h.origin}/api/computer/sessions/${sess.id}/clipboard`, {
      method: "POST",
      headers: viewDevice.headers,
      body: JSON.stringify({ text: "hijack" }),
    });
    expect(viewWrite.status).toBe(403);
  });

  it("rejects non-canonical upload data and stores accepted files with private permissions", async () => {
    const daemon = await startFakeDaemon();
    const h = await startHostServer(daemon);
    const humanActor = { kind: "local-operator" as const, actorId: "local-operator" };
    const { workspace } = createAgentSession(h.host);
    const session = await h.host.computer.openSession(
      { targetId: SAMPLE_TARGET.id, workspaceId: workspace.id },
      humanActor,
    );
    const headers = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };
    const invalid = await fetch(`${h.origin}/api/computer/sessions/${session.id}/files`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "bad.txt", dataBase64: "not-base64" }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "invalid_file_encoding" } });

    const accepted = await fetch(`${h.origin}/api/computer/sessions/${session.id}/files`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "good.txt",
        dataBase64: Buffer.from("hello").toString("base64"),
        copyToClipboard: false,
      }),
    });
    expect(accepted.status).toBe(201);
    const record = (await accepted.json()) as { path: string };
    expect(statSync(record.path).mode & 0o777).toBe(0o600);
    rmSync(record.path, { force: true });
  });

  it("maps disconnected daemon errors in /targets to 503 and recovers cleanly via POST /reconnect", async () => {
    const daemon = await startFakeDaemon();
    const h = await startHostServer(daemon);
    const authHeaders = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };

    // Close daemon IPC so daemon is disconnected.
    await daemon.close();
    await vi.waitFor(() => expect(h.host.computerIpc.isConnected()).toBe(false));

    const targetsRes = await fetch(`${h.origin}/api/computer/targets`, { headers: authHeaders });
    expect(targetsRes.status).toBe(503);
    expect(await targetsRes.json()).toMatchObject({ error: { code: "computer_unavailable" } });

    // POST /reconnect returns honest unavailable status while daemon is still down.
    const downReconnect = await fetch(`${h.origin}/api/computer/reconnect`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    expect(downReconnect.status).toBe(200);
    expect(await downReconnect.json()).toMatchObject({ ready: false, connected: false, status: "unavailable" });
  });

  it("enforces companion_turn ComputerScope (allowlist, blocklist, background-only input, rate limit, visibility, human-only blocks)", async () => {
    const blockedCustomTarget: ComputerTarget = {
      ...SAMPLE_TARGET,
      id: "win:103:203",
      label: "Private Mail",
      appName: "Mail",
      pid: 103,
      windowId: 203,
    };
    const unlistedTarget: ComputerTarget = {
      ...SAMPLE_TARGET,
      id: "win:104:204",
      label: "Safari",
      appName: "Safari",
      pid: 104,
      windowId: 204,
    };
    const daemon = await startFakeDaemon({
      targets: [SAMPLE_TARGET, SENSITIVE_TARGET, blockedCustomTarget, unlistedTarget, FOREGROUND_ONLY_TARGET],
    });
    const h = await startHostServer(daemon);
    const { workspace } = createAgentSession(h.host);
    const computerScope = {
      isolationMode: "background_only" as const,
      allowedAppsRestricted: true,
      allowedApps: ["Notes"],
      blockedApps: ["Mail"],
      maxActionsPerMinute: 2,
      blockPasswordFields: true,
    };
    const createdCompanion = await executeCommand(
      h.host,
      Command.parse({
        commandId: "c-companion-cua-1",
        type: "companion.create",
        name: "CUA Companion",
      }),
    );
    expect(createdCompanion.status).toBe("accepted");
    const companionId = String(createdCompanion.result?.companionId ?? "");
    expect(companionId).toBeTruthy();
    await executeCommand(
      h.host,
      Command.parse({
        commandId: "c-companion-cua-grant",
        type: "companion.grant.workspace",
        companionId,
        scopeKind: "workspace",
        scopeId: workspace.id,
        access: "workspace",
      }),
    );
    await executeCommand(
      h.host,
      Command.parse({
        commandId: "c-companion-cua-cfg",
        type: "companion.configure",
        companionId,
        patch: { computerScope },
      }),
    );

    const { token } = h.host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "cturn-comp-test",
      role: "main",
      workspaceGrants: [{ scopeKind: "workspace", scopeId: workspace.id, access: "workspace" }],
      computerScope,
    });
    const companionHeaders = { authorization: `Ramulus-Agent ${token}`, "content-type": "application/json" };

    // 1. Companion blockedApps & global blocklist & allowlist enforcement
    const blockedMail = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ targetId: blockedCustomTarget.id, workspaceId: workspace.id }),
    });
    expect(blockedMail.status).toBe(403);
    expect((await blockedMail.json()).error.code).toBe("sensitive_app_blocked");

    const blockedGlobal = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ targetId: SENSITIVE_TARGET.id, workspaceId: workspace.id }),
    });
    expect(blockedGlobal.status).toBe(403);
    expect((await blockedGlobal.json()).error.code).toBe("sensitive_app_blocked");

    const notAllowed = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ targetId: unlistedTarget.id, workspaceId: workspace.id }),
    });
    expect(notAllowed.status).toBe(403);
    expect((await notAllowed.json()).error.code).toBe("app_not_allowed");

    const fgBlocked = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({
        targetId: SAMPLE_TARGET.id,
        workspaceId: workspace.id,
        isolationMode: "allow_foreground",
      }),
    });
    expect(fgBlocked.status).toBe(403);

    // 3. Open allowed Notes target -> visible in listSessions -> inspect & act succeed -> 3rd act hits Companion rate limit
    const openRes = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ targetId: SAMPLE_TARGET.id, workspaceId: workspace.id }),
    });
    expect(openRes.status).toBe(201);
    const session = (await openRes.json()) as ComputerSession;
    expect(session.agentId).toBe(`companion:${companionId}`);

    const listRes = await fetch(`${h.origin}/api/computer/sessions`, { headers: companionHeaders });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as ComputerSession[];
    expect(listed.some((s) => s.id === session.id)).toBe(true);

    const inspectRes = await fetch(`${h.origin}/api/computer/sessions/${session.id}/inspect`, {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ screenshot: "none" }),
    });
    expect(inspectRes.status).toBe(200);

    const actOnce = () =>
      fetch(`${h.origin}/api/computer/sessions/${session.id}/act`, {
        method: "POST",
        headers: companionHeaders,
        body: JSON.stringify({ token: "s00000001:0", op: "click" }),
      });
    expect((await actOnce()).status).toBe(200);
    expect((await actOnce()).status).toBe(200);
    const third = await actOnce();
    expect(third.status).toBe(403);
    expect((await third.json()).error.code).toBe("rate_limit_exceeded");

    // 4. Handoff request succeeds, but human-only resume & emergencyStop & clipboard write are 403
    const handoffReq = await fetch(`${h.origin}/api/computer/sessions/${session.id}/handoff`, {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ reason: "Need login" }),
    });
    expect(handoffReq.status).toBe(201);
    expect(
      (
        await fetch(`${h.origin}/api/computer/sessions/${session.id}/handoff/resume`, {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${h.origin}/api/computer/sessions/${session.id}/clipboard`, {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({ text: "nope" }),
        })
      ).status,
    ).toBe(403);

    // 5. Companion without computerScope cannot see or control the session
    const { token: noCompToken } = h.host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "cturn-comp-none",
      role: "main",
      workspaceGrants: [{ scopeKind: "workspace", scopeId: workspace.id, access: "workspace" }],
      computerScope: null,
    });
    const noCompHeaders = { authorization: `Ramulus-Agent ${noCompToken}`, "content-type": "application/json" };
    const noCompOpen = await fetch(`${h.origin}/api/computer/sessions`, {
      method: "POST",
      headers: noCompHeaders,
      body: JSON.stringify({ targetId: SAMPLE_TARGET.id, workspaceId: workspace.id }),
    });
    expect(noCompOpen.status).toBe(403);

    // Cleanly close session
    expect(
      (await fetch(`${h.origin}/api/computer/sessions/${session.id}`, { method: "DELETE", headers: companionHeaders }))
        .status,
    ).toBe(204);
  });

  it("capacityTags() triggers debounced background IPC connect when disconnected so computerReady self-heals", async () => {
    const daemon = await startFakeDaemon();
    const ipc = new PersistentIpcClient({
      socketPath: daemon.controlPath,
      mediaSocketPath: daemon.mediaPath,
      autoConnect: false,
    });
    const home = mkdtempSync(join(tmpdir(), "ramulus-comp-cap-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        hostName: "Cap Test Host",
        webDist: null,
      },
      { adapters: [], probeOnStart: false, computerIpc: ipc },
    );
    cleanup.push(() => host.close());

    // Initially disconnected: returns [] immediately (non-blocking) and kicks off async connect.
    expect(ipc.isConnected()).toBe(false);
    expect(host.computer.capacityTags()).toEqual([]);

    // Wait briefly for the background connect + daemon.hello handshake to settle.
    for (let i = 0; i < 40 && !ipc.isConnected(); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(ipc.isConnected()).toBe(true);
    expect(host.computer.capacityTags()).toContain("computer:ready");
  });

  it("rejects retired display operations before reuse and never redirects requests to a live target", async () => {
    const daemon = await startFakeDaemon();
    const { host, origin } = await startHostServer(daemon);
    const headers = { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" };
    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    const live = await host.computer.openSession({ targetId: SAMPLE_TARGET.id, name: "legacy" }, operator);
    for (const input of [
      { targetId: "virtual:new" },
      { targetId: "virtual_display" },
      { targetId: SAMPLE_TARGET.id, createVirtualDisplay: { width: 1440, height: 900 } },
      { targetId: SAMPLE_TARGET.id, isolationMode: "virtual_display" },
    ]) {
      const body = { ...input, name: "legacy", reuse: true };
      const response = await fetch(`${origin}/api/computer/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(Command.safeParse({ type: "computer.session.open", commandId: "legacy-open", ...body }).success).toBe(
        false,
      );
    }
    for (const [method, path] of [
      ["GET", "displays"],
      ["POST", "displays"],
      ["PUT", "displays/12"],
      ["PATCH", "displays/12"],
      ["DELETE", "displays/12"],
      ["POST", "cursor/rescue"],
    ] as const) {
      const response = await fetch(`${origin}/api/computer/${path}`, { method, headers });
      expect(response.status, path).toBe(404);
    }
    expect(host.computer.listSessions(operator)).toEqual([live]);
    expect(daemon.rpcCalls.some((call) => call.method.startsWith("display."))).toBe(false);
  });

  it("reuses a named session only for the requested window, input mode and current Host policy", async () => {
    const daemon = await startFakeDaemon();
    const { host } = await startHostServer(daemon);
    const { agent, principal } = createAgentSession(host);
    const actor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };
    const request = { targetId: SAMPLE_TARGET.id, name: "notes", reuse: true };
    const first = await host.computer.openSession(request, actor);
    expect((await host.computer.openSession(request, actor)).id).toBe(first.id);
    const other = await host.computer.openSession({ ...request, targetId: FOREGROUND_ONLY_TARGET.id }, actor);
    expect(other.targetId).toBe(FOREGROUND_ONLY_TARGET.id);
    expect(other.id).not.toBe(first.id);
    const background = await host.computer.openSession({ ...request, isolationMode: "background_only" }, actor);
    expect(background.id).not.toBe(first.id);
    await expect(host.computer.openSession({ ...request, targetId: "window:missing" }, actor)).rejects.toMatchObject({
      code: "target_lost",
    });

    host.computer.updateSettings(ComputerSettings.parse({ safety: { sensitiveAppBlocklist: ["Notes"] } }), {
      kind: "local-operator",
      actorId: "local-operator",
    });
    await expect(host.computer.openSession(request, actor)).rejects.toMatchObject({ code: "sensitive_app_blocked" });
  });

  it("quarantines legacy targets without dropping live sessions, safety restrictions or stored records", async () => {
    let desktopShotCount = 0;
    const daemon = await startFakeDaemon({
      targets: [
        SAMPLE_TARGET,
        {
          ...SAMPLE_TARGET,
          id: "primary",
          kind: "display",
          displayId: 1,
          pid: null,
          windowId: null,
          appName: null,
        },
      ],
      onRpc: (method, params) => {
        if (method === "agent.tool" && params.name === "get_desktop_state") {
          desktopShotCount += 1;
          return {
            isError: false,
            content: [],
            structuredContent: {
              geometryEpoch: desktopShotCount >= 2 ? 2 : 1,
              screenshot_b64: desktopShotCount >= 2 ? "CHANGED_FRAME_BYTES" : "INITIAL_FRAME_BYTES",
            },
          };
        }
        return undefined;
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "computer-upgrade-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const h1 = await startHostServer(daemon, { dir });

    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    const live = await h1.host.computer.openSession({ targetId: "primary", lifecycle: "workspace" }, operator);
    // 2. Headless wait({ until: "change" }) resolves via signature polling without a live viewer stream
    const waitRes = await h1.host.computer.wait(
      live.id,
      { until: "change", timeoutMs: 3_000 },
      { kind: "local-operator", actorId: "local-operator" },
    );
    expect(waitRes.matched).toBe(true);
    expect(desktopShotCount).toBeGreaterThanOrEqual(2);

    const { agent, principal } = createAgentSession(h1.host);
    const agentActor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };
    const task = await h1.host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: agent.id }, agentActor);
    const db = h1.host.repo.db;
    const insert = db.prepare(
      "INSERT INTO computer_sessions (id, agent_id, workspace_id, state, created_at, updated_at, data) VALUES (?, NULL, NULL, 'observing', 1, 1, ?)",
    );
    insert.run(
      "retired",
      JSON.stringify({
        ...live,
        id: "retired",
        targetId: "display:99",
        target: { ...live.target, kind: "virtual_display", id: "display:99", displayId: 99 },
      }),
    );
    insert.run(
      "moved",
      JSON.stringify({
        ...live,
        id: "moved",
        target: SAMPLE_TARGET,
        targetId: SAMPLE_TARGET.id,
        ownedVirtualDisplayId: 99,
      }),
    );
    db.prepare("INSERT OR REPLACE INTO computer_settings (slot, data) VALUES (1, ?)").run(
      JSON.stringify({
        isolation: { mode: "virtual_display", virtualDisplayScale: 2 },
        safety: { scopeMode: "virtual_display_only", allowQuickJsScript: false },
        streaming: { qualityPreset: "sharp" },
      }),
    );
    await h1.stop();
    const h2 = await startHostServer(daemon, { dir });
    expect(h2.host.computer.listSessions().map((session) => session.id)).toEqual([live.id]);
    for (const id of [task.id, "retired", "moved"]) expect(h2.host.repo.computerSession(id)).toBeNull();
    expect(h2.host.repo.db.prepare("SELECT id FROM computer_sessions WHERE id='retired'").get()).toBeTruthy();
    expect(h2.host.computer.getSettings()).toMatchObject({
      isolation: { mode: "background_only" },
      safety: { scopeMode: "disabled", allowQuickJsScript: false },
      streaming: { qualityPreset: "sharp" },
    });
    await expect(h2.host.computer.openSession({ targetId: SAMPLE_TARGET.id }, agentActor)).rejects.toMatchObject({
      status: 403,
    });
    expect(daemon.rpcCalls.some((call) => call.method.startsWith("display."))).toBe(false);
    expect(h2.host.agentAccess.canObserveComputer(principal)).toBe(false);
    expect(h2.host.computer.capacityTags()).toEqual([]);
    await h2.host.computer.closeSession(live.id, operator);
    h2.host.computer.updateSettings(ComputerSettings.parse({ safety: { scopeMode: "allowlist_only" } }), operator);
    await expect(h2.host.computer.openSession({ targetId: SAMPLE_TARGET.id }, agentActor)).rejects.toThrow(
      /allowlist-only/i,
    );

    h2.host.computer.updateSettings(ComputerSettings.parse({}), operator);
    expect(h2.host.agentAccess.canObserveComputer(principal)).toBe(true);
    const winSess = await h2.host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: agent.id }, agentActor);
    await h2.host.computer.act(winSess.id, { token: "el_1", op: "click" }, agentActor);
    await h2.host.computer.act(winSess.id, { token: "el_1", op: "click" }, agentActor);
    const leaseAudits = h2.host.repo.computerAuditEvents(winSess.id).filter((e) => e.eventType === "lease.acquired");
    expect(leaseAudits).toHaveLength(1);
  });

  it("enforces isolationMode in batch() and script() and forwards actorKind on keyboard/text input", async () => {
    const daemon = await startFakeDaemon();
    const { host, stop } = await startHostServer(daemon);
    cleanup.push(stop);

    const { agent, principal } = createAgentSession(host);
    const agentActor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };

    const operator = { kind: "local-operator" as const, actorId: "operator" };
    host.computer.updateSettings(ComputerSettings.parse({ isolation: { mode: "allow_foreground" } }), operator);
    const session = await host.computer.openSession(
      { targetId: SAMPLE_TARGET.id, agentId: agent.id, isolationMode: "background_only" },
      agentActor,
    );
    expect(session.isolationMode).toBe("background_only");

    // 1. batch() rejects foreground escalation and desktop escape up front
    await expect(
      host.computer.batch(
        session.id,
        [{ tool: "click", args: { x: 10, y: 10, delivery_mode: "foreground" } }],
        agentActor,
      ),
    ).rejects.toThrow(/isolation policy/i);
    await expect(
      host.computer.batch(session.id, [{ click: { x: 10, y: 10, foreground_fallback: true } }], agentActor),
    ).rejects.toThrow(/isolation policy/i);
    await expect(
      host.computer.batch(session.id, [{ tool: "press_key", args: { scope: "desktop", key: "return" } }], agentActor),
    ).rejects.toThrow(/window-bound isolated session/i);

    // 2. Valid background batch injects _disallow_foreground + delivery_mode: "background" + foreground_fallback: false
    await host.computer.batch(session.id, [{ tool: "click", args: { element_token: "el_1" } }], agentActor);
    const batchCall = [...daemon.rpcCalls]
      .reverse()
      .find((c) => c.method === "agent.tool" && c.params.name === "run_steps");
    expect(batchCall?.params.args).toMatchObject({
      delivery_mode: "background",
      foreground_fallback: false,
      _disallow_foreground: true,
    });

    // 3. script() injects _disallow_foreground when isolationMode !== "allow_foreground"
    await host.computer.script(session.id, "return 'ok';", {}, agentActor);
    const scriptCall = [...daemon.rpcCalls]
      .reverse()
      .find((c) => c.method === "agent.tool" && c.params.name === "run_script");
    expect(scriptCall?.params.args).toMatchObject({
      _disallow_foreground: true,
    });

    // 4. inputText and inputKey forward actorKind ("agent" vs "human")
    await host.computer.dispatchInput(session.id, { action: { kind: "text", text: "hi" } }, agentActor);
    const textCall = [...daemon.rpcCalls].reverse().find((c) => c.method === "input.text");
    expect(textCall?.params).toMatchObject({ actorKind: "agent", text: "hi" });

    await host.computer.dispatchInput(
      session.id,
      { action: { kind: "key_press", key: "Enter", modifiers: [] } },
      agentActor,
    );
    const keyCall = [...daemon.rpcCalls].reverse().find((c) => c.method === "input.key");
    expect(keyCall?.params).toMatchObject({ actorKind: "agent", key: "Enter" });
  });

  it("maps upstream structured refusals (user_busy, app_unresponsive, popup_menu_would_raise_window, direct_capture_consent_unreadable)", async () => {
    let nextRefusal: Record<string, unknown> = { code: "user_busy", retryable: true };
    const daemon = await startFakeDaemon({
      onRpc: (method, params) => {
        if (method === "agent.tool" && (params.name === "click" || params.name === "get_window_state")) {
          return {
            isError: true,
            content: [{ type: "text", text: `refused:${String(nextRefusal.code)}` }],
            structuredContent: nextRefusal,
          };
        }
        return undefined;
      },
    });
    const { host, stop } = await startHostServer(daemon);
    cleanup.push(stop);

    const { agent, principal } = createAgentSession(host);
    const agentActor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };
    const session = await host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: agent.id }, agentActor);

    nextRefusal = { code: "user_busy", retryable: true, suggestion: "Retry after user pauses." };
    await expect(host.computer.act(session.id, { token: "el_1", op: "click" }, agentActor)).rejects.toMatchObject({
      status: 409,
      code: "user_busy",
      nextAction: { summary: "Retry after user pauses." },
    });

    nextRefusal = { code: "app_unresponsive" };
    await expect(host.computer.act(session.id, { token: "el_1", op: "click" }, agentActor)).rejects.toMatchObject({
      status: 503,
      code: "app_unresponsive",
    });

    nextRefusal = { code: "background_unavailable", reason: "popup_menu_would_raise_window" };
    await expect(host.computer.act(session.id, { token: "el_1", op: "click" }, agentActor)).rejects.toMatchObject({
      status: 409,
      code: "background_unavailable",
    });

    nextRefusal = { code: "direct_capture_consent_unreadable" };
    await expect(host.computer.inspect(session.id, { screenshot: "none" }, agentActor)).rejects.toMatchObject({
      status: 503,
      code: "direct_capture_consent_unreadable",
    });
  });

  it("syncs human leases to Rust fast-path, never syncs Agent leases, revokes on emergency stop, and persists media.audit.batch", async () => {
    const daemon = await startFakeDaemon({
      onRpc: (method, params) => {
        if (method === "daemon.hello") {
          return {
            version: "0.2.0",
            protocolVersion: 2,
            platform: "macos",
            arch: "arm64",
            encoders: ["videotoolbox", "h264", "hevc", "lossless"],
            capabilities: {
              pointerShape: true,
              backgroundInput: true,
              media: {
                rustWebrtc: true,
                hevcWebrtc: true,
                opusAudio: true,
                directWs: true,
                browserMedia: true,
                inputFastPath: true,
                relayMux: false,
              },
            },
          };
        }
        if (method === "media.lease.sync") {
          return { synced: true, leaseId: params.leaseId, releasedKeys: 0, releasedButtons: 0 };
        }
        if (method === "media.lease.revoke") {
          return { revoked: true, revokedCount: 1, releasedKeys: 0, releasedButtons: 0 };
        }
        return undefined;
      },
    });
    const { host, stop } = await startHostServer(daemon);
    cleanup.push(stop);

    const { agent, principal } = createAgentSession(host);
    const agentActor = { kind: "agent" as const, actorId: agent.id, agentPrincipal: principal };
    const humanActor = { kind: "local-operator" as const, actorId: "operator-1" };
    const session = await host.computer.openSession({ targetId: SAMPLE_TARGET.id, agentId: agent.id }, agentActor);

    // 1. Agent taking control must NEVER mirror into Rust fast-path
    host.computer.takeControl(session.id, agentActor);
    await new Promise((r) => setTimeout(r, 30));
    expect(daemon.rpcCalls.some((c) => c.method === "media.lease.sync")).toBe(false);

    // 2. Human preempting Agent mirrors human lease to Rust fast-path
    const humanLease = host.computer.takeControl(session.id, humanActor);
    await vi.waitFor(() =>
      expect(
        daemon.rpcCalls.some(
          (c) =>
            c.method === "media.lease.sync" && c.params.leaseId === humanLease.id && c.params.actorKind === "human",
        ),
      ).toBe(true),
    );

    // 3. media.audit.batch from Rust records human audits
    daemon.pushNotify("media.audit.batch", {
      entries: [
        {
          sessionId: session.id,
          leaseId: humanLease.id,
          actorId: humanActor.actorId,
          targetId: session.targetId,
          eventType: "input.click",
          count: 1,
          outcome: "ok",
          atMs: Date.now(),
        },
      ],
    });
    await vi.waitFor(() => {
      const audits = host.repo.computerAuditEvents(session.id);
      expect(audits.some((a) => a.eventType === "input.click" && a.detail.fastPath === true)).toBe(true);
    });

    // 4. Emergency stop immediately revokes fast-path lease in Rust
    await host.computer.emergencyStop(session.id, "panic_test", humanActor);
    await vi.waitFor(() =>
      expect(
        daemon.rpcCalls.some(
          (c) =>
            c.method === "media.lease.revoke" &&
            c.params.sessionId === session.id &&
            c.params.reason === "emergency_stop",
        ),
      ).toBe(true),
    );
  });

  it("enforces dual-gate Live mode, annotations, mode transfers, barge-in, observeAfter, AI frame, blackout sync, and rolling JSONL telemetry", async () => {
    let supportAiFrameRpc = true;
    let frameSeq = 7;
    let frameAgeMs = 0;
    let rejectCapture = false;
    let rejectOverlay = false;
    const daemon = await startFakeDaemon({
      onRpc: (method, params) => {
        if (method === "privacy.blackout.sync") return { ok: true };
        if (method === "overlay.annotations.upsert") {
          if (rejectOverlay) throw Object.assign(new Error("Window changed"), { rpcCode: "target_lost" });
          const anns = Array.isArray(params.annotations) ? params.annotations : [];
          return { ok: true, count: anns.length, geometryEpoch: 1 };
        }
        if (method === "overlay.annotations.clear") return { ok: true, cleared: 1 };
        if (method === "ai.vision.frame") {
          if (rejectCapture) throw Object.assign(new Error("Capture denied"), { rpcCode: "refused" });
          if (!supportAiFrameRpc) {
            throw Object.assign(new Error("Method not found"), { code: -32601 });
          }
          return {
            frameBase64: "MASKED_JPEG_B64",
            mimeType: "image/jpeg",
            width: 1024,
            height: 640,
            // The native driver omits the optional display ID for a window.
            anchor: { frameSeq, captureTsUs: (Date.now() - frameAgeMs) * 1000, geometryEpoch: 1 },
          };
        }
        if (method === "agent.tool" && params.name === "get_window_state") {
          return {
            isError: false,
            content: [],
            structuredContent: {
              geometryEpoch: 1,
              revision: 2,
              elements: [{ token: "el_1", role: "AXButton", title: "Submit", nx: 0.6, ny: 0.7, nw: 0.2, nh: 0.1 }],
              diff: { added: ["el_1"] },
              screenshot_b64: "FALLBACK_JPEG_B64",
              screenshot_mime_type: "image/jpeg",
              screenshot_width: 800,
              screenshot_height: 600,
            },
          };
        }
        if (method === "agent.tool" && params.name === "click") {
          return {
            isError: false,
            content: [],
            structuredContent: { effect: "confirmed", geometryEpoch: 1, route: "ax" },
          };
        }
        if (method === "input.pointer") {
          return { effect: "confirmed" };
        }
        return undefined;
      },
    });
    const { host, origin, stop } = await startHostServer(daemon);
    cleanup.push(stop);

    const operatorHeaders = {
      authorization: `Ramulus-Host ${host.token}`,
      "content-type": "application/json",
    };
    const { agent, principal } = createAgentSession(host);
    const agentToken = host.agentAccess.issueSessionToken(agent.id)!;
    const agentHeaders = {
      authorization: `Ramulus-Agent ${agentToken}`,
      "content-type": "application/json",
    };

    // 1. Default live.enabled === false -> no "computer:live" tag, live open & annotations fail with 403 computer_live_disabled
    expect(host.computer.capacityTags()).toContain("computer:ready");
    expect(host.computer.capacityTags()).not.toContain("computer:live");

    const deniedLiveOpen = await fetch(`${origin}${ComputerRoutes.sessions}`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ targetId: SAMPLE_TARGET.id, mode: "live" }),
    });
    expect(deniedLiveOpen.status).toBe(403);
    expect(((await deniedLiveOpen.json()) as { error: { code: string } }).error.code).toBe("computer_live_disabled");

    // Open a background session while live is disabled
    const bgOpenRes = await fetch(`${origin}${ComputerRoutes.sessions}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ targetId: SAMPLE_TARGET.id, workspaceId: principal.workspaceId }),
    });
    expect(bgOpenRes.status).toBe(201);
    const bgSess = (await bgOpenRes.json()) as ComputerSession;
    expect(bgSess.mode).toBe("background");

    const deniedUpgrade = await fetch(`${origin}${ComputerRoutes.modeTransfer(bgSess.id)}`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ mode: "live" }),
    });
    expect(deniedUpgrade.status).toBe(403);
    expect(((await deniedUpgrade.json()) as { error: { code: string } }).error.code).toBe("computer_live_disabled");

    // 2. Enable live mode via human settings update -> capacityTags gains "computer:live" + privacy.blackout.sync IPC fires
    const nextSettings = ComputerSettings.parse({
      live: {
        enabled: true,
        defaultSubMode: "guide",
        blackoutMode: "exclude_and_mask",
        customRedactedRects: [{ id: "r1", displayId: null, nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2, label: "Secret" }],
      },
    });
    const putSettingsRes = await fetch(`${origin}${ComputerRoutes.settings}`, {
      method: "PUT",
      headers: operatorHeaders,
      body: JSON.stringify(nextSettings),
    });
    expect(putSettingsRes.status).toBe(200);
    expect(host.computer.capacityTags()).toContain("computer:live");
    await vi.waitFor(() => expect(daemon.rpcCalls.some((c) => c.method === "privacy.blackout.sync")).toBe(true));

    // Agent cannot upgrade background -> live (human-only guard)
    const agentUpgradeDenied = await fetch(`${origin}${ComputerRoutes.modeTransfer(bgSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ mode: "live" }),
    });
    expect(agentUpgradeDenied.status).toBe(403);
    expect(((await agentUpgradeDenied.json()) as { error: { code: string } }).error.code).toBe("human_only");

    // Human can upgrade background -> live (defaults to guide sub-mode)
    const humanUpgradeRes = await fetch(`${origin}${ComputerRoutes.modeTransfer(bgSess.id)}`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ mode: "live" }),
    });
    expect(humanUpgradeRes.status).toBe(200);
    const liveSess = (await humanUpgradeRes.json()) as ComputerSession;
    expect(liveSess.mode).toBe("live");
    expect(liveSess.liveSubMode).toBe("guide");

    // 3. In guide sub-mode, agent can upsert/clear annotations, but direct act is blocked with live_guide_mode_only
    const upsertAnnRes = await fetch(`${origin}${ComputerRoutes.annotations(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        annotations: [
          { id: "ann-1", kind: "circle", nx: 0.5, ny: 0.5, label: "Look here" },
          { id: "ann-2", kind: "arrow", nx: 0.2, ny: 0.2, toNx: 0.5, toNy: 0.5 },
        ],
        replace: true,
        expectedGeometryEpoch: 1,
      }),
    });
    expect(upsertAnnRes.status).toBe(200);
    expect(await upsertAnnRes.json()).toEqual({ ok: true, count: 2, geometryEpoch: 1 });
    expect(daemon.rpcCalls.find((c) => c.method === "overlay.annotations.upsert")?.params).toMatchObject({
      targetId: liveSess.targetId,
      expectedPid: liveSess.target.pid,
    });
    rejectOverlay = true;
    const rejected = await fetch(`${origin}${ComputerRoutes.annotations(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ annotations: [{ id: "not-shown", kind: "circle", nx: 0.5, ny: 0.5 }] }),
    });
    expect(rejected.status).toBe(410);
    rejectOverlay = false;

    // Stale expectedGeometryEpoch on annotations -> 409 stale_frame_nack
    const staleAnnRes = await fetch(`${origin}${ComputerRoutes.annotations(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        annotations: [{ id: "ann-3", kind: "highlight", nx: 0.1, ny: 0.1 }],
        expectedGeometryEpoch: 99,
      }),
    });
    expect(staleAnnRes.status).toBe(409);
    expect(((await staleAnnRes.json()) as { error: { code: string } }).error.code).toBe("stale_frame_nack");

    // Clear one annotation, then clear remainder
    const clearOneRes = await fetch(`${origin}${ComputerRoutes.annotations(liveSess.id)}`, {
      method: "DELETE",
      headers: agentHeaders,
      body: JSON.stringify({ ids: ["ann-1"] }),
    });
    expect(clearOneRes.status).toBe(200);
    expect(await clearOneRes.json()).toEqual({ ok: true, cleared: 1 });
    const clearRestRes = await fetch(`${origin}${ComputerRoutes.annotations(liveSess.id)}`, {
      method: "DELETE",
      headers: agentHeaders,
    });
    expect(clearRestRes.status).toBe(200);
    expect(await clearRestRes.json()).toEqual({ ok: true, cleared: 1 });

    // Agent act in guide sub-mode rejected until switched to act sub-mode
    const guideActDenied = await fetch(`${origin}${ComputerRoutes.act(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ token: "el_1", op: "click" }),
    });
    expect(guideActDenied.status).toBe(403);
    expect(((await guideActDenied.json()) as { error: { code: string } }).error.code).toBe("live_guide_mode_only");

    // 4. Switch live session guide -> act, execute act + input with observeAfter, verify inline observe & telemetry!
    const selfUpgrade = await fetch(`${origin}${ComputerRoutes.modeTransfer(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ mode: "live", liveSubMode: "act" }),
    });
    expect(selfUpgrade.status).toBe(403);
    expect(host.computer.getSession(liveSess.id).liveSubMode).toBe("guide");
    const toActRes = await fetch(`${origin}${ComputerRoutes.modeTransfer(liveSess.id)}`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ mode: "live", liveSubMode: "act" }),
    });
    expect(toActRes.status).toBe(200);
    expect(((await toActRes.json()) as ComputerSession).liveSubMode).toBe("act");

    const clicks = () => daemon.rpcCalls.filter((call) => call.method === "agent.tool" && call.params.name === "click");
    const staleClick = async (observedFrameSeq: number) => {
      const result = await fetch(`${origin}${ComputerRoutes.act(liveSess.id)}`, {
        method: "POST",
        headers: agentHeaders,
        body: JSON.stringify({ token: "el_1", op: "click", expectedGeometryEpoch: 1, observedFrameSeq }),
      });
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ error: { code: "stale_frame_nack" } });
    };
    const readAnchor = async () => {
      const result = await fetch(`${origin}${ComputerRoutes.aiVisionFrame(liveSess.id)}`, { headers: agentHeaders });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ anchor: { frameSeq } });
    };
    await staleClick(6);
    frameSeq = 5;
    frameAgeMs = 16_000;
    await readAnchor();
    await staleClick(5);
    frameSeq = 6;
    frameAgeMs = 0;
    await readAnchor();
    await staleClick(5);
    expect(clicks()).toHaveLength(0);
    frameSeq = 7;

    const actObserveRes = await fetch(`${origin}${ComputerRoutes.act(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        token: "el_1",
        op: "click",
        observedFrameSeq: 6,
        expectedGeometryEpoch: 1,
        observeAfter: { mode: "both", settleMs: 5, maxEdge: 1024 },
      }),
    });
    expect(actObserveRes.status).toBe(200);
    expect(clicks()).toHaveLength(1);
    const clickArgs = clicks()[0]?.params.args;
    expect(clickArgs).toMatchObject({ element_token: "el_1", post_action_wait: "none" });
    expect(clickArgs).not.toHaveProperty("observed_frame_seq");
    expect(clickArgs).not.toHaveProperty("expected_geometry_epoch");
    const actObserveBody = (await actObserveRes.json()) as {
      status: string;
      observe?: { frameBase64?: string; axDiff?: unknown; timingsUs?: Record<string, number>; frameSeq?: number };
    };
    expect(actObserveBody.status).toBe("confirmed");
    expect(actObserveBody.observe?.frameBase64).toBe("FALLBACK_JPEG_B64");
    expect(actObserveBody.observe?.axDiff).toMatchObject([{ token: "el_1", role: "AXButton" }]);
    expect(actObserveBody.observe?.timingsUs?.settleUs).toBeGreaterThanOrEqual(0);
    expect(actObserveBody.observe?.frameSeq).toBe(7);
    await staleClick(6);
    expect(clicks()).toHaveLength(1);
    const staleOverlay = await fetch(`${origin}${ComputerRoutes.annotations(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ annotations: [{ id: "stale", kind: "circle", nx: 0.2, ny: 0.3 }], observedFrameSeq: 6 }),
    });
    expect(staleOverlay.status).toBe(409);
    expect(await staleOverlay.json()).toMatchObject({ error: { code: "stale_frame_nack" } });

    // Input with stale expectedGeometryEpoch -> 409 stale_frame_nack
    const staleInputRes = await fetch(`${origin}${ComputerRoutes.input(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        action: { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: 1 },
        expectedGeometryEpoch: 42,
      }),
    });
    expect(staleInputRes.status).toBe(409);
    expect(((await staleInputRes.json()) as { error: { code: string } }).error.code).toBe("stale_frame_nack");

    // Valid input with observeAfter: "frame" -> uses ai.vision.frame
    const inputObserveRes = await fetch(`${origin}${ComputerRoutes.input(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        action: { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: 1 },
        observedFrameSeq: 7,
        expectedGeometryEpoch: 1,
        observeAfter: { mode: "frame", maxEdge: 768 },
      }),
    });
    expect(inputObserveRes.status).toBe(200);
    const inputObserveBody = (await inputObserveRes.json()) as {
      status: string;
      observe?: { frameBase64?: string; frameSeq?: number; geometryEpoch?: number };
    };
    expect(inputObserveBody.status).toBe("confirmed");
    expect(inputObserveBody.observe?.frameBase64).toBe("MASKED_JPEG_B64");
    expect(inputObserveBody.observe?.frameSeq).toBe(7);

    // 5. GET /ai-frame works with daemon IPC AND falls back gracefully when daemon lacks ai.vision.frame
    const aiFrameRes = await fetch(`${origin}${ComputerRoutes.aiVisionFrame(liveSess.id)}?maxEdge=768`, {
      headers: agentHeaders,
    });
    expect(aiFrameRes.status).toBe(200);
    expect(daemon.rpcCalls.find((c) => c.method === "ai.vision.frame")?.params).toMatchObject({
      targetId: liveSess.targetId,
      expectedPid: liveSess.target.pid,
    });
    expect(await aiFrameRes.json()).toMatchObject({
      frameBase64: "MASKED_JPEG_B64",
      width: 1024,
      anchor: { frameSeq: 7, geometryEpoch: 1, displayId: null },
    });

    const rpcCount = daemon.rpcCalls.length;
    rejectCapture = true;
    const refusal = await fetch(`${origin}${ComputerRoutes.aiVisionFrame(liveSess.id)}`, { headers: agentHeaders });
    expect(refusal.status).toBe(403);
    expect(daemon.rpcCalls.slice(rpcCount).some((call) => call.method === "agent.tool")).toBe(false);
    rejectCapture = false;
    supportAiFrameRpc = false;
    const aiFrameFallbackRes = await fetch(`${origin}${ComputerRoutes.aiVisionFrame(liveSess.id)}`, {
      headers: agentHeaders,
    });
    expect(aiFrameFallbackRes.status).toBe(200);
    expect(await aiFrameFallbackRes.json()).toMatchObject({
      frameBase64: "FALLBACK_JPEG_B64",
      width: 800,
      anchor: { frameSeq: 8, geometryEpoch: 1 },
    });

    // 6. Barge-in pauses live session, marks preempted, and blocks agent actions until human resumes
    const bargeRes = await fetch(`${origin}${ComputerRoutes.bargeIn(liveSess.id)}`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ reason: "user_interrupted" }),
    });
    expect(bargeRes.status).toBe(200);
    expect(await bargeRes.json()).toEqual({ ok: true, sessionId: liveSess.id, paused: true });
    expect(host.computer.getSession(liveSess.id).preempted).toBe(true);
    expect(host.computer.getSession(liveSess.id).preemptReason).toBe("user_interrupted");

    const preemptedAct = await fetch(`${origin}${ComputerRoutes.act(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ token: "el_1", op: "click" }),
    });
    expect(preemptedAct.status).toBe(409);
    expect(((await preemptedAct.json()) as { error: { code: string } }).error.code).toBe("physical_preempt");

    // 7. A handoff must not silently clear the operator's takeover.
    const deniedHandoff = await fetch(`${origin}${ComputerRoutes.modeTransfer(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ mode: "background" }),
    });
    expect(deniedHandoff.status).toBe(409);
    expect(host.computer.getSession(liveSess.id).preempted).toBe(true);
    const handoffBgRes = await fetch(`${origin}${ComputerRoutes.modeTransfer(liveSess.id)}`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ mode: "background", reason: "handoff-bg" }),
    });
    expect(handoffBgRes.status).toBe(200);
    const bgAfterHandoff = (await handoffBgRes.json()) as ComputerSession;
    expect(bgAfterHandoff.mode).toBe("background");
    expect(bgAfterHandoff.isolationMode).toBe("background_only");
    expect(bgAfterHandoff.preempted).toBe(false);

    // 8. Telemetry endpoints + JSONL persistence under <dataDir>/telemetry/computer-loop.jsonl (zero host.db writes)
    const postTelRes = await fetch(`${origin}${ComputerRoutes.sessionTelemetry(liveSess.id)}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        ts: Date.now(),
        sessionId: liveSess.id,
        agentId: agent.id,
        mode: "live",
        actionKind: "custom.step",
        outcome: "ok",
        totalStepMs: 120,
      }),
    });
    expect(postTelRes.status).toBe(200);
    await host.computer.flushTelemetry();

    const sessTelRes = await fetch(`${origin}${ComputerRoutes.sessionTelemetry(liveSess.id)}?limit=10`, {
      headers: agentHeaders,
    });
    expect(sessTelRes.status).toBe(200);
    const sessTel = (await sessTelRes.json()) as {
      entries: Array<{ actionKind: string }>;
      summary: { count: number; p50StepMs: number; p95StepMs: number; avgStepMs: number };
    };
    expect(sessTel.summary.count).toBeGreaterThanOrEqual(3);
    const steps = host.computer.getLoopTelemetry(
      { sessionId: liveSess.id },
      { kind: "local-operator", actorId: "local-operator" },
    ).entries;
    expect(steps.some((e) => e.outcome === "denied")).toBe(true);
    expect(steps.some((e) => e.outcome === "preempted")).toBe(true);
    expect(sessTel.entries.some((e) => e.actionKind === "act.click")).toBe(true);
    expect(sessTel.entries.some((e) => e.actionKind === "input.click")).toBe(true);
    expect(sessTel.entries.some((e) => e.actionKind === "custom.step")).toBe(true);

    const globalTelRes = await fetch(`${origin}${ComputerRoutes.telemetry}`, { headers: operatorHeaders });
    expect(globalTelRes.status).toBe(200);
    expect(((await globalTelRes.json()) as { summary: { count: number } }).summary.count).toBe(sessTel.summary.count);

    const jsonlPath = host.computer.getTelemetryFilePath();
    expect(jsonlPath).toBeTruthy();
    expect(jsonlPath?.endsWith(join("telemetry", "computer-loop.jsonl"))).toBe(true);
    expect(existsSync(jsonlPath!)).toBe(true);
    const lines = readFileSync(jsonlPath!, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(3);
  });

  it("rotates ComputerLoopTelemetryStore JSONL files up to 3 generations and caps in-memory ring at 500 entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-tel-rot-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const store = new ComputerLoopTelemetryStore({
      dataDir: dir,
      maxFileBytes: 1024,
      maxRotatedFiles: 3,
      ringCapacity: 500,
    });
    for (let i = 1; i <= 520; i += 1) {
      store.record({
        ts: 10_000 + i,
        sessionId: i % 2 === 0 ? "cs-even" : "cs-odd",
        agentId: "a-1",
        mode: "live",
        actionKind: "act.click",
        outcome: "ok",
        totalStepMs: i,
      });
    }
    await store.flush();

    // In-memory ring capped at last 500 entries (21..520)
    const all = store.query({ limit: 500 });
    expect(all.summary.count).toBe(500);
    expect(all.entries[0]?.totalStepMs).toBe(21);
    expect(all.entries.at(-1)?.totalStepMs).toBe(520);
    expect(all.summary.p50StepMs).toBe(270);
    expect(all.summary.p95StepMs).toBe(495);

    // Per-session filtering works cleanly
    const evenOnly = store.query({ sessionId: "cs-even", limit: 10 });
    expect(evenOnly.summary.count).toBe(10);
    expect(evenOnly.entries.every((e) => e.sessionId === "cs-even")).toBe(true);

    // Rolling files exist up to .3 and never exceed .3 (.4 must not exist)
    expect(existsSync(store.filePath!)).toBe(true);
    expect(existsSync(`${store.filePath!}.1`)).toBe(true);
    expect(existsSync(`${store.filePath!}.2`)).toBe(true);
    expect(existsSync(`${store.filePath!}.3`)).toBe(true);
    expect(existsSync(`${store.filePath!}.4`)).toBe(false);
  });

  it("keeps the first spoken instruction distinct from manually taking over a Live Computer session", async () => {
    const daemon = await startFakeDaemon();
    const { host, origin, stop } = await startHostServer(daemon);
    cleanup.push(stop);

    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    host.computer.updateSettings(ComputerSettings.parse({ live: { enabled: true } }), operator);
    const liveSess = await host.computer.openSession({ targetId: SAMPLE_TARGET.id, mode: "live" }, operator);
    expect(liveSess.preempted).toBe(false);
    await host.computer.startLiveLoop(liveSess.id, { provider: "standard_agent" }, operator);

    const wsUrl = `${origin.replace(/^http/, "ws")}/api/voice/stream?computerSessionId=${encodeURIComponent(liveSess.id)}`;
    const ws = new WebSocket(wsUrl);
    const events: Array<{ type?: string; computerSessionId?: string | null }> = [];
    ws.on("message", (data) => {
      try {
        events.push(JSON.parse(String(data)) as { type?: string; computerSessionId?: string | null });
      } catch {
        // ignore
      }
    });
    await once(ws, "open");
    await vi.waitFor(() => expect(events.some((e) => e.type === "ready")).toBe(true));

    // Push loud 16 kHz mono PCM16 frames (400 Hz tone) to trigger VAD speech onset & barge-in
    const frameSamples = new Int16Array(640);
    for (let i = 0; i < frameSamples.length; i += 1) {
      frameSamples[i] = Math.round(Math.sin((2 * Math.PI * 400 * i) / 16_000) * 18_000);
    }
    const frameBuf = Buffer.from(frameSamples.buffer, frameSamples.byteOffset, frameSamples.byteLength);
    for (let i = 0; i < 6; i += 1) {
      ws.send(frameBuf);
    }

    await vi.waitFor(() => expect(events.some((e) => e.type === "barge_in")).toBe(true));
    expect(host.computer.getLiveLoopStatus(liveSess.id, operator).audioChunksReceived).toBe(0);
    expect(host.computer.getSession(liveSess.id).preempted).toBe(false);
    expect(host.computer.getLiveLoopStatus(liveSess.id, operator).state).toBe("listening");
    await host.computer.triggerBargeIn(liveSess.id, "manual", operator);
    expect(host.computer.getSession(liveSess.id).preempted).toBe(true);
    expect(host.computer.getLiveLoopStatus(liveSess.id, operator).state).toBe("paused");
    ws.close();
  });
});
