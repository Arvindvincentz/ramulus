import { DIRECT_CHANNEL_LABEL, DIRECT_STUN_URLS, HostAccessRoutes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDirectPath } from "./direct-path.ts";

vi.mock("@ramulus/relay-transport", () => ({
  createDirectFetch: async () => async () => new Response("direct"),
}));

const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup(open = true, capabilities?: { trickleIce?: boolean }, offerSdp = sdp) {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const peerCreated = vi.fn();
  let peer!: EventTarget & { iceConnectionState: string };
  const peerClosed = vi.fn();
  const addIceCandidateSpy = vi.fn(async () => {});
  const dc = Object.assign(new EventTarget(), { readyState: open ? "open" : "connecting" });
  const channel = vi.fn(() => dc);
  vi.stubGlobal(
    "RTCPeerConnection",
    class extends EventTarget {
      constructor(options: RTCConfiguration) {
        super();
        peer = this;
        peerCreated(options);
      }
      iceGatheringState = "complete";
      iceConnectionState = "new";
      localDescription = { type: "offer", sdp: offerSdp };
      createOffer = () => this.localDescription;
      setLocalDescription = vi.fn();
      setRemoteDescription = vi.fn();
      addIceCandidate = addIceCandidateSpy;
      createDataChannel = channel;
      close = peerClosed;
    },
  );
  const changed = vi.fn();
  const verify = vi.fn(async () => 20);
  let icePolls = 0;
  const iceBodies: Array<{ candidates: string[]; receivedCandidates?: string[]; endOfCandidates?: boolean }> = [];
  const relay = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(String(input)).pathname;
    if (capabilities?.trickleIce && pathname === HostAccessRoutes.directOffer) {
      return Response.json({ type: "answer", sdp, sessionId: "ds-test" });
    }
    if (capabilities?.trickleIce && pathname === HostAccessRoutes.directIce) {
      icePolls++;
      iceBodies.push(JSON.parse(String(init?.body)) as (typeof iceBodies)[number]);
      return Response.json({
        candidates: icePolls === 1 ? ["candidate:2 1 udp 1 203.0.113.5 41000 typ srflx"] : [],
        endOfCandidates: icePolls >= 2,
      });
    }
    return Response.json({ type: "answer", sdp });
  });
  const confirmFallback = vi.fn(async (): Promise<number | null> => 100);
  const path = createDirectPath({
    relay,
    verify,
    changed,
    relayLatency: () => 100,
    confirmFallback,
    grantId: "grant",
    instanceId: "instance",
    origin: "https://host.invalid",
    headers: {},
    capabilities,
  });
  cleanup.push(path.close);
  return {
    path,
    verify,
    changed,
    relay,
    peerCreated,
    iceState(state: RTCIceConnectionState) {
      peer.iceConnectionState = state;
      peer.dispatchEvent(new Event("iceconnectionstatechange"));
    },
    peerClosed,
    channel,
    confirmFallback,
    addIceCandidate: addIceCandidateSpy,
    iceBodies,
  };
}

