import { generateKeyPair } from "@libp2p/crypto/keys";
import type { Ed25519PrivateKey } from "@libp2p/interface";
import {
  authenticateRelay,
  authenticateRelayStream,
  type BinaryChannel,
  importRelayKey,
  MuxedHostSessionStream,
  openRelaySocket,
  RelayUnavailableError,
  SocketStream,
  signRelayHostFastAuth,
} from "./channel.ts";
import { authenticateDirectBinding } from "./direct-binding.ts";
import { type PreparedEarlyMuxRequest, prepareEarlyMuxGetRequest, RelayMux } from "./mux.ts";
import { verifyNoiseIkAdvertisement } from "./noise-ik.ts";
import {
  decodeSessionFrame,
  encodeRelayControlMessage,
  isRelayToken,
  type PeerIceRegistration,
  parseRelayControlMessage,
  RELAY_AUTH_FAILED_CODE,
  RELAY_CTRL_PREFIX,
  RELAY_FRAME_BYTES,
  RELAY_HOST_AUTH_HEADER,
  RELAY_HOST_SESSIONS,
  RELAY_PING,
  RELAY_PING_INTERVAL_MS,
  RELAY_PONG,
  RELAY_PONG_TIMEOUT_MS,
  RELAY_QUOTA_EXCEEDED_CODE,
  RELAY_READY,
  RELAY_SUPERSEDED_CODE,
  type RelayCtrlHookDeliverMessage,
  type RelayCtrlHookResultMessage,
  type RelayPublicHookRegistration,
  type RelayPublicWebhookDelivery,
  type RelayPublicWebhookResponse,
  type RelayQuotaState,
  relayEndpoint,
} from "./routing.ts";

const textEncoder = new TextEncoder();

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 45_000;
const DEFAULT_IDLE_DEVICE_SESSION_MS = 10 * 60 * 1000;

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const unref = (timer as { unref?: unknown }).unref;
    if (typeof unref === "function") unref.call(timer);
  }
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export interface RelayFetchTelemetry {
  connected: boolean;
  edgeRttMs: number | null;
  lastPongAt: number | null;
  activeStreams: number;
  pacingLegacyDownloads?: boolean;
}

interface RelayFetchControl {
  telemetry(): RelayFetchTelemetry;
  waitForIdle(): Promise<void> | undefined;
  prepare(signal: AbortSignal): Promise<void>;
  probe(timeoutMs: number): Promise<number>;
  pingHost(timeoutMs: number): Promise<number>;
  setNoiseIkKey(noiseIkKey: string, noiseIkSig: string): Promise<boolean>;
  suspend(graceMs: number): boolean;
  direct(channel: BinaryChannel, lifetime: AbortSignal, onClose: () => void): Promise<typeof fetch>;
  directBound(
    channel: BinaryChannel,
    lifetime: AbortSignal,
    onClose: () => void,
    binding: { localBinding: string; expectedRemoteBinding: string; maxMessageSize?: number },
  ): Promise<typeof fetch>;
  close(): void;
}

const relayFetchRegistry = new WeakMap<typeof fetch, RelayFetchControl>();
interface MuxEntry {
  mux: RelayMux;
  idle?: { done: Promise<void>; resolve: () => void } | undefined;
}
const directMuxRegistry = new WeakMap<typeof fetch, MuxEntry>();

/** Called after routing new traffic elsewhere. Resolve at wire EOF or close,
 * including response bodies that outlive their original fetch promise. */
export function waitForDirectMuxIdle(send: typeof fetch): Promise<void> | undefined {
  return waitForIdle(directMuxRegistry.get(send));
}

/** Wait for all existing response bodies before retiring a regional WebSocket. */
export function waitForRelayFetchIdle(send: typeof fetch): Promise<void> | undefined {
  return relayFetchRegistry.get(send)?.waitForIdle();
}
function resolveIdle(entry: MuxEntry | undefined) {
  if (!entry?.idle) return;
  entry.idle.resolve();
  entry.idle = undefined;
}
function waitForIdle(entry: MuxEntry | null | undefined) {
  if (!entry?.mux.isOpen || !entry.mux.activeStreamCount) return;
  if (!entry.idle) {
    let resolve!: () => void;
    const done = new Promise<void>((finish) => {
      resolve = finish;
    });
    entry.idle = { done, resolve };
  }
  return entry.idle.done;
}

function directAdapter(
  stream: ConstructorParameters<typeof RelayMux>[0],
  ioTimeoutMs: number,
  onClose: () => void,
): typeof fetch {
  let entry: MuxEntry | undefined;
  const idle = () => resolveIdle(entry);
  const mux = new RelayMux(stream, {
    ioTimeoutMs,
    onClientIdle: idle,
    onClose: () => {
      idle();
      onClose();
    },
  });
  const send: typeof fetch = (input, init) => mux.request(new Request(input, init));
  entry = { mux };
  directMuxRegistry.set(send, entry);
  return send;
}
const relayResponseTimes = new WeakMap<Response, number>();

/** From submitting to the authenticated mux to receiving Host headers.
 * Includes wire queues at both ends. Excludes setup and time spent waiting
 * for admission before an older Host can be sent a second large request. */
export function getRelayResponseTime(response: Response): number | undefined {
  return relayResponseTimes.get(response);
}

/** Returns live zero-wake edge telemetry for a `createRelayFetch` adapter, or null for non-Relay fetches. */
export function getRelayFetchTelemetry(fetchImpl: typeof fetch): RelayFetchTelemetry | null {
  return relayFetchRegistry.get(fetchImpl)?.telemetry() ?? null;
}

/** Finish the shared handshake before deciding which request to send. */
export async function prepareRelayFetch(fetchImpl: typeof fetch, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await relayFetchRegistry.get(fetchImpl)?.prepare(signal);
}

/** Check an awake Relay socket within the caller's deadline without opening a new one. */
export async function probeRelayFetch(fetchImpl: typeof fetch, timeoutMs = 1_500): Promise<number> {
  const control = relayFetchRegistry.get(fetchImpl);
  if (!control) throw new Error("No Relay transport");
  return control.probe(timeoutMs);
}

/** Sends an on-demand end-to-end ping through the Relay directly to the Host `RelayMux` (`streamId = 0`). */
export async function pingRelayHost(fetchImpl: typeof fetch, timeoutMs = 3_000): Promise<number> {
  const control = relayFetchRegistry.get(fetchImpl);
  if (!control) throw new Error("No Relay transport");
  return control.pingHost(timeoutMs);
}

/**
 * Sends a Tailscale `disco`-style lightweight binary PING/PONG frame (`MUX_FRAME.ping`) over an
 * established Direct P2P `RelayMux` DataChannel (zero HTTP/Ed25519 overhead). Returns `null` if
 * `fetchImpl` is not a registered Direct mux fetch (e.g., mocked test transports).
 */
