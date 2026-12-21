import { encodeRelayControlMessage, parseRelayControlMessage, type RelayCtrlPeerIce } from "@ramulus/relay-transport";
import { describe, expect, it, vi } from "vitest";
import { classes, Message, methods, parseMessage } from "werift";
import { PeerIceHub } from "./peer-ice.ts";

const source = { ufrag: "src1", pwd: "s".repeat(26) };
const target = { ufrag: "dst1", pwd: "t".repeat(26) };
const registration = {
  type: "peer.ice",
  sid: 1,
  id: "a".repeat(32),
  pair: { source, target },
} as const satisfies RelayCtrlPeerIce;
const src = { address: "192.0.2.1", port: 12345 };
const dst = { address: "192.0.2.2", port: 34567 };
const check = (local: typeof source, remote: typeof target) =>
  new Message(methods.BINDING, classes.REQUEST)
    .setAttribute("USERNAME", `${remote.ufrag}:${local.ufrag}`)
    .addMessageIntegrity(Buffer.from(remote.pwd))
    .addFingerprint().bytes;
function response(packet: Uint8Array | undefined, local: typeof source) {
  if (!packet) throw new Error("Missing challenge");
  const probe = parseMessage(Buffer.from(packet), Buffer.from(local.pwd));
  if (!probe) throw new Error("Bad challenge");
  return new Message(methods.BINDING, classes.RESPONSE, probe.transactionId)
    .addMessageIntegrity(Buffer.from(local.pwd))
    .addFingerprint().bytes;
}

describe("Peer ICE forwarding", () => {
  it("requires a valid session and independent short term credentials", () => {
    const parse = (msg: RelayCtrlPeerIce) => parseRelayControlMessage(encodeRelayControlMessage(msg));
    expect(parse(registration)).toEqual(registration);
    expect(parse({ ...registration, sid: 0 })).toBeNull();
    expect(parse({ ...registration, pair: { source, target: source } })).toBeNull();
    expect(parse({ ...registration, pair: { source, target: { ...target, pwd: "short" } } })).toBeNull();
  });
  it("authenticates both addresses, preserves a lost challenge and drops stale traffic", () => {
    const owner = {};
    const send = vi.fn<(packet: Uint8Array, address: typeof src) => void>();
    const hub = new PeerIceHub(send);
    const packet = Buffer.alloc(96, 23);
    expect(hub.register(owner, registration, 0)).toBe(true);
    expect(hub.register({}, registration, 1)).toBe(false);
    expect(hub.register(owner, { ...registration, pair: { source, target: { ...target, pwd: source.pwd } } }, 1)).toBe(
      false,
    );
    hub.receive(packet, src, 1);
    hub.receive(check(source, { ...target, pwd: source.pwd }), src, 1);
    hub.receive(new Message(methods.BINDING, classes.REQUEST).setAttribute("USERNAME", "dst1:src1").bytes, src, 1);
    expect(send).not.toHaveBeenCalled();
    const first = check(source, target);
    hub.receive(first, src, 2);
    hub.receive(first, src, 22);
    expect(send).toHaveBeenCalledTimes(1);
    const probe = send.mock.calls[0]?.[0];
    const answer = response(probe, source);
    hub.receive(answer, dst, 52);
    hub.receive(first, src, 152);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual(probe);
    hub.receive(answer, src, 175);
    hub.receive(packet, src, 200);
    expect(hub.activeFlowCount).toBe(0);
    const second = check(target, source);
    hub.receive(second, dst, 202);
    const ack = response(send.mock.calls.at(-1)?.[0], target);
    const bad = Buffer.from(ack);
    bad.writeUInt8(bad.readUInt8(25) ^ 1, 25);
    hub.receive(bad, dst, 205);
    expect(hub.activeFlowCount).toBe(0);
    hub.receive(ack, dst, 208);
    expect(hub.activeFlowCount).toBe(1);
    expect(send).toHaveBeenCalledWith(new Uint8Array(first), dst);
    expect(send).toHaveBeenCalledWith(new Uint8Array(second), src);
    send.mockClear();
    hub.receive(packet, { ...src, port: 12346 }, 300);
    hub.receive(Buffer.alloc(80, 77), src, 301);
    hub.receive(check(target, source), src, 302);
    expect(send).not.toHaveBeenCalled();
    hub.receive(packet, src, 303);
    expect(send).toHaveBeenCalledWith(new Uint8Array(packet), dst);
    expect(hub.register(owner, registration, 40000)).toBe(true);
    hub.receive(packet, dst, 61000);
    expect(send).toHaveBeenCalledWith(new Uint8Array(packet), src);
    expect(hub.forwardedPackets).toBe(2);
    hub.receive(packet, dst, 100000);
    expect(hub.activeFlowCount).toBe(0);
    expect(hub.forwardedPackets).toBe(2);
  });
  it("expires unanswered probes and restricts cleanup and capacity to the owning session", () => {
    const owner = {};
    const send = vi.fn<(packet: Uint8Array, address: typeof src) => void>();
    const hub = new PeerIceHub(send);
    const close = { type: "peer.ice.close", id: registration.id, sid: 1 } as const;
    expect(hub.register(owner, registration, 0)).toBe(true);
    hub.receive(check(source, target), src, 1);
    hub.receive(response(send.mock.calls[0]?.[0], source), src, 3002);
    hub.receive(check(source, target), src, 3003);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).not.toEqual(send.mock.calls[0]?.[0]);
    expect(hub.register({}, close, 3004)).toBe(false);
    expect(hub.register(owner, close, 3005)).toBe(true);
    for (let n = 0; n < 5; n++) {
      const msg = {
        ...registration,
        id: String(n).repeat(32),
        pair: { source: { ...source, ufrag: `src${n}` }, target },
      };
      expect(hub.register(owner, msg, 4000)).toBe(n < 4);
    }
    expect(hub.register({}, registration, 4001)).toBe(false);
    hub.disconnect(owner);
    expect(hub.register({}, registration, 4002)).toBe(true);
    hub.close();
  });
});