describe("automatic direct path", () => {
  it("reports sustained steps without flashing fast ones or republishing the last failure", async () => {
    const { path, relay, changed } = setup(false);
    let answer!: (response: Response) => void;
    relay.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(649);
    expect(path.diagnostics().stage).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(path.diagnostics()).toMatchObject({ state: "checking", stage: "signaling" });
    expect(changed).toHaveBeenCalledWith(false);
    answer(Response.json({ type: "answer", sdp }));
    await vi.advanceTimersByTimeAsync(499);
    expect(path.diagnostics().stage).toBe("signaling");
    await vi.advanceTimersByTimeAsync(1);
    expect(path.diagnostics().stage).toBe("connecting");
    await vi.advanceTimersByTimeAsync(14_000);
    expect(path.diagnostics()).toMatchObject({ state: "retrying", stage: "connecting", reason: "timeout" });
    const retry = path.retry();
    expect(path.diagnostics().state).toBe("checking");
    expect(path.diagnostics().reason).toBeUndefined();
    expect(path.diagnostics().stage).toBeUndefined();
    expect(path.diagnostics().retryAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    path.foreground(false);
    await retry;
    changed.mockClear();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(changed).not.toHaveBeenCalled();
    expect(path.diagnostics().stage).toBeUndefined();
  });

  it("uses the step that actually timed out even when it was too short to display", async () => {
    const { path, verify } = setup();
    verify.mockRejectedValueOnce(new DOMException("proof", "TimeoutError"));
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(path.diagnostics()).toMatchObject({ state: "retrying", reason: "timeout", stage: "verifying" });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(path.state).toBe("active");
    expect(path.diagnostics().stage).toBeUndefined();
  });

  it("keeps a short ICE refresh in checking without offering a competing manual retry", async () => {
    const local = `${sdp}a=candidate:1 1 UDP 1 203.0.113.9 41010 typ srflx\r\n`;
    const { path, peerCreated } = setup(false, { trickleIce: true }, local);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(3_400);
    expect(peerCreated).toHaveBeenCalledOnce();
    expect(path.state).toBe("checking");
    expect(path.diagnostics().reason).toBeUndefined();
    expect(path.diagnostics().retryAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(150);
    expect(peerCreated).toHaveBeenCalledTimes(2);
  });

  it("rechecks a missed STUN mapping once before parking on repeated failure", async () => {
    const local = `${sdp}a=candidate:1 1 UDP 1 10.0.0.2 41010 typ host\r\n`;
    const { path, peerCreated } = setup(false, undefined, local);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(15_150);
    expect(path.diagnostics()).toMatchObject({ reason: "udp_blocked", retryAt: Date.now() + 30_000 });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(peerCreated).toHaveBeenCalledTimes(2);
    expect(path.diagnostics()).toMatchObject({ reason: "udp_blocked", retryAt: Date.now() + 600_000 });
    path.foreground(false);
    await vi.advanceTimersByTimeAsync(610_000);
    expect(peerCreated).toHaveBeenCalledTimes(2);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(peerCreated).toHaveBeenCalledTimes(3);
  });

  it.each(["stalled", "connected", "background"] as const)(
    "arms a single refresh from a late acknowledged mapping after native pre-gather (%s)",
    async (mode) => {
      const local = `${sdp}a=candidate:1 1 UDP 1 203.0.113.9 41010 typ srflx\r\n`;
      const { path, peerCreated, iceState, relay, addIceCandidate } = setup(false, { trickleIce: true }, local);
      let polls = 0;
      relay.mockImplementation(async (input) => {
        if (new URL(String(input)).pathname === HostAccessRoutes.directOffer) {
          // Native gathering can complete on an empty ICE checklist
          // before the answer arrives.
          iceState("completed");
          iceState("checking");
          return Response.json({ type: "answer", sdp, sessionId: "session" });
        }
        if (++polls === 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_800));
          return Response.json({ candidates: [] });
        }
        if (polls === 2) {
          await new Promise((resolve) => setTimeout(resolve, 1_800));
          return Response.json({ candidates: ["candidate:2 1 UDP 1 203.0.113.10 40100 typ srflx"] });
        }
        return Response.json({ candidates: [], endOfCandidates: true });
      });
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(4_200);
      expect(addIceCandidate).toHaveBeenCalledOnce();
      if (mode === "connected") iceState("connected");
      if (mode === "background") path.foreground(false);
      await vi.advanceTimersByTimeAsync(2_200);
      expect(peerCreated).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(300);
      expect(peerCreated).toHaveBeenCalledTimes(mode === "stalled" ? 2 : 1);
    },
  );

  it.each([401, 403, 409, 404, 405, 501])(
    "distinguishes a refused session from missing trickle support (%i)",
    async (status) => {
      const { path, relay } = setup(false, { trickleIce: true });
      relay
        .mockResolvedValueOnce(Response.json({ type: "answer", sdp, sessionId: "session" }))
        .mockResolvedValueOnce(new Response(null, { status }));
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(5_000);
      const legacy = [404, 405, 501].includes(status);
      const offers = relay.mock.calls.filter(
        ([input]) => new URL(String(input)).pathname === HostAccessRoutes.directOffer,
      );
      expect(offers).toHaveLength(legacy ? 2 : 1);
      expect(relay).toHaveBeenCalledTimes(offers.length + 1);
      if (legacy) {
        expect(JSON.parse(String(offers[0]?.[1]?.body)).trickle).toBe(true);
        expect(JSON.parse(String(offers[1]?.[1]?.body)).trickle).toBeUndefined();
        path.roamReset();
        await vi.advanceTimersByTimeAsync(200);
        expect(JSON.parse(String(relay.mock.calls[3]?.[1]?.body)).trickle).toBe(true);
      } else expect(path.diagnostics().reason).toBe("signaling_error");
    },
  );
  it.each(["ready", "incomplete", "private", "background"] as const)(
    "bounds a fresh ICE attempt without a UDP Relay when mappings are %s",
    async (scenario) => {
      const candidate =
        scenario === "private"
          ? "candidate:8 1 UDP 1 10.0.0.4 39000 typ host"
          : "candidate:8 1 UDP 1 203.0.113.4 41010 typ srflx raddr 10.0.0.4 rport 39000";
      const { path, peerCreated, relay } = setup(false, { trickleIce: true }, `${sdp}a=${candidate}\r\n`);
      if (scenario === "incomplete")
        relay.mockImplementation(async (input) =>
          new URL(String(input)).pathname === HostAccessRoutes.directOffer
            ? Response.json({
                type: "answer",
                sdp: `${sdp}a=candidate:2 1 UDP 1 203.0.113.5 41000 typ srflx\r\n`,
                sessionId: "ds-test",
              })
            : Response.json({ candidates: [], endOfCandidates: false }),
        );
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(peerCreated).toHaveBeenCalledOnce();
      if (scenario === "background") path.foreground(false);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(peerCreated).toHaveBeenCalledTimes(scenario === "ready" ? 2 : 1);
      expect(path.active).toBeNull();
    },
  );
  it.each(["0", "data"])("uses the negotiated MID %s for late Host candidates", async (mid) => {
    const { path, relay, addIceCandidate, iceBodies } = setup(true, { trickleIce: true });
    relay.mockResolvedValueOnce(Response.json({ type: "answer", sdp: `${sdp}a=mid:${mid}\r\n`, sessionId: "ds-test" }));
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(1_000);

    const iceCalls = relay.mock.calls.filter(([input]) => {
      return new URL(String(input)).pathname === HostAccessRoutes.directIce;
    });
    expect(iceCalls.length).toBeGreaterThanOrEqual(2);
    expect(addIceCandidate).toHaveBeenCalledWith({
      candidate: "candidate:2 1 udp 1 203.0.113.5 41000 typ srflx",
      sdpMid: mid,
      sdpMLineIndex: 0,
    });
    expect(iceBodies[1]?.receivedCandidates).toEqual(["candidate:2 1 udp 1 203.0.113.5 41000 typ srflx"]);
  });

  it.each([
    { remoteEnd: false, stalled: false },
    { remoteEnd: true, stalled: false },
    { remoteEnd: true, stalled: true },
  ])(
    "retries the same late ICE candidate within one handshake when remoteEnd=$remoteEnd and stalled=$stalled",
    async ({ remoteEnd, stalled }) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const dc = Object.assign(new EventTarget(), { readyState: "open" });
      let peer!: EventTarget & { iceGatheringState: string };
      const addIceCandidateSpy = vi.fn(async () => {});
      vi.stubGlobal(
        "RTCPeerConnection",
        class extends EventTarget {
          iceGatheringState = "gathering";
          iceConnectionState = "new";
          localDescription = { type: "offer", sdp };
          constructor() {
            super();
            peer = this as EventTarget & { iceGatheringState: string };
          }
          createOffer = () => this.localDescription;
          setLocalDescription = vi.fn(async () => {});
          setRemoteDescription = vi.fn(async () => {});
          addIceCandidate = addIceCandidateSpy;
          createDataChannel = () => dc;
          close = vi.fn();
        },
      );

      const late = "candidate:9 1 udp 1 203.0.113.9 41009 typ srflx";
      const iceBodies: Array<{ candidates: string[]; endOfCandidates?: boolean }> = [];
      let failedCandidateBatch = false;
      const relay = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname === HostAccessRoutes.directOffer) {
          return Response.json({ type: "answer", sdp, sessionId: "ds-retry" });
        }
        if (pathname === HostAccessRoutes.directIce) {
          const body = JSON.parse(String(init?.body)) as (typeof iceBodies)[number];
          iceBodies.push(body);
          if (body.candidates.includes(late) && !failedCandidateBatch) {
            failedCandidateBatch = true;
            if (stalled) {
              const signal = init?.signal;
              if (!signal) throw new Error("Missing ICE request signal");
              return new Promise<Response>((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
            }
            return new Response(null, { status: 503 });
          }
          return Response.json({
            candidates: [],
            endOfCandidates: remoteEnd,
          });
        }
        return Response.json({ type: "answer", sdp });
      });
      const path = createDirectPath({
        relay,
        verify: vi.fn(async () => 20),
        changed: vi.fn(),
        relayLatency: () => 100,
        confirmFallback: vi.fn(async () => 100),
        grantId: "grant",
        instanceId: "instance",
        origin: "https://host.invalid",
        headers: {},
        capabilities: { trickleIce: true },
      });
      cleanup.push(path.close);

      path.foreground(true);
      await vi.advanceTimersByTimeAsync(900);
      peer.iceGatheringState = "complete";
      peer.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: { candidate: late } }));
      await vi.advanceTimersByTimeAsync(stalled ? 5_000 : 2_000);
      const firstCandidateBatch = iceBodies.findIndex((body) => body.candidates.includes(late));
      expect(firstCandidateBatch).toBeGreaterThanOrEqual(0);
      const candidateBatches = iceBodies.filter((body) => body.candidates.includes(late));
      expect(candidateBatches).toHaveLength(2);
      expect(candidateBatches[1]?.candidates).toEqual([late]);
      const retryIndex = iceBodies.findIndex(
        (body, index) => index > firstCandidateBatch && body.candidates.includes(late),
      );
      expect(retryIndex).toBeGreaterThan(firstCandidateBatch);
      expect(iceBodies.slice(retryIndex + 1).every((body) => !body.endOfCandidates)).toBe(true);
      if (remoteEnd) expect(iceBodies).toHaveLength(3);
    },
  );

  it("postpones checks during live output and stops checking a quiet stream after a short burst", async () => {
    const { path, verify, confirmFallback } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    const link = path.active!;
    for (let i = 0; i < 100; i++) {
      path.noteEvent(link);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(verify).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(verify).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(verify).toHaveBeenCalledTimes(5);
    expect(confirmFallback).not.toHaveBeenCalled();
    expect(path.active).toBe(link);
  });

  it.each(["lost", "resumed", "hidden"] as const)(
    "only hands off a silent stream after a stalled proof and a verified standby (%s)",
    async (state) => {
      const { path, verify, confirmFallback } = setup();
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(500);
      const link = path.active!;
      let finish!: (ms: number) => void;
      let confirm!: (ms: number) => void;
      verify.mockReturnValueOnce(
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
      );
      confirmFallback.mockReturnValueOnce(
        new Promise<number>((resolve) => {
          confirm = resolve;
        }),
      );
      path.noteEvent(link);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(confirmFallback).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(confirmFallback).toHaveBeenCalledOnce();
      expect(path.active).toBe(link);
      if (state === "resumed") path.noteEvent(link);
      if (state === "hidden") path.foreground(false);
      confirm(40);
      await vi.advanceTimersByTimeAsync(1);
      finish(30);
      await vi.advanceTimersByTimeAsync(1);
      expect(path.active).toBe(state === "lost" ? null : link);
      if (state === "hidden") {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(verify).toHaveBeenCalledTimes(3);
      }
    },
  );

  it("cancels the quiet interval on backgrounding and ignores events from a previous channel", async () => {
    const { path, verify } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    const old = path.active!;
    path.noteEvent(old);
    path.foreground(false);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(verify).toHaveBeenCalledTimes(2);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(1);
    path.fail(old);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(path.active).toBeTruthy();
    expect(path.active).not.toBe(old);
    path.noteEvent(old);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(verify).toHaveBeenCalledTimes(5);
  });

  it("uses one early proof for a burst of slow responses and requires confirmation before falling back", async () => {
    const { path, verify, confirmFallback } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    const link = path.active!;
    const done = path.watchRequest(link);
    done?.();
    await vi.advanceTimersByTimeAsync(400);
    expect(verify).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 8; i++) path.watchRequest(link);
    verify.mockResolvedValue(250);
    await vi.advanceTimersByTimeAsync(200);
    expect(verify).toHaveBeenCalledTimes(3);
    expect(path.active).toBe(link);
    expect(confirmFallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(verify).toHaveBeenCalledTimes(4);
    expect(confirmFallback).toHaveBeenCalledOnce();
    expect(path.active).toBeNull();
  });

  it("does not chase slow Host work or probe a hidden tab", async () => {
    const { path, verify, confirmFallback } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    const link = path.active!;
    path.watchRequest(link);
    await vi.advanceTimersByTimeAsync(300);
    path.watchRequest(link);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(verify).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(500);
    path.watchRequest(link);
    path.foreground(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(confirmFallback).not.toHaveBeenCalled();
    expect(verify).toHaveBeenCalledTimes(3);
    expect(path.active).toBe(link);
  });

  it.each([45, 1_200, null])("tests a stalled channel against a fresh standby of %s ms", async (rtt) => {
    const { path, verify, confirmFallback } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    const link = path.active!;
    let finish!: (ms: number) => void;
    verify.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );
    confirmFallback.mockResolvedValue(rtt);
    path.watchRequest(link);
    await vi.advanceTimersByTimeAsync(1_199);
    expect(confirmFallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(confirmFallback).toHaveBeenCalledOnce();
    expect(path.active).toBe(rtt === 45 ? null : link);
    finish(20);
    await vi.advanceTimersByTimeAsync(1);
    expect(path.active).toBe(rtt === 45 ? null : link);
  });

  it("keeps a functioning channel when the backup is offline or no longer faster", async () => {
    const { path, verify, confirmFallback } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    verify.mockResolvedValue(215);
    confirmFallback.mockResolvedValueOnce(null).mockResolvedValueOnce(300);
    await vi.advanceTimersByTimeAsync(34_000);
    expect(confirmFallback).toHaveBeenCalledTimes(2);
    expect(path.active?.rttMs).toBe(215);
  });

  it("waits for two good proofs and ignores a single slow sample before falling back", async () => {
    const { path, verify, changed, peerCreated, channel } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(peerCreated).toHaveBeenCalledWith({ iceServers: DIRECT_STUN_URLS.map((urls) => ({ urls })) });
    expect(channel).toHaveBeenCalledWith(DIRECT_CHANNEL_LABEL, { ordered: true });
    expect(path.active).toBeNull();
    expect(verify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300);
    expect(path.active?.rttMs).toBe(20);
    verify.mockResolvedValueOnce(220);
    await vi.advanceTimersByTimeAsync(17_000);
    expect(path.active?.rttMs).toBe(20);
    verify.mockResolvedValue(200);
    await vi.advanceTimersByTimeAsync(17_000);
    expect(path.active).toBeNull();
    expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(2);
  });

  it("declines a slower channel and never continues a stale negotiation", async () => {
    const { path, changed, peerClosed, verify, relay } = setup();
    verify.mockResolvedValueOnce(120);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(path.active).toBeNull();
    expect(peerClosed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_100);
    expect(relay).toHaveBeenCalledTimes(2);
    path.close();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(peerClosed).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalledWith(true);
    expect(relay).toHaveBeenCalledTimes(2);
  });

  it("backs off when UDP is blocked and pauses discovery while hidden", async () => {
    const { path, peerCreated, peerClosed, verify } = setup(false);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(15_150);
    expect(peerClosed).toHaveBeenCalledOnce();
    path.foreground(false);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(peerCreated).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(peerCreated).toHaveBeenCalledTimes(2);
    expect(peerClosed).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(peerCreated).toHaveBeenCalledTimes(2);
    path.foreground(false);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(peerCreated).toHaveBeenCalledTimes(2);
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(peerCreated).toHaveBeenCalledTimes(3);
    expect(verify).not.toHaveBeenCalled();
    expect(path.active).toBeNull();
  });

  it("allows a single manual retry during backoff", async () => {
    const { path, relay } = setup();
    relay.mockResolvedValueOnce(new Response(null, { status: 403 }));
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(path.state).toBe("retrying");
    path.retry();
    path.retry();
    await vi.advanceTimersByTimeAsync(100);
    expect(path.state).toBe("checking");
    path.retry();
    await vi.advanceTimersByTimeAsync(300);
    expect(path.state).toBe("active");
    expect(relay).toHaveBeenCalledTimes(2);
  });

  it("resolves a manual retry only after the new direct attempt settles", async () => {
    const { path, relay } = setup();
    relay.mockResolvedValueOnce(new Response(null, { status: 403 }));
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(path.state).toBe("retrying");

    const retry = path.retry();
    let settled = false;
    void retry.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(350);
    await retry;
    expect(settled).toBe(true);
    expect(path.state).toBe("active");
    expect(relay).toHaveBeenCalledTimes(2);
  });

  it("allows one quick recovery for a proven channel, but backs off on repeated loss", async () => {
    const { path, peerCreated } = setup();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(500);
    path.fail(path.active!);
    expect(path.state).toBe("retrying");
    await vi.advanceTimersByTimeAsync(2_499);
    expect(peerCreated).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(351);
    expect(path.state).toBe("active");
    expect(peerCreated).toHaveBeenCalledTimes(2);
    path.fail(path.active!);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(peerCreated).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(351);
    expect(peerCreated).toHaveBeenCalledTimes(3);
    expect(path.state).toBe("active");
  });

  it("replaces an unfinished gather on roam without letting its late response win", async () => {
    const { path, relay, peerCreated, peerClosed, verify } = setup();
    let resolve!: (res: Response) => void;
    relay.mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(path.state).toBe("checking");
    path.roamReset();
    await vi.advanceTimersByTimeAsync(510);
    expect(peerCreated).toHaveBeenCalledTimes(2);
    expect(peerClosed).toHaveBeenCalledOnce();
    expect(path.state).toBe("active");
    const active = path.active;
    resolve(Response.json({ type: "answer", sdp }));
    await vi.advanceTimersByTimeAsync(500);
    expect(path.active).toBe(active);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it.each(["healthy", "failed"] as const)(
    "checks a live channel on network change and bounds recovery (%s)",
    async (state) => {
      const { path, verify, peerClosed, peerCreated } = setup();
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(500);
      const original = path.active;
      if (state === "failed") verify.mockRejectedValueOnce(new Error("Relay channel disconnected"));
      path.roamReset();
      await vi.advanceTimersByTimeAsync(149);
      expect(peerCreated).toHaveBeenCalledOnce();
      if (state === "healthy") {
        expect(path.active).toBe(original);
        expect(peerClosed).not.toHaveBeenCalled();
        path.fail(path.active!);
        await vi.advanceTimersByTimeAsync(2000);
        expect(peerCreated).toHaveBeenCalledOnce();
      } else {
        expect(peerClosed).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(351);
        expect(path.state).toBe("active");
        expect(peerCreated).toHaveBeenCalledTimes(2);
        verify.mockRejectedValueOnce(new Error("Relay channel disconnected"));
        path.roamReset();
        await vi.advanceTimersByTimeAsync(14999);
        expect(peerCreated).toHaveBeenCalledTimes(2);
      }
    },
  );

  it("Tailscale netcheck parks confirmed symmetric NAT retries for 10 min and wakes immediately on roamReset", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const peerCreated = vi.fn();
    const symSdp = [
      "v=0",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "a=candidate:1 1 udp 1686052607 203.0.113.5 41000 typ srflx raddr 192.168.1.10 rport 51234",
      "a=candidate:2 1 udp 1686052606 203.0.113.5 41999 typ srflx raddr 192.168.1.10 rport 51234",
      "",
    ].join("\r\n");
    const dc = Object.assign(new EventTarget(), { readyState: "connecting" });
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends EventTarget {
        constructor() {
          super();
          peerCreated();
        }
        iceGatheringState = "complete";
        localDescription = { type: "offer", sdp: symSdp };
        createOffer = () => this.localDescription;
        setLocalDescription = vi.fn();
        setRemoteDescription = vi.fn();
        createDataChannel = () => dc;
        close = vi.fn();
      },
    );
    const path = createDirectPath({
      relay: vi.fn(async () => Response.json({ type: "answer", sdp })),
      verify: vi.fn(async () => 20),
      changed: vi.fn(),
      relayLatency: () => 100,
      confirmFallback: vi.fn(async () => 100),
      grantId: "grant",
      instanceId: "instance",
      origin: "https://host.invalid",
      headers: {},
    });
    cleanup.push(path.close);
    path.foreground(true);
    // Let OPEN_MS (15s) timeout fire under confirmed symmetric NAT
    await vi.advanceTimersByTimeAsync(15_200);
    expect(peerCreated).toHaveBeenCalledTimes(1);
    expect(path.diagnostics().natProfile).toBe("hard_symmetric");
    expect(path.diagnostics().reason).toBe("symmetric_nat");

    // Still parked after 5 minutes (no wasteful hole-punch battery drain!)
    await vi.advanceTimersByTimeAsync(300_000);
    expect(peerCreated).toHaveBeenCalledTimes(1);

    // Network roam immediately clears symmetric NAT park and retries in 150ms!
    path.roamReset();
    await vi.advanceTimersByTimeAsync(200);
    expect(peerCreated).toHaveBeenCalledTimes(2);
  });
});