export async function pingDirectMuxFetch(fetchImpl: typeof fetch, timeoutMs = 2_500): Promise<number | null> {
  const mux = directMuxRegistry.get(fetchImpl)?.mux;
  if (!mux || !mux.isOpen) return null;
  return mux.ping(timeoutMs);
}

/** Registers a Host's Ed25519-signed static X25519 key for 0-RTT Noise IK on subsequent Relay dials. */
export async function setRelayNoiseIkKey(
  fetchImpl: typeof fetch,
  noiseIkKey: string,
  noiseIkSig: string,
): Promise<boolean> {
  const control = relayFetchRegistry.get(fetchImpl);
  if (!control) return false;
  return control.setNoiseIkKey(noiseIkKey, noiseIkSig);
}

/** Gracefully closes any warm persistent session held by a `createRelayFetch` adapter. */
export function closeRelayFetch(fetchImpl: typeof fetch): void {
  relayFetchRegistry.get(fetchImpl)?.close();
}

/** Keep only an idle, authenticated socket across a short app suspension.
 * No keepalives run until the next request. A hard close still wins. */
export function suspendRelayFetch(fetchImpl: typeof fetch, graceMs: number): boolean {
  return relayFetchRegistry.get(fetchImpl)?.suspend(graceMs) ?? false;
}

/** Open a fresh Noise session with the original Relay pins. The caller owns
 * path selection, deadlines and the lifetime of the peer connection. */
export async function createDirectFetch(
  relay: typeof fetch,
  channel: BinaryChannel,
  lifetime: AbortSignal,
  onClose: () => void,
): Promise<typeof fetch> {
  const control = relayFetchRegistry.get(relay);
  if (!control) throw new Error("No authenticated Relay transport");
  return control.direct(channel, lifetime, onClose);
}

/** Open a zero-double-crypto DTLS-bound direct channel authenticated via Relay-exchanged binding tokens. */
export async function createDirectMuxFetch(
  relay: typeof fetch,
  channel: BinaryChannel,
  lifetime: AbortSignal,
  onClose: () => void,
  binding: { localBinding: string; expectedRemoteBinding: string; maxMessageSize?: number },
): Promise<typeof fetch> {
  const control = relayFetchRegistry.get(relay);
  if (!control) throw new Error("No authenticated Relay transport");
  return control.directBound(channel, lifetime, onClose, binding);
}

export interface RelayFetchOptions {
  relayUrl: string;
  hostId: string;
  hostPublicKey: string;
  accessToken: string;
  /** When supplied, uses a stable device-owned Noise key across requests. */
  privateKey?: string;
  connectTimeoutMs?: number;
  inactivityTimeoutMs?: number;
  /** Client-initiated zero-wake keepalive after inbound silence (default 28s). */
  pingIntervalMs?: number;
  /** Maximum wait for a routine edge `"pong"` reply (default 8s). */
  pongTimeoutMs?: number;
  /** Close dormant device session after this much idle time with 0 active streams (default 10 min). */
  idleSessionTimeoutMs?: number;
}

/**
 * Persistent single-WebSocket multiplexed HTTP adapter for a paired Host (`ramulus-relay-v2`).
 * Shares one Noise XX session across all concurrent HTTP requests and SSE streams, with
 * zero-wake edge `"ping"`/`"pong"` keepalives and passive RTT measurement.
 * A transport failure rejects without retrying its request.
 */
