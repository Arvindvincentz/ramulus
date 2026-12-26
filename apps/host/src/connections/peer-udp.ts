import { createSocket } from "node:dgram";
import dns from "node:dns/promises";
import { once } from "node:events";
import { isIP } from "node:net";
import type { DirectRtc, NativePeerDial } from "@ramulus/client";
import {
  DIRECT_CHANNEL_LABEL,
  DIRECT_STUN_URLS,
  DirectAnswer,
  HostAccessRoutes,
  PeerRelayDescriptor,
  type PeerRelayEndpoint,
} from "@ramulus/core";
import {
  type BinaryChannel,
  createDirectFetch,
  importRelayKey,
  type PeerRelayDatagramChannel,
  pingDirectMuxFetch,
  pingRelayHost,
  relayPublicKey,
  verifyPeerRelayDescriptor,
  waitForDirectMuxIdle,
} from "@ramulus/relay-transport";
import { connectPeerRelayUdp } from "@ramulus/relay-transport/udp";
import { type RTCDataChannel, type RTCIceServer, RTCPeerConnection } from "werift";

// Legacy peers need a complete SDP. Only trickle peers can use a late mapping.
export const DIRECT_STUN_GATHER_SECONDS = 1.5;
const TRICKLE_STUN_GATHER_SECONDS = 3;
const STUN_LOOKUP_MS = 500;

