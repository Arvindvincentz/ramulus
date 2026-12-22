import { randomBytes } from "node:crypto";
import {
  type DeviceGrant,
  DIRECT_CHANNEL_LABEL,
  DIRECT_STUN_URLS,
  DirectAnswer,
  type DirectIceBatch,
  DirectIceResponse,
  type DirectOffer,
  PeerRelayDescriptor,
  peerIceAddress,
  peerIceSdp,
  peerRelayDescriptorPayload,
  supportsDirectTransport,
} from "@ramulus/core";
import {
  authenticateDirectBinding,
  authenticateRelayStream,
  importRelayKey,
  type PeerIceRegistration,
  RELAY_HOST_SESSIONS,
  RelayMux,
  relayPublicKey,
  SocketStream,
} from "@ramulus/relay-transport";
import { RTCIceCandidate, RTCPeerConnection } from "werift";
import type { HostInstance } from "../host.ts";
import { createPeerUdpRtc, DIRECT_STUN_GATHER_SECONDS, gatherDirectCandidates, rtcBinaryChannel } from "./peer-udp.ts";

const DIRECT_RECEIVE_FRAME_BYTES = 64 * 1024;
const DISCONNECTED_GRACE_MS = 6_500;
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
  peerRelayUdpEndpoint?: string;
  answerPeerIce?: (grant: DeviceGrant, offer: DirectOffer, signal: AbortSignal) => Promise<Response>;
  issuePeerRelay?: (grant: DeviceGrant, signal: AbortSignal, offer?: DirectOffer, renew?: string) => Promise<Response>;
  answer: (grant: DeviceGrant, peerKey: string, offer: DirectOffer, signal: AbortSignal) => Promise<Response>;
  addIceCandidates: (grant: DeviceGrant, peerKey: string, batch: DirectIceBatch) => Promise<Response>;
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
  udpEndpoint?: string,
  browserRelay = false,
) {
  const key = importRelayKey(privateKey);
  const browserAddress = browserRelay && udpEndpoint ? peerIceAddress(udpEndpoint) : undefined;
  const hostRelayKey = relayPublicKey(privateKey);
  const sessions = new Map<AbortController, DirectSessionRecord>();
  const opening = new Map<AbortController, string>();
  const renewals = new Map<
    string,
    { grantId: string; peerKey: string; expiresAt: number; bind: (descriptor: PeerRelayDescriptor) => void }
  >();
  const sessionsById = new Map<string, DirectSessionRecord>();
  const closing = new Set<Promise<void>>();
  let closed = false;

  async function issuePeerRelay(
    relayKey: string,
    grant: DeviceGrant,
    peerKey: string,
    signal: AbortSignal,
    offer?: DirectOffer,
    renew?: string,
  ) {
    const policy = host.remoteAccess.natTraversalSignal;
    if (!udpEndpoint || closed || policy.aborted || signal.aborted) return new Response(null, { status: 403 });
    const prior = renew && renewals.get(renew);
    if (
      renew &&
      (!prior ||
        prior.grantId !== grant.id ||
        prior.peerKey !== peerKey ||
        prior.expiresAt <= Date.now() ||
        prior.expiresAt - Date.now() > 25_000)
    )
      return new Response(null, { status: 409 });
    const unsigned = {
      version: 1 as const,
      peerRelayId: relayKey,
      peerRelayPublicKey: relayKey,
      endpoint: udpEndpoint,
      transport: "udp" as const,
      sourceDeviceKey: peerKey,
      targetHostId: host.hostId,
      targetHostPublicKey: hostRelayKey,
      grantId: grant.id,
      instanceId: host.identity.identity.instanceId,
      dataEpoch: host.identity.identity.dataEpoch,
      bindingToken: randomBytes(32).toString("base64url"),
      expiresAt: Math.min(grant.expiresAt, Date.now() + 60_000),
    };
    const signature = await key.sign(peerRelayDescriptorPayload(unsigned));
    if (closed || policy.aborted || signal.aborted || !host.devices.liveGrant(grant.id))
      return new Response(null, { status: 403 });
    const descriptor = PeerRelayDescriptor.parse({
      ...unsigned,
      signature: Buffer.from(signature).toString("base64url"),
    });
    if (prior && renew) {
      if (renewals.get(renew) !== prior || prior.expiresAt <= Date.now()) return new Response(null, { status: 409 });
      renewals.delete(renew);
      prior.bind(descriptor);
      return Response.json({ descriptor });
    }
    if (!offer) return Response.json(descriptor);
    return answer(grant, peerKey, offer, signal, descriptor);
  }

  async function answer(
    grant: DeviceGrant,
    peerKey: string,
    offer: DirectOffer,
    signal: AbortSignal,
    udp?: PeerRelayDescriptor,
    registerIce?: PeerIceRegistration,
  ) {
    const policy = host.remoteAccess.natTraversalSignal;
    if (closed || policy.aborted || signal.aborted) return new Response(null, { status: 403 });
    // A grant can be open in several tabs. Count unfinished handshakes too.
    if (
      sessions.size + opening.size >= RELAY_HOST_SESSIONS ||
      [...sessions.values()].filter((entry) => entry.grantId === grant.id).length +
        [...opening.values()].filter((id) => id === grant.id).length >=
        4
    ) {
      return new Response(null, { status: 429 });
    }

    const ice = registerIce && browserAddress;
    const useDtlsBound = !udp && !ice && offer.mode === "dtls-bound" && typeof offer.clientBinding === "string";
    const hostBinding = useDtlsBound ? randomBytes(32).toString("base64url") : undefined;
    const sessionId = `ds-${randomBytes(12).toString("base64url")}`;

    const stop = new AbortController();
    const lifetime = AbortSignal.any([stop.signal, policy]);
    const close = () => stop.abort(new Error("Relay channel disconnected"));
    // Reserve capacity before the first asynchronous bind.
    let tunnel: Awaited<ReturnType<typeof createPeerUdpRtc>> | undefined;
    if (udp) {
      opening.set(stop, grant.id);
      try {
        tunnel = await createPeerUdpRtc(lifetime, close);
        if (closed || signal.aborted || lifetime.aborted || !host.devices.liveGrant(grant.id)) {
          close();
          return new Response(null, { status: 403 });
        }
      } catch {
        close();
        return new Response(null, { status: 503 });
      } finally {
        opening.delete(stop);
      }
    }
    const pc =
      tunnel?.pc ??
      new RTCPeerConnection({
        iceServers: ice ? [] : DIRECT_STUN_URLS.map((urls) => ({ urls })),
        ...(ice
          ? {
              iceUseIpv6: false,
              iceUseTcp: false,
              iceTcpPassive: false,
              ...(ice.ip.startsWith("127.")
                ? { iceInterfaceAddresses: { udp4: ice.ip }, iceAdditionalHostAddresses: [ice.ip] }
                : {}),
              iceFilterCandidatePair: (pair) =>
                pair.remoteCandidate.host === ice.ip && pair.remoteCandidate.port === ice.port,
            }
          : {}),
        iceUseDefaultStunServer: false,
        iceStunGatherTimeout: DIRECT_STUN_GATHER_SECONDS,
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
    if (!udp && !ice) sessionsById.set(sessionId, record);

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
        const pending = (tunnel ? tunnel.shutdown() : pc.close()).catch(() => {});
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
        // Let the device finish its six-second ICE recovery window first.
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
      const carrier = new SocketStream(rtcBinaryChannel(dc), "inbound", lifetime, {
        maxWriteBufferLength: 256 * 1024,
        ...(useDtlsBound ? { maxReceiveFrameBytes: DIRECT_RECEIVE_FRAME_BYTES } : {}),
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
          if (!udp && !ice) directPeerRequests.add(request);
          return dispatch(request);
        });
      };

      if (useDtlsBound && hostBinding && offer.clientBinding) {
        // werift emits datachannel while the incoming channel is still
        // connecting. Attach the reader now but defer the first write until open.
        const expectedRemoteBinding = offer.clientBinding;
        const bind = () => {
          if (lifetime.aborted || carrier.status !== "open") return;
          void authenticateDirectBinding(carrier, {
            localBinding: hostBinding,
            expectedRemoteBinding,
            signal: lifetime,
          })
            .then(attachMux)
            .catch(close);
        };
        if (dc.readyState === "open") bind();
        else dc.addEventListener("open", bind, { once: true });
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
      await pc.setRemoteDescription({
        type: "offer",
        sdp: ice ? peerIceSdp(offer.sdp, udpEndpoint) : tunnel ? tunnel.remote(offer.sdp) : offer.sdp,
      });
      lifetime.throwIfAborted();
      const localAnswer = await pc.createAnswer();
      if (!ice && !tunnel && offer.trickle) await gatherDirectCandidates(pc, lifetime, offer.sdp);
      await pc.setLocalDescription(localAnswer);
      lifetime.throwIfAborted();
      if (ice && registerIce) {
        const credentials = (sdp: string) => {
          const ufrag = /^a=ice-ufrag:([a-zA-Z0-9+/]{4,256})\r?$/m.exec(sdp)?.[1];
          const pwd = /^a=ice-pwd:([a-zA-Z0-9+/]{22,256})\r?$/m.exec(sdp)?.[1];
          if (!ufrag || !pwd) throw new Error("Invalid peer ICE credentials");
          return { ufrag, pwd };
        };
        const sdp = peerIceSdp(pc.localDescription?.sdp ?? "");
        registerIce({ source: credentials(offer.sdp), target: credentials(sdp) }, lifetime, close);
        return Response.json(DirectAnswer.parse({ type: "answer", sdp, mode: "noise" }));
      }
      if (tunnel && udp) {
        const sdp = await tunnel.description();
        lifetime.throwIfAborted();
        // The source cannot bind until it has received this response.
        const established = tunnel;
        let currentToken = udp.bindingToken;
        lifetime.addEventListener("abort", () => renewals.delete(currentToken), { once: true });
        function bind(descriptor: PeerRelayDescriptor) {
          currentToken = descriptor.bindingToken;
          renewals.set(currentToken, { grantId: grant.id, peerKey, expiresAt: descriptor.expiresAt, bind });
          void established.bind(descriptor, "target", privateKey).catch(close);
        }
        bind(udp);
        return Response.json({ descriptor: udp, answer: DirectAnswer.parse({ type: "answer", sdp, mode: "noise" }) });
      }
      // Drain candidates already embedded in SDP so subsequent directIce only returns incremental stragglers.
      const answerSdp = pc.localDescription?.sdp ?? "";
      record.gatheringComplete ||= pc.iceGatheringState === "complete";
      record.pendingLocalCandidates = record.pendingLocalCandidates.filter((cand) => !answerSdp.includes(cand));
      return Response.json(
        DirectAnswer.parse({
          type: "answer",
          sdp: answerSdp,
          mode: useDtlsBound ? "dtls-bound" : "noise",
          sessionId,
          ...(hostBinding ? { channelBinding: hostBinding, maxReceiveFrameBytes: DIRECT_RECEIVE_FRAME_BYTES } : {}),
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
        // Direct has one media section, but the offerer chooses its MID.
        await record.pc.addIceCandidate(new RTCIceCandidate({ candidate: normalized, sdpMLineIndex: 0 }));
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
    fetch(request: Request, peerKey: string, relayKey?: string, registerIce?: PeerIceRegistration) {
      return dispatch(request, {
        key: peerKey,
        noiseIk,
        ...(udpEndpoint && relayKey
          ? {
              peerRelayUdpEndpoint: udpEndpoint,
              ...(browserAddress && registerIce
                ? {
                    answerPeerIce: (grant: DeviceGrant, offer: DirectOffer, signal: AbortSignal) =>
                      answer(grant, peerKey, offer, signal, undefined, registerIce),
                  }
                : {}),
              issuePeerRelay: (grant, signal, offer, renew) =>
                issuePeerRelay(relayKey, grant, peerKey, signal, offer, renew),
            }
          : {}),
        answer,
        addIceCandidates,
      });
    },
    async close() {
      closed = true;
      for (const stop of opening.keys()) stop.abort();
      for (const stop of sessions.keys()) stop.abort();
      await Promise.all(closing);
    },
  };
}