export function createRelayFetch(options: RelayFetchOptions): typeof fetch {
  const { hostId, hostPublicKey, accessToken } = options;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
  const pingIntervalMs = options.pingIntervalMs ?? RELAY_PING_INTERVAL_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? RELAY_PONG_TIMEOUT_MS;
  const idleSessionTimeoutMs = options.idleSessionTimeoutMs ?? DEFAULT_IDLE_DEVICE_SESSION_MS;
  const endpoint = relayEndpoint(options.relayUrl, hostId, "device");
  if (!isRelayToken(accessToken)) throw new TypeError("Invalid Relay access token");
  const configuredKey = options.privateKey === undefined ? null : importRelayKey(options.privateKey);
  let generatedKey: Promise<Ed25519PrivateKey> | undefined;

  interface DeviceSession extends MuxEntry {
    socket: WebSocket;
    stop: AbortController;
    pingTimer: ReturnType<typeof setTimeout> | null;
    lastDataAt: number;
    pongDueAt: number;
    pongTimer: ReturnType<typeof setTimeout> | null;
    pongWaiters: Array<{ resolve: (rttMs: number) => void; reject: (err: Error) => void }>;
    idleTimer: ReturnType<typeof setTimeout> | null;
    suspendedUntil: number;
    pingSentAt: number | null;
    edgeRttMs: number | null;
    lastPongAt: number | null;
    disposed: boolean;
  }

  let activeSession: DeviceSession | null = null;
  let connecting: { promise: Promise<DeviceSession>; stop: AbortController; waiters: number } | null = null;
  let verifiedNoiseIkPub: Uint8Array<ArrayBuffer> | null = null;
  let noiseIkRejected = false;
  // Cached Host IK advertisements are verified asynchronously. Keep that work in
  // the session lifecycle so a caller that starts the first fetch immediately
  // cannot accidentally lose the early GET and fall back to a full RTT.
  let noiseIkReady: Promise<boolean> | null = null;

  function clearIdleTimer(session: DeviceSession): void {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  function scheduleIdleClose(session: DeviceSession): void {
    if (session.idleTimer !== null) return;
    if (session.disposed || idleSessionTimeoutMs <= 0 || !Number.isFinite(idleSessionTimeoutMs)) return;
    if (session.mux.activeStreamCount > 0) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (!session.disposed && session.mux.activeStreamCount === 0) {
        disposeSession(session, new Error("Relay idle session closed"));
      }
    }, idleSessionTimeoutMs);
    unrefTimer(session.idleTimer);
  }

  function stopKeepalive(session: DeviceSession): void {
    if (session.pingTimer !== null) {
      clearTimeout(session.pingTimer);
      session.pingTimer = null;
    }
    if (session.pongTimer !== null) {
      clearTimeout(session.pongTimer);
      session.pongTimer = null;
    }
    session.pingSentAt = null;
  }

  function rejectPongWaiters(session: DeviceSession, err: Error): void {
    const waiters = session.pongWaiters.splice(0);
    for (const w of waiters) w.reject(err);
  }

  function startKeepalive(session: DeviceSession, delay = pingIntervalMs): void {
    if (
      session.disposed ||
      session.suspendedUntil ||
      session.pingTimer !== null ||
      !(delay > 0 && Number.isFinite(delay))
    )
      return;
    session.pingTimer = setTimeout(() => {
      session.pingTimer = null;
      if (session.disposed || session.suspendedUntil) return;
      // Re-evaluate only when due, without allocating a timer per frame.
      // Outgoing writes alone cannot prove the connection is still alive.
      const silence = Date.now() - Math.max(session.lastDataAt, session.lastPongAt ?? 0);
      const remaining = pingIntervalMs - Math.max(0, silence);
      if (remaining <= 0) sendKeepalivePing(session);
      startKeepalive(session, remaining > 0 ? remaining : pingIntervalMs);
    }, delay);
    unrefTimer(session.pingTimer);
  }

  function disposeSession(session: DeviceSession, reason?: unknown): void {
    if (session.disposed) return;
    session.disposed = true;
    resolveIdle(session);
    if (activeSession === session) activeSession = null;
    clearIdleTimer(session);
    stopKeepalive(session);
    const err = reason instanceof Error ? reason : new Error("Relay channel closed");
    rejectPongWaiters(session, err);
    void session.mux.close(err);
    if (!session.stop.signal.aborted) session.stop.abort(err);
    try {
      session.socket.close();
    } catch {
      // Ignore already-closed WebSocket.
    }
  }

  function effectivePongTimeoutMs(session: DeviceSession, overrideMs?: number): number {
    if (overrideMs !== undefined) return overrideMs;
    if (session.edgeRttMs !== null) {
      return Math.min(pongTimeoutMs, Math.max(3_000, Math.round(session.edgeRttMs * 4)));
    }
    return pongTimeoutMs;
  }

  function sendKeepalivePing(session: DeviceSession, timeoutOverrideMs?: number): void {
    if (session.disposed || session.suspendedUntil || session.socket.readyState !== WebSocket.OPEN) return;
    const deadlineMs = effectivePongTimeoutMs(session, timeoutOverrideMs);
    const now = nowMs();
    if (session.pongTimer !== null) {
      // Coalesce probes at the earliest absolute deadline. A new caller's
      // budget starts now, even if a periodic ping went out before sleep.
      if (now + deadlineMs >= session.pongDueAt) return;
      clearTimeout(session.pongTimer);
    } else {
      session.pingSentAt = now;
      try {
        session.socket.send(RELAY_PING);
      } catch {
        disposeSession(session, new Error("Relay ping send failed"));
        return;
      }
    }
    session.pongDueAt = now + deadlineMs;
    session.pongTimer = setTimeout(() => {
      session.pongTimer = null;
      disposeSession(session, new DOMException("Relay keepalive pong timed out", "TimeoutError"));
    }, deadlineMs);
    unrefTimer(session.pongTimer);
  }

  interface EarlyResponse {
    startedAt: number;
    response: Promise<Response>;
  }

  async function openSession(
    stop: AbortController,
    earlyReq?: PreparedEarlyMuxRequest,
  ): Promise<{ session: DeviceSession; earlyResponse?: EarlyResponse }> {
    if (noiseIkReady) await noiseIkReady;
    generatedKey ??= configuredKey ? Promise.resolve(configuredKey) : generateKeyPair("Ed25519");
    const key = await generatedKey;
    stop.signal.throwIfAborted();
    const opening = AbortSignal.any([stop.signal, AbortSignal.timeout(connectTimeoutMs)]);
    const socket = await openRelaySocket(endpoint, accessToken, opening, undefined, undefined, {
      // The current Relay buffers a bounded number of early frames while it
      // opens the Host sid. Start cached-IK GETs on WebSocket open so the
      // ready control frame cannot add another startup delay.
      startImmediately: Boolean(earlyReq),
    });

    let sessionRef: DeviceSession | null = null;
    const onTextMessage = (text: string) => {
      const s = sessionRef;
      if (!s || s.disposed) return;
      if (text === RELAY_READY) return;
      if (text === RELAY_PONG) {
        if (s.pongTimer !== null) {
          clearTimeout(s.pongTimer);
          s.pongTimer = null;
        }
        if (s.pingSentAt !== null) {
          const rtt = Math.max(0, Math.round(nowMs() - s.pingSentAt));
          s.edgeRttMs = rtt;
          s.lastPongAt = Date.now();
          s.pingSentAt = null;
          const waiters = s.pongWaiters.splice(0);
          for (const w of waiters) w.resolve(rtt);
        }
        return;
      }
      if (text === RELAY_PING) {
        if (s.socket.readyState === WebSocket.OPEN) {
          try {
            s.socket.send(RELAY_PONG);
          } catch {
            // Ignore close race
          }
        }
      }
    };

    const useNoiseIk = Boolean(verifiedNoiseIkPub && !noiseIkRejected);
    // An early request travels in the opening message. Its response may
    // already be buffered by the time the mux is attached.
    const startedAt = nowMs();
    try {
      const { stream } = await authenticateRelay(
        socket,
        key,
        hostId,
        stop.signal,
        opening,
        hostPublicKey,
        { onTextMessage },
        useNoiseIk && verifiedNoiseIkPub
          ? {
              noiseIk: {
                hostStaticX25519Pub: verifiedNoiseIkPub,
                ...(earlyReq ? { earlyMuxFrame: earlyReq.wireFrame } : {}),
              },
            }
          : undefined,
      );
      stop.signal.throwIfAborted();
      const mux = new RelayMux(stream, {
        adaptiveDownloads: true,
        adaptiveUploads: true,
        ioTimeoutMs: inactivityTimeoutMs,
        onClientIdle: () => {
          if (sessionRef) {
            resolveIdle(sessionRef);
            scheduleIdleClose(sessionRef);
          }
        },
        onStreamTimeout: () => {
          if (sessionRef && !sessionRef.disposed) {
            sendKeepalivePing(sessionRef, 2_500);
          }
        },
        onClose: (err) => {
          if (sessionRef) disposeSession(sessionRef, err);
        },
      });
      const earlyResponse =
        useNoiseIk && earlyReq ? { startedAt, response: mux.attachEarlyRequest(earlyReq) } : undefined;
      const session: DeviceSession = {
        socket,
        mux,
        stop,
        pingTimer: null,
        pongTimer: null,
        pongDueAt: 0,
        lastDataAt: Date.now(),
        pongWaiters: [],
        idleTimer: null,
        suspendedUntil: 0,
        pingSentAt: null,
        edgeRttMs: null,
        lastPongAt: Date.now(),
        disposed: false,
      };
      sessionRef = session;
      const onData = () => {
        session.lastDataAt = Date.now();
      };
      stream.addEventListener("message", onData);
      stop.signal.addEventListener("abort", () => stream.removeEventListener("message", onData), { once: true });
      socket.addEventListener("close", () => disposeSession(session, new Error("Relay channel closed")), {
        once: true,
      });

      startKeepalive(session);
      if (session.pingTimer !== null) {
        // Immediate zero-wake edge RTT probe on connect (answered at CF edge without waking DO).
        sendKeepalivePing(session);
      }

      activeSession = session;
      scheduleIdleClose(session);
      return { session, ...(earlyResponse ? { earlyResponse } : {}) };
    } catch (error) {
      // Capture this before aborting the attempt. The previous ordering made the
      // fallback condition permanently false, so an incompatible cached IK key
      // poisoned every subsequent dial until the whole adapter was recreated.
      if (useNoiseIk) noiseIkRejected = true;
      stop.abort(error);
      socket.close();
      // If an older Host rejected 0-RTT Noise IK, the next dial falls back cleanly to Noise XX.
      throw error;
    }
  }

  async function ensureSession(
    signal: AbortSignal,
    earlyReq?: PreparedEarlyMuxRequest,
  ): Promise<{ session: DeviceSession; earlyResponse?: EarlyResponse }> {
    // Frozen WebViews / OS sleeps can resume long after keepalive timers should have fired.
    if (activeSession?.suspendedUntil && Date.now() >= activeSession.suspendedUntil) {
      disposeSession(activeSession);
    }
    if (
      activeSession &&
      !activeSession.suspendedUntil &&
      activeSession.lastPongAt !== null &&
      pingIntervalMs > 0 &&
      Date.now() - Math.max(activeSession.lastDataAt, activeSession.lastPongAt) >
        pingIntervalMs + pongTimeoutMs + 15_000
    ) {
      // Wall-clock sleep jump detected while unsuspended: trigger immediate fast edge ping to fail zombie fast.
      sendKeepalivePing(activeSession, 1_500);
    }
    if (
      activeSession &&
      !activeSession.disposed &&
      activeSession.mux.isOpen &&
      activeSession.socket.readyState === WebSocket.OPEN
    ) {
      if (activeSession.suspendedUntil) {
        activeSession.suspendedUntil = 0;
        clearIdleTimer(activeSession);
        startKeepalive(activeSession);
        // Immediately verify retained warm socket on resume so half-open mobile TCP fails in ~2s instead of waiting 28s.
        sendKeepalivePing(activeSession, 2_500);
      }
      return { session: activeSession };
    }
    if (activeSession) {
      disposeSession(activeSession, new Error("Relay socket no longer open"));
    }
    if (!connecting) {
      const stop = new AbortController();
      let capturedEarly: EarlyResponse | undefined;
      const promise = openSession(stop, earlyReq)
        .then((opened) => {
          capturedEarly = opened.earlyResponse;
          return opened.session;
        })
        .finally(() => {
          if (connecting?.stop === stop) connecting = null;
        });
      connecting = { promise, stop, waiters: 0 };
      const attempt = connecting;
      attempt.waiters++;
      try {
        const session = await raceAbort(attempt.promise, signal);
        return { session, ...(capturedEarly ? { earlyResponse: capturedEarly } : {}) };
      } finally {
        attempt.waiters--;
        if (!attempt.waiters && signal.aborted && connecting === attempt) {
          connecting = null;
          attempt.stop.abort(signal.reason);
        }
      }
    }
    const attempt = connecting;
    attempt.waiters++;
    try {
      const session = await raceAbort(attempt.promise, signal);
      return { session };
    } finally {
      attempt.waiters--;
      // A losing route or a stopped client must not leave a late idle
      // WebSocket behind. Other concurrent callers still own their dial.
      if (!attempt.waiters && signal.aborted && connecting === attempt) {
        connecting = null;
        attempt.stop.abort(signal.reason);
      }
    }
  }

  const relayFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    if (!activeSession && !connecting && noiseIkReady) await noiseIkReady;
    const canEarly =
      !activeSession && !connecting && verifiedNoiseIkPub && !noiseIkRejected
        ? prepareEarlyMuxGetRequest(request)
        : null;
    const { session, earlyResponse } = await ensureSession(request.signal, canEarly ?? undefined);
    clearIdleTimer(session);
    let start = earlyResponse?.startedAt ?? nowMs();
    try {
      // Deliberately staggering downloads must not feed back as path RTT.
      // The caller's original timeout and end-to-end timing remain intact.
      const response = await (earlyResponse?.response ??
        session.mux.request(request, () => {
          start = nowMs();
        }));
      relayResponseTimes.set(response, Math.max(0, Math.round(nowMs() - start)));
      return response;
    } finally {
      scheduleIdleClose(session);
    }
  };

  relayFetchRegistry.set(relayFetch, {
    waitForIdle: () => waitForIdle(activeSession),
    async prepare(signal) {
      const { session } = await ensureSession(signal);
      scheduleIdleClose(session);
    },
    async probe(timeoutMs) {
      const session = activeSession;
      if (
        !session ||
        session.disposed ||
        session.suspendedUntil ||
        !session.mux.isOpen ||
        session.socket.readyState !== WebSocket.OPEN
      ) {
        throw new Error("Relay channel not open");
      }
      return await new Promise<number>((resolve, reject) => {
        session.pongWaiters.push({ resolve, reject });
        sendKeepalivePing(session, timeoutMs);
      });
    },
    async pingHost(timeoutMs) {
      const session = activeSession;
      if (!session || session.disposed || session.suspendedUntil || !session.mux.isOpen) {
        throw new Error("Relay channel not open");
      }
      return session.mux.ping(timeoutMs);
    },
    async setNoiseIkKey(noiseIkKey, noiseIkSig) {
      const ready = verifyNoiseIkAdvertisement(hostPublicKey, hostId, noiseIkKey, noiseIkSig)
        .then((verified) => {
          if (!verified) return false;
          verifiedNoiseIkPub = verified;
          noiseIkRejected = false;
          return true;
        })
        .catch(() => false);
      noiseIkReady = ready;
      return await ready;
    },
    suspend(graceMs) {
      const session = activeSession;
      if (
        !session?.mux.isOpen ||
        session.mux.activeStreamCount ||
        session.disposed ||
        !Number.isFinite(graceMs) ||
        graceMs <= 0
      )
        return false;
      if (session.suspendedUntil) return true;
      stopKeepalive(session);
      rejectPongWaiters(session, new DOMException("Relay suspended", "AbortError"));
      clearIdleTimer(session);
      const delay = idleSessionTimeoutMs > 0 ? Math.min(idleSessionTimeoutMs, graceMs) : graceMs;
      session.suspendedUntil = Date.now() + delay;
      session.idleTimer = setTimeout(() => disposeSession(session), delay);
      unrefTimer(session.idleTimer);
      return true;
    },
    async direct(channel, lifetime, onClose) {
      if (!generatedKey) throw new Error("Missing Relay session key");
      const key = await generatedKey;
      lifetime.throwIfAborted();
      const carrier = new SocketStream(channel, "outbound", lifetime);
      const { stream } = await authenticateRelayStream(
        carrier,
        key,
        hostId,
        AbortSignal.any([lifetime, AbortSignal.timeout(connectTimeoutMs)]),
        hostPublicKey,
      );
      return directAdapter(stream, inactivityTimeoutMs, onClose);
    },
    async directBound(channel, lifetime, onClose, binding) {
      lifetime.throwIfAborted();
      const frameBytes = binding.maxMessageSize && binding.maxMessageSize >= 64 * 1024 ? 64 * 1024 : 16 * 1024;
      const carrier = new SocketStream(channel, "outbound", lifetime, { frameBytes });
      const stream = await authenticateDirectBinding(carrier, {
        localBinding: binding.localBinding,
        expectedRemoteBinding: binding.expectedRemoteBinding,
        signal: AbortSignal.any([lifetime, AbortSignal.timeout(connectTimeoutMs)]),
      });
      return directAdapter(stream, inactivityTimeoutMs, onClose);
    },
    telemetry() {
      const s = activeSession;
      return {
        connected: Boolean(s && !s.disposed && s.mux.isOpen),
        edgeRttMs: s && !s.disposed ? s.edgeRttMs : null,
        lastPongAt: s && !s.disposed ? s.lastPongAt : null,
        activeStreams: s && !s.disposed ? s.mux.activeStreamCount : 0,
        ...(s && !s.disposed && s.mux.pacingLegacyDownloads ? { pacingLegacyDownloads: true } : {}),
      };
    },
    close() {
      connecting?.stop.abort(new Error("Relay fetch closed"));
      connecting = null;
      if (activeSession) disposeSession(activeSession, new Error("Relay fetch closed"));
    },
  });

  return relayFetch;
}

