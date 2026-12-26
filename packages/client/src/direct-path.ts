import {
  DIRECT_CHANNEL_LABEL,
  DIRECT_STUN_URLS,
  DirectAnswer,
  type DirectFailureReason,
  type DirectOffer,
  HostAccessRoutes,
  type HostProofDirectCapabilities,
  type NatMappingProfile,
  peerIceSdp,
} from "@ramulus/core";
import type { BinaryChannel } from "@ramulus/relay-transport";
import { createIceExchange } from "./direct-ice.ts";

type RtcEvents = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/** One ordered channel on the same authenticated Relay identity used for
 * signaling. Platform-specific creation and byte conversion stay in the shell. */
export interface DirectRtc {
  relay: typeof fetch;
  pc: RtcEvents & {
    readonly iceGatheringState: string;
    readonly iceConnectionState: string;
    readonly connectionState: string;
    readonly localDescription: { sdp: string } | null;
    readonly sctp: { maxMessageSize: number } | null;
    addIceCandidate(candidate: { candidate: string; sdpMid: string; sdpMLineIndex: number }): Promise<void>;
    setRemoteDescription(description: { type: "answer"; sdp: string }): Promise<void>;
    close(): void | Promise<void>;
  };
  dc: RtcEvents & { readonly readyState: string };
  channel: BinaryChannel;
  prepareOffer(signal: AbortSignal, trickle?: boolean): Promise<void>;
}

const RETRY_MS = [15_000, 60_000, 300_000] as const;
const EASY_NAT_RETRY_MS = [8_000, 25_000, 90_000] as const;
const STUN_RECHECK_MS = 30_000;
const HARD_NAT_PARK_MS = 600_000;
const CHECK_MS = 15_000;
const DIRECT_AUTH_REVALIDATE_MS = 5 * 60_000;
const OPEN_MS = 15_000;
const REPORT_STAGE_AFTER_MS = 500;
const DIRECT_DISCO_CONFIRM_DELAY_MS = 100;
const DIRECT_PROOF_CONFIRM_DELAY_MS = 350;
const GATHER_TRICKLE_CAP_MS = 450;
const GATHER_LEGACY_CAP_MS = 1_100;
const SRFLX_GRACE_MS = 100;
const CANDIDATE_QUIET_MS = 2_500;
const DISCONNECTED_GRACE_MS = 6_000;
const BUSY_PROBE_COOLDOWN_MS = 5_000;
const EVENT_GAP_MS = 2_000;
const RECENT_EVENTS_MS = 8_000;
const RECOVERY_RETRY_MS = 2_500;
const RECOVERY_COOLDOWN_MS = 60_000;
const DISCO_WINDOW_SIZE = 8;
const directRttLimit = (reference: number | null) => (reference === null ? Infinity : Math.max(15, reference * 0.95));
const usableRtt = (ms: number) => Number.isFinite(ms) && ms >= 0;
const slowerThanRelay = (ms: number, relay: number) => ms > relay * 1.25 + 20;

// Scheduling evidence only. Do not infer reachability or NAT type from a
// hidden related address, a local interface name, or a TCP candidate.
function hasMappingPair(local: readonly string[], remote: Set<string>) {
  function families(lines: Iterable<string>) {
    const result = new Set<number>();
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts[2]?.toLowerCase() !== "udp" || !/^[1-9]\d{0,4}$/.test(parts[5] ?? "") || Number(parts[5]) > 65535)
        continue;
      const address = parts[4] ?? "";
      if (parts[7] === "srflx" && address) result.add(address.includes(":") ? 6 : 4);
      else if (parts[7] === "host" && /^[23][\da-f]{3}:/i.test(address)) result.add(6);
    }
    return result;
  }
  const ours = families(local);
  return [...families(remote)].some((family) => ours.has(family));
}

type DirectStage = "authorizing" | "gathering" | "signaling" | "connecting" | "verifying" | "switching";

export interface DirectPathDiagnostics {
  state: "active" | "checking" | "retrying" | "unavailable";
  /** A sustained setup step, the step that timed out, or an interrupted channel being rechecked. */
  stage?: DirectStage | "recovering" | undefined;
  /** This sibling Host is idle. No Direct negotiation or retry timer is running. */
  idle?: boolean | undefined;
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
 * Compare UDP reflexive mappings per visible local endpoint and component.
 * ICE may deduplicate candidates and omit the STUN destination, so these
 * are scheduling hints. Only different mappings on a known common base
 * suggest a hard NAT. A single known mapping keeps ordinary easy retries.
 */
export function classifyNatCandidates(candidates: readonly string[], gatherFinished: boolean): NatMappingProfile {
  let hostCount = 0;
  let hasGlobalIpv6 = false;
  let srflxCount = 0;
  const portsByBase = new Map<string, Set<string>>();
  let hasVisibleBase = false;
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
    if (proto !== "udp" || !extIp || !extPort || !/^[1-9]\d{0,4}$/.test(extPort) || Number(extPort) > 65535) continue;
    if (candType === "host") {
      hostCount++;
      if (/^[23][\da-f]{3}:/i.test(extIp)) hasGlobalIpv6 = true;
      continue;
    }
    if (candType !== "srflx") continue;
    srflxCount++;
    const raddrIdx = parts.indexOf("raddr");
    const rportIdx = parts.indexOf("rport");
    const baseIp = raddrIdx >= 0 ? (parts[raddrIdx + 1] ?? "") : "";
    const basePort = rportIdx >= 0 ? (parts[rportIdx + 1] ?? "") : "";
    // Browsers may redact both related addresses and ports. Distinct
    // interfaces with hidden bases are not evidence of symmetric mapping.
    if (!baseIp || !/^[1-9]\d{0,4}$/.test(basePort) || Number(basePort) > 65535) continue;
    // A native wildcard socket has a real bound port and a common ICE
    // foundation for all its STUN results. Never group placeholder ports
    // or unrelated foundations on the strength of a wildcard alone.
    const wildcard = baseIp === "0.0.0.0" || baseIp === "::" || baseIp === "0:0:0:0:0:0:0:0";
    if (wildcard && (basePort === "9" || parts[0] === "candidate:")) continue;
    if (!wildcard) hasVisibleBase = true;
    const baseKey = `${parts[1]}/${baseIp}:${basePort}/${wildcard ? parts[0] : ""}`;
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
  if (srflxCount > 0) return hasVisibleBase ? "easy" : "unknown";
  // No server-reflexive candidate is expected on some public IPv6 paths.
  if (gatherFinished && hostCount > 0 && !hasGlobalIpv6) return "udp_blocked";
  return "unknown";
}

export interface UdpPeerLink {
  send: typeof fetch;
  transportMode: "noise";
  discoPing: (timeoutMs: number) => Promise<number | null>;
  standbyPing: (timeoutMs: number) => Promise<number>;
  waitForIdle?: () => Promise<void> | undefined;
}

interface Options {
  browserRelay?: string;
  createNativeRtc?: () => DirectRtc;
  hasPeerUdp?: () => boolean;
  openPeerRelay?: ((signal: AbortSignal, close: () => void) => Promise<UdpPeerLink>) | undefined;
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
  until?: { target: RtcEvents; event: string; ready: () => boolean },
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
  pc: DirectRtc["pc"],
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

