import { createSocket } from "node:dgram";
import dns from "node:dns/promises";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classes, IceCandidate, Message, methods, parseMessage, RTCPeerConnection } from "werift";
import { DIRECT_STUN_GATHER_SECONDS, gatherDirectCandidates } from "./peer-udp.ts";

describe("early Direct signaling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("releases the initial SDP while a slow mapping can still trickle on the original socket", async () => {
    const stun = createSocket("udp4");
    stun.bind(0, "127.0.0.1");
    await once(stun, "listening");
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: `stun:127.0.0.1:${stun.address().port}` }],
      iceUseDefaultStunServer: false,
      iceUseIpv6: false,
      iceInterfaceAddresses: { udp4: "127.0.0.1" },
      iceStunGatherTimeout: DIRECT_STUN_GATHER_SECONDS,
    });
    try {
      pc.createDataChannel("test");
      const offer = await pc.createOffer();
      const [ice] = pc.iceTransports;
      if (!ice) throw new Error("Missing data channel transport");
      expect(ice.connection.options.stunGatherTimeout).toBe(1.5);
      const request = once(stun, "message");
      await gatherDirectCandidates(pc, new AbortController().signal);
      await pc.setLocalDescription(offer);
      expect(pc.localDescription?.sdp).not.toContain("typ srflx");
      expect(pc.iceGatheringState).toBe("gathering");

      // Hold the first real STUN response until the initial SDP is ready.
      const [bytes, from] = await request;
      const binding = parseMessage(bytes);
      if (!binding) throw new Error("Missing STUN request");
      const reply = new Message(methods.BINDING, classes.RESPONSE, binding.transactionId)
        .setAttribute("XOR-MAPPED-ADDRESS", ["203.0.113.5", 5000])
        .addFingerprint();
      const late = ice.onIceCandidate.watch((candidate) => candidate?.type === "srflx", 1_500);
      stun.send(reply.bytes, from.port, from.address);
      expect((await late)[0]).toMatchObject({ ip: "203.0.113.5", port: 5000 });
    } finally {
      stun.close();
      await pc.close();
    }
  });

  it.each(["ready", "slow", "failed", "cancelled"])(
    "bounds STUN name resolution before gathering (%s)",
    async (mode) => {
      const pc = new RTCPeerConnection({
        iceServers: [
          { urls: "stun:a.invalid:3478" },
          { urls: "stun:b.invalid:19302" },
          { urls: "stun:127.0.0.1:3479" },
        ],
        iceUseDefaultStunServer: false,
      });
      try {
        pc.createDataChannel("test");
        await pc.createOffer();
        const [ice] = pc.iceTransports;
        if (!ice) throw new Error("Missing data channel transport");
        const gather = vi.spyOn(ice, "gather").mockResolvedValue();
        const lookup = vi.spyOn(dns, "lookup").mockResolvedValueOnce({ address: "203.0.113.1", family: 4 });
        if (mode === "ready") lookup.mockResolvedValueOnce({ address: "203.0.113.2", family: 4 });
        else if (mode === "failed") lookup.mockRejectedValueOnce(new Error("DNS unavailable"));
        else lookup.mockReturnValueOnce(new Promise(() => {}));
        const controller = new AbortController();
        vi.useFakeTimers();
        const task = gatherDirectCandidates(pc, controller.signal);
        expect(lookup).toHaveBeenCalledTimes(2);
        if (mode === "cancelled") {
          controller.abort();
          await expect(task).rejects.toMatchObject({ name: "AbortError" });
          expect(gather).not.toHaveBeenCalled();
        } else {
          await vi.advanceTimersByTimeAsync(mode === "slow" ? 500 : 0);
          expect(gather).toHaveBeenCalledOnce();
          await task;
          expect(pc.getConfiguration().iceServers.map((server) => server.urls)).toEqual([
            "stun:203.0.113.1:3478",
            mode === "ready" ? "stun:203.0.113.2:19302" : "stun:b.invalid:19302",
            "stun:127.0.0.1:3479",
          ]);
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
        await pc.close();
      }
    },
  );

  it.each([
    { source: "mapped", type: "srflx", ip: "203.0.113.5", delay: 40 },
    { source: "IPv6 offer", type: "host", ip: "2001:db8::1", delay: 180 },
    { source: "IPv6 answer", type: "host", ip: "2001:db8::1", remote: "2001:db8::2", delay: 180 },
    { source: "IPv4 peer", type: "host", ip: "2001:db8::1", remote: "203.0.113.6", delay: 0 },
    { source: "private IPv6", type: "host", ip: "fd00::1", delay: 0 },
    { source: "cancelled", type: "srflx", ip: "203.0.113.5", delay: 0 },
  ])("bounds the initial candidate wait for $source", async ({ source, type, ip, remote, delay }) => {
    const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
    try {
      pc.createDataChannel("test");
      await pc.createOffer();
      const [ice] = pc.iceTransports;
      if (!ice) throw new Error("Missing data channel transport");
      let finishGather!: () => void;
      const gathering = new Promise<void>((resolve) => {
        finishGather = resolve;
      });
      const gather = vi.spyOn(ice, "gather").mockReturnValue(gathering);
      const controller = new AbortController();
      const sdp = remote ? `a=candidate:1 1 UDP 100 ${remote} 5000 typ host\r\n` : undefined;
      vi.useFakeTimers();
      const ready = vi.fn();
      const task = gatherDirectCandidates(pc, controller.signal, sdp).then(ready);
      ice.onIceCandidate.execute(new IceCandidate(1, "1", ip, 5000, 100, "udp", type));
      expect(gather).toHaveBeenCalledOnce();
      if (source === "cancelled") {
        controller.abort();
        await expect(task).rejects.toMatchObject({ name: "AbortError" });
      } else {
        await vi.advanceTimersByTimeAsync(delay ? delay - 1 : 500);
        expect(ready).not.toHaveBeenCalled();
        if (delay) await vi.advanceTimersByTimeAsync(1);
        else finishGather();
        await task;
        expect(ready).toHaveBeenCalledOnce();
      }
      finishGather();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await pc.close();
    }
  });
});
