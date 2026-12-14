import {
  type DeviceGrant,
  DIRECT_CHANNEL_LABEL,
  DIRECT_STUN_URL,
  DirectAnswer,
  supportsDirectTransport,
} from "@ramulus/core";
import {
  authenticateRelayStream,
  type BinaryChannel,
  importRelayKey,
  RELAY_HOST_SESSIONS,
  RelayMux,
  SocketStream,
} from "@ramulus/relay-transport";
import { type RTCDataChannel, RTCPeerConnection } from "werift";
import type { HostInstance } from "../host.ts";

// The context exists only on a request received through an authenticated WSS
// Noise session. A header from the network cannot manufacture it.
export interface RelayPeer {
  key: string;
  answer: (grant: DeviceGrant, peerKey: string, sdp: string, signal: AbortSignal) => Promise<Response>;
}

function binaryChannel(dc: RTCDataChannel): BinaryChannel {
  dc.binaryType = "arraybuffer";
  return {
    get readyState() {
      return dc.readyState;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    send: (bytes) => dc.send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
    addEventListener: dc.addEventListener.bind(dc),
    removeEventListener: dc.removeEventListener.bind(dc),
    close: () => dc.close(),
  };
}

export function createDirectSessions(
  host: Pick<HostInstance, "hostId" | "devices" | "remoteAccess">,
  privateKey: string,
  dispatch: (request: Request, peer?: RelayPeer) => Response | Promise<Response>,
) {
  const key = importRelayKey(privateKey);
  const sessions = new Map<AbortController, string>();
  const closing = new Set<Promise<void>>();
  let closed = false;

  async function answer(grant: DeviceGrant, peerKey: string, sdp: string, signal: AbortSignal) {
    const policy = host.remoteAccess.natTraversalSignal;
    if (closed || policy.aborted || signal.aborted) return new Response(null, { status: 403 });
    // A grant can be open in several tabs. Count unfinished handshakes too.
    if (sessions.size >= RELAY_HOST_SESSIONS || [...sessions.values()].filter((id) => id === grant.id).length >= 4) {
      return new Response(null, { status: 429 });
    }

    const stop = new AbortController();
    const lifetime = AbortSignal.any([stop.signal, policy]);
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: DIRECT_STUN_URL }],
      iceUseDefaultStunServer: false,
      iceStunGatherTimeout: 1,
    });
    sessions.set(stop, grant.id);
    const close = () => stop.abort(new Error("Relay channel disconnected"));
    const timer = setTimeout(close, 15_000).unref();
    let unwatch: (() => void) | undefined;
    lifetime.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        unwatch?.();
        sessions.delete(stop);
        const pending = pc.close().catch(() => {});
        closing.add(pending);
        void pending.finally(() => closing.delete(pending));
      },
      { once: true },
    );
    unwatch = host.devices.watch(grant, close);
    pc.connectionStateChange.subscribe((state) => {
      if (state === "failed" || state === "closed" || state === "disconnected") close();
    });
    let received = false;
    pc.onDataChannel.subscribe((dc) => {
      if (
        received ||
        lifetime.aborted ||
        dc.label !== DIRECT_CHANNEL_LABEL ||
        !dc.ordered ||
        dc.maxRetransmits != null ||
        dc.maxPacketLifeTime != null
      ) {
        close();
        return;
      }
      received = true;
      const carrier = new SocketStream(binaryChannel(dc), "inbound", lifetime, { maxWriteBufferLength: 256 * 1024 });
      void authenticateRelayStream(carrier, key, host.hostId, lifetime)
        .then(({ stream, peerPublicKey }) => {
          if (peerPublicKey !== peerKey || lifetime.aborted) {
            close();
            return;
          }
          clearTimeout(timer);
          const mux = new RelayMux(stream, { onClose: close });
          mux.serve((request) => {
            const auth = request.headers.get("authorization");
            if (lifetime.aborted || !auth || host.devices.check(auth, true)?.id !== grant.id) {
              return new Response(null, { status: 401 });
            }
            if (!supportsDirectTransport(new URL(request.url).pathname)) return new Response(null, { status: 403 });
            // Preserve the original Relay surface, including its Host and epoch checks.
            return dispatch(request);
          });
        })
        .catch(close);
    });
    signal.addEventListener("abort", close, { once: true });
    try {
      lifetime.throwIfAborted();
      await pc.setRemoteDescription({ type: "offer", sdp });
      lifetime.throwIfAborted();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      lifetime.throwIfAborted();
      return Response.json(DirectAnswer.parse({ type: "answer", sdp: pc.localDescription?.sdp }));
    } catch {
      close();
      return new Response(null, { status: 400 });
    } finally {
      signal.removeEventListener("abort", close);
    }
  }

  return {
    fetch(request: Request, peerKey: string) {
      return dispatch(request, { key: peerKey, answer });
    },
    async close() {
      closed = true;
      for (const stop of sessions.keys()) stop.abort();
      await Promise.all(closing);
    },
  };
}
