import { HostAccessRoutes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDirectPath } from "./direct-path.ts";

const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";

const pingDirectMuxFetch = vi.fn(async () => 18);

vi.mock("@ramulus/relay-transport", () => ({
  createDirectFetch: async () => async () => new Response("direct"),
  pingDirectMuxFetch,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pingDirectMuxFetch.mockClear();
});

describe("Direct Disco promotion", () => {
  it("uses one full proof followed by a lightweight mux ping", async () => {
    vi.useFakeTimers();
    const channel = Object.assign(new EventTarget(), { readyState: "open" as const });
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends EventTarget {
        iceGatheringState = "complete";
        iceConnectionState = "new";
        localDescription = { type: "offer", sdp };
        createOffer = async () => this.localDescription;
        setLocalDescription = vi.fn(async () => {});
        setRemoteDescription = vi.fn(async () => {});
        addIceCandidate = vi.fn(async () => {});
        createDataChannel = vi.fn(() => channel);
        close = vi.fn();
      },
    );

    const verify = vi.fn(async () => 20);
    const relay = vi.fn(async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).pathname).toBe(HostAccessRoutes.directOffer);
      return Response.json({ type: "answer", sdp });
    });
    const changed = vi.fn();
    const path = createDirectPath({
      relay,
      verify,
      changed,
      relayLatency: () => 100,
      confirmFallback: async () => 100,
      grantId: "grant",
      instanceId: "instance",
      origin: "https://host.invalid",
      headers: {},
    });

    path.foreground(true);
    await vi.advanceTimersByTimeAsync(300);

    expect(verify).toHaveBeenCalledOnce();
    expect(pingDirectMuxFetch).toHaveBeenCalledOnce();
    expect(path.active?.rttMs).toBe(19);
    expect(changed).toHaveBeenCalledWith(true);
    path.close();
  });
});
