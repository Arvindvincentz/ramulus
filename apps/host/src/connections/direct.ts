import { randomBytes } from "node:crypto";
import {
  type DeviceGrant,
  DIRECT_CHANNEL_LABEL,
  DIRECT_STUN_URLS,
  DirectAnswer,
  type DirectIceBatch,
  DirectIceResponse,
  type DirectOffer,
  supportsDirectTransport,
} from "@ramulus/core";
import {
  authenticateDirectBinding,
  authenticateRelayStream,
  type BinaryChannel,
  importRelayKey,
  RELAY_HOST_SESSIONS,
  RelayMux,
  SocketStream,
} from "@ramulus/relay-transport";
import { type RTCDataChannel, RTCIceCandidate, RTCPeerConnection } from "werift";
import type { HostInstance } from "../host.ts";

const DISCONNECTED_GRACE_MS = 3_000;
const directPeerRequests = new WeakSet<Request>();

/** Marks an internal Hono `Request` arriving over a verified WebRTC direct DataChannel (never forgeable from wire headers). */
export function isDirectPeerRequest(request: Request): boolean {
  return directPeerRequests.has(request);
}

// The context exists only on a request received through an authenticated WSS
// Noise session. A header from the network cannot manufacture it.
export interface RelayPeer {
  key: string;
  noiseIk?: { noiseIkKey: string; noiseIkSig: string } | undefined;
  peerRelayPrivateKey?: string | undefined;
  peerRelayPublicKey?: string | undefined;
  peerRelayUdpEndpoint?: string | undefined;
  answer: (grant: DeviceGrant, peerKey: string, offer: DirectOffer, signal: AbortSignal) => Promise<Response>;
  addIceCandidates: (grant: DeviceGrant, peerKey: string, batch: DirectIceBatch) => Promise<Response>;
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

interface DirectSessionRecord {
  sessionId: string;
  grantId: string;
  peerKey: string;
  instanceId: string;
  stop: AbortController;
  pc: RTCPeerConnection;
  pendingLocalCandidates: string[];
  /** Candidates sent to the client but retained until a later request confirms they were applied. */
  unacknowledgedLocalCandidates: string[];
  gatheringComplete: boolean;
}

export function createDirectSessions(
  host: Pick<HostInstance, "hostId" | "identity" | "devices" | "remoteAccess">,
  privateKey: string,
  dispatch: (request: Request, peer?: RelayPeer) => Response | Promise<Response>,
  noiseIk?: { noiseIkKey: string; noiseIkSig: string },
  peerRelay?: { privateKey: string; publicKey: string; udpEndpoint?: string | undefined },
) {
  const key = importRelayKey(privateKey);
  const sessions = new Map<AbortController, DirectSessionRecord>();
  const sessionsById = new Map<string, DirectSessionRecord>();
  const closing = new Set<Promise<void>>();
  let closed = false;

  async function answer(grant: DeviceGrant, peerKey: string, offer: DirectOffer, signal: AbortSignal) {
    const policy = host.remoteAccess.natTraversalSignal;
    if (closed || policy.aborted || signal.aborted) return new Response(null, { status: 403 });
    // A grant can be open in several tabs. Count unfinished handshakes too.
    if (
      sessions.size >= RELAY_HOST_SESSIONS ||
      [...sessions.values()].filter((entry) => entry.grantId === grant.id).length >= 4
    ) {
      return new Response(null, { status: 429 });
    }

    const useDtlsBound = offer.mode === "dtls-bound" && typeof offer.clientBinding === "string";
    const hostBinding = useDtlsBound ? randomBytes(32).toString("base64url") : undefined;
    const sessionId = `ds-${randomBytes(12).toString("base64url")}`;

    const stop = new AbortController();
    const lifetime = AbortSignal.any([stop.signal, policy]);
    const pc = new RTCPeerConnection({
      iceServers: DIRECT_STUN_URLS.map((urls) => ({ urls })),
      iceUseDefaultStunServer: false,
      // Faster initial gather (450ms); late multi-NIC candidates flow via batched trickle ICE (`directIce`).
      iceStunGatherTimeout: offer.trickle ? 0.45 : 0.85,
    });

    const record: DirectSessionRecord = {
      sessionId,
      grantId: grant.id,
      peerKey,
      instanceId: host.identity?.identity?.instanceId ?? "",
      stop,
      pc,
      pendingLocalCandidates: [],
      unacknowledgedLocalCandidates: [],
      gatheringComplete: false,
    };
    sessions.set(stop, record);
    sessionsById.set(sessionId, record);

    const close = () => stop.abort(new Error("Relay channel disconnected"));
    const timer = setTimeout(close, 15_000).unref();
    let disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDisconnectGrace = () => {
      if (disconnectGraceTimer !== null) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
    };
    let unwatch: (() => void) | undefined;

    lifetime.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        clearDisconnectGrace();
        unwatch?.();
        sessions.delete(stop);
        sessionsById.delete(sessionId);
        const pending = pc.close().catch(() => {});
        closing.add(pending);
        void pending.finally(() => closing.delete(pending));
      },
      { once: true },
    );