export type RelayHostConnectionState = "connecting" | "connected" | "error" | "closed";

export interface RelayHostStateSnapshot {
  state: RelayHostConnectionState;
  connected: boolean;
  error: string | null;
  edgeRegion?: string | null;
  edgeRttMs?: number | null;
  tier?: string | null;
  quotaState?: RelayQuotaState | null;
  quotaResetAt?: number | null;
  webAppUrl?: string | null;
}

export interface RelayHostOptions {
  /** Check current metering before offering more frequent upload credits. */
  allowSmallUploadCredits?: () => boolean;
  relayUrl: string;
  hostId: string;
  registrationToken: string;
  privateKey: string;
  /** Handle on the remote-device HTTP boundary. The peer is the authenticated Noise device key. */
  fetch(
    request: Request,
    peerPublicKey: string,
    peerRelayUdpKey?: string,
    registerIce?: PeerIceRegistration,
  ): Promise<Response> | Response;
  /** Initial public webhook registrations synced whenever the Host control WebSocket connects. */
  publicHooks?: RelayPublicHookRegistration[];
  /** Handle Relay-forwarded public webhook deliveries received on the Host control WebSocket. */
  onPublicWebhook?: (
    payload: RelayPublicWebhookDelivery,
  ) => Promise<RelayPublicWebhookResponse> | RelayPublicWebhookResponse;
  /** Invoked whenever the outbound Relay control connection transitions between states. */
  onStateChange?: (snapshot: RelayHostStateSnapshot) => void;
  /** Optional signed Ramulus Cloud Entitlements JWT supplier sent to Relay for dynamic Pro quota elevation. */
  getEntitlementsJwt?: () => string | null;
  connectTimeoutMs?: number;
  inactivityTimeoutMs?: number;
  /** Host-initiated zero-wake keepalive ping interval (default 28s). */
  pingIntervalMs?: number;
  /** Maximum wait for a routine `"pong"` before reconnecting the control socket (default 8s). */
  pongTimeoutMs?: number;
}

