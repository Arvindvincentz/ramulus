import { DIRECT_CHANNEL_LABEL, DIRECT_STUN_URL, DirectAnswer, HostAccessRoutes } from "@ramulus/core";

const RETRY_MS = [15_000, 60_000, 300_000] as const;
const CHECK_MS = 15_000;
const OPEN_MS = 15_000;
const BUSY_PROBE_COOLDOWN_MS = 5_000;
const EVENT_GAP_MS = 2_000;
const RECENT_EVENTS_MS = 8_000;
const RECOVERY_RETRY_MS = 2_500;
const RECOVERY_COOLDOWN_MS = 60_000;
const slowerThanRelay = (ms: number, relay: number) => ms > relay * 1.25 + 20;

interface Options {
  relay: typeof fetch;
  origin: string;
  instanceId: string;
  grantId: string;
  headers: Record<string, string>;
  beforeConnect?: (lastFailureAt: number | undefined) => Promise<void>;
  verify: (send: typeof fetch, signal: AbortSignal) => Promise<number>;
  beforePromotion?: (signal: AbortSignal) => Promise<void>;
  relayLatency: () => number | null;
  confirmFallback: () => Promise<number | null>;
  changed: (handoff: boolean) => void;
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

// Only the paired WSS session exchanges candidates. Complete one bounded ICE
// gather per side so high-latency Relay does not need a POST per candidate.
async function openChannel(options: Options, signal: AbortSignal, close: () => void) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: DIRECT_STUN_URL }] });
  signal.addEventListener("abort", () => pc.close(), { once: true });
  pc.addEventListener("iceconnectionstatechange", () => {
    if (["disconnected", "failed", "closed"].includes(pc.iceConnectionState)) close();
  });
  pc.addEventListener("connectionstatechange", () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") close();
  });
  const dc = pc.createDataChannel(DIRECT_CHANNEL_LABEL, { ordered: true });
  dc.binaryType = "arraybuffer";
  dc.addEventListener("close", close, { once: true });
  dc.addEventListener("error", close, { once: true });
  const offer = await pc.createOffer();
  signal.throwIfAborted();
  await pc.setLocalDescription(offer);
  await waitFor(signal, 1_200, {
    target: pc,
    event: "icegatheringstatechange",
    ready: () => pc.iceGatheringState === "complete",
  });
  signal.throwIfAborted();
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error("Missing direct offer");
  const response = await options.relay(options.origin + HostAccessRoutes.directOffer, {
    method: "POST",
    headers: { ...options.headers, "content-type": "application/json" },
    body: JSON.stringify({ type: "offer", sdp, instanceId: options.instanceId, grantId: options.grantId }),
    signal,
    credentials: "omit",
    redirect: "error",
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Direct offer unavailable");
  }
  const answer = DirectAnswer.parse(await response.json());
  signal.throwIfAborted();
  await pc.setRemoteDescription(answer);
  await waitFor(signal, undefined, { target: dc, event: "open", ready: () => dc.readyState === "open" });
  if (pc.sctp && pc.sctp.maxMessageSize > 0 && pc.sctp.maxMessageSize < 16 * 1024) {
    throw new Error("Direct channel messages too small");
  }
  const { createDirectFetch } = await import("@ramulus/relay-transport");
  return createDirectFetch(options.relay, dc, signal, close);
}

interface DirectLink {
  send: typeof fetch;
  rttMs: number;
  checkedAt: number;
  lastEventAt?: number;
}

/** One foreground negotiation per verified route. A pending upgrade owns no
 * application requests. Losing it leaves the original Relay session intact. */
export function createDirectPath(options: Options) {
  let active: DirectLink | null = null;
  let attempt: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let retryAt = 0;
  let lastFailureAt: number | undefined;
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

  function disconnect(reason: "failure" | "slower" | "cancel") {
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
    if (lastFailureAt !== undefined) options.changed(false);
    const { signal } = owner;
    const fail = () => {
      if (attempt === owner) disconnect("failure");
    };
    const deadline = setTimeout(fail, OPEN_MS);
    const clearDeadline = () => clearTimeout(deadline);
    signal.addEventListener("abort", clearDeadline, { once: true });
    try {
      await options.beforeConnect?.(lastFailureAt);
      signal.throwIfAborted();
      const send = await openChannel(options, signal, fail);
      signal.throwIfAborted();
      const first = await options.verify(send, signal);
      signal.throwIfAborted();
      await waitFor(signal, 350);
      signal.throwIfAborted();
      const second = await options.verify(send, signal);
      signal.throwIfAborted();
      const reference = options.relayLatency();
      // A few milliseconds either way on a local relay are indistinguishable.
      // Require a consistent improvement on more distant paths.
      if (reference !== null && Math.max(first, second) > Math.max(15, reference * 0.95)) {
        fail();
        return;
      }
      await options.beforePromotion?.(signal);
      signal.throwIfAborted();
      active = { send, rttMs: Math.round((first + second) / 2), checkedAt: Date.now() };
      failures = 0;
      retryAt = 0;
      lastFailureAt = undefined;
      slower = false;
      nextBusyCheck = 0;
      schedule(CHECK_MS);
      options.changed(true);
    } catch {
      fail();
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
    // A stalled request and a stalled independent proof can precede ICE
    // disconnection by several seconds. Insist on a live, faster standby.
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
            disconnect("failure");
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
        // A standby observation can predate an outage or a change of network.
        // Only leave a functioning direct path for a freshly verified faster one.
        const fallback = await options.confirmFallback();
        if (active !== link) return;
        if (fallback !== null && slowerThanRelay(sample, fallback)) {
          disconnect("slower");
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
      if (active === link) disconnect("failure");
    } finally {
      pending = false;
      clearTimeout(stalled);
      if (checking === link) checking = null;
      watchSilence(link);
    }
  }

  return {
    get active() {
      return active;
    },
    get state(): "active" | "checking" | "retrying" {
      if (active) return "active";
      return !attempt && lastFailureAt !== undefined ? "retrying" : "checking";
    },
    noteEvent(link: DirectLink) {
      if (active !== link || paused) return;
      link.lastEventAt = Date.now();
      watchSilence(link);
    },
    /** A slow application response is a hint, never a route measurement.
     * Concurrent requests share one expedited pair of signed checks. */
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
      if (link === active) disconnect("failure");
    },
    retry() {
      if (!closed && !paused && !attempt && lastFailureAt !== undefined) schedule(0);
    },
    close() {
      closed = true;
      disconnect("cancel");
    },
  };
}
