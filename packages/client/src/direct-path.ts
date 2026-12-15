import {
  DIRECT_CHANNEL_LABEL,
  DIRECT_STUN_URLS,
  DirectAnswer,
  type DirectFailureReason,
  DirectIceResponse,
  type DirectOffer,
  HostAccessRoutes,
  type HostProofDirectCapabilities,
} from "@ramulus/core";

const RETRY_MS = [15_000, 60_000, 300_000] as const;
const CHECK_MS = 15_000;
const OPEN_MS = 15_000;
const GATHER_TRICKLE_CAP_MS = 450;
const GATHER_LEGACY_CAP_MS = 1_100;
const SRFLX_GRACE_MS = 100;
const TRICKLE_BATCH_MS = 50;
const DISCONNECTED_GRACE_MS = 2_500;
const BUSY_PROBE_COOLDOWN_MS = 5_000;
const EVENT_GAP_MS = 2_000;
const RECENT_EVENTS_MS = 8_000;
const RECOVERY_RETRY_MS = 2_500;
const RECOVERY_COOLDOWN_MS = 60_000;
const slowerThanRelay = (ms: number, relay: number) => ms > relay * 1.25 + 20;

export interface DirectPathDiagnostics {
  state: "active" | "checking" | "retrying" | "unavailable";
  reason?: DirectFailureReason | undefined;
  transportMode?: "noise" | "dtls-bound" | undefined;
  directRttMs?: number | undefined;
  relayRttMs?: number | undefined;
  retryAt?: number | undefined;
  attemptCount: number;
}

interface Options {
  relay: typeof fetch;
  origin: string;
  instanceId: string;
  grantId: string;
  headers: Record<string, string>;
  capabilities?: HostProofDirectCapabilities | undefined;
  beforeConnect?: (lastFailureAt: number | undefined) => Promise<void>;
  verify: (send: typeof fetch, signal: AbortSignal) => Promise<number>;
  beforePromotion?: (signal: AbortSignal) => Promise<void>;
  relayLatency: () => number | null;
  confirmFallback: () => Promise<number | null>;
  changed: (handoff: boolean) => void;
}

class DirectFailureError extends Error {
  readonly reason: DirectFailureReason;
  constructor(reason: DirectFailureReason, message: string) {
    super(message);
    this.name = "DirectFailureError";
    this.reason = reason;
  }
}

