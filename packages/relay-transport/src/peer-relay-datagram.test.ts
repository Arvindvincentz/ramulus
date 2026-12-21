import type { PeerRelayDescriptor } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import {
  encodePeerRelayDatagramAck,
  encodePeerRelayDatagramChallenge,
  encodePeerRelayDatagramData,
  generateRelayKey,
  PeerRelayDatagramChannel,
} from "./index.ts";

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
  it("never signs an unverified Relay challenge or accepts an early ready message", async () => {
    const socket = new MemoryDatagramSocket();
    const sign = vi.fn(() => new Uint8Array(64));
    const channel = new PeerRelayDatagramChannel(socket, {
      descriptor: { ...descriptor, peerRelayPublicKey: (await generateRelayKey()).publicKey },
      role: "target",
      sign,
    });
    try {
      channel.start();
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: encodePeerRelayDatagramChallenge(
            "target",
            descriptor.bindingToken,
            new Uint8Array(32),
            new Uint8Array(64),
          ),
        }),
      );
      socket.dispatchEvent(
        new MessageEvent("message", { data: encodePeerRelayDatagramAck("target", descriptor.bindingToken, true) }),
      );
      await new Promise<void>((done) => setTimeout(done, 10));
      expect(channel.isReady).toBe(false);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      channel.close();
    }
  });
  it("retries a lost hello, expires the socket and ignores delayed readiness", async () => {
    vi.useFakeTimers();
    const socket = new MemoryDatagramSocket();
    const closed = vi.fn();
    const onPacket = vi.fn();
    const channel = new PeerRelayDatagramChannel(socket, {
      descriptor: { ...descriptor, expiresAt: Date.now() + 1000 },
      role: "source",
      onClose: closed,
      onPacket,
    });
    try {
      const connecting = channel.connect();
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: encodePeerRelayDatagramData("source", descriptor.bindingToken, 0, new Uint8Array([1])),
        }),
      );
      expect(onPacket).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(socket.sent).toHaveLength(2);
      const ready = () =>
        socket.dispatchEvent(
          new MessageEvent("message", { data: encodePeerRelayDatagramAck("source", descriptor.bindingToken, true) }),
        );
      ready();
      await connecting;
      expect(channel.isReady).toBe(true);
      await vi.advanceTimersByTimeAsync(800);
      ready();
      expect(channel.isReady).toBe(false);
      expect(closed).toHaveBeenCalledOnce();
      expect(socket.sent).toHaveLength(2);
    } finally {
      channel.close();
      vi.useRealTimers();
    }
  });

  it("cancels an incomplete handshake and closes on timeout", async () => {
    vi.useFakeTimers();
    try {
      const socket = new MemoryDatagramSocket();
      const channel = new PeerRelayDatagramChannel(socket, { descriptor, role: "source" });
      await expect(channel.connect(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
      expect(socket.sent).toHaveLength(0);
      const waiting = expect(channel.connect(undefined, 250)).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(500);
      await waiting;
      expect(socket.readyState).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts from signed hello, waits for ready ack and receives data on its own leg", () => {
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
        data: encodePeerRelayDatagramData("source", descriptor.bindingToken, 0, new Uint8Array([4, 5])).buffer,
      }),
    );
    expect(received.map((payload) => [...payload])).toEqual([[4, 5]]);
    channel.close();
  });

  it("tolerates packet loss and reordering, rejects duplicates and bounds sends", () => {
    const socket = new MemoryDatagramSocket();
    const onError = vi.fn();
    const onPacket = vi.fn();
    const channel = new PeerRelayDatagramChannel(socket, {
      descriptor,
      role: "source",
      onPacket,
      maxBufferedBytes: 64,
      onProtocolError: onError,
    });
    channel.start();
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: encodePeerRelayDatagramAck("source", descriptor.bindingToken, true).buffer,
      }),
    );
    socket.bufferedAmount = 64;
    expect(channel.send(new Uint8Array([1]) as Uint8Array<ArrayBuffer>)).toBe(false);
    socket.bufferedAmount = 0;
    for (const sequence of [2, 0, 2, 4, 3, 4]) {
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: encodePeerRelayDatagramData("source", descriptor.bindingToken, sequence, new Uint8Array([sequence]))
            .buffer,
        }),
      );
    }
    expect(onPacket.mock.calls.map(([p]) => p[0])).toEqual([2, 0, 4, 3]);
    expect(onError).not.toHaveBeenCalled();
    expect(channel.isReady).toBe(true);
    channel.close();
  });
});
