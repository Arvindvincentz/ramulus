import {
  DIRECT_CHANNEL_LABEL,
  DIRECT_STUN_URLS,
  DirectAnswer,
  type DirectFailureReason,
  DirectIceResponse,
  type DirectOffer,
  HostAccessRoutes,
  type HostProofDirectCapabilities,
  type NatMappingProfile,
} from "@ramulus/core";

const RETRY_MS = [15_000, 60_000, 300_000] as const;
const EASY_NAT_RETRY_MS = [8_000, 25_000, 90_000] as const;
const HARD_NAT_PARK_MS = 600_000;
const CHECK_MS = 15_000;
const DIRECT_AUTH_REVALIDATE_MS = 5 * 60_000;
const OPEN_MS = 15_000;
const DIRECT_DISCO_CONFIRM_DELAY_MS = 100;
const DIRECT_PROOF_CONFIRM_DELAY_MS = 350;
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
const DISCO_WINDOW_SIZE = 8;
const slowerThanRelay = (ms: number, relay: number) => ms > relay * 1.25 + 20;

export interface DirectPathDiagnostics {
  state: "active" | "checking" | "retrying" | "unavailable";
  reason?: DirectFailureReason | undefined;
  /** Tailscale `netcheck`-style NAT mapping classification derived from multi-STUN reflexive candidates. */
  natProfile?: NatMappingProfile | undefined;
  transportMode?: "noise" | "dtls-bound" | undefined;
  directRttMs?: number | undefined;
  /** RFC 6298 EWMA RTT variance (jitter) observed on Direct probes, in milliseconds. */
  jitterMs?: number | undefined;
  /** Rolling disco/probe failure rate (0..1) over recent health checks. */
  discoLossRate?: number | undefined;
  /** Number of stalled Direct reads seamlessly rescued by standby Relay hedging. */
  hedgedFallbackCount?: number | undefined;
  relayRttMs?: number | undefined;
  retryAt?: number | undefined;
  attemptCount: number;
}

/**
 * Tailscale `netcheck`-style NAT mapping classifier over gathered ICE candidates.
 * Compares reflexive (`typ srflx`) external IP:port mappings per local `(raddr, rport)` base
 * across multiple STUN servers at zero extra network packet cost:
 * - Same local base mapped to >= 2 distinct external ports => `hard_symmetric` (MappingVariesByDestIP)
 * - Consistent reflexive mapping across STUN servers => `easy` (Endpoint-Independent Mapping)
 * - Gathered `host` candidates with zero `srflx` after gather finished => `udp_blocked`
 * - No candidates observed (or gather aborted early) => `unknown`
 */