export interface RelayHostConnector {
  readonly connected: boolean;
  readonly state: RelayHostConnectionState;
  readonly lastError: string | null;
  syncPublicHooks(hooks: RelayPublicHookRegistration[]): void;
  /** Sends an immediate edge ping (or wakes reconnect backoff) so OS wake / network switch recovers in ~2s instead of 70s. */
  probeNow(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

export type RelayHostBridge = RelayHostConnector;

function delay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    unrefTimer(timer);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function probeRelayEndpointError(relayUrl: string, signal: AbortSignal): Promise<string | null> {
  let healthUrl: URL;
  try {
    const parsed = new URL(relayUrl);
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    parsed.pathname = "/healthz";
    parsed.search = "";
    parsed.hash = "";
    healthUrl = parsed;
  } catch {
    return null;
  }
  try {
    const res = await fetch(healthUrl, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    });
    if (res.ok || res.status === 401 || res.status === 403) {
      return "Relay authentication failed — verify Host ID and registration token";
    }
    if (res.status === 429) {
      return "Relay daily fair-use quota reached — retry after reset or switch to direct/self-hosted route";
    }
    return `Relay server returned HTTP ${res.status}`;
  } catch (err) {
    if (signal.aborted) return null;
    const cause =
      err instanceof Error && err.cause && typeof err.cause === "object"
        ? (err.cause as { code?: unknown; message?: unknown })
        : null;
    const text = [
      err instanceof Error ? err.message : "",
      typeof cause?.code === "string" ? cause.code : "",
      typeof cause?.message === "string" ? cause.message : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return "Relay hostname could not be resolved";
    if (/ECONNREFUSED/i.test(text)) return "Relay server refused the connection";
    if (/CERT|TLS|SSL|SELF_SIGNED/i.test(text)) return "Relay TLS certificate verification failed";
    if (err instanceof Error && (err.name === "TimeoutError" || /timed out/i.test(text))) {
      return "Relay connection timed out";
    }
    return null;
  }
}

async function describeRelayConnectError(error: unknown, relayUrl: string, signal: AbortSignal): Promise<string> {
  if (error instanceof RelayUnavailableError) {
    if (error.reason === "auth_failed") {
      return "Relay authentication failed — verify Host ID and registration token";
    }
    if (error.reason === "superseded") {
      return "Relay connection superseded by another Host session";
    }
    if (error.reason === "quota_exceeded") {
      return error.detail || "Relay daily fair-use quota reached — retry after reset or use direct/self-hosted route";
    }
    if (error.reason === "protocol_mismatch") {
      return error.detail || "Relay server protocol mismatch";
    }
    if (error.detail) {
      if (/ENOTFOUND|getaddrinfo/i.test(error.detail)) return "Relay hostname could not be resolved";
      if (/ECONNREFUSED/i.test(error.detail)) return "Relay server refused the connection";
      if (/CERT|TLS|SSL|SELF_SIGNED/i.test(error.detail)) return "Relay TLS certificate verification failed";
      return `Could not reach Relay server (${error.detail})`;
    }
    const probed = await probeRelayEndpointError(relayUrl, signal);
    if (probed) return probed;
    return "Could not reach Relay server";
  }
  if (error instanceof Error && (error.name === "TimeoutError" || /timed out/i.test(error.message))) {
    return "Relay connection timed out";
  }
  return "Could not reach Relay server";
}

/**
 * Register the Host's single persistent outbound WebSocket (`ramulus-relay-v2`) and multiplex
 * all paired devices over it using 4-byte `sid`-tagged Noise XX sessions (zero `role=bridge` sockets).
 */
export function startRelayHost(options: RelayHostOptions): RelayHostConnector {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
  const pingIntervalMs = options.pingIntervalMs ?? RELAY_PING_INTERVAL_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? RELAY_PONG_TIMEOUT_MS;
  const endpoint = relayEndpoint(options.relayUrl, options.hostId, "host");
  const key = importRelayKey(options.privateKey);
  if (!isRelayToken(options.registrationToken)) throw new TypeError("Invalid Relay registration token");
  const stop = new AbortController();

  let connected = false;
  let state: RelayHostConnectionState = "connecting";
  let lastError: string | null = null;
  let edgeRegion: string | null = null;
  let edgeRttMs: number | null = null;
  let tier: string | null = null;
  let quotaState: RelayQuotaState | null = null;
  let quotaResetAt: number | null = null;
  let webAppUrl: string | null = null;

  let activeControlSocket: WebSocket | null = null;
  let activeProbeFn: ((timeoutMs: number) => Promise<boolean>) | null = null;
  let wakeBackoffFn: (() => void) | null = null;
  let hooksConfigured = options.publicHooks !== undefined;
  let publicHooks: RelayPublicHookRegistration[] = options.publicHooks
    ? options.publicHooks.map((hook) => ({ publicHookId: hook.publicHookId, offlinePolicy: hook.offlinePolicy }))
    : [];
  const tasks = new Set<Promise<void>>();

  function emitState(): void {
    try {
      options.onStateChange?.({
        state,
        connected,
        error: lastError,
        edgeRegion,
        edgeRttMs,
        tier,
        quotaState,
        quotaResetAt,
        webAppUrl,
      });
    } catch {
      // Never let observer exceptions break Relay reconnection.
    }
  }

  function updateState(nextState: RelayHostConnectionState, nextError: string | null): void {
    const nextConnected = nextState === "connected";
    if (state === nextState && connected === nextConnected && lastError === nextError) return;
    state = nextState;
    connected = nextConnected;
    lastError = nextError;
    emitState();
  }

  function sendHookSync(socket: WebSocket | null): void {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(
      encodeRelayControlMessage({
        type: "hook.sync",
        hooks: publicHooks,
      }),
    );
  }

  async function handlePublicWebhookDelivery(socket: WebSocket, frame: RelayCtrlHookDeliverMessage): Promise<void> {
    let response: RelayPublicWebhookResponse;
    if (!options.onPublicWebhook) {
      response = { status: 501, body: { error: "public_webhook_handler_not_configured" } };
    } else {
      try {
        response = await options.onPublicWebhook({
          deliveryId: frame.deliveryId,
          publicHookId: frame.publicHookId,
          method: frame.method,
          headers: frame.headers,
          bodyBase64: frame.bodyBase64,
          receivedAt: frame.receivedAt,
          delayedDelivery: frame.delayedDelivery,
        });
      } catch {
        response = { status: 500, body: { error: "public_webhook_handler_failed" } };
      }
    }
    if (socket.readyState !== WebSocket.OPEN) return;
    const status =
      Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 500;
    const resultMessage: RelayCtrlHookResultMessage = {
      type: "hook.result",
      deliveryId: frame.deliveryId,
      status,
      ...(response.body !== undefined ? { body: response.body } : {}),
    };
    let encoded = encodeRelayControlMessage(resultMessage);
    if (textEncoder.encode(encoded).byteLength > RELAY_FRAME_BYTES) {
      encoded = encodeRelayControlMessage({
        type: "hook.result",
        deliveryId: frame.deliveryId,
        status,
        body: { ok: status >= 200 && status < 300, truncated: true },
      });
    }
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(encoded);
    }
  }

  async function listen(
    socket: WebSocket,
  ): Promise<{ reason: string | null; quotaLimited: boolean; superseded: boolean }> {
    return await new Promise((resolve) => {
      activeControlSocket = socket;
      let finished = false;
      let pingSentAt: number | null = null;
      let pongDueAt = 0;
      let pingTimer: ReturnType<typeof setInterval> | null = null;
      let pongTimer: ReturnType<typeof setTimeout> | null = null;
      const pongWaiters: Array<(ok: boolean) => void> = [];

      interface ActiveDeviceSession {
        sid: number;
        carrier: MuxedHostSessionStream;
        stop: AbortController;
        mux: RelayMux | null;
      }
      const sessions = new Map<number, ActiveDeviceSession>();
      let peerRelayUdpKey: string | undefined;
      let iceSupported = false;

      const notifySessionClosed = (sid: number, reason?: string) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
          socket.send(encodeRelayControlMessage({ type: "session.close", sid, ...(reason ? { reason } : {}) }));
        } catch {
          // Ignore close race.
        }
      };

      const openDeviceSession = (sid: number) => {
        if (sessions.has(sid)) return;
        if (sessions.size >= RELAY_HOST_SESSIONS) {
          notifySessionClosed(sid, "host_session_limit");
          return;
        }
        const sessionStop = new AbortController();
        const carrier = new MuxedHostSessionStream(socket, sid, sessionStop.signal, {
          onSessionClosed: (closedSid, local) => {
            const removed = sessions.delete(closedSid);
            if (removed && local) notifySessionClosed(closedSid);
          },
        });
        const entry: ActiveDeviceSession = { sid, carrier, stop: sessionStop, mux: null };
        sessions.set(sid, entry);

        const handshakeSignal = AbortSignal.any([
          stop.signal,
          sessionStop.signal,
          AbortSignal.timeout(connectTimeoutMs),
        ]);
        const operation = (async () => {
          try {
            const { stream, peerPublicKey } = await authenticateRelayStream(
              carrier,
              key,
              options.hostId,
              handshakeSignal,
            );
            if (finished || sessionStop.signal.aborted) {
              await stream.close().catch(() => {});
              return;
            }
            const mux = new RelayMux(stream, {
              adaptiveDownloads: true,
              ...(options.allowSmallUploadCredits
                ? { allowSmallUploadCredits: () => tier !== "free" && options.allowSmallUploadCredits?.() === true }
                : {}),
              ioTimeoutMs: inactivityTimeoutMs,
              onClose: () => {
                sessions.delete(sid);
                if (!sessionStop.signal.aborted) sessionStop.abort();
              },
            });
            entry.mux = mux;
            const registerIce: PeerIceRegistration = (pair, lifetime, onLost) => {
              const alive = AbortSignal.any([lifetime, sessionStop.signal]);
              alive.throwIfAborted();
              const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
                v.toString(16).padStart(2, "0"),
              ).join("");
              const refresh = () => {
                if (!finished && !alive.aborted && socket.readyState === WebSocket.OPEN)
                  socket.send(encodeRelayControlMessage({ type: "peer.ice", sid, id, pair }));
              };
              refresh();
              const timer = setInterval(() => {
                try {
                  refresh();
                } catch {
                  clearInterval(timer);
                  onLost();
                }
              }, 40_000);
              unrefTimer(timer);
              alive.addEventListener(
                "abort",
                () => {
                  clearInterval(timer);
                  if (sessionStop.signal.aborted) onLost();
                  if (!finished && socket.readyState === WebSocket.OPEN) {
                    try {
                      socket.send(encodeRelayControlMessage({ type: "peer.ice.close", sid, id }));
                    } catch {
                      /* expires at Relay */
                    }
                  }
                },
                { once: true },
              );
            };
            mux.serve((request) => {
              if (iceSupported && peerRelayUdpKey)
                return options.fetch(request, peerPublicKey, peerRelayUdpKey, registerIce);
              return peerRelayUdpKey
                ? options.fetch(request, peerPublicKey, peerRelayUdpKey)
                : options.fetch(request, peerPublicKey);
            });
            await new Promise<void>((done) => {
              if (!mux.isOpen) {
                done();
                return;
              }
              const onAbort = () => done();
              sessionStop.signal.addEventListener("abort", onAbort, { once: true });
              stream.addEventListener(
                "close",
                () => {
                  sessionStop.signal.removeEventListener("abort", onAbort);
                  done();
                },
                { once: true },
              );
            });
          } catch {
            // Handshake timeout, invalid peer key, or disconnect — tear down cleanly.
          } finally {
            sessions.delete(sid);
            if (!sessionStop.signal.aborted) sessionStop.abort();
            void entry.mux?.close().catch(() => {});
            void carrier.close().catch(() => {});
          }
        })();
        tasks.add(operation);
        void operation.finally(() => tasks.delete(operation));
      };

      const finish = (reason: string | null = null, quotaLimited = false, superseded = false) => {
        if (finished) return;
        finished = true;
        if (activeControlSocket === socket) activeControlSocket = null;
        activeProbeFn = null;
        for (const w of pongWaiters.splice(0)) w(false);
        if (pingTimer !== null) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (pongTimer !== null) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        for (const s of [...sessions.values()]) {
          s.carrier.remoteDisconnect("Relay control connection closed");
          if (!s.stop.signal.aborted) s.stop.abort();
        }
        sessions.clear();
        socket.removeEventListener("message", accept);
        socket.removeEventListener("close", onClose);
        socket.removeEventListener("error", onError);
        stop.signal.removeEventListener("abort", onAbort);
        try {
          socket.close();
        } catch {
          // Ignore already closed.
        }
        resolve({ reason, quotaLimited, superseded });
      };

      const sendPing = (timeoutOverrideMs?: number) => {
        if (finished || socket.readyState !== WebSocket.OPEN) return;
        const limitMs =
          timeoutOverrideMs ??
          (edgeRttMs !== null ? Math.min(pongTimeoutMs, Math.max(3_000, Math.round(edgeRttMs * 4))) : pongTimeoutMs);
        const now = nowMs();
        if (pongTimer !== null) {
          if (now + limitMs >= pongDueAt) return;
          clearTimeout(pongTimer);
        } else {
          pingSentAt = now;
          try {
            socket.send(RELAY_PING);
          } catch {
            finish("Relay control connection dropped");
            return;
          }
        }
        pongDueAt = now + limitMs;
        pongTimer = setTimeout(() => {
          pongTimer = null;
          finish("Relay heartbeat timed out");
        }, limitMs);
        unrefTimer(pongTimer);
      };

      activeProbeFn = (timeoutMs: number) => {
        if (finished || socket.readyState !== WebSocket.OPEN) return Promise.resolve(false);
        return new Promise<boolean>((resolveProbe) => {
          pongWaiters.push(resolveProbe);
          sendPing(timeoutMs);
        });
      };

      const onClose = (event: CloseEvent) => {
        if (event.code === RELAY_AUTH_FAILED_CODE) {
          finish("Relay authentication failed — verify Host ID and registration token");
        } else if (event.code === RELAY_SUPERSEDED_CODE) {
          finish("Relay connection superseded by another Host session", false, true);
        } else if (event.code === RELAY_QUOTA_EXCEEDED_CODE) {
          quotaState = "limited";
          finish(
            event.reason ||
              "Relay daily fair-use quota reached — retry after reset or switch to direct/self-hosted route",
            true,
          );
        } else {
          finish(null);
        }
      };
      const onError = () => finish("Relay control connection dropped");
      const onAbort = () => finish(null);

      const accept = (event: MessageEvent) => {
        if (finished) return;

        // Binary message: 4-byte sid prefix + Noise ciphertext frame for one device session.
        if (event.data instanceof ArrayBuffer) {
          const decoded = decodeSessionFrame(event.data);
          if (!decoded) {
            finish("Invalid Relay session frame");
            return;
          }
          const session = sessions.get(decoded.sid);
          if (session) {
            session.carrier.receiveFrame(decoded.payload);
          } else {
            notifySessionClosed(decoded.sid, "session_unknown");
          }
          return;
        }

        if (typeof event.data !== "string") {
          finish("Unexpected Relay control message");
          return;
        }

        if (event.data === RELAY_PONG) {
          if (pongTimer !== null) {
            clearTimeout(pongTimer);
            pongTimer = null;
          }
          for (const w of pongWaiters.splice(0)) w(true);
          if (pingSentAt !== null) {
            const measured = Math.max(0, Math.round(nowMs() - pingSentAt));
            pingSentAt = null;
            const prev = edgeRttMs;
            edgeRttMs = measured;
            if (prev === null || Math.abs(prev - measured) >= 15) emitState();
          }
          return;
        }

        if (event.data === RELAY_PING) {
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(RELAY_PONG);
            } catch {
              // Ignore close race.
            }
          }
          return;
        }