    function detach() {
      pc.removeEventListener("icecandidate", onCandidate);
      pc.removeEventListener("icegatheringstatechange", onState);
      signal.removeEventListener("abort", onAbort);
    }

    function finish(gatherCompleted: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(capTimer);
      clearTimeout(srflxTimer);
      if (gatherCompleted || signal.aborted) detach();
      if (signal.aborted) reject(signal.reason);
      else resolve({ gatherCompleted });
    }

    function onAbort() {
      if (settled) detach();
      else finish(false);
    }

    function onCandidate(ev: Event) {
      const cand = (ev as RTCPeerConnectionIceEvent).candidate;
      if (cand?.candidate) onObservedCandidate?.(cand.candidate);
      if (settled) {
        // A non-trickle negotiation still needs the terminal event to classify gather completion.
        if (trickle || !cand) onLateCandidate(cand?.candidate || null);
        if (!cand) detach();
        return;
      }
      if (!cand) {
        finish(true);
        return;
      }
      // Give other interfaces a short chance to join the initial offer.
      if (
        trickle &&
        srflxTimer === undefined &&
        (/\btyp srflx\b/.test(cand.candidate) || /^candidate:\S+ \d+ udp \d+ [23][\da-f]{3}:/i.test(cand.candidate))
      ) {
        srflxTimer = setTimeout(() => finish(false), SRFLX_GRACE_MS);
      }
    }

    function onState() {
      if (pc.iceGatheringState !== "complete") return;
      if (settled) {
        // Some adapters end gathering with only the state event.
        detach();
        onLateCandidate(null);
      } else finish(true);
    }

    pc.addEventListener("icecandidate", onCandidate);

    pc.addEventListener("icegatheringstatechange", onState);
    signal.addEventListener("abort", onAbort, { once: true });
    // A native offer can already contain a public mapping. Keep observing
    // late candidates without waiting for another gathering event.
    if (
      trickle &&
      /^a=candidate:\S+ \d+ udp \d+ (?:[23][\da-f]{3}:|.*\btyp srflx\b)/im.test(pc.localDescription?.sdp ?? "")
    )
      finish(false);
  });
}

function browserDirectRtc(relay: typeof fetch): DirectRtc {
  const pc = new RTCPeerConnection({ iceServers: DIRECT_STUN_URLS.map((urls) => ({ urls })) });
  const dc = pc.createDataChannel(DIRECT_CHANNEL_LABEL, { ordered: true });
  dc.binaryType = "arraybuffer";
  return {
    relay,
    pc,
    dc,
    channel: dc,
    async prepareOffer(signal) {
      const offer = await pc.createOffer();
      signal.throwIfAborted();
      await pc.setLocalDescription(offer);
    },
  };
}

