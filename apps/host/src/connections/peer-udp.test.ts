import { describe, expect, it, vi } from "vitest";
import { IceCandidate, RTCPeerConnection } from "werift";
import { gatherDirectCandidates } from "./peer-udp.ts";

describe("early Direct signaling", () => {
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