        if (event.data.startsWith(RELAY_CTRL_PREFIX)) {
          const control = parseRelayControlMessage(event.data);
          if (!control) return;
          if (control.type === "session.open") {
            openDeviceSession(control.sid);
            return;
          }
          if (control.type === "session.close") {
            const session = sessions.get(control.sid);
            if (session) {
              sessions.delete(control.sid);
              session.carrier.remoteDisconnect(control.reason || "Relay device disconnected");
              if (!session.stop.signal.aborted) session.stop.abort();
            }
            return;
          }
          if (control.type === "session.meta") {
            if (control.peerRelayUdpKey) peerRelayUdpKey = control.peerRelayUdpKey;
            if (control.peerRelayIce) iceSupported = true;
            let changed = false;
            if (control.region !== undefined && control.region !== edgeRegion) {
              edgeRegion = control.region;
              changed = true;
            }
            if (control.tier !== undefined && control.tier !== tier) {
              tier = control.tier;
              changed = true;
            }
            if (control.quotaState !== undefined && control.quotaState !== quotaState) {
              quotaState = control.quotaState;
              changed = true;
            }
            if (control.quotaResetAt !== undefined && control.quotaResetAt !== quotaResetAt) {
              quotaResetAt = control.quotaResetAt;
              changed = true;
            }
            if (control.webAppUrl !== undefined && control.webAppUrl !== webAppUrl) {
              webAppUrl = control.webAppUrl;
              changed = true;
            }
            if (changed) emitState();
            return;
          }
          if (control.type === "hook.deliver") {
            const operation = handlePublicWebhookDelivery(socket, control).catch(() => {});
            tasks.add(operation);
            void operation.finally(() => tasks.delete(operation));
            return;
          }
          return;
        }

