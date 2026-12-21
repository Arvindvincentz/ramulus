import type { PeerRelayDescriptor } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { encodePeerRelayDatagramAck, encodePeerRelayDatagramData, PeerRelayDatagramChannel } from "./index.ts";

class MemoryDatagramSocket extends EventTarget {
  readyState = 1;
  bufferedAmount = 0;
  sent: Uint8Array<ArrayBuffer>[] = [];
  send(bytes: Uint8Array<ArrayBuffer>) {
    this.sent.push(bytes.slice());
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

const descriptor: PeerRelayDescriptor = {
  version: 1,
  peerRelayId: "peer-relay-dgram-1",
  peerRelayPublicKey: "P".repeat(43),
  endpoint: "udp://127.0.0.1:41641",
  transport: "udp",
  sourceDeviceKey: "D".repeat(43),
  targetHostId: "host-dgram-1",
  targetHostPublicKey: "H".repeat(43),
  grantId: "grant-dgram-1",
  instanceId: "instance-dgram-1",
  dataEpoch: "epoch-dgram-1",
  bindingToken: "B".repeat(43),
  expiresAt: Date.now() + 60_000,
  signature: "S".repeat(86),
};

describe("PeerRelayDatagramChannel", () => {
  it("starts from signed hello, waits for ready ack and transfers ordered data", () => {
    const socket = new MemoryDatagramSocket();
    const received: Uint8Array[] = [];
    const ready = vi.fn();
    const channel = new PeerRelayDatagramChannel(socket, {
      descriptor,
      role: "source",
      onReady: ready,
      onPacket: (payload) => received.push(payload),
    });
    expect(channel.start()).toBe(true);
    expect(channel.isReady).toBe(false);
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: encodePeerRelayDatagramAck("source", descriptor.bindingToken, true).buffer,
      }),
    );
    expect(channel.isReady).toBe(true);
    expect(ready).toHaveBeenCalledOnce();
    expect(channel.send(new Uint8Array([1, 2, 3]) as Uint8Array<ArrayBuffer>)).toBe(true);
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: encodePeerRelayDatagramData("target", descriptor.bindingToken, 0, new Uint8Array([4, 5])).buffer,
      }),
    );
    expect(received.map((payload) => [...payload])).toEqual([[4, 5]]);
    channel.close();
  });

  it("rejects a sequence gap and refuses writes above the bounded buffer", () => {
    const socket = new MemoryDatagramSocket();
    const onError = vi.fn();
    const channel = new PeerRelayDatagramChannel(socket, {
      descriptor,
      role: "source",
      maxBufferedBytes: 10,
      onProtocolError: onError,
    });
    channel.start();
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: encodePeerRelayDatagramAck("source", descriptor.bindingToken, true).buffer,
      }),
    );
    socket.bufferedAmount = 10;
    expect(channel.send(new Uint8Array([1]) as Uint8Array<ArrayBuffer>)).toBe(false);
    socket.bufferedAmount = 0;
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: encodePeerRelayDatagramData("target", descriptor.bindingToken, 2, new Uint8Array([1])).buffer,
      }),
    );
    expect(onError).toHaveBeenCalledOnce();
    expect(channel.isOpen).toBe(false);
  });
});