    unwatch = host.devices.watch(grant, close);
    pc.onIceCandidate.subscribe((candidate) => {
      if (lifetime.aborted) return;
      if (!candidate || !candidate.candidate) {
        record.gatheringComplete = true;
        return;
      }
      if (record.pendingLocalCandidates.length < 32) {
        record.pendingLocalCandidates.push(candidate.candidate);
      }
    });
    pc.connectionStateChange.subscribe((state) => {
      if (state === "connected") {
        clearDisconnectGrace();
        return;
      }
      if (state === "failed" || state === "closed") {
        close();
        return;
      }
      if (state === "disconnected" && disconnectGraceTimer === null) {
        // Give transient Wi-Fi/cellular UDP blips 3s to recover via ICE consent before tearing down the tunnel.
        disconnectGraceTimer = setTimeout(() => {
          disconnectGraceTimer = null;
          if (!lifetime.aborted && pc.connectionState !== "connected") close();
        }, DISCONNECTED_GRACE_MS).unref();
      }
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
      const carrier = new SocketStream(binaryChannel(dc), "inbound", lifetime, {
        maxWriteBufferLength: 256 * 1024,
        ...(useDtlsBound ? { frameBytes: 16 * 1024 } : {}),
      });

      const attachMux = (stream: ConstructorParameters<typeof RelayMux>[0]) => {
        if (lifetime.aborted) {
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
          // Mark as verified direct P2P so Host unlocks unmetered P2P bandwidth & 15s SSE heartbeats
          // while preserving full Relay device-grant authorization and Host/epoch checks.
          directPeerRequests.add(request);
          return dispatch(request);
        });
      };

      if (useDtlsBound && hostBinding && offer.clientBinding) {
        void authenticateDirectBinding(carrier, {
          localBinding: hostBinding,
          expectedRemoteBinding: offer.clientBinding,
          signal: lifetime,
        })
          .then(attachMux)
          .catch(close);
      } else {
        void authenticateRelayStream(carrier, key, host.hostId, lifetime)
          .then(({ stream, peerPublicKey }) => {
            if (peerPublicKey !== peerKey || lifetime.aborted) {
              close();
              return;
            }
            attachMux(stream);
          })
          .catch(close);
      }
    });

    signal.addEventListener("abort", close, { once: true });
    try {
      lifetime.throwIfAborted();
      await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
      lifetime.throwIfAborted();
      const localAnswer = await pc.createAnswer();
      await pc.setLocalDescription(localAnswer);
      lifetime.throwIfAborted();
      // Drain candidates already embedded in SDP so subsequent directIce only returns incremental stragglers.
      const answerSdp = pc.localDescription?.sdp ?? "";
      record.pendingLocalCandidates = record.pendingLocalCandidates.filter((cand) => !answerSdp.includes(cand));
      return Response.json(
        DirectAnswer.parse({
          type: "answer",
          sdp: answerSdp,
          mode: useDtlsBound ? "dtls-bound" : "noise",
          sessionId,
          ...(hostBinding ? { channelBinding: hostBinding } : {}),
        }),
      );
    } catch {
      close();
      return new Response(null, { status: 400 });
    } finally {
      signal.removeEventListener("abort", close);
    }
  }

  async function addIceCandidates(grant: DeviceGrant, peerKey: string, batch: DirectIceBatch): Promise<Response> {
    if (closed || host.remoteAccess.natTraversalSignal.aborted) {
      return new Response(null, { status: 403 });
    }
    const record = sessionsById.get(batch.sessionId);
    if (
      !record ||
      record.grantId !== grant.id ||
      record.peerKey !== peerKey ||
      record.instanceId !== batch.instanceId ||
      record.stop.signal.aborted
    ) {
      return new Response(null, { status: 404 });
    }
    if (batch.receivedCandidates && batch.receivedCandidates.length > 0) {
      const acknowledged = new Set(batch.receivedCandidates);
      record.unacknowledgedLocalCandidates = record.unacknowledgedLocalCandidates.filter(
        (candidate) => !acknowledged.has(candidate),
      );
    }
    for (const raw of batch.candidates) {
      const normalized = raw.trim().replace(/^a=/, "");
      try {
        await record.pc.addIceCandidate(new RTCIceCandidate({ candidate: normalized, sdpMid: "0", sdpMLineIndex: 0 }));
      } catch {
        // Ignore stale or unsupported candidate formats without tearing down the negotiation.
      }
    }
    const outgoing = record.unacknowledgedLocalCandidates.slice(0, 32);
    const remaining = Math.max(0, 32 - outgoing.length);
    if (remaining > 0) {
      const fresh = record.pendingLocalCandidates.splice(0, remaining);
      outgoing.push(...fresh);
      record.unacknowledgedLocalCandidates.push(...fresh);
    }
    return Response.json(
      DirectIceResponse.parse({
        candidates: outgoing,
        endOfCandidates:
          record.gatheringComplete &&
          record.pendingLocalCandidates.length === 0 &&
          record.unacknowledgedLocalCandidates.length === 0,
      }),
    );
  }

  return {
    fetch(request: Request, peerKey: string) {
      return dispatch(request, {
        key: peerKey,
        noiseIk,
        ...(peerRelay ? { peerRelayPrivateKey: peerRelay.privateKey, peerRelayPublicKey: peerRelay.publicKey } : {}),
        ...(peerRelay?.udpEndpoint ? { peerRelayUdpEndpoint: peerRelay.udpEndpoint } : {}),
        answer,
        addIceCandidates,
      });
    },
    async close() {
      closed = true;
      for (const stop of sessions.keys()) stop.abort();
      await Promise.all(closing);
    },
  };
}
