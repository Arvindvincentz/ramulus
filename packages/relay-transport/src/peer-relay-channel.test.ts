import { describe, expect, it, vi } from "vitest";
import { PeerRelayPacketBridge, PeerRelayPacketChannel } from "./peer-relay-channel.ts";

class MemoryChannel extends EventTarget {
  readyState = 1;
  bufferedAmount = 0;
  peer: MemoryChannel | null = null;
  sent: Uint8Array[] = [];

  send(bytes: Uint8Array<ArrayBuffer>) {
    this.sent.push(bytes);
    const peer = this.peer;
    if (!peer) return;
    queueMicrotask(() => {
      peer.dispatchEvent(new MessageEvent("message", { data: bytes.buffer.slice(0) }));
    });
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
    this.peer?.dispatchEvent(new Event("close"));
  }
}

describe("PeerRelayPacketChannel", () => {
  it("transfers ordered opaque packets over a reliable binary channel", async () => {
    const a = new MemoryChannel();
    const b = new MemoryChannel();
    a.peer = b;
    b.peer = a;
    const received: Uint8Array[] = [];
    const channelA = new PeerRelayPacketChannel(a, { flowId: "flow-1" });
    const channelB = new PeerRelayPacketChannel(b, {
      flowId: "flow-1",
      onPacket: (packet) => received.push(packet.payload),
    });

    expect(channelA.send(new Uint8Array([1, 2, 3]) as Uint8Array<ArrayBuffer>)).toBe(true);
    expect(channelA.send(new Uint8Array([4]) as Uint8Array<ArrayBuffer>)).toBe(true);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(received.map((payload) => [...payload])).toEqual([[1, 2, 3], [4]]);
    channelA.close();
    channelB.close();
  });

  it("closes on a flow or sequence mismatch", async () => {
    const a = new MemoryChannel();
    const b = new MemoryChannel();
    a.peer = b;
    b.peer = a;
    const onError = vi.fn();
    const channel = new PeerRelayPacketChannel(a, { flowId: "flow-1", onProtocolError: onError });
    const wrong = new Uint8Array([1, 0, 6, 0, 0, 0, 0, 0, 0, 0, 6, 0x66, 0x6c, 0x6f, 0x77, 0x2d, 0x32, 1, 2]);
    a.dispatchEvent(new MessageEvent("message", { data: wrong.buffer }));
    expect(onError).toHaveBeenCalledOnce();
    expect(channel.isOpen).toBe(false);
  });

  it("refuses writes once the underlying channel reaches its bounded buffer", () => {
    const channel = new MemoryChannel();
    channel.bufferedAmount = 100;
    const relay = new PeerRelayPacketChannel(channel, { flowId: "flow-1", maxBufferedBytes: 100 });
    expect(relay.send(new Uint8Array([1]) as Uint8Array<ArrayBuffer>)).toBe(false);
    channel.bufferedAmount = 0;
    expect(relay.send(new Uint8Array([1]) as Uint8Array<ArrayBuffer>)).toBe(true);
    relay.close();
  });

  it("closes both legs when a bridge cannot enqueue the next opaque packet", async () => {
    const source = new MemoryChannel();
    const sourcePeer = new MemoryChannel();
    const target = new MemoryChannel();
    const targetPeer = new MemoryChannel();
    source.peer = sourcePeer;
    sourcePeer.peer = source;
    target.peer = targetPeer;
    targetPeer.peer = target;
    target.bufferedAmount = 512 * 1024;
    const bridge = new PeerRelayPacketBridge(sourcePeer, target, "flow-bridge", { maxBufferedBytes: 512 * 1024 });
    const sourceLeg = new PeerRelayPacketChannel(source, { flowId: "flow-bridge" });
    expect(sourceLeg.send(new Uint8Array([9]) as Uint8Array<ArrayBuffer>)).toBe(true);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(sourcePeer.readyState).toBe(3);
    expect(target.readyState).toBe(3);
    bridge.close();
  });

  it("bridges opaque payloads between two admitted legs", async () => {
    const source = new MemoryChannel();
    const sourcePeer = new MemoryChannel();
    const target = new MemoryChannel();
    const targetPeer = new MemoryChannel();
    source.peer = sourcePeer;
    sourcePeer.peer = source;
    target.peer = targetPeer;
    targetPeer.peer = target;
    const received: Uint8Array[] = [];
    const targetLeg = new PeerRelayPacketChannel(targetPeer, {
      flowId: "flow-bridge",
      onPacket: (packet) => received.push(packet.payload),
    });
    const bridge = new PeerRelayPacketBridge(sourcePeer, target, "flow-bridge");
    const sourceLeg = new PeerRelayPacketChannel(source, { flowId: "flow-bridge" });
    expect(sourceLeg.send(new Uint8Array([9, 8, 7]) as Uint8Array<ArrayBuffer>)).toBe(true);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(received.map((payload) => [...payload])).toEqual([[9, 8, 7]]);
    sourceLeg.close();
    targetLeg.close();
    bridge.close();
  });
});