// werift looks up each STUN name for route selection and again per IPv4
// socket. Share a system lookup within this gather only, so a network
// change cannot inherit stale addresses. Slow names keep their original URL.
async function resolveDirectStun(servers: RTCIceServer[], signal: AbortSignal) {
  let release!: () => void;
  const deadline = new Promise<undefined>((resolve) => {
    release = () => resolve(undefined);
  });
  const timer = setTimeout(release, STUN_LOOKUP_MS);
  signal.addEventListener("abort", release, { once: true });
  try {
    return await Promise.all(
      servers.map(async (server) => {
        const match = typeof server.urls === "string" && /^stun:([^:]+):(\d+)$/.exec(server.urls);
        if (!match || !match[1] || isIP(match[1])) return server;
        const result = await Promise.race([dns.lookup(match[1], { family: 4 }).catch(() => undefined), deadline]);
        return result ? { ...server, urls: `stun:${result.address}:${match[2]}` } : server;
      }),
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", release);
  }
}

// For trickle-capable application channels start gathering on the actual
// transport before applying SDP. werift otherwise waits for every STUN
// server on the default interface before starting connectivity checks.
// setLocalDescription includes the candidates already gathered. The same
// sockets continue gathering and emit subsequent candidates normally.
export async function gatherDirectCandidates(
  pc: RTCPeerConnection,
  signal: AbortSignal,
  remoteSdp?: string,
): Promise<void> {
  signal.throwIfAborted();
  const [ice] = pc.iceTransports;
  if (!ice || pc.iceTransports.length !== 1 || ice.gatheringState !== "new") return;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const initial = setTimeout(release, DIRECT_STUN_GATHER_SECONDS * 1_000);
  let grace: ReturnType<typeof setTimeout> | undefined;
  let ipv6Grace: ReturnType<typeof setTimeout> | undefined;
  const canUseV6 = remoteSdp === undefined || /^a=candidate:\S+ \d+ udp \d+ [23][\da-f]{3}:/im.test(remoteSdp);
  const subscription = ice.onIceCandidate.subscribe((candidate) => {
    // Give fast sibling interfaces a chance to join the first SDP without
    // shortening the STUN timeout when there is no reflexive address yet.
    if (candidate?.type === "srflx" && grace === undefined) grace = setTimeout(release, 40);
    // An IPv6 pair can run checks without waiting for an IPv4 mapping.
    // Still allow a short window for a second family to join the SDP.
    if (
      canUseV6 &&
      ipv6Grace === undefined &&
      candidate?.type === "host" &&
      candidate.protocol.toLowerCase() === "udp" &&
      /^[23][\da-f]{3}:/i.test(candidate.ip)
    )
      ipv6Grace = setTimeout(release, 180);
  });
  signal.addEventListener("abort", release, { once: true });
  try {
    const servers = pc.getConfiguration().iceServers;
    if (servers.length) {
      const iceServers = await resolveDirectStun(servers, signal);
      signal.throwIfAborted();
      if (iceServers.some((server, i) => server !== servers[i])) pc.setConfiguration({ iceServers });
    }
    // createDataChannel already created the transport. setConfiguration
    // updates its servers but does not propagate the STUN timeout to it.
    ice.connection.options.stunGatherTimeout = TRICKLE_STUN_GATHER_SECONDS;
    await Promise.race([ice.gather(), ready]);
    signal.throwIfAborted();
  } finally {
    clearTimeout(initial);
    clearTimeout(grace);
    clearTimeout(ipv6Grace);
    signal.removeEventListener("abort", release);
    subscription.unSubscribe();
  }
}

export function rtcBinaryChannel(dc: RTCDataChannel): BinaryChannel {
  dc.binaryType = "arraybuffer";
  return {
    get readyState() {
      return dc.readyState;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return dc.bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(value: number) {
      dc.bufferedAmountLowThreshold = value;
    },
    send: (bytes) => dc.send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
    addEventListener: dc.addEventListener.bind(dc) as BinaryChannel["addEventListener"],
    removeEventListener: dc.removeEventListener.bind(dc) as BinaryChannel["removeEventListener"],
    close: () => dc.close(),
  };
}

/** Offer one data channel on a Node Host. Reuse the authenticated WSS
 * adapter for the DTLS binding or the fallback Noise identity check. */
export function createNativeDirectRtc(relay: typeof fetch): DirectRtc {
  const pc = new RTCPeerConnection({
    iceServers: DIRECT_STUN_URLS.map((urls) => ({ urls })),
    iceUseDefaultStunServer: false,
    iceStunGatherTimeout: DIRECT_STUN_GATHER_SECONDS,
    iceUseTcp: false,
    iceTcpPassive: false,
  });
  const dc = pc.createDataChannel(DIRECT_CHANNEL_LABEL, { ordered: true });
  return {
    pc,
    dc,
    relay,
    channel: rtcBinaryChannel(dc),
    async prepareOffer(signal, trickle) {
      const offer = await pc.createOffer();
      signal.throwIfAborted();
      if (trickle) await gatherDirectCandidates(pc, signal);
      await pc.setLocalDescription(offer);
    },
  };
}

const loopback = "127.0.0.1";

export function configuredPeerUdpEndpoint(input?: string) {
  if (!input?.trim()) return;
  try {
    const url = new URL(input.trim());
    if (
      url.protocol === "udp:" &&
      url.hostname &&
      !url.username &&
      !url.password &&
      Number(url.port) > 0 &&
      !url.pathname &&
      !url.search &&
      !url.hash &&
      url.href.length <= 512 &&
      /^[\w.-]+$/.test(url.hostname)
    )
      return url.href;
  } catch {
    // Unsupported optional endpoint. The standard Relay is still usable.
  }
}

/** No peer-supplied ICE address is ever dialled. Each local ICE agent sees
 * only its own connected loopback socket. The outer UDP relay carries STUN,
 * DTLS and SCTP unchanged, including SCTP retransmission and congestion control. */
export async function createPeerUdpRtc(signal: AbortSignal, close: () => void) {
  signal.throwIfAborted();
  const local = createSocket("udp4");
  let connected = false;
  let outbound: PeerRelayDatagramChannel | undefined;
  const release = () => {
    connected = false;
    local.close();
  };
  signal.addEventListener("abort", release, { once: true });
  const listening = once(local, "listening", { signal });
  local.bind(0, loopback);
  await listening;
  signal.throwIfAborted();
  local.on("error", close);
  const { port } = local.address();
  const pc = new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceUseIpv6: false,
    iceInterfaceAddresses: { udp4: loopback },
    iceAdditionalHostAddresses: [loopback],
    iceFilterCandidatePair: ({ remoteAddr }) => remoteAddr[0] === loopback && remoteAddr[1] === port,
  });
  let stopping: Promise<void> | undefined;
  const shutdown = () => (stopping ??= pc.close().catch(() => {}));
  signal.addEventListener("abort", () => void shutdown(), { once: true });
  local.on("message", (payload) => {
    if (connected && outbound)
      outbound.send(new Uint8Array(payload.buffer as ArrayBuffer, payload.byteOffset, payload.length));
  });
  pc.connectionStateChange.subscribe((state) => {
    if (state === "failed" || state === "closed") close();
  });
  return {
    pc,
    shutdown,
    remote(sdp: string) {
      const lines = sdp.split(/\r?\n/).filter(Boolean);
      if (
        lines.some((line) =>
          /^(?:a=(?:candidate:|end-of-candidates|remote-candidates:)|m=(?!application ))/i.test(line),
        )
      ) {
        throw new Error("Unexpected Peer Relay candidate");
      }
      return [...lines, `a=candidate:1 1 UDP 2130706431 ${loopback} ${port} typ host`, "a=end-of-candidates", ""].join(
        "\r\n",
      );
    },
    async description() {
      signal.throwIfAborted();
      const lines = pc.localDescription?.sdp.split(/\r?\n/) ?? [];
      const candidates = lines.filter((line) => line.startsWith("a=candidate:"));
      const fields = candidates[0]?.split(/\s+/);
      if (candidates.length !== 1 || fields?.[4] !== loopback || !Number(fields[5]))
        throw new Error("Missing local ICE socket");
      const attached = once(local, "connect", { signal });
      local.connect(Number(fields[5]), loopback);
      await attached;
      signal.throwIfAborted();
      connected = true;
      return lines.filter((line) => !line.startsWith("a=candidate:") && line !== "a=end-of-candidates").join("\r\n");
    },
    async bind(descriptor: PeerRelayDescriptor, role: PeerRelayEndpoint, privateKey: string) {
      const key = importRelayKey(privateKey);
      let channel: PeerRelayDatagramChannel | undefined;
      channel = await connectPeerRelayUdp({
        descriptor,
        role,
        signal,
        sign: (bytes) => key.sign(bytes),
        onClose: () => {
          if (channel && outbound === channel) close();
        },
        onPacket(payload) {
          if (connected && !signal.aborted && local.getSendQueueSize() < 256 * 1024) local.send(payload);
        },
      });
      signal.throwIfAborted();
      // Swap only after both peers are bound. Keep the previous receive path
      // alive until its own expiration so in-flight SCTP packets still arrive.
      if (!channel.isReady) throw new Error("Peer Relay expired during binding");
      outbound = channel;
    },
  };
}