export function classifyNatCandidates(candidates: readonly string[], gatherFinished: boolean): NatMappingProfile {
  let hostCount = 0;
  let srflxCount = 0;
  const portsByBase = new Map<string, Set<string>>();
  for (const raw of candidates) {
    const line = raw.trim().replace(/^a=/, "");
    if (!line.startsWith("candidate:")) continue;
    const parts = line.split(/\s+/);
    // RFC 5245: candidate:<foundation> <component> <protocol> <priority> <ip> <port> typ <type> [raddr <ip> rport <port>]
    const proto = parts[2]?.toLowerCase();
    const extIp = parts[4];
    const extPort = parts[5];
    const typIdx = parts.indexOf("typ");
    const candType = typIdx >= 0 ? parts[typIdx + 1]?.toLowerCase() : undefined;
    if (candType === "host") {
      hostCount++;
      continue;
    }
    if (candType !== "srflx" || (proto && proto !== "udp") || !extIp || !extPort) continue;
    srflxCount++;
    const raddrIdx = parts.indexOf("raddr");
    const rportIdx = parts.indexOf("rport");
    const baseIp = raddrIdx >= 0 ? (parts[raddrIdx + 1] ?? "") : "";
    const basePort = rportIdx >= 0 ? (parts[rportIdx + 1] ?? "") : "";
    const baseKey = baseIp && basePort ? `${baseIp}:${basePort}` : "__default__";
    let mapped = portsByBase.get(baseKey);
    if (!mapped) {
      mapped = new Set<string>();
      portsByBase.set(baseKey, mapped);
    }
    mapped.add(`${extIp}:${extPort}`);
  }
  for (const mapped of portsByBase.values()) {
    if (mapped.size >= 2) return "hard_symmetric";
  }
  if (srflxCount > 0) return "easy";
  if (gatherFinished && hostCount > 0) return "udp_blocked";
  return "unknown";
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
  onObservedCandidate?: (candidate: string) => void,
): Promise<{ gatherCompleted: boolean }> {
  signal.throwIfAborted();
  if (pc.iceGatheringState === "complete") return Promise.resolve({ gatherCompleted: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    let srflxTimer: ReturnType<typeof setTimeout> | undefined;
    const capTimer = setTimeout(() => finish(false), trickle ? GATHER_TRICKLE_CAP_MS : GATHER_LEGACY_CAP_MS);

    function finish(gatherCompleted: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(capTimer);
      clearTimeout(srflxTimer);
      if (gatherCompleted || signal.aborted) pc.removeEventListener("icecandidate", onCandidate);
      pc.removeEventListener("icegatheringstatechange", onState);
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(signal.reason);
      else resolve({ gatherCompleted });
    }

    function onAbort() {
      finish(false);
    }

    function onCandidate(ev: Event) {
      const cand = (ev as RTCPeerConnectionIceEvent).candidate;
      if (cand?.candidate) onObservedCandidate?.(cand.candidate);
      if (settled) {
        // A non-trickle negotiation still needs the terminal event to classify gather completion.
        if (trickle || !cand) onLateCandidate(cand?.candidate || null);
        if (!cand) pc.removeEventListener("icecandidate", onCandidate);
        return;
      }
      if (!cand) {
        finish(true);
        return;
      }
      // Early-offer optimization: once the first srflx candidate arrives on trickle-capable Hosts,
      // wait only 100ms for sibling interfaces instead of stalling for full 1200ms gather completion!
      if (trickle && srflxTimer === undefined && /\btyp srflx\b/.test(cand.candidate)) {
        srflxTimer = setTimeout(() => finish(false), SRFLX_GRACE_MS);
      }
    }

    function onState() {
      if (pc.iceGatheringState === "complete") finish(true);
    }

    pc.addEventListener("icecandidate", onCandidate);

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
  onNatProfile: (profile: NatMappingProfile) => void,
): Promise<{
  send: typeof fetch;
  transportMode: "noise" | "dtls-bound";
  discoPing?: (timeoutMs: number) => Promise<number | null>;
}> {
  const pc = new RTCPeerConnection({ iceServers: DIRECT_STUN_URLS.map((urls) => ({ urls })) });
  let disconnectGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let trickleTimer: ReturnType<typeof setTimeout> | undefined;
  let tricklePollTimer: ReturnType<typeof setTimeout> | undefined;
  let tricklePollDelayMs = 100;
  let trickleInFlight = false;
  let remoteEndOfCandidates = false;
  const clearDisconnectGrace = () => {
    if (disconnectGraceTimer !== undefined) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
  };
  const clearTricklePoll = () => {
    if (tricklePollTimer !== undefined) {
      clearTimeout(tricklePollTimer);
      tricklePollTimer = undefined;
    }
  };
  const cleanup = () => {
    clearDisconnectGrace();
    if (trickleTimer !== undefined) {
      clearTimeout(trickleTimer);
      trickleTimer = undefined;
    }
    clearTricklePoll();
    pc.close();
  };
  signal.addEventListener("abort", cleanup, { once: true });

  pc.addEventListener("iceconnectionstatechange", () => {
    const st = pc.iceConnectionState;
    if (st === "connected" || st === "completed") {
      clearDisconnectGrace();
      clearTricklePoll();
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
  let localEndAcknowledged = false;
  const pendingRemoteAcknowledgements: string[] = [];
  const appliedRemoteCandidates = new Set<string>();

  const scheduleTricklePoll = (delayMs = tricklePollDelayMs) => {
    if (
      !trickle ||
      !activeSessionId ||
      signal.aborted ||
      remoteEndOfCandidates ||
      pc.iceConnectionState === "connected" ||
      pc.iceConnectionState === "completed"
    )
      return;
    if (tricklePollTimer !== undefined) return;
    tricklePollTimer = setTimeout(() => {
      tricklePollTimer = undefined;
      void flushTrickle();
    }, delayMs);
  };

  const flushTrickle = async () => {
    if (trickleTimer !== undefined) {
      clearTimeout(trickleTimer);
      trickleTimer = undefined;
    }
    if (!trickle || !activeSessionId || signal.aborted || remoteEndOfCandidates || trickleInFlight) return;
    const batch = pendingTrickle.splice(0, 32);
    const endOfCandidates = pc.iceGatheringState === "complete";
    if (endOfCandidates) localEndSent = true;
    const announceLocalEnd = localEndSent && !localEndAcknowledged;
    const acknowledgedCandidates = pendingRemoteAcknowledgements.slice(0, 8);
    const retryBatch = () => {
      if (!signal.aborted && batch.length > 0) pendingTrickle.unshift(...batch);
      tricklePollDelayMs = 100;
      scheduleTricklePoll(150);
    };
    trickleInFlight = true;
    try {
      const res = await options.relay(options.origin + HostAccessRoutes.directIce, {
        method: "POST",
        headers: { ...options.headers, "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: activeSessionId,
          instanceId: options.instanceId,
          grantId: options.grantId,
          candidates: batch,
          ...(acknowledgedCandidates.length > 0 ? { receivedCandidates: acknowledgedCandidates } : {}),
          ...(announceLocalEnd ? { endOfCandidates: true } : {}),
        }),
        signal,
        credentials: "omit",
        redirect: "error",
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        retryBatch();
        return;
      }
      const parsed = DirectIceResponse.safeParse(await res.json().catch(() => null));
      if (!parsed.success || signal.aborted) {
        retryBatch();
        return;
      }
      if (acknowledgedCandidates.length > 0) {
        pendingRemoteAcknowledgements.splice(0, acknowledgedCandidates.length);
      }
      if (announceLocalEnd) localEndAcknowledged = true;
      remoteEndOfCandidates = parsed.data.endOfCandidates === true;
      tricklePollDelayMs = parsed.data.candidates.length > 0 ? 100 : Math.min(500, tricklePollDelayMs * 2);
      for (const candidate of parsed.data.candidates) {
        if (appliedRemoteCandidates.has(candidate)) {
          if (!pendingRemoteAcknowledgements.includes(candidate)) pendingRemoteAcknowledgements.push(candidate);
          continue;
        }
        try {
          await pc.addIceCandidate({ candidate, sdpMid: "0", sdpMLineIndex: 0 });
          appliedRemoteCandidates.add(candidate);
          if (!pendingRemoteAcknowledgements.includes(candidate)) pendingRemoteAcknowledgements.push(candidate);
        } catch {
          // Keep an unsupported candidate unacknowledged so a transient parser failure can be retried.
        }
      }
      scheduleTricklePoll();
    } catch {
      /* Retry the exact batch so a transient signaling failure cannot discard a required candidate. */
      retryBatch();
    } finally {
      trickleInFlight = false;
    }
  };

  const observedCandidates: string[] = [];
  let gatherFinished = false;
  const updateNatProfile = () => {
    const profile = classifyNatCandidates(observedCandidates, gatherFinished);
    if (profile !== "unknown") onNatProfile(profile);
  };
  const enqueueLateCandidate = (candidate: string | null) => {
    if (candidate) {
      pendingTrickle.push(candidate);
      observedCandidates.push(candidate);
    } else {
      gatherFinished = true;
    }
    updateNatProfile();
    if (activeSessionId && trickleTimer === undefined && !signal.aborted) {
      trickleTimer = setTimeout(() => void flushTrickle(), TRICKLE_BATCH_MS);
    }
  };

  const offer = await pc.createOffer();
  signal.throwIfAborted();
  await pc.setLocalDescription(offer);
  const { gatherCompleted } = await gatherInitialCandidates(pc, signal, trickle, enqueueLateCandidate, (cand) => {
    observedCandidates.push(cand);
    updateNatProfile();
  });
  signal.throwIfAborted();

  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new DirectFailureError("signaling_error", "Missing direct offer");
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("a=candidate:")) observedCandidates.push(line);
  }
  if (gatherCompleted || pc.iceGatheringState === "complete") gatherFinished = true;
  updateNatProfile();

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
    // Poll even when this side has no new candidates. The Host may finish gathering
    // its final srflx/relay candidate after the offer response has already returned.
    void flushTrickle();
  }
  await waitFor(signal, undefined, { target: dc, event: "open", ready: () => dc.readyState === "open" });
  if (pc.sctp && pc.sctp.maxMessageSize > 0 && pc.sctp.maxMessageSize < 16 * 1024) {
    throw new DirectFailureError("nat_blocked", "Direct channel messages too small");
  }

  const relayTransport = await import("@ramulus/relay-transport");
  const pingFn = Object.hasOwn(relayTransport, "pingDirectMuxFetch") ? relayTransport.pingDirectMuxFetch : undefined;
  const makeDiscoPing = (sendFn: typeof fetch) =>
    typeof pingFn === "function" ? (timeoutMs: number) => pingFn(sendFn, timeoutMs) : undefined;
  if (answer.mode === "dtls-bound" && answer.channelBinding && clientBinding) {
    const send = await relayTransport.createDirectMuxFetch(options.relay, dc, signal, () => close("nat_blocked"), {
      localBinding: clientBinding,
      expectedRemoteBinding: answer.channelBinding,
      ...(pc.sctp?.maxMessageSize ? { maxMessageSize: pc.sctp.maxMessageSize } : {}),
    });
    const discoPing = makeDiscoPing(send);
    return { send, transportMode: "dtls-bound", ...(discoPing ? { discoPing } : {}) };
  }
  const send = await relayTransport.createDirectFetch(options.relay, dc, signal, () => close("nat_blocked"));
  const discoPing = makeDiscoPing(send);
  return { send, transportMode: "noise", ...(discoPing ? { discoPing } : {}) };
}

interface DirectLink {
  send: typeof fetch;
  rttMs: number;
  srttMs: number;
  jitterMs: number;
  checkedAt: number;
  lastAuthAt: number;
  transportMode: "noise" | "dtls-bound";
  discoPing?: ((timeoutMs: number) => Promise<number | null>) | undefined;
  degraded: boolean;
  lastEventAt?: number;
}

/** One foreground negotiation per verified route. A pending upgrade owns no
 * application requests. Losing it leaves the original Relay session intact. */
export function createDirectPath(options: Options) {
  let active: DirectLink | null = null;
  let attempt: AbortController | undefined;
  let connectingPromise: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let attemptCount = 0;
  let retryAt = 0;
  let lastFailureAt: number | undefined;
  let lastFailureReason: DirectFailureReason | undefined;
  let natProfile: NatMappingProfile = "unknown";
  let hedgedFallbackCount = 0;
  const probeOutcomes: boolean[] = [];
  let nextRecovery = 0;
  let paused = true;
  let closed = false;
  let slower = false;
  let checking: DirectLink | null = null;
  let nextBusyCheck = 0;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;

  function recordProbeOutcome(ok: boolean) {
    probeOutcomes.push(ok);
    if (probeOutcomes.length > DISCO_WINDOW_SIZE) probeOutcomes.shift();
  }

  function currentDiscoLossRate(): number | undefined {
    if (probeOutcomes.length === 0) return undefined;
    const lost = probeOutcomes.filter((ok) => !ok).length;
    return Math.round((lost / probeOutcomes.length) * 100) / 100;
  }

  function refineFailureReason(detail?: DirectFailureReason): DirectFailureReason {
    if (detail && detail !== "nat_blocked" && detail !== "timeout") return detail;
    if (natProfile === "udp_blocked") return "udp_blocked";
    if (natProfile === "hard_symmetric") return "symmetric_nat";
    return detail ?? "nat_blocked";
  }

  function nextBackoffMs(recover: boolean): number {
    if (recover) return RECOVERY_RETRY_MS;
    // Tailscale netcheck optimization: park direct retries on confirmed symmetric NAT or UDP-blocked
    // networks until a network roam (`roamReset()`) or manual user retry avoids battery & relay waste.
    if (natProfile === "hard_symmetric" || natProfile === "udp_blocked") {
      failures++;
      return HARD_NAT_PARK_MS;
    }
    const table = natProfile === "easy" ? EASY_NAT_RETRY_MS : RETRY_MS;
    return table[Math.min(failures++, table.length - 1)] ?? 300_000;
  }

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
      lastFailureReason = reason === "slower" ? "slower_than_relay" : refineFailureReason(detail);
      // An established channel may have lost a transient mapping. Try once
      // soon, then respect the normal backoff even if the link keeps flapping.
      const recover = handoff && reason === "failure" && !paused && lastFailureAt >= nextRecovery;
      if (recover) nextRecovery = lastFailureAt + RECOVERY_COOLDOWN_MS;
      const delay = nextBackoffMs(recover);
      const wait = Math.round(delay * (1 + Math.random() * 0.2));
      retryAt = lastFailureAt + wait;
      schedule(wait);
    }
    if (!closed && (handoff || retry)) options.changed(handoff);
  }

  async function connectOnce() {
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
      const { send, transportMode, discoPing } = await openChannel(
        options,
        signal,
        fail,
        (degraded) => {
          if (promotedLink && active === promotedLink && promotedLink.degraded !== degraded) {
            promotedLink.degraded = degraded;
            options.changed(false);
          }
        },
        (profile) => {
          if (natProfile !== profile) {
            natProfile = profile;
            options.changed(false);
          }
        },
      );
      signal.throwIfAborted();
      const first = await options.verify(send, signal);
      signal.throwIfAborted();
      await waitFor(signal, discoPing ? DIRECT_DISCO_CONFIRM_DELAY_MS : DIRECT_PROOF_CONFIRM_DELAY_MS);
      signal.throwIfAborted();
      // Tailscale's Disco path uses a lightweight authenticated ping after the
      // first proof. Keep the full second proof for older direct transports.
      const second = discoPing ? await discoPing(3_500) : null;
      const secondRtt = second ?? (await options.verify(send, signal));
      signal.throwIfAborted();
      const reference = options.relayLatency();
      // Require consistent improvement across two spaced proofs so jittery NAT paths never flap.
      if (reference !== null && Math.max(first, secondRtt) > Math.max(15, reference * 0.95)) {
        disconnect("slower", "slower_than_relay");
        return;
      }
      await options.beforePromotion?.(signal);
      signal.throwIfAborted();
      const now = Date.now();
      promotedLink = {
        send,
        rttMs: Math.round((first + secondRtt) / 2),
        srttMs: Math.round((first + secondRtt) / 2),
        jitterMs: Math.round(Math.abs(secondRtt - first) / 2),
        checkedAt: now,
        lastAuthAt: now,
        transportMode,
        discoPing,
        degraded: false,
      };
      active = promotedLink;
      recordProbeOutcome(true);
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

  /**
   * Starts one direct negotiation and exposes the in-flight promise to callers
   * such as the inline "Retry direct" action. Scheduled background attempts keep
   * using the same single-flight promise, so a manual retry never creates two
   * simultaneous ICE handshakes.
   */
  function connect(): Promise<void> {
    if (connectingPromise) return connectingPromise;
    const run = connectOnce();
    connectingPromise = run;
    void run.then(
      () => {
        if (connectingPromise === run) connectingPromise = null;
      },
      () => {
        if (connectingPromise === run) connectingPromise = null;
      },
    );
    return run;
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
            recordProbeOutcome(false);
            disconnect("failure", "nat_blocked");
          }
        }, stalledMs)
      : undefined;
    try {
      const now = Date.now();
      const authFresh = now - link.lastAuthAt < DIRECT_AUTH_REVALIDATE_MS;
      // Tailscale `disco`-style lightweight binary PING/PONG on established DTLS-bound channels
      // avoids full HTTP + Ed25519 proof overhead on every 15s check while still re-validating auth every 5 min.
      let sample: number | null = null;
      if (authFresh && link.discoPing) {
        sample = await link.discoPing(3_500);
      }
      if (sample === null) {
        const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(4_000)]);
        sample = await options.verify(link.send, signal);
        link.lastAuthAt = Date.now();
      }
      pending = false;
      if (active !== link) return;
      recordProbeOutcome(true);
      // RFC 6298 SRTT & RTTVAR update
      const delta = Math.abs(link.srttMs - sample);
      link.jitterMs = Math.round(link.jitterMs * 0.75 + delta * 0.25);
      link.srttMs = Math.round(link.srttMs * 0.875 + sample * 0.125);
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
      recordProbeOutcome(false);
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
      const loss = currentDiscoLossRate();
      return {
        state,
        ...(lastFailureReason ? { reason: lastFailureReason } : {}),
        ...(natProfile !== "unknown" ? { natProfile } : {}),
        ...(active
          ? { transportMode: active.transportMode, directRttMs: active.rttMs, jitterMs: active.jitterMs }
          : {}),
        ...(loss !== undefined ? { discoLossRate: loss } : {}),
        ...(hedgedFallbackCount > 0 ? { hedgedFallbackCount } : {}),
        ...(relayMs !== null ? { relayRttMs: Math.round(relayMs) } : {}),
        ...(retryAt > Date.now() ? { retryAt } : {}),
        attemptCount,
      };
    },
    noteHedgedFallback(link: DirectLink) {
      hedgedFallbackCount++;
      if (active === link && !paused && !checking) {
        void check(link, true);
      } else {
        options.changed(false);
      }
    },
    roamReset() {
      if (closed) return;
      // Network interface changed (Wi-Fi <-> 5G / VPN / wake): clear stale NAT classification & park timer.
      natProfile = "unknown";
      failures = 0;
      retryAt = 0;
      lastFailureReason = undefined;
      if (!paused && !active && !attempt) {
        schedule(150);
      }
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
    retry(): Promise<void> {
      if (closed) return Promise.resolve();
      failures = 0;
      retryAt = 0;
      if (paused) return Promise.resolve();
      if (active) {
        return check(active, true);
      }
      clearTimeout(timer);
      timer = undefined;
      return connect();
    },
    close() {
      closed = true;
      disconnect("cancel");
    },
  };
}