// Paired WSS session exchanges SDP + optional batched trickle ICE candidates.
// Negotiates zero-double-crypto DTLS-bound framing on capable Hosts, falling back cleanly to Noise XX.
async function openChannel(
  options: Options,
  signal: AbortSignal,
  stage: (value: DirectStage) => void,
  close: (reason?: DirectFailureReason) => void,
  onTransientDegraded: (degraded: boolean) => void,
  onNatProfile: (profile: NatMappingProfile) => void,
  onStalledIce: () => void,
  onFallback: (reason: "symmetric" | "no_pair" | "legacy") => void,
): Promise<{
  send: typeof fetch;
  transportMode: "noise" | "dtls-bound";
  discoPing?: (timeoutMs: number) => Promise<number | null>;
  standbyPing?: never;
  waitForIdle: () => Promise<void> | undefined;
}> {
  const { pc, dc, channel, relay, prepareOffer } = options.createNativeRtc?.() ?? browserDirectRtc(options.relay);
  let disconnectGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let refreshAfter: number | undefined;
  let exchange: ReturnType<typeof createIceExchange> | undefined;
  const stopDiscovery = () => {
    clearTimeout(refresh);
    exchange?.close();
  };
  const clearDisconnectGrace = () => {
    if (disconnectGraceTimer !== undefined) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
  };
  const cleanup = () => {
    clearDisconnectGrace();
    stopDiscovery();
    void Promise.resolve(pc.close()).catch(() => {});
  };
  signal.addEventListener("abort", cleanup, { once: true });

  pc.addEventListener("iceconnectionstatechange", () => {
    const st = pc.iceConnectionState;
    if (st === "connected" || st === "completed") {
      clearDisconnectGrace();
      // The native adapter may emit "completed" on the empty checklist
      // before it has a remote description. It still needs the exchange.
      if (refreshAfter !== undefined) stopDiscovery();
      onTransientDegraded(false);
    } else if (st === "disconnected") {
      // Keep the mapping across short mobile stalls. The standby carries
      // new work while ICE checks the original address pair.
      onTransientDegraded(true);
      if (disconnectGraceTimer === undefined) {
        disconnectGraceTimer = setTimeout(() => {
          disconnectGraceTimer = undefined;
          if (!signal.aborted && pc.iceConnectionState !== "connected" && pc.iceConnectionState !== "completed") {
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

  dc.addEventListener("close", () => close("nat_blocked"), { once: true });
  dc.addEventListener("error", () => close("nat_blocked"), { once: true });

  const trickle = Boolean(options.capabilities?.trickleIce);
  const wantDtlsBound = Boolean(options.capabilities?.dtlsBound);
  const clientBinding = wantDtlsBound ? randomBase64Url(32) : undefined;
  const observedRemote = new Set<string>();
  function noteRemote(line: string) {
    if (observedRemote.size < 64 && /^(?:a=)?candidate:/.test(line)) observedRemote.add(line);
  }
  const checkingIce = () =>
    !signal.aborted &&
    dc.readyState !== "open" &&
    (pc.iceConnectionState === "checking" || pc.iceConnectionState === "new");
  // Arm from the last acknowledged progress, including exchanges that
  // finished *after* the initial refresh window. Never interrupt DTLS.
  function planRefresh(lastProgress: number, requirePeer = false) {
    clearTimeout(refresh);
    if (refreshAfter === undefined || !checkingIce()) return;
    const due = Math.max(refreshAfter, lastProgress + CANDIDATE_QUIET_MS);
    refresh = setTimeout(
      () => {
        if (checkingIce() && (!requirePeer || options.hasPeerUdp?.())) onStalledIce();
      },
      Math.max(0, due - Date.now()),
    );
  }

  const observedCandidates: string[] = [];
  let gatherFinished = false;
  const updateNatProfile = () => {
    const profile = classifyNatCandidates(observedCandidates, gatherFinished);
    if (profile !== "unknown") onNatProfile(profile);
    if (profile === "hard_symmetric" && classifyNatCandidates([...observedRemote], false) === "hard_symmetric")
      onFallback("symmetric");
  };
  let remoteMid = "0";
  const legacy = () => {
    // A mixed-version pair can still connect on the original SDP. If
    // it stalls, gather a complete offer for the next authorized attempt.
    exchange?.close();
    onFallback("legacy");
    planRefresh(Date.now());
  };
  if (trickle) {
    exchange = createIceExchange({
      signal,
      relayLatency: options.relayLatency,
      localComplete: () => gatherFinished || pc.iceGatheringState === "complete",
      send: (batch, requestSignal) =>
        options.relay(options.origin + HostAccessRoutes.directIce, {
          method: "POST",
          headers: { ...options.headers, "content-type": "application/json" },
          body: JSON.stringify(batch),
          signal: requestSignal,
          credentials: "omit",
          redirect: "error",
        }),
      async apply(candidate) {
        await pc.addIceCandidate({ candidate, sdpMid: remoteMid, sdpMLineIndex: 0 });
        noteRemote(candidate);
        updateNatProfile();
      },
      onComplete(lastProgress) {
        if (!checkingIce()) return;
        if (!hasMappingPair(observedCandidates, observedRemote)) {
          // LAN and peer-reflexive checks may still succeed. Give an eligible
          // relay a head start without discarding the original sockets.
          onFallback("no_pair");
          return;
        }
        planRefresh(lastProgress);
      },
      onUnsupported: legacy,
      onRejected: () => close("signaling_error"),
    });
  }
  const enqueueLateCandidate = (candidate: string | null) => {
    if (candidate && exchange?.accepting) clearTimeout(refresh);
    if (!candidate) gatherFinished = true;
    updateNatProfile();
    exchange?.enqueue(candidate);
  };

  stage("gathering");
  await prepareOffer(signal, trickle);
  signal.throwIfAborted();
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
  stage("signaling");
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
  stage("connecting");
  await pc.setRemoteDescription({ type: answer.type, sdp: answer.sdp });
  signal.throwIfAborted();
  for (const line of answer.sdp.split(/\r?\n/)) noteRemote(line);
  updateNatProfile();
  const now = Date.now();
  refreshAfter = now + Math.max(3_200, (options.relayLatency() ?? 0) * 8);
  if (exchange && answer.sessionId) {
    remoteMid = /^a=mid:(\S+)/m.exec(answer.sdp)?.[1] ?? "0";
    exchange.start({ sessionId: answer.sessionId, instanceId: options.instanceId, grantId: options.grantId });
  } else if (exchange) legacy();
  else planRefresh(now, true);
  try {
    await waitFor(signal, undefined, { target: dc, event: "open", ready: () => dc.readyState === "open" });
  } finally {
    clearTimeout(refresh);
  }
  if (pc.sctp && pc.sctp.maxMessageSize > 0 && pc.sctp.maxMessageSize < 16 * 1024) {
    throw new DirectFailureError("nat_blocked", "Direct channel messages too small");
  }

  const relayTransport = await import("@ramulus/relay-transport");
  const pingFn = Object.hasOwn(relayTransport, "pingDirectMuxFetch") ? relayTransport.pingDirectMuxFetch : undefined;
  const onIdle = Object.hasOwn(relayTransport, "waitForDirectMuxIdle")
    ? relayTransport.waitForDirectMuxIdle
    : undefined;
  const makeDiscoPing = (sendFn: typeof fetch) =>
    typeof pingFn === "function" ? (timeoutMs: number) => pingFn(sendFn, timeoutMs) : undefined;
  if (answer.mode === "dtls-bound" && answer.channelBinding && clientBinding) {
    const send = await relayTransport.createDirectMuxFetch(relay, channel, signal, () => close("nat_blocked"), {
      localBinding: clientBinding,
      expectedRemoteBinding: answer.channelBinding,
      // SCTP limits alone say nothing about the Host's application frame cap.
      maxMessageSize: Math.min(pc.sctp?.maxMessageSize || 16 * 1024, answer.maxReceiveFrameBytes ?? 16 * 1024),
    });
    const discoPing = makeDiscoPing(send);
    return {
      send,
      transportMode: "dtls-bound",
      waitForIdle: () => onIdle?.(send),
      ...(discoPing ? { discoPing } : {}),
    };
  }
  const send = await relayTransport.createDirectFetch(relay, channel, signal, () => close("nat_blocked"));
  const discoPing = makeDiscoPing(send);
  return { send, transportMode: "noise", waitForIdle: () => onIdle?.(send), ...(discoPing ? { discoPing } : {}) };
}

interface DirectLink {
  send: typeof fetch;
  rttMs: number;
  srttMs: number;
  jitterMs: number;
  checkedAt: number;
  lastAuthAt: number;
  /** A Host's response budget applies only to the channel carrying that response. */
  metered?: boolean;
  transportMode: "noise" | "dtls-bound";
  discoPing?: ((timeoutMs: number) => Promise<number | null>) | undefined;
  waitForIdle?: (() => Promise<void> | undefined) | undefined;
  degraded: boolean;
  /** A proven standby owns new requests while this channel revalidates. */
  recovering: boolean;
  lastEventAt?: number;
}

/** One foreground negotiation per verified route. A pending upgrade owns no
 * application requests. Losing it leaves the original Relay session intact. */
function createSinglePath(options: Options, retire: (link: DirectLink, controller: AbortController) => void) {
  let active: DirectLink | null = null;
  let attempt: AbortController | undefined;
  let connectingPromise: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let attemptCount = 0;
  let retryAt = 0;
  let lastFailureAt: number | undefined;
  let lastFailureReason: DirectFailureReason | undefined;
  let stage: DirectStage | undefined;
  let natProfile: NatMappingProfile = "unknown";
  let fallbackHint: "symmetric" | "no_pair" | "legacy" | undefined;
  let completeOffer = false;
  let hedgedFallbackCount = 0;
  const probeOutcomes: boolean[] = [];
  let nextRecovery = 0;
  let roamProbe: DirectLink | null = null;
  let nextIceRefresh = 0;
  let paused = true;
  let closed = false;
  let slower = false;
  let checking: DirectLink | null = null;
  let echoPending: DirectLink | null = null;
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
    // Missing STUN replies do not explain a slow Host response or a write
    // still in progress on an already verified channel.
    if (detail === "timeout" && stage !== "connecting") return detail;
    if (natProfile === "udp_blocked") return "udp_blocked";
    if (natProfile === "hard_symmetric") return "symmetric_nat";
    return detail ?? "nat_blocked";
  }

  function nextBackoffMs(recover: boolean): number {
    if (recover) return RECOVERY_RETRY_MS;
    // A missed STUN reply can be transient. Allow one foreground recheck
    // before parking. Explicit varying mappings need no such confirmation.
    if (natProfile === "udp_blocked" && failures === 0) {
      failures++;
      return STUN_RECHECK_MS;
    }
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

  function disconnect(reason: "failure" | "slower" | "cancel" | "refresh" | "retire", detail?: DirectFailureReason) {
    const old = attempt;
    const previous = active;
    const lostAfterRoam = previous !== null && previous === roamProbe;
    roamProbe = null;
    const handoff = !!previous && !previous.recovering;
    const retry = reason !== "cancel" && reason !== "retire";
    stopWatchingEvents();
    active = null;
    attempt = undefined;
    if (detail !== "timeout" || previous || reason === "refresh") stage = undefined;
    clearTimeout(timer);
    timer = undefined;
    if (old && previous && (reason === "slower" || reason === "retire")) retire(previous, old);
    else old?.abort(new Error("Relay channel disconnected"));
    if (retry) {
      lastFailureAt = Date.now();
      // A fresh ICE checklist after late candidates is still a check. Avoid
      // flashing a failed attempt and a retry button during the short reset.
      lastFailureReason =
        reason === "refresh" ? undefined : reason === "slower" ? "slower_than_relay" : refineFailureReason(detail);
      // An established channel may have lost a transient mapping. Try once
      // soon, then respect the normal backoff even if the link keeps flapping.
      // Background tabs never dial. Let the recovery delay elapse while
      // hidden so foregrounding does not add a full failed-dial backoff.
      const recover = previous !== null && reason === "failure" && lastFailureAt >= nextRecovery;
      if (recover) nextRecovery = lastFailureAt + RECOVERY_COOLDOWN_MS;
      // A failed probe immediately after an interface change already has a
      // reason to regather. Keep the ordinary recovery cooldown for flaps.
      const delay = reason === "refresh" || (recover && lostAfterRoam) ? 150 : nextBackoffMs(recover);
      const wait = Math.round(delay * (1 + Math.random() * 0.2));
      retryAt = lastFailureAt + wait;
      schedule(wait);
    }
    // A pending route proof can outlive its aborted owner. It must not
    // swallow the next scheduled attempt when the deadline fires.
    connectingPromise = null;
    if (!closed && (handoff || retry)) options.changed(handoff);
  }

  // A first signed exchange can include setup or a retransmission backlog.
  // Keep its authorization result. Only two fresh, fast echoes on this same
  // channel can replace the timing, both on first use and after a stall.
  async function confirmDirectSpeed(first: number, second: number, ping: DirectLink["discoPing"], signal: AbortSignal) {
    if (!usableRtt(first) || !usableRtt(second)) return null;
    let limit = directRttLimit(options.relayLatency());
    if (ping && first > limit && second <= limit) {
      await waitFor(signal, DIRECT_DISCO_CONFIRM_DELAY_MS);
      first = second;
      second = (await ping(3_500)) ?? Infinity;
      signal.throwIfAborted();
      limit = Math.min(limit, directRttLimit(options.relayLatency()));
    }
    const worst = Math.max(first, second);
    if (!usableRtt(second) || !(worst <= limit)) return null;
    return { worst, rttMs: Math.round((first + second) / 2), jitterMs: Math.round(Math.abs(second - first) / 2) };
  }

  function resetDiscoveryEvidence() {
    fallbackHint = undefined;
    natProfile = "unknown";
  }

  async function connectOnce(owner: AbortController) {
    attempt = owner;
    stage = undefined;
    lastFailureReason = undefined;
    retryAt = 0;
    resetDiscoveryEvidence();
    attemptCount++;
    const { signal } = owner;
    let step: DirectStage | undefined;
    let stageTimer: ReturnType<typeof setTimeout> | undefined;
    // Fast steps should not churn the Host list or its live region.
    const reportStage = (value: DirectStage) => {
      if (attempt !== owner || options.openPeerRelay) return;
      step = value;
      clearTimeout(stageTimer);
      stageTimer = setTimeout(() => {
        stage = value;
        options.changed(false);
      }, REPORT_STAGE_AFTER_MS);
    };
    const fail = (detail?: DirectFailureReason) => {
      if (attempt !== owner) return;
      if (detail === "timeout") stage = step;
      disconnect("failure", detail);
    };
    const deadline = setTimeout(() => fail("timeout"), OPEN_MS);
    const clearTimers = () => {
      clearTimeout(deadline);
      clearTimeout(stageTimer);
    };
    signal.addEventListener("abort", clearTimers, { once: true });
    try {
      if (lastFailureAt !== undefined) options.changed(false);
      signal.throwIfAborted();
      if (options.beforeConnect) reportStage("authorizing");
      await options.beforeConnect?.(lastFailureAt);
      signal.throwIfAborted();
      let promotedLink: DirectLink | null = null;
      let iceDisconnected = false;
      const channel = options.openPeerRelay
        ? await options.openPeerRelay(signal, fail)
        : await openChannel(
            completeOffer ? { ...options, capabilities: { ...options.capabilities, trickleIce: false } } : options,
            signal,
            reportStage,
            fail,
            (degraded) => {
              iceDisconnected = degraded;
              if (promotedLink && active === promotedLink && promotedLink.degraded !== degraded) {
                promotedLink.degraded = degraded;
                if (degraded) {
                  if (!promotedLink.recovering) routeToStandby(promotedLink);
                } else if (!paused) void check(promotedLink);
              }
            },
            (profile) => {
              if (signal.aborted || attempt !== owner) return;
              if (profile === "udp_blocked" && (promotedLink || options.hasPeerUdp?.())) return;
              if (natProfile !== profile) {
                natProfile = profile;
                options.changed(false);
              }
            },
            () => {
              if (
                attempt !== owner ||
                active ||
                paused ||
                closed ||
                fallbackHint === "symmetric" ||
                Date.now() < nextIceRefresh
              )
                return;
              nextIceRefresh = Date.now() + RECOVERY_COOLDOWN_MS;
              disconnect("refresh");
            },
            (reason) => {
              if (signal.aborted || attempt !== owner || active) return;
              if (reason === "legacy") completeOffer = true;
              if (fallbackHint === "symmetric" || fallbackHint === reason) return;
              fallbackHint = reason;
              options.changed(false);
            },
          );
      signal.throwIfAborted();
      const { send, transportMode, discoPing } = channel;
      reportStage("verifying");
      const verified = await options.verify(send, signal);
      signal.throwIfAborted();
      let rttMs: number;
      let jitterMs: number;
      let directWorst: number | undefined;
      if (channel.standbyPing) {
        // Compare simultaneous authenticated echoes. A cold WebSocket dial or
        // Host proof cost must never count as a path improvement.
        const samples: number[] = [];
        for (let i = 0; i < 3; i++) {
          if (i) await waitFor(signal, DIRECT_DISCO_CONFIRM_DELAY_MS);
          const [udp, wss] = await Promise.all([channel.discoPing(3500), channel.standbyPing(3500)]);
          signal.throwIfAborted();
          if (
            udp === null ||
            !Number.isFinite(udp) ||
            !Number.isFinite(wss) ||
            udp < 0 ||
            udp > Math.min(wss - 20, wss * 0.8)
          ) {
            disconnect("slower", "slower_than_relay");
            return;
          }
          samples.push(udp);
        }
        rttMs = samples.sort((a, b) => a - b)[1] ?? verified;
        jitterMs = Math.round((Math.max(...samples) - Math.min(...samples)) / 2);
      } else {
        await waitFor(signal, discoPing ? DIRECT_DISCO_CONFIRM_DELAY_MS : DIRECT_PROOF_CONFIRM_DELAY_MS);
        signal.throwIfAborted();
        const echo = discoPing ? await discoPing(3_500) : null;
        signal.throwIfAborted();
        const secondSample = echo ?? (await options.verify(send, signal));
        signal.throwIfAborted();
        const speed = await confirmDirectSpeed(verified, secondSample, echo !== null ? discoPing : undefined, signal);
        if (!speed) {
          disconnect("slower", "slower_than_relay");
          return;
        }
        directWorst = speed.worst;
        rttMs = speed.rttMs;
        jitterMs = speed.jitterMs;
      }
      if (options.beforePromotion) reportStage("switching");
      await options.beforePromotion?.(signal);
      signal.throwIfAborted();
      if (iceDisconnected) throw new DirectFailureError("nat_blocked", "ICE disconnected before handoff");
      // A faster UDP standby can take over while a write awaits headers.
      if (directWorst !== undefined && directWorst > directRttLimit(options.relayLatency())) {
        disconnect("slower", "slower_than_relay");
        return;
      }
      const now = Date.now();
      promotedLink = {
        send,
        rttMs,
        srttMs: rttMs,
        jitterMs,
        checkedAt: now,
        lastAuthAt: now,
        transportMode,
        discoPing,
        waitForIdle: channel.waitForIdle,
        degraded: false,
        recovering: false,
      };
      // A working channel supersedes a blocked guess from missing STUN replies.
      if (!options.openPeerRelay && natProfile === "udp_blocked") natProfile = "unknown";
      fallbackHint = undefined;
      active = promotedLink;
      stage = undefined;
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
      if (error instanceof DirectFailureError) fail(error.reason);
      else if (error instanceof Error && error.name === "TimeoutError") fail("timeout");
      else fail(step === "signaling" ? "signaling_error" : undefined);
    } finally {
      signal.removeEventListener("abort", clearTimers);
      clearTimers();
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
    if (paused || closed || attempt) return Promise.resolve();
    const owner = new AbortController();
    // A pending proof or native gather can outlive its deadline. Settle the
    // retry action as soon as this attempt loses ownership of the path.
    const run = new Promise<void>((resolve, reject) => {
      const done = () => {
        owner.signal.removeEventListener("abort", done);
        resolve();
      };
      owner.signal.addEventListener("abort", done, { once: true });
      void connectOnce(owner).then(done, reject);
    });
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

  function routeToStandby(link: DirectLink) {
    stopWatchingEvents();
    link.recovering = true;
    options.changed(true);
  }

  async function tryResume(link: DirectLink, lifetime: AbortSignal) {
    // The delayed echo only tells us to try. Use fresh proof and timing
    // samples on the same channel before moving traffic back.
    const interrupted = () => paused || link.degraded || active !== link;
    if (interrupted()) return;
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(4_000)]);
    const proof = await options.verify(link.send, signal);
    signal.throwIfAborted();
    if (interrupted()) return;
    await waitFor(signal, link.discoPing ? DIRECT_DISCO_CONFIRM_DELAY_MS : DIRECT_PROOF_CONFIRM_DELAY_MS);
    if (interrupted()) return;
    const second = link.discoPing ? await link.discoPing(2_000) : await options.verify(link.send, signal);
    signal.throwIfAborted();
    if (interrupted()) return;
    if (second === null) throw new Error("Missing Direct confirmation");
    const speed = await confirmDirectSpeed(proof, second, link.discoPing, signal);
    if (interrupted()) return;
    if (speed) await options.beforePromotion?.(signal);
    signal.throwIfAborted();
    if (interrupted()) return;
    if (!speed || speed.worst > directRttLimit(options.relayLatency())) {
      disconnect("slower", "slower_than_relay");
      return;
    }
    link.recovering = false;
    link.lastAuthAt = Date.now();
    link.checkedAt = link.lastAuthAt;
    link.rttMs = speed.rttMs;
    link.srttMs = speed.rttMs;
    link.jitterMs = speed.jitterMs;
    roamProbe = null;
    slower = false;
    recordProbeOutcome(true);
    schedule(CHECK_MS);
    options.changed(true);
  }

  async function check(link: DirectLink, busy = false) {
    if (!attempt || paused || closed || active !== link || link.degraded || checking === link) return;
    clearTimeout(timer);
    timer = undefined;
    checking = link;
    let pending = true;
    const eventAtStart = link.lastEventAt;
    const stalledMs = Math.min(3_000, Math.max(1_000, 3 * link.rttMs, 2 * (options.relayLatency() ?? 0)));
    const owner = attempt;
    const stalled =
      busy && !link.recovering
        ? setTimeout(async () => {
            if (paused || active !== link || link.recovering || !pending || link.lastEventAt !== eventAtStart) return;
            const standby = await options.confirmFallback().catch(() => null);
            if (
              active === link &&
              !link.recovering &&
              !paused &&
              pending &&
              link.lastEventAt === eventAtStart &&
              standby !== null &&
              slowerThanRelay(stalledMs, standby)
            ) {
              recordProbeOutcome(false);
              if (!options.openPeerRelay && echoPending === link && roamProbe !== link) {
                // A blocked ordered channel can still recover through SCTP
                // retransmission. Move traffic now, without destroying its ICE
                // mapping or waiting for the old echo to finish.
                routeToStandby(link);
              } else {
                disconnect("failure", "nat_blocked");
              }
            }
          }, stalledMs)
        : undefined;
    try {
      const now = Date.now();
      const authFresh = now - link.lastAuthAt < DIRECT_AUTH_REVALIDATE_MS;
      // Tailscale `disco`-style lightweight binary PING/PONG on established DTLS-bound channels
      // avoids full HTTP + Ed25519 proof overhead on every 15s check while still re-validating auth every 5 min.
      let sample: number | null = null;
      if (!link.recovering && authFresh && link.discoPing) {
        echoPending = link;
        try {
          sample = await link.discoPing(3_500);
        } catch (error) {
          // A missing echo alone is not evidence of a closed data channel.
          // Allow one signed check, never retry an explicit rejection.
          if (options.openPeerRelay || !(error instanceof Error && error.name === "TimeoutError")) throw error;
          if (owner.signal.aborted || active !== link || paused) return;
          if (!link.recovering) recordProbeOutcome(false);
        } finally {
          if (echoPending === link) echoPending = null;
        }
      }
      if (active !== link || owner.signal.aborted) return;
      if (link.recovering) {
        pending = false;
        await tryResume(link, owner.signal);
        return;
      }
      if (sample === null) {
        const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(4_000)]);
        sample = await options.verify(link.send, signal);
        if (link.recovering) return;
        link.lastAuthAt = Date.now();
      }
      pending = false;
      if (active !== link) return;
      if (roamProbe === link) roamProbe = null;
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
      if (active === link) {
        recordProbeOutcome(false);
        disconnect("failure", "nat_blocked");
      }
    } finally {
      pending = false;
      clearTimeout(stalled);
      if (checking === link) checking = null;
      if (active === link && link.recovering && !link.degraded && !paused) schedule(0);
      else watchSilence(link);
    }
  }

  return {
    get active() {
      // While in transient ICE `disconnected` grace, let new requests route via standby Relay
      // without tearing down the PeerConnection while ICE recovers!
      return active && !active.degraded && !active.recovering ? active : null;
    },
    get expediteFallback() {
      return fallbackHint !== undefined;
    },
    get state(): "active" | "checking" | "retrying" {
      if (active && !active.degraded && !active.recovering) return "active";
      return !attempt && lastFailureReason !== undefined ? "retrying" : "checking";
    },
    diagnostics(): DirectPathDiagnostics {
      const state: DirectPathDiagnostics["state"] =
        active && !active.degraded && !active.recovering
          ? "active"
          : !attempt && lastFailureReason !== undefined
            ? "retrying"
            : "checking";
      const relayMs = options.relayLatency();
      const loss = currentDiscoLossRate();
      return {
        state,
        ...(state === "retrying" && lastFailureReason ? { reason: lastFailureReason } : {}),
        ...(active && state === "checking" && !options.openPeerRelay
          ? { stage: "recovering" as const }
          : stage && (state === "checking" || lastFailureReason === "timeout")
            ? { stage }
            : {}),
        ...(natProfile !== "unknown" ? { natProfile } : {}),
        ...(active
          ? { transportMode: active.transportMode, directRttMs: active.rttMs, jitterMs: active.jitterMs }
          : {}),
        ...(loss !== undefined ? { discoLossRate: loss } : {}),
        ...(hedgedFallbackCount > 0 ? { hedgedFallbackCount } : {}),
        ...(relayMs !== null ? { relayRttMs: Math.round(relayMs) } : {}),
        ...(state === "retrying" && retryAt > Date.now() ? { retryAt } : {}),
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
    checkActive() {
      if (active && !paused && !closed) void check(active, true);
    },
    notePeerUdp() {
      // A verified UDP relay disproves a blanket UDP block. Retry Direct on
      // the normal backoff, even if public STUN never answered on this LAN.
      if (natProfile !== "udp_blocked") return;
      natProfile = "unknown";
      if (lastFailureReason === "udp_blocked") lastFailureReason = "nat_blocked";
      if (!active && !attempt && retryAt > Date.now() + RETRY_MS[0]) {
        retryAt = Date.now() + RETRY_MS[0];
        schedule(RETRY_MS[0]);
      }
    },
    roamReset() {
      if (closed) return;
      resetDiscoveryEvidence();
      probeOutcomes.length = 0;
      slower = false;
      completeOffer = false;
      failures = 0;
      retryAt = 0;
      lastFailureReason = undefined;
      if (active) {
        roamProbe = active;
        if (!paused) void check(active, true);
        return;
      }
      // Only cancel an unpromoted negotiation. A gather on the old interface
      // must not consume the next attempt or publish late candidates.
      if (attempt) disconnect("cancel");
      // Require a fresh proof but keep the head start for Direct. A network
      // change by itself is not a failed negotiation.
      lastFailureAt = Date.now();
      if (!paused) schedule(150);
    },
    noteEvent(link: DirectLink) {
      if (active !== link || paused) return;
      link.lastEventAt = Date.now();
      watchSilence(link);
    },
    watchRequest(link: DirectLink, onEchoStall?: () => void) {
      if (active !== link || paused || checking || slower || Date.now() < nextBusyCheck) return;
      const relay = options.relayLatency();
      const delay = Math.max(200, link.rttMs * 2, (relay ?? 0) * 1.25 + 20);
      let early: ReturnType<typeof setTimeout> | undefined;
      const pending = setTimeout(
        () => {
          if (paused || active !== link || checking || slower || Date.now() < nextBusyCheck) return;
          nextBusyCheck = Date.now() + BUSY_PROBE_COOLDOWN_MS;
          // Reuse the single in-flight mux echo. An ordinary slow Host handler
          // can still answer it and keeps the normal read hedge deadline.
          const lastEvent = link.lastEventAt;
          if (onEchoStall && link.discoPing && Date.now() - link.lastAuthAt < DIRECT_AUTH_REVALIDATE_MS) {
            const budget = Math.max(150, Math.round(link.srttMs * 4 + link.jitterMs * 4));
            early = setTimeout(() => {
              if (!paused && active === link && echoPending === link && !slower && link.lastEventAt === lastEvent)
                onEchoStall();
            }, budget);
          }
          void check(link, true);
        },
        Math.min(delay, 1_500),
      );
      return () => {
        clearTimeout(pending);
        clearTimeout(early);
      };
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
    close(graceful = false) {
      closed = true;
      disconnect(graceful ? "retire" : "cancel");
    },
  };
}

async function openBrowserPeer(
  options: Options,
  endpoint: string,
  signal: AbortSignal,
  close: () => void,
): Promise<UdpPeerLink> {
  signal.throwIfAborted();
  const pc = new RTCPeerConnection({ iceServers: [] });
  signal.addEventListener("abort", () => pc.close(), { once: true });
  const dc = pc.createDataChannel(DIRECT_CHANNEL_LABEL, { ordered: true });
  dc.binaryType = "arraybuffer";
  dc.addEventListener("error", close, { once: true });
  dc.addEventListener("close", close, { once: true });
  pc.addEventListener("connectionstatechange", () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") close();
  });
  const offer = await pc.createOffer();
  signal.throwIfAborted();
  await pc.setLocalDescription(offer);
  signal.throwIfAborted();
  const result = await options.relay(options.origin + HostAccessRoutes.peerRelay, {
    method: "POST",
    signal,
    credentials: "omit",
    redirect: "error",
    headers: { ...options.headers, "content-type": "application/json" },
    body: JSON.stringify({
      transport: "webrtc",
      endpoint,
      offer: {
        type: "offer",
        mode: "noise",
        sdp: peerIceSdp(offer.sdp ?? ""),
        instanceId: options.instanceId,
        grantId: options.grantId,
      },
    }),
  });
  if (!result.ok) {
    await result.body?.cancel().catch(() => {});
    throw new Error("Peer Relay unavailable");
  }
  const answer = DirectAnswer.parse(await result.json());
  if (answer.mode !== "noise") throw new Error("Unexpected Peer Relay transport");
  signal.throwIfAborted();
  await pc.setRemoteDescription({ type: "answer", sdp: peerIceSdp(answer.sdp, endpoint) });
  await waitFor(signal, undefined, { target: dc, event: "open", ready: () => dc.readyState === "open" });
  const transport = await import("@ramulus/relay-transport");
  signal.throwIfAborted();
  const send = await transport.createDirectFetch(options.relay, dc, signal, close);
  return {
    send,
    transportMode: "noise",
    discoPing: (ms) => transport.pingDirectMuxFetch(send, ms),
    standbyPing: (ms) => transport.pingRelayHost(options.relay, ms),
    waitForIdle: () => transport.waitForDirectMuxIdle(send),
  };
}

/** Keep the ordinary ICE search alive while a slower-to-establish pair
 * competes with the warm WebSocket. Only a verified path owns new requests. */
export function createDirectPath(options: Options) {
  const endpoint = options.browserRelay;
  const fallback = options.createNativeRtc
    ? options.openPeerRelay
    : endpoint
      ? (signal: AbortSignal, close: () => void) => openBrowserPeer(options, endpoint, signal, close)
      : undefined;
  const peerOnly = !!options.openPeerRelay && !options.createNativeRtc;
  let peer: ReturnType<typeof createSinglePath> | undefined;
  let visible = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: DirectLink | null = null;
  let nextPeerHintAt = 0;
  const draining = new Set<() => void>();
  function retire(link: DirectLink, controller: AbortController) {
    // Both voluntary upgrades and latency downgrades can happen mid-body.
    // Detach routing immediately but preserve the old transport until EOF.
    const abort = () => controller.abort(new Error("Relay channel disconnected"));
    const idle = link.waitForIdle?.();
    if (!idle) return abort();
    const finish = () => {
      if (!draining.delete(finish)) return;
      clearTimeout(deadline);
      abort();
    };
    const deadline = setTimeout(finish, 45_000);
    draining.add(finish);
    void idle.then(finish, finish);
  }
  const primary = createSinglePath(
    {
      ...options,
      openPeerRelay: peerOnly ? options.openPeerRelay : undefined,
      changed: notify,
      hasPeerUdp: () => !!peer?.active,
      relayLatency: () => peer?.active?.rttMs ?? options.relayLatency(),
    },
    retire,
  );
  function current() {
    return primary.active ?? peer?.active ?? null;
  }
  function notify(handoff: boolean) {
    if (closed) return;
    if (!fallback) return options.changed(handoff);
    const next = current();
    if (peer?.active) primary.notePeerUdp();
    const switched = last !== next;
    last = next;
    if (timer !== undefined && (primary.active || primary.state === "retrying" || primary.expediteFallback)) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (primary.active && peer) {
      const previous = peer;
      peer = undefined;
      previous.close(true);
    }
    plan();
    options.changed(switched);
  }
  function peerDelay() {
    if (primary.state === "retrying" || primary.expediteFallback) return 0;
    // A slow WebSocket also delays the paired peer probes. Overlap more
    // of that work without racing a healthy fast Direct dial on every LAN.
    const rtt = options.relayLatency() ?? 0;
    return Math.max(450, 1_200 - 2 * Math.max(0, rtt - 200));
  }
  function plan() {
    if (!fallback || closed || !visible || primary.active || peer || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (closed || !visible || primary.active || peer) return;
      peer = createSinglePath(
        {
          ...options,
          changed: notify,
          openPeerRelay: fallback,
          async beforePromotion(signal) {
            await options.beforePromotion?.(signal);
            if (primary.active || !visible || closed) throw new Error("Peer Relay superseded");
          },
        },
        retire,
      );
      peer.foreground(true);
      if (primary.state === "retrying" || primary.expediteFallback) void peer.retry();
    }, peerDelay());
  }
  function owner(link: DirectLink) {
    return peer?.active === link ? peer : primary;
  }
  return {
    get active() {
      return current();
    },
    get state() {
      return primary.state;
    },
    get peerState() {
      return peerOnly ? primary.state : peer?.state;
    },
    get usingPeerRelay() {
      return peerOnly || (!primary.active && !!peer?.active);
    },
    diagnostics: primary.diagnostics,
    noteHedgedFallback(link: DirectLink) {
      owner(link).noteHedgedFallback(link);
    },
    noteEvent(link: DirectLink) {
      owner(link).noteEvent(link);
    },
    watchRequest(link: DirectLink, onEchoStall?: () => void) {
      return owner(link).watchRequest(link, onEchoStall);
    },
    fail(link: DirectLink) {
      owner(link).fail(link);
    },
    checkActive() {
      const link = current();
      if (link) owner(link).checkActive();
    },
    peerNetworkChanged() {
      const now = Date.now();
      if (closed || !visible || peerOnly || primary.active || now < nextPeerHintAt) return;
      // Refresh Direct only. A remote hint must not reset LAN probes,
      // substitute a grant or interrupt the fallback carrying the stream.
      nextPeerHintAt = now + RECOVERY_COOLDOWN_MS;
      primary.roamReset();
    },
    roamReset() {
      nextPeerHintAt = Math.max(nextPeerHintAt, Date.now() + 1500);
      primary.roamReset();
      peer?.roamReset();
    },
    retry: primary.retry,
    foreground(on: boolean) {
      visible = on;
      primary.foreground(on);
      peer?.foreground(on);
      if (!on) {
        clearTimeout(timer);
        timer = undefined;
      } else plan();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      primary.close();
      peer?.close();
      for (const finish of draining) finish();
    },
  };
}
