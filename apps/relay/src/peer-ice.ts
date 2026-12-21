import { createRequire } from "node:module";
import type { PeerIcePair, RelayCtrlPeerIce } from "@ramulus/relay-transport";
import type { RelayPeerDatagramAddress } from "./peer-relay-dgram.ts";

interface Leg {
  flow: Flow;
  username: string;
  localKey: Buffer;
  remoteKey: Buffer;
  address?: RelayPeerDatagramAddress;
  challenge?:
    | { tx: string; address: RelayPeerDatagramAddress; at: number; probe: Uint8Array<ArrayBuffer>; sent: number }
    | undefined;
  firstCheck?: Uint8Array<ArrayBuffer> | undefined;
}
interface Flow {
  id: string;
  owner: object;
  until: number;
  legs: Leg[];
}
const addressKey = ({ address, port }: RelayPeerDatagramAddress) => `${address}:${port}`;
const opposite = (leg: Leg) => leg.flow.legs.find((peer) => peer !== leg);

/** Multiplex dedicated, end-to-end WebRTC connections on the Relay's UDP port.
 * The registered Host owns both ICE usernames. A signed STUN request identifies
 * a candidate, then a fresh reverse transaction proves return reachability.
 * Only STUN and DTLS travel between the resulting immutable address pair. */
export class PeerIceHub {
  // Keep the WebRTC stack out of regular WebSocket-only deployments.
  private readonly stun = createRequire(import.meta.url)("werift") as typeof import("werift");
  private readonly flows = new Map<string, Flow>();
  private readonly usernames = new Map<string, Leg>();
  private readonly addresses = new Map<string, Leg>();
  private readonly transactions = new Map<string, Leg>();
  private readonly send: (packet: Uint8Array<ArrayBuffer>, address: RelayPeerDatagramAddress) => void;
  private nextSweep = 0;
  private tokens = 256;
  private refilled = 0;
  private forwarded = 0;
  constructor(send: PeerIceHub["send"]) {
    this.send = send;
  }
  get activeFlowCount() {
    let active = 0;
    for (const f of this.flows.values()) if (f.legs.every((l) => l.address)) active++;
    return active;
  }
  get forwardedPackets() {
    return this.forwarded;
  }
  register(owner: object, message: RelayCtrlPeerIce, now = Date.now()) {
    if (now >= this.nextSweep) this.sweep(now);
    const { id } = message;
    const existing = this.flows.get(id);
    if (existing && existing.owner !== owner) return false;
    if (message.type === "peer.ice.close") {
      if (existing) this.drop(existing);
      return !!existing;
    }
    if (existing && existing.until <= now) {
      this.drop(existing);
      return false;
    }
    if (existing) {
      const { source, target } = message.pair;
      const leg = existing.legs[0];
      if (
        !leg ||
        leg.username !== `${target.ufrag}:${source.ufrag}` ||
        !leg.localKey.equals(Buffer.from(source.pwd)) ||
        !leg.remoteKey.equals(Buffer.from(target.pwd))
      )
        return false;
      existing.until = now + 60_000;
      return true;
    }
    if (message.pair.source.ufrag === message.pair.target.ufrag) return false;
    if (this.flows.size >= 1024) return false;
    let count = 0;
    for (const flow of this.flows.values()) if (flow.owner === owner && ++count >= 4) return false;
    const flow: Flow = { id, owner, until: now + 60_000, legs: [] };
    const makeLeg = (self: PeerIcePair["source"], peer: PeerIcePair["source"]): Leg => ({
      flow,
      username: `${peer.ufrag}:${self.ufrag}`,
      localKey: Buffer.from(self.pwd),
      remoteKey: Buffer.from(peer.pwd),
    });
    const { source, target } = message.pair;
    flow.legs = [makeLeg(source, target), makeLeg(target, source)];
    if (flow.legs.some((leg) => this.usernames.has(leg.username))) return false;
    for (const leg of flow.legs) this.usernames.set(leg.username, leg);
    this.flows.set(id, flow);
    return true;
  }