export async function dialPeerUdp(input: NativePeerDial, relay: typeof fetch, privateKey: string) {
  const { signal, close, endpoint, grantId, instanceId } = input;
  const rtc = await createPeerUdpRtc(signal, close);
  const dc = rtc.pc.createDataChannel(DIRECT_CHANNEL_LABEL, { ordered: true });
  dc.binaryType = "arraybuffer";
  dc.addEventListener("close", close);
  dc.addEventListener("error", close);
  await rtc.pc.setLocalDescription(await rtc.pc.createOffer());
  const sdp = await rtc.description();
  async function negotiate(renew?: string) {
    const res = await relay(`https://ramulus-host.invalid${HostAccessRoutes.peerRelay}`, {
      method: "POST",
      headers: { ...input.headers, "content-type": "application/json" },
      body: JSON.stringify({
        endpoint,
        transport: "udp",
        ...(renew ? { renew } : { offer: { type: "offer", mode: "noise", grantId, instanceId, sdp } }),
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      credentials: "omit",
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error("Peer Relay negotiation unavailable");
    }
    const json = (await res.json()) as { descriptor: unknown; answer?: unknown };
    const descriptor = PeerRelayDescriptor.parse(json.descriptor);
    if (
      descriptor.transport !== "udp" ||
      descriptor.endpoint !== endpoint ||
      descriptor.targetHostId !== input.hostId ||
      descriptor.sourceDeviceKey !== relayPublicKey(privateKey) ||
      descriptor.instanceId !== instanceId ||
      descriptor.dataEpoch !== input.dataEpoch ||
      descriptor.grantId !== grantId ||
      descriptor.expiresAt > Date.now() + 65_000 ||
      descriptor.bindingToken === renew ||
      !(await verifyPeerRelayDescriptor(descriptor, input.hostPublicKey))
    )
      throw new Error("Peer Relay binding changed");
    await rtc.bind(descriptor, "source", privateKey);
    return { descriptor, answer: json.answer };
  }
  const opened = await negotiate();
  const answer = DirectAnswer.parse(opened.answer);
  signal.throwIfAborted();
  await rtc.pc.setRemoteDescription({ type: "answer", sdp: rtc.remote(answer.sdp) });
  if (dc.readyState !== "open")
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      dc.addEventListener(
        "open",
        () => {
          signal.removeEventListener("abort", abort);
          resolve();
        },
        { once: true },
      );
    });
  signal.throwIfAborted();
  const send = await createDirectFetch(relay, rtcBinaryChannel(dc), signal, close);
  let renewal: ReturnType<typeof setTimeout> | undefined;
  const scheduleRenewal = (descriptor: PeerRelayDescriptor) => {
    const delay = descriptor.expiresAt - Date.now() - 15_000;
    if (signal.aborted || delay < 5000) return;
    renewal = setTimeout(() => {
      // Failure keeps the existing path until its signed deadline. Its close
      // event returns new requests to the still-authenticated WebSocket.
      void negotiate(descriptor.bindingToken)
        .then((next) => scheduleRenewal(next.descriptor))
        .catch(() => {});
    }, delay);
    renewal.unref();
  };
  scheduleRenewal(opened.descriptor);
  signal.addEventListener("abort", () => clearTimeout(renewal), { once: true });
  return {
    send,
    transportMode: "noise" as const,
    discoPing: (timeoutMs: number) => pingDirectMuxFetch(send, timeoutMs),
    standbyPing: (timeoutMs: number) => pingRelayHost(relay, timeoutMs),
    waitForIdle: () => waitForDirectMuxIdle(send),
  };
}