function randomBase64Url(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function waitFor(
  signal: AbortSignal,
  timeout: number | undefined,
  until?: { target: EventTarget; event: string; ready: () => boolean },
): Promise<void> {
  signal.throwIfAborted();
  if (until?.ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = timeout === undefined ? undefined : setTimeout(finish, timeout);
    function finish() {
      clearTimeout(timer);
      until?.target.removeEventListener(until.event, check);
      signal.removeEventListener("abort", finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
    function check() {
      if (until?.ready()) finish();
    }
    until?.target.addEventListener(until.event, check);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function gatherInitialCandidates(
  pc: RTCPeerConnection,
  signal: AbortSignal,
  trickle: boolean,
  onLateCandidate: (candidate: string | null) => void,
): Promise<void> {
  signal.throwIfAborted();
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    let srflxTimer: ReturnType<typeof setTimeout> | undefined;
    const capTimer = setTimeout(() => finish(), trickle ? GATHER_TRICKLE_CAP_MS : GATHER_LEGACY_CAP_MS);

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(capTimer);
      clearTimeout(srflxTimer);
      pc.removeEventListener("icegatheringstatechange", onState);
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }

    function onAbort() {
      finish();
    }

    function onState() {
      if (pc.iceGatheringState === "complete") finish();
    }

    pc.addEventListener("icecandidate", (ev) => {
      const cand = (ev as RTCPeerConnectionIceEvent).candidate;
      if (settled) {
        if (trickle) onLateCandidate(cand?.candidate || null);
        return;
      }
      if (!cand) {
        finish();
        return;
      }
      // Early-offer optimization: once the first srflx candidate arrives on trickle-capable Hosts,
      // wait only 100ms for sibling interfaces instead of stalling for full 1200ms gather completion!
      if (trickle && srflxTimer === undefined && /\btyp srflx\b/.test(cand.candidate)) {
        srflxTimer = setTimeout(() => finish(), SRFLX_GRACE_MS);
      }
    });

    pc.addEventListener("icegatheringstatechange", onState);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Paired WSS session exchanges SDP + optional batched trickle ICE candidates.
// Negotiates zero-double-crypto DTLS-bound framing on capable Hosts, falling back cleanly to Noise XX.
async function openChannel(
  options: Options,
  signal: AbortSignal,
  close: (reason?: DirectFailureReason) => void,
  onTransientDegraded: (degraded: boolean) => void,
): Promise<{ send: typeof fetch; transportMode: "noise" | "dtls-bound" }> {
  const pc = new RTCPeerConnection({ iceServers: DIRECT_STUN_URLS.map((urls) => ({ urls })) });
  let disconnectGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let trickleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDisconnectGrace = () => {
    if (disconnectGraceTimer !== undefined) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
  };
  const cleanup = () => {
    clearDisconnectGrace();
    if (trickleTimer !== undefined) {
      clearTimeout(trickleTimer);
      trickleTimer = undefined;
    }
    pc.close();
  };
  signal.addEventListener("abort", cleanup, { once: true });

  pc.addEventListener("iceconnectionstatechange", () => {
    const st = pc.iceConnectionState;
    if (st === "connected" || st === "completed") {
      clearDisconnectGrace();
      onTransientDegraded(false);
    } else if (st === "disconnected") {
      // Transient 2.5s grace lets mobile Wi-Fi roam / NAT rebinds recover without dropping P2P;
      // while degraded, new reads route over standby Relay automatically!
      onTransientDegraded(true);
      if (disconnectGraceTimer === undefined) {
        disconnectGraceTimer = setTimeout(() => {
          disconnectGraceTimer = undefined;
          if (!signal.aborted && pc.iceConnectionState === "disconnected") {
            close("nat_blocked");
          }
        }, DISCONNECTED_GRACE_MS);
      }
    } else if (st === "failed" || st === "closed") {
      clearDisconnectGrace();
      close("nat_blocked");
    }
  });
  pc.addEventListener("connectionstatechange", () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      clearDisconnectGrace();
      close("nat_blocked");
    }
  });

  const dc = pc.createDataChannel(DIRECT_CHANNEL_LABEL, { ordered: true });
  dc.binaryType = "arraybuffer";
  dc.addEventListener("close", () => close("nat_blocked"), { once: true });
  dc.addEventListener("error", () => close("nat_blocked"), { once: true });

  const trickle = Boolean(options.capabilities?.trickleIce);
  const wantDtlsBound = Boolean(options.capabilities?.dtlsBound);
  const clientBinding = wantDtlsBound ? randomBase64Url(32) : undefined;
  let activeSessionId: string | null = null;
  const pendingTrickle: string[] = [];
  let localEndSent = false;

  const flushTrickle = async () => {
    if (trickleTimer !== undefined) {
      clearTimeout(trickleTimer);
      trickleTimer = undefined;
    }
    if (!trickle || !activeSessionId || signal.aborted) return;
    if (pendingTrickle.length === 0 && localEndSent) return;
    const batch = pendingTrickle.splice(0, 32);
    const endOfCandidates = pc.iceGatheringState === "complete";
    if (batch.length === 0 && !endOfCandidates) return;
    if (endOfCandidates) localEndSent = true;
    try {
      const res = await options.relay(options.origin + HostAccessRoutes.directIce, {
        method: "POST",
        headers: { ...options.headers, "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: activeSessionId,
          instanceId: options.instanceId,
          grantId: options.grantId,
          candidates: batch,
          ...(endOfCandidates ? { endOfCandidates: true } : {}),
        }),
        signal,
        credentials: "omit",
        redirect: "error",
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return;
      }
      const parsed = DirectIceResponse.safeParse(await res.json().catch(() => null));
      if (!parsed.success || signal.aborted) return;
      for (const candidate of parsed.data.candidates) {
        await pc.addIceCandidate({ candidate, sdpMid: "0", sdpMLineIndex: 0 }).catch(() => {});
      }
    } catch {
      /* trickle is best-effort acceleration; primary offer/answer continues */
    }
  };

  const enqueueLateCandidate = (candidate: string | null) => {
    if (candidate) pendingTrickle.push(candidate);
    if (activeSessionId && trickleTimer === undefined && !signal.aborted) {
      trickleTimer = setTimeout(() => void flushTrickle(), TRICKLE_BATCH_MS);
    }
  };

  const offer = await pc.createOffer();
  signal.throwIfAborted();
  await pc.setLocalDescription(offer);
  await gatherInitialCandidates(pc, signal, trickle, enqueueLateCandidate);
  signal.throwIfAborted();

  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new DirectFailureError("signaling_error", "Missing direct offer");

  const offerPayload: DirectOffer = {
    type: "offer",
    sdp,
    instanceId: options.instanceId,
    grantId: options.grantId,
    ...(wantDtlsBound && clientBinding ? { mode: "dtls-bound", clientBinding } : {}),
    ...(trickle ? { trickle: true } : {}),
  };
  const response = await options.relay(options.origin + HostAccessRoutes.directOffer, {
    method: "POST",
    headers: { ...options.headers, "content-type": "application/json" },
    body: JSON.stringify(offerPayload),
    signal,
    credentials: "omit",
    redirect: "error",
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new DirectFailureError(
      response.status === 403 || response.status === 404 ? "host_unsupported" : "signaling_error",
      `Direct offer unavailable (${response.status})`,
    );
  }
  const answer = DirectAnswer.parse(await response.json());
  signal.throwIfAborted();
  await pc.setRemoteDescription({ type: answer.type, sdp: answer.sdp });
  if (trickle && answer.sessionId) {
    activeSessionId = answer.sessionId;
    if (pendingTrickle.length > 0 || pc.iceGatheringState === "complete") {
      void flushTrickle();
    }
  }
  await waitFor(signal, undefined, { target: dc, event: "open", ready: () => dc.readyState === "open" });
  if (pc.sctp && pc.sctp.maxMessageSize > 0 && pc.sctp.maxMessageSize < 16 * 1024) {
    throw new DirectFailureError("nat_blocked", "Direct channel messages too small");
  }

  const relayTransport = await import("@ramulus/relay-transport");
  if (answer.mode === "dtls-bound" && answer.channelBinding && clientBinding) {
    const send = await relayTransport.createDirectMuxFetch(options.relay, dc, signal, () => close("nat_blocked"), {
      localBinding: clientBinding,
      expectedRemoteBinding: answer.channelBinding,
      ...(pc.sctp?.maxMessageSize ? { maxMessageSize: pc.sctp.maxMessageSize } : {}),
    });
    return { send, transportMode: "dtls-bound" };
  }
  const send = await relayTransport.createDirectFetch(options.relay, dc, signal, () => close("nat_blocked"));
  return { send, transportMode: "noise" };
}

interface DirectLink {
  send: typeof fetch;
  rttMs: number;
  checkedAt: number;
  transportMode: "noise" | "dtls-bound";
  degraded: boolean;
  lastEventAt?: number;
}

/** One foreground negotiation per verified route. A pending upgrade owns no
 * application requests. Losing it leaves the original Relay session intact. */
export function createDirectPath(options: Options) {
  let active: DirectLink | null = null;
  let attempt: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let attemptCount = 0;
  let retryAt = 0;
  let lastFailureAt: number | undefined;
  let lastFailureReason: DirectFailureReason | undefined;
  let nextRecovery = 0;
  let paused = true;
  let closed = false;
  let slower = false;
  let checking: DirectLink | null = null;
  let nextBusyCheck = 0;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;

  function stopWatchingEvents() {
    clearTimeout(silenceTimer);
    silenceTimer = undefined;
    if (active) delete active.lastEventAt;
  }

  // Streaming output can stop without an outstanding HTTP read. Traffic
  // itself postpones this check. Never turn an idle SSE subscription into
  // continuous polling or let probes extend the recent activity window.
  function watchSilence(link: DirectLink) {
    if (silenceTimer !== undefined || active !== link || paused || checking || slower || link.lastEventAt === undefined)
      return;
    const now = Date.now();
    const next = Math.max(link.checkedAt, link.lastEventAt) + EVENT_GAP_MS;
    if (Math.max(now, next) >= link.lastEventAt + RECENT_EVENTS_MS) return;
    if (now >= next) {
      void check(link, true);
      return;
    }
    silenceTimer = setTimeout(() => {
      silenceTimer = undefined;
      watchSilence(link);
    }, next - now);
  }

  function schedule(ms: number) {
    clearTimeout(timer);
    if (paused || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (active) void check(active);
      else void connect();
    }, ms);
  }

  function disconnect(reason: "failure" | "slower" | "cancel", detail?: DirectFailureReason) {
    const old = attempt;
    const handoff = !!active;
    const retry = reason !== "cancel";
    stopWatchingEvents();
    active = null;
    attempt = undefined;
    clearTimeout(timer);
    timer = undefined;
    old?.abort(new Error("Relay channel disconnected"));
    if (retry) {
      lastFailureAt = Date.now();
      lastFailureReason = detail ?? (reason === "slower" ? "slower_than_relay" : "nat_blocked");
      // An established channel may have lost a transient mapping. Try once
      // soon, then respect the normal backoff even if the link keeps flapping.
      const recover = handoff && reason === "failure" && !paused && lastFailureAt >= nextRecovery;
      if (recover) nextRecovery = lastFailureAt + RECOVERY_COOLDOWN_MS;
      const delay = recover ? RECOVERY_RETRY_MS : (RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)] ?? 300_000);
      const wait = Math.round(delay * (1 + Math.random() * 0.2));
      retryAt = lastFailureAt + wait;
      schedule(wait);
    }
    if (!closed && (handoff || retry)) options.changed(handoff);
  }

  async function connect() {
    if (paused || closed || attempt) return;
    const owner = new AbortController();
    attempt = owner;
    attemptCount++;
    if (lastFailureAt !== undefined) options.changed(false);
    const { signal } = owner;
    const fail = (detail?: DirectFailureReason) => {
      if (attempt === owner) disconnect("failure", detail);
    };
    const deadline = setTimeout(() => fail("timeout"), OPEN_MS);
    const clearDeadline = () => clearTimeout(deadline);
    signal.addEventListener("abort", clearDeadline, { once: true });
    try {
      await options.beforeConnect?.(lastFailureAt);
      signal.throwIfAborted();
      let promotedLink: DirectLink | null = null;
      const { send, transportMode } = await openChannel(options, signal, fail, (degraded) => {
        if (promotedLink && active === promotedLink && promotedLink.degraded !== degraded) {
          promotedLink.degraded = degraded;
          options.changed(false);
        }
      });
      signal.throwIfAborted();
      const first = await options.verify(send, signal);
      signal.throwIfAborted();
      await waitFor(signal, 350);
      signal.throwIfAborted();
      const second = await options.verify(send, signal);
      signal.throwIfAborted();
      const reference = options.relayLatency();
      // Require consistent improvement across two spaced proofs so jittery NAT paths never flap.
      if (reference !== null && Math.max(first, second) > Math.max(15, reference * 0.95)) {
        disconnect("slower", "slower_than_relay");
        return;
      }
      await options.beforePromotion?.(signal);
      signal.throwIfAborted();
      promotedLink = {
        send,
        rttMs: Math.round((first + second) / 2),
        checkedAt: Date.now(),
        transportMode,
        degraded: false,
      };
      active = promotedLink;
      failures = 0;
      retryAt = 0;
      lastFailureAt = undefined;
      lastFailureReason = undefined;
      slower = false;
      nextBusyCheck = 0;
      schedule(CHECK_MS);
      options.changed(true);
    } catch (error) {
      fail(error instanceof DirectFailureError ? error.reason : undefined);
    } finally {
      signal.removeEventListener("abort", clearDeadline);
      clearDeadline();
    }
  }

  async function check(link: DirectLink, busy = false) {
    if (!attempt || paused || closed || active !== link || checking === link) return;
    clearTimeout(timer);
    timer = undefined;
    checking = link;
    let pending = true;
    const eventAtStart = link.lastEventAt;
    const stalledMs = Math.min(3_000, Math.max(1_000, 3 * link.rttMs, 2 * (options.relayLatency() ?? 0)));
    const stalled = busy
      ? setTimeout(async () => {
          if (paused || active !== link || !pending || link.lastEventAt !== eventAtStart) return;
          const standby = await options.confirmFallback().catch(() => null);
          if (
            active === link &&
            !paused &&
            pending &&
            link.lastEventAt === eventAtStart &&
            standby !== null &&
            slowerThanRelay(stalledMs, standby)
          ) {
            disconnect("failure", "nat_blocked");
          }
        }, stalledMs)
      : undefined;
    try {
      const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(4_000)]);
      const sample = await options.verify(link.send, signal);
      pending = false;
      if (active !== link) return;
      const reference = options.relayLatency();
      const degraded = reference !== null && slowerThanRelay(sample, reference);
      if (degraded && slower) {
        const fallback = await options.confirmFallback();
        if (active !== link) return;
        if (fallback !== null && slowerThanRelay(sample, fallback)) {
          disconnect("slower", "slower_than_relay");
          return;
        }
        slower = false;
      } else {
        slower = degraded;
      }
      link.rttMs = sample;
      link.checkedAt = Date.now();
      schedule(slower ? (busy ? 500 : 2_000) : CHECK_MS);
      options.changed(false);
    } catch {
      if (active === link) disconnect("failure", "nat_blocked");
    } finally {
      pending = false;
      clearTimeout(stalled);
      if (checking === link) checking = null;
      watchSilence(link);
    }
  }

  return {
    get active() {
      // While in transient ICE `disconnected` grace, let new requests route via standby Relay
      // without tearing down the PeerConnection while ICE recovers!
      return active && !active.degraded ? active : null;
    },
    get state(): "active" | "checking" | "retrying" {
      if (active && !active.degraded) return "active";
      return !attempt && lastFailureAt !== undefined ? "retrying" : "checking";
    },
    diagnostics(): DirectPathDiagnostics {
      const state: DirectPathDiagnostics["state"] =
        active && !active.degraded ? "active" : !attempt && lastFailureAt !== undefined ? "retrying" : "checking";
      const relayMs = options.relayLatency();
      return {
        state,
        ...(lastFailureReason ? { reason: lastFailureReason } : {}),
        ...(active ? { transportMode: active.transportMode, directRttMs: active.rttMs } : {}),
        ...(relayMs !== null ? { relayRttMs: Math.round(relayMs) } : {}),
        ...(retryAt > Date.now() ? { retryAt } : {}),
        attemptCount,
      };
    },
    noteEvent(link: DirectLink) {
      if (active !== link || paused) return;
      link.lastEventAt = Date.now();
      watchSilence(link);
    },
    watchRequest(link: DirectLink) {
      if (active !== link || paused || checking || slower || Date.now() < nextBusyCheck) return;
      const relay = options.relayLatency();
      const delay = Math.max(200, link.rttMs * 2, (relay ?? 0) * 1.25 + 20);
      const pending = setTimeout(
        () => {
          if (paused || active !== link || checking || slower || Date.now() < nextBusyCheck) return;
          nextBusyCheck = Date.now() + BUSY_PROBE_COOLDOWN_MS;
          void check(link, true);
        },
        Math.min(delay, 1_500),
      );
      return () => clearTimeout(pending);
    },
    foreground(visible: boolean) {
      if (closed || paused === !visible) return;
      paused = !visible;
      if (paused) {
        stopWatchingEvents();
        clearTimeout(timer);
        timer = undefined;
        if (!active) disconnect("cancel");
      } else {
        schedule(active ? 0 : Math.max(150, retryAt - Date.now()));
      }
    },
    fail(link: DirectLink) {
      if (link === active) disconnect("failure", "nat_blocked");
    },
    retry() {
      if (closed) return;
      failures = 0;
      retryAt = 0;
      if (paused) return;
      if (active) {
        void check(active, true);
      } else if (!attempt) {
        schedule(0);
      }
    },
    close() {
      closed = true;
      disconnect("cancel");
    },
  };
}