  private drop(flow: Flow) {
    this.flows.delete(flow.id);
    for (const leg of flow.legs) {
      if (leg.address) this.addresses.delete(addressKey(leg.address));
      if (leg.challenge) this.transactions.delete(leg.challenge.tx);
      this.usernames.delete(leg.username);
      leg.localKey.fill(0);
      leg.remoteKey.fill(0);
    }
  }
  disconnect(owner: object) {
    for (const flow of this.flows.values()) if (flow.owner === owner) this.drop(flow);
  }
  sweep(now = Date.now()) {
    this.nextSweep = now + 1000;
    for (const flow of this.flows.values()) if (flow.until <= now) this.drop(flow);
  }
  close() {
    for (const flow of this.flows.values()) this.drop(flow);
  }

  receive(packet: Buffer, address: RelayPeerDatagramAddress, now = Date.now()) {
    if (packet.length < 13 || packet.length > 2048 || !this.flows.size) return;
    if (now >= this.nextSweep) this.sweep(now);
    const { classes, methods, Message, parseMessage } = this.stun;
    const first = packet[0];
    const stun = (first === 0 || first === 1) && packet.length >= 20 && packet.readUInt32BE(4) === 0x2112a442;
    if (!stun && (first === undefined || first < 20 || first > 25)) return;
    const addr = addressKey(address);
    const from = this.addresses.get(addr);
    if (from) {
      if (from.flow.until <= now) {
        this.drop(from.flow);
        return;
      }
      const peer = opposite(from);
      if (!peer?.address) return;
      if (stun && packet.readUInt16BE(0) === methods.BINDING) {
        const check = parseMessage(packet, from.remoteKey);
        if (check?.getAttributeValue("USERNAME") !== from.username) return;
      }
      const bytes =
        packet.buffer instanceof ArrayBuffer
          ? new Uint8Array(packet.buffer, packet.byteOffset, packet.length)
          : new Uint8Array(packet);
      this.send(bytes, peer.address);
      this.forwarded++;
      return;
    }
    if (!stun || packet.length > 1024) return;
    this.tokens = Math.min(256, this.tokens + Math.max(0, now - this.refilled) * 0.128);
    this.refilled = now;
    if (this.tokens < 1) return;
    this.tokens--;
    const parsed = parseMessage(packet);
    if (!parsed || parsed.messageMethod !== methods.BINDING) return;
    if (parsed.messageClass === classes.RESPONSE) {
      const leg = this.transactions.get(parsed.transactionIdHex);
      if (
        !leg ||
        !leg.challenge ||
        now - leg.challenge.at > 3000 ||
        leg.flow.until <= now ||
        addressKey(leg.challenge.address) !== addr ||
        !parseMessage(packet, leg.localKey)
      )
        return;
      this.transactions.delete(leg.challenge.tx);
      leg.challenge = undefined;
      leg.address = address;
      this.addresses.set(addr, leg);
      const peer = opposite(leg);
      if (peer?.address) {
        // Forward the first authenticated checks immediately. Waiting for
        // both ICE agents to retransmit here adds their retransmission timers.
        if (leg.firstCheck) this.send(leg.firstCheck, peer.address);
        if (peer.firstCheck) this.send(peer.firstCheck, address);
        leg.firstCheck = undefined;
        peer.firstCheck = undefined;
      }
      return;
    }
    if (parsed.messageClass !== classes.REQUEST) return;
    const leg = this.usernames.get(parsed.getAttributeValue("USERNAME"));
    if (!leg || leg.address || leg.flow.until <= now || (leg.challenge && now - leg.challenge.sent < 100)) return;
    if (parseMessage(packet, leg.remoteKey)?.getAttributeValue("USERNAME") !== leg.username) return;
    const peer = opposite(leg);
    if (!peer) return;
    if (leg.challenge && now - leg.challenge.at <= 3000) {
      if (addressKey(leg.challenge.address) === addr) {
        leg.challenge.sent = now;
        this.send(leg.challenge.probe, address);
      }
      return;
    }
    const probe = new Message(methods.BINDING, classes.REQUEST)
      .setAttribute("USERNAME", peer.username)
      .addMessageIntegrity(leg.localKey)
      .addFingerprint();
    if (leg.challenge) this.transactions.delete(leg.challenge.tx);
    leg.firstCheck = new Uint8Array(packet);
    leg.challenge = { tx: probe.transactionIdHex, address, at: now, sent: now, probe: probe.bytes };
    this.transactions.set(probe.transactionIdHex, leg);
    this.send(leg.challenge.probe, address);
  }
}