        finish("Unexpected Relay control message");
      };

      socket.addEventListener("message", accept);
      socket.addEventListener("close", onClose);
      socket.addEventListener("error", onError);
      stop.signal.addEventListener("abort", onAbort, { once: true });
      if (stop.signal.aborted) {
        finish(null);
        return;
      }
      if (hooksConfigured) sendHookSync(socket);
      if (pingIntervalMs > 0 && Number.isFinite(pingIntervalMs)) {
        pingTimer = setInterval(sendPing, pingIntervalMs);
        unrefTimer(pingTimer);
        // Immediate zero-wake ping measures edge RTT right after connecting.
        sendPing();
      }
    });
  }

  const quotaPauseMs = () => {
    const minPauseMs = 5 * 60_000;
    const maxPauseMs = 30 * 60_000;
    if (quotaResetAt && quotaResetAt > Date.now()) {
      return Math.max(minPauseMs, Math.min(maxPauseMs, quotaResetAt - Date.now()));
    }
    return 15 * 60_000;
  };

  const HEALTHY_SESSION_RESET_MS = 15_000;
  const run = async () => {
    let backoff = 250;
    let supersededStreak = 0;
    while (!stop.signal.aborted) {
      let waitMsOverride: number | null = null;
      if (state !== "error") updateState("connecting", null);
      const opening = AbortSignal.any([stop.signal, AbortSignal.timeout(connectTimeoutMs)]);
      let connectedAt = 0;
      try {
        const entitlementsJwt = options.getEntitlementsJwt?.()?.trim() || null;
        const fastAuthHeader = await signRelayHostFastAuth(key, options.hostId);
        const extraHeaders: Record<string, string> = {
          [RELAY_HOST_AUTH_HEADER]: fastAuthHeader,
          ...(entitlementsJwt ? { "x-ramulus-entitlements": entitlementsJwt } : {}),
        };
        let reading: ReturnType<typeof listen> | undefined;
        await openRelaySocket(
          endpoint,
          options.registrationToken,
          opening,
          {
            key,
            hostId: options.hostId,
            fastAuthSent: true,
            onReady(socket) {
              connectedAt = Date.now();
              updateState("connected", null);
              reading = listen(socket);
            },
          },
          extraHeaders,
        );
        if (!reading) throw new Error("Missing Relay control reader");
        const { reason, quotaLimited, superseded } = await reading;
        const livedMs = Date.now() - connectedAt;
        if (superseded) {
          supersededStreak++;
          // Allow fast recovery on a single transient takeover/restart, but break 250ms dual-Host loops.
          if (supersededStreak >= 2) backoff = Math.max(2_000, backoff);
        } else {
          supersededStreak = 0;
          if (livedMs >= HEALTHY_SESSION_RESET_MS) {
            backoff = 250;
          }
        }
        if (quotaLimited) waitMsOverride = quotaPauseMs();
        if (!stop.signal.aborted) {
          updateState(reason ? "error" : "connecting", reason);
        }
      } catch (error) {
        if (error instanceof RelayUnavailableError && error.reason === "quota_exceeded") {
          quotaState = "limited";
          waitMsOverride = quotaPauseMs();
        } else if (error instanceof RelayUnavailableError && error.reason === "superseded") {
          supersededStreak++;
          if (supersededStreak >= 2) backoff = Math.max(2_000, backoff);
        } else {
          supersededStreak = 0;
        }
        if (!stop.signal.aborted) {
          const message = await describeRelayConnectError(error, options.relayUrl, stop.signal);
          if (!stop.signal.aborted) updateState("error", message);
        }
      } finally {
        connected = false;
      }
      const sleepMs = waitMsOverride ?? backoff;
      const wakeCtrl = new AbortController();
      wakeBackoffFn = () => wakeCtrl.abort();
      await delay(
        sleepMs + (Math.random() * Math.min(sleepMs, 10_000)) / 4,
        AbortSignal.any([stop.signal, wakeCtrl.signal]),
      );
      wakeBackoffFn = null;
      backoff = wakeCtrl.signal.aborted ? 250 : Math.min(10_000, backoff * 2);
    }
    updateState("closed", null);
  };
  const runner = run();
  return {
    get connected() {
      return connected;
    },
    get state() {
      return state;
    },
    get lastError() {
      return lastError;
    },
    syncPublicHooks(hooks: RelayPublicHookRegistration[]) {
      hooksConfigured = true;
      publicHooks = hooks.map((hook) => ({ publicHookId: hook.publicHookId, offlinePolicy: hook.offlinePolicy }));
      sendHookSync(activeControlSocket);
    },
    async probeNow(timeoutMs = 3_000) {
      if (stop.signal.aborted) return false;
      if (activeProbeFn) return activeProbeFn(timeoutMs);
      wakeBackoffFn?.();
      return false;
    },
    async close() {
      stop.abort();
      await runner;
      await Promise.all([...tasks]);
    },
  };
}
