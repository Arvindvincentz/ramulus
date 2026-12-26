import { HostAccessRoutes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDirectPath } from "./direct-path.ts";

const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";

const boundFetch = async () => new Response("bound");
const createDirectMuxFetch = vi.fn(async (..._args: unknown[]) => boundFetch);
const waitForDirectMuxIdle = vi.fn<() => Promise<void> | undefined>();
const pingRelayHost = vi.fn(async () => 90);
const pingDirectMuxFetch = vi.fn(async (send: typeof fetch): Promise<number | null> => (send === boundFetch ? 8 : 18));

vi.mock("@ramulus/relay-transport", () => ({
  createDirectFetch: async () => async () => new Response("direct"),
  pingDirectMuxFetch,
  createDirectMuxFetch,
  waitForDirectMuxIdle,
  pingRelayHost,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pingDirectMuxFetch.mockReset();
  createDirectMuxFetch.mockClear();
  pingRelayHost.mockClear();
  waitForDirectMuxIdle.mockReset();
});

describe("Direct Disco promotion", () => {
  function fixture(proofMs = 20, reference: () => number | null = () => 100) {
    vi.useFakeTimers();
    const channel = Object.assign(new EventTarget(), { readyState: "open" as const });
    let peer!: EventTarget & { iceConnectionState: string };
    function iceState(state: RTCIceConnectionState) {
      peer.iceConnectionState = state;
      peer.dispatchEvent(new Event("iceconnectionstatechange"));
    }
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends EventTarget {
        constructor() {
          super();
          peer = this;
        }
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

    const verify = vi.fn(async () => proofMs);
    const beforeConnect = vi.fn(async () => {});
    const beforePromotion = vi.fn(async () => {});
    const relay = vi.fn(async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).pathname).toBe(HostAccessRoutes.directOffer);
      return Response.json({ type: "answer", sdp });
    });
    const changed = vi.fn();
    const path = createDirectPath({
      relay,
      verify,
      changed,
      relayLatency: reference,
      beforeConnect,
      beforePromotion,
      confirmFallback: async () => 100,
      grantId: "grant",
      instanceId: "instance",
      origin: "https://host.invalid",
      headers: {},
    });

    return { path, verify, beforeConnect, beforePromotion, changed, iceState };
  }
  it("does not let a late route proof consume a scheduled retry", async () => {
    const { path, verify, beforeConnect } = fixture();
    let finish!: () => void;
    beforeConnect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    try {
      path.foreground(true);
      const settled = vi.fn();
      void path.retry().then(settled);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).not.toHaveBeenCalled();
      expect(path.diagnostics().stage).toBe("authorizing");
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
      expect(path.diagnostics()).toMatchObject({ state: "retrying", reason: "timeout", stage: "authorizing" });
      await vi.advanceTimersByTimeAsync(18_000);
      expect(path.state).toBe("active");
      finish();
      await vi.advanceTimersByTimeAsync(500);
      expect(beforeConnect).toHaveBeenCalledTimes(2);
      expect(verify).toHaveBeenCalledOnce();
      expect(path.state).toBe("active");
    } finally {
      path.close();
    }
  });

  it.each(["recover", "checking", "failed", "denied", "hidden"] as const)(
    "moves the stream to standby during the ICE grace period (%s)",
    async (mode) => {
      const { path, verify, changed, iceState } = fixture();
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(500);
        const original = path.active;
        expect(original).toBeTruthy();
        iceState("disconnected");
        expect(path.active).toBeNull();
        expect(path.diagnostics()).toMatchObject({ state: "checking", stage: "recovering" });
        expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(5_000);
        if (mode === "failed" || mode === "checking") {
          iceState(mode);
          if (mode === "checking") await vi.advanceTimersByTimeAsync(1_001);
          expect(path.state).toBe("retrying");
          expect(verify).toHaveBeenCalledOnce();
          expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(2);
          return;
        }
        if (mode === "hidden") path.foreground(false);
        if (mode === "denied") verify.mockRejectedValueOnce(new Error("revoked"));
        iceState("connected");
        expect(path.active).toBeNull();
        if (mode === "hidden") {
          await vi.advanceTimersByTimeAsync(3_000);
          expect(verify).toHaveBeenCalledOnce();
          path.foreground(true);
        }
        await vi.advanceTimersByTimeAsync(300);
        expect(verify).toHaveBeenCalledTimes(2);
        expect(path.diagnostics().attemptCount).toBe(1);
        expect(path.active).toBe(mode === "denied" ? null : original);
        expect(path.diagnostics().stage).toBeUndefined();
        expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(mode === "denied" ? 2 : 3);
      } finally {
        path.close();
      }
    },
  );

  it.each([18, 180])("checks two fresh echoes after a backlogged signed response, second echo %d ms", async (ms) => {
    const { path, verify, iceState } = fixture();
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(500);
      const original = path.active;
      iceState("disconnected");
      verify.mockResolvedValueOnce(315);
      pingDirectMuxFetch.mockResolvedValueOnce(15).mockResolvedValueOnce(ms);
      iceState("connected");
      await vi.advanceTimersByTimeAsync(150);
      expect(path.active).toBeNull();
      await vi.advanceTimersByTimeAsync(100);
      expect(path.active).toBe(ms === 18 ? original : null);
      expect(pingDirectMuxFetch).toHaveBeenCalledTimes(3);
    } finally {
      path.close();
    }
  });
  it("uses one full proof followed by a lightweight mux ping", async () => {
    const { path, verify, changed } = fixture();
    path.foreground(true);
    await vi.advanceTimersByTimeAsync(300);

    expect(verify).toHaveBeenCalledOnce();
    expect(pingDirectMuxFetch).toHaveBeenCalledOnce();
    expect(path.active?.rttMs).toBe(19);
    expect(changed).toHaveBeenCalledWith(true);
    path.close();
  });
  it.each(["recover", "timeout", "denied", "slow", "hide", "close", "writing"] as const)(
    "keeps a stalled channel off the request path until a new proof and echo succeed (%s)",
    async (mode) => {
      const { path, verify, changed, beforePromotion } = fixture();
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(500);
        const link = path.active!;
        let release!: () => void;
        pingDirectMuxFetch.mockImplementationOnce(
          () =>
            new Promise<number>((resolve, reject) => {
              release = () => (mode === "timeout" ? reject(new DOMException("lost", "TimeoutError")) : resolve(1_800));
            }),
        );
        path.watchRequest(link);
        await vi.advanceTimersByTimeAsync(1_201);
        expect(path.active).toBeNull();
        expect(path.state).toBe("checking");
        expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(2);
        if (mode === "denied") verify.mockRejectedValueOnce(new Error("not authorized"));
        if (mode === "slow") pingDirectMuxFetch.mockResolvedValueOnce(200);
        if (mode === "hide") path.foreground(false);
        if (mode === "close") path.close();
        let written!: () => void;
        if (mode === "writing")
          beforePromotion.mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                written = resolve;
              }),
          );
        release();
        await vi.advanceTimersByTimeAsync(250);
        if (mode === "hide" || mode === "close") {
          expect(verify).toHaveBeenCalledOnce();
          expect(path.active).toBeNull();
          if (mode === "close") return;
          path.foreground(true);
          await vi.advanceTimersByTimeAsync(250);
        }
        if (mode === "writing") {
          expect(path.active).toBeNull();
          written();
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(verify).toHaveBeenCalledTimes(2);
        expect(path.diagnostics().attemptCount).toBe(1);
        if (mode === "denied" || mode === "slow") {
          expect(path.active).toBeNull();
          expect(path.state).toBe("retrying");
          expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(2);
        } else {
          expect(path.active).toBe(link);
          expect(path.diagnostics().directRttMs).toBeLessThan(100);
          expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(3);
        }
      } finally {
        path.close();
      }
    },
  );

  it("does not destroy an authenticated channel on an isolated idle echo timeout", async () => {
    const { path, verify, changed } = fixture();
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(400);
      const original = path.active;
      pingDirectMuxFetch.mockRejectedValueOnce(new DOMException("lost", "TimeoutError"));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(path.active).toBe(original);
      expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(1);
      expect(path.diagnostics().discoLossRate).toBeGreaterThan(0);
    } finally {
      path.close();
    }
  });
  it.each([
    { first: 15, second: 14, reference: 5, active: true },
    { first: 28, second: 92, reference: 100, active: true },
    { first: 95, second: 95, reference: 100, active: true },
    { first: 16, second: 8, reference: 5, active: false },
    { first: 24, second: 96, reference: 100, active: false },
    { first: 98, second: 5, reference: 100, active: false },
    { first: 8, second: Number.NaN, reference: 100, active: false },
    { first: -1, second: 8, reference: 100, active: false },
  ])(
    "requires two qualifying echoes when the first signed request is slow ($first, $second, $reference)",
    async ({ first, second, reference, active }) => {
      const { path, verify, changed, beforePromotion } = fixture(240, () => reference);
      pingDirectMuxFetch.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(600);
        expect(verify).toHaveBeenCalledOnce();
        expect(path.diagnostics().attemptCount).toBe(1);
        expect(!!path.active).toBe(active);
        expect(beforePromotion).toHaveBeenCalledTimes(active ? 1 : 0);
        if (active) {
          expect(pingDirectMuxFetch).toHaveBeenCalledTimes(2);
          expect(path.active?.rttMs).toBe(Math.round((first + second) / 2));
          expect(path.active?.jitterMs).toBe(Math.round(Math.abs(first - second) / 2));
          expect(changed).toHaveBeenCalledWith(true);
        } else {
          expect(path.diagnostics().reason).toBe("slower_than_relay");
          expect(changed).not.toHaveBeenCalledWith(true);
        }
      } finally {
        path.close();
      }
    },
  );

  it("cannot use echoes to rescue a rejected identity", async () => {
    const { path, verify, beforePromotion } = fixture(240);
    verify.mockRejectedValueOnce(new Error("not authorized"));
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(verify).toHaveBeenCalledOnce();
      expect(pingDirectMuxFetch).not.toHaveBeenCalled();
      expect(beforePromotion).not.toHaveBeenCalled();
      expect(path.active).toBeNull();
    } finally {
      path.close();
    }
  });

  it.each(["hide", "stop", "switch", "timeout", "missing"] as const)(
    "discards a stale or incomplete confirmation (%s)",
    async (mode) => {
      let reference = 100;
      const { path, verify, beforePromotion, changed } = fixture(240, () => reference);
      let complete!: (ms: number | null) => void;
      pingDirectMuxFetch.mockResolvedValueOnce(60).mockImplementationOnce(
        () =>
          new Promise<number | null>((resolve) => {
            complete = resolve;
          }),
      );
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(600);
        expect(pingDirectMuxFetch).toHaveBeenCalledTimes(2);
        expect(path.active).toBeNull();
        if (mode === "hide") path.foreground(false);
        if (mode === "stop") path.close();
        if (mode === "switch") reference = 30;
        if (mode === "timeout") await vi.advanceTimersByTimeAsync(15000);
        complete(mode === "missing" ? null : 10);
        await vi.advanceTimersByTimeAsync(30);
        expect(path.active).toBeNull();
        expect(verify).toHaveBeenCalledOnce();
        expect(beforePromotion).not.toHaveBeenCalled();
        expect(changed).not.toHaveBeenCalledWith(true);
      } finally {
        path.close();
      }
    },
  );

  it("checks a faster standby again when pending write headers arrive", async () => {
    let reference = 100;
    const { path, beforePromotion } = fixture(240, () => reference);
    let done!: () => void;
    beforePromotion.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          done = r;
        }),
    );
    pingDirectMuxFetch.mockResolvedValueOnce(40).mockResolvedValueOnce(42);
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(beforePromotion).toHaveBeenCalledOnce();
      expect(path.diagnostics().stage).toBe("switching");
      reference = 22;
      done();
      await vi.advanceTimersByTimeAsync(20);
      expect(path.active).toBeNull();
      expect(path.diagnostics().reason).toBe("slower_than_relay");
    } finally {
      path.close();
    }
  });

  it("keeps the confirmation gap and never bypasses pending write headers", async () => {
    const { path, beforePromotion } = fixture(240);
    const times: number[] = [];
    let release!: () => void;
    beforePromotion.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const ping = async () => {
      times.push(Date.now());
      return 10;
    };
    pingDirectMuxFetch.mockImplementationOnce(ping).mockImplementationOnce(ping);
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(times).toHaveLength(2);
      expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(100);
      expect(beforePromotion).toHaveBeenCalledOnce();
      expect(path.active).toBeNull();
      release();
      await vi.advanceTimersByTimeAsync(10);
      expect(path.active?.rttMs).toBe(10);
    } finally {
      path.close();
    }
  });
});

describe("Native UDP Peer Relay promotion", () => {
  it.each([
    { samples: [20, 19, 20], standby: 50, active: true },
    { samples: [20, 19, 31], standby: 50, active: false },
    { samples: [190, 165, 180], standby: 210, active: false },
  ])("requires all three paired echoes to meet the latency budget $samples", async ({ samples, standby, active }) => {
    vi.useFakeTimers();
    let n = 0;
    const standbyPing = vi.fn(async () => standby);
    const beforePromotion = vi.fn(async () => {});
    const verify = vi.fn(async () => 500);
    const path = createDirectPath({
      relay: vi.fn(),
      verify,
      beforePromotion,
      changed: vi.fn(),
      grantId: "grant",
      instanceId: "host",
      origin: "https://ramulus.invalid",
      headers: {},
      relayLatency: () => 600,
      confirmFallback: async () => standby,
      openPeerRelay: async () => ({
        transportMode: "noise",
        send: vi.fn(),
        discoPing: async () => samples[n++] ?? null,
        standbyPing,
      }),
    });
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(310);
      expect(path.active).toBeNull();
      await vi.advanceTimersByTimeAsync(150);
      expect(verify).toHaveBeenCalledOnce();
      expect(!!path.active).toBe(active);
      expect(beforePromotion).toHaveBeenCalledTimes(active ? 1 : 0);
      if (active) {
        expect(standbyPing).toHaveBeenCalledTimes(3);
        expect(path.active?.rttMs).toBe(20);
      }
    } finally {
      path.close();
    }
  });
});

describe("Browser path selection", () => {
  function fixture(firstDirect: boolean, frameCap?: number, enablePeer = true) {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const channel = () => Object.assign(new EventTarget(), { readyState: "open" });
    const close = vi.fn();
    const offers: string[] = [];
    const directSdp = `${sdp}a=candidate:1 1 UDP 12345 192.168.1.2 7777 typ host\r\n`;
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends EventTarget {
        iceGatheringState = "complete";
        iceConnectionState = "new";
        sctp = { maxMessageSize: 256 * 1024 };
        localDescription = { type: "offer", sdp: directSdp };
        createOffer = async () => this.localDescription;
        createDataChannel = channel;
        setLocalDescription = vi.fn();
        setRemoteDescription = vi.fn();
        addIceCandidate = vi.fn();
        close = close;
      },
    );
    const changed = vi.fn();
    const path = createDirectPath({
      ...(enablePeer ? { browserRelay: "udp://203.0.113.2:4319" } : {}),
      relay: async (input) => {
        const route = new URL(String(input)).pathname;
        offers.push(route);
        if (route === HostAccessRoutes.peerRelay) return Response.json({ type: "answer", sdp, mode: "noise" });
        if (!firstDirect && offers.length === 1) return new Response(null, { status: 403 });
        return Response.json({
          type: "answer",
          sdp,
          mode: "dtls-bound",
          channelBinding: "A".repeat(43),
          maxReceiveFrameBytes: frameCap,
        });
      },
      verify: async () => 9,
      changed,
      relayLatency: () => 100,
      confirmFallback: async () => 100,
      grantId: "grant",
      instanceId: "host",
      origin: "https://host.invalid",
      headers: {},
      capabilities: { dtlsBound: true },
    });
    return { path, offers, close, changed };
  }
  it.each([
    [undefined, 16384],
    [65536, 65536],
  ] as const)("keeps healthy Direct and honors a Host frame limit of %s", async (cap, bytes) => {
    const { path, offers } = fixture(true, cap);
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(path.state).toBe("active");
      expect(path.diagnostics().natProfile).toBeUndefined();
      expect(path.peerState).toBeUndefined();
      expect(offers).toEqual([HostAccessRoutes.directOffer]);
      expect(createDirectMuxFetch.mock.calls[0]?.[4]).toMatchObject({ maxMessageSize: bytes });
    } finally {
      path.close();
    }
  });
  it("keeps probing Direct through a verified UDP relay and retires the peer after promotion", async () => {
    const { path, offers, close, changed } = fixture(false);
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(800);
      expect(path.peerState).toBe("active");
      expect(path.usingPeerRelay).toBe(true);
      expect(pingRelayHost).toHaveBeenCalledTimes(3);
      expect(path.diagnostics().natProfile).toBeUndefined();
      path.checkActive();
      await vi.advanceTimersByTimeAsync(5);
      expect(path.peerState).toBe("active");
      expect(offers).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(16000);
      expect(path.state).toBe("active");
      expect(path.usingPeerRelay).toBe(false);
      expect(path.peerState).toBeUndefined();
      expect(offers).toEqual([HostAccessRoutes.directOffer, HostAccessRoutes.peerRelay, HostAccessRoutes.directOffer]);
      expect(close).toHaveBeenCalledTimes(2);
      expect(changed.mock.calls.filter(([handoff]) => handoff)).toHaveLength(2);
    } finally {
      path.close();
    }
  });
  it.each(["idle", "deadline", "stop"])("drains a replaced channel until %s", async (reason) => {
    const { path, close } = fixture(false);
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    waitForDirectMuxIdle.mockReturnValueOnce(pending);
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(17_000);
      expect(path.state).toBe("active");
      expect(waitForDirectMuxIdle).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(1);
      if (reason === "stop") path.close();
      if (reason === "idle") resolve();
      await vi.advanceTimersByTimeAsync(reason === "deadline" ? 45_000 : 1);
      expect(close).toHaveBeenCalledTimes(reason === "stop" ? 3 : 2);
    } finally {
      path.close();
      resolve();
    }
  });
  it.each(["direct", "peer", "stop", "failure"] as const)(
    "detaches a slower path while the old response body finishes (%s)",
    async (scenario) => {
      const { path, close } = fixture(scenario !== "peer", undefined, scenario === "peer");
      let resolve!: () => void;
      const pending = new Promise<void>((done) => {
        resolve = done;
      });
      waitForDirectMuxIdle.mockReturnValueOnce(pending);
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(1000);
        const active = path.active;
        if (!active) throw new Error("Missing active link");
        const previous = close.mock.calls.length;
        if (scenario === "failure") {
          path.fail(active);
          expect(waitForDirectMuxIdle).not.toHaveBeenCalled();
          expect(close).toHaveBeenCalledTimes(previous + 1);
          return;
        }
        pingDirectMuxFetch.mockResolvedValueOnce(280).mockResolvedValueOnce(280);
        path.checkActive();
        await vi.advanceTimersByTimeAsync(600);
        expect(path.active).toBeNull();
        expect(waitForDirectMuxIdle).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledTimes(previous);
        if (scenario === "stop") path.close();
        else resolve();
        await vi.advanceTimersByTimeAsync(1);
        expect(close).toHaveBeenCalledTimes(previous + 1);
      } finally {
        path.close();
        resolve();
      }
    },
  );
  it("stays quiet after background loss and restarts the peer promptly on wake", async () => {
    const { path, offers } = fixture(false);
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(800);
      const link = path.active;
      if (!link) throw new Error("Missing peer");
      path.foreground(false);
      path.fail(link);
      await vi.advanceTimersByTimeAsync(4000);
      expect(offers).toHaveLength(2);
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(path.peerState).toBe("active");
      expect(offers).toEqual([HostAccessRoutes.directOffer, HostAccessRoutes.peerRelay, HostAccessRoutes.peerRelay]);
    } finally {
      path.close();
    }
  });
  it.each(["stalled", "responsive", "event", "cancel", "hidden"] as const)(
    "only advances a read hedge with an outstanding mux echo (%s)",
    async (mode) => {
      const { path } = fixture(true);
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(600);
        const link = path.active;
        if (!link) throw new Error("Missing Direct");
        let finish = () => {};
        if (mode !== "responsive")
          pingDirectMuxFetch.mockImplementationOnce(
            () =>
              new Promise<number>((resolve) => {
                finish = () => resolve(8);
              }),
          );
        const launch = vi.fn();
        const release = path.watchRequest(link, launch);
        await vi.advanceTimersByTimeAsync(230);
        if (mode === "hidden") path.foreground(false);
        if (mode === "event") path.noteEvent(link);
        if (mode === "cancel") release?.();
        await vi.advanceTimersByTimeAsync(119);
        expect(launch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(launch).toHaveBeenCalledTimes(mode === "stalled" ? 1 : 0);
        finish();
        await vi.advanceTimersByTimeAsync(10);
        release?.();
        expect(path.active).toBe(link);
      } finally {
        path.close();
      }
    },
  );

  it("never sends peer offers for a Host without the capability", async () => {
    const { path, offers } = fixture(false, undefined, false);
    try {
      path.foreground(true);
      await vi.advanceTimersByTimeAsync(3500);
      expect(offers).toEqual([HostAccessRoutes.directOffer]);
      expect(path.peerState).toBeUndefined();
    } finally {
      path.close();
    }
  });
});

describe("Native Direct and Peer Relay", () => {
  it.each(["both", "trickle", "mixed", "redacted", "no-pair", "slow"] as const)(
    "adapts relay discovery to the candidate pairs and WebSocket latency (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      const addresses = [
        "candidate:1 1 udp 1 203.0.113.4 43001 typ srflx raddr 10.0.0.4 rport 49999",
        "candidate:2 1 udp 1 203.0.113.4 43002 typ srflx raddr 10.0.0.4 rport 49999",
      ];
      const description = (lines: string[]) => sdp + lines.map((line) => `a=${line}\r\n`).join("");
      const answer =
        scenario === "no-pair"
          ? ["candidate:3 1 UDP 1 2001:db8::1 42001 typ host"]
          : scenario === "redacted"
            ? addresses.map((c) => c.replace("10.0.0.4 rport 49999", "0.0.0.0 rport 0"))
            : scenario === "both"
              ? addresses
              : addresses.slice(0, 1);
      const relay = vi.fn(async (input: RequestInfo | URL) => {
        if (new URL(String(input)).pathname === HostAccessRoutes.directIce)
          return Response.json({ candidates: scenario === "no-pair" ? [] : addresses.slice(1), endOfCandidates: true });
        return Response.json({ type: "answer", sdp: description(answer), sessionId: "mapping" });
      });
      const createNativeRtc = vi.fn(() => {
        const pc = Object.assign(new EventTarget(), {
          iceGatheringState: "complete",
          iceConnectionState: "checking",
          connectionState: "connecting",
          localDescription: { sdp: description(addresses) },
          sctp: null,
          setRemoteDescription: async () => {},
          addIceCandidate: async () => {},
          close: vi.fn(),
        });
        const dc = Object.assign(new EventTarget(), {
          readyState: "connecting" as const,
          bufferedAmount: 0,
          send: vi.fn(),
          close: vi.fn(),
        });
        return { relay, pc, dc, channel: dc, prepareOffer: async () => {} };
      });
      const standbyPing = vi.fn(async () => 110);
      const path = createDirectPath({
        relay,
        origin: "https://host.invalid",
        instanceId: "host",
        grantId: "grant",
        headers: {},
        capabilities: { trickleIce: scenario === "trickle" || scenario === "no-pair" },
        verify: async () => 10,
        changed: vi.fn(),
        relayLatency: () => (scenario === "slow" ? 629 : 110),
        confirmFallback: async () => 110,
        createNativeRtc,
        openPeerRelay: async () => ({ transportMode: "noise", send: vi.fn(), discoPing: async () => 25, standbyPing }),
      });
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(550);
        if (scenario === "slow") {
          expect(standbyPing).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(400);
          expect(path.usingPeerRelay).toBe(true);
          expect(standbyPing).toHaveBeenCalledTimes(3);
          expect(createNativeRtc).toHaveBeenCalledOnce();
          return;
        }
        if (scenario === "no-pair") {
          expect(path.usingPeerRelay).toBe(true);
          expect(standbyPing).toHaveBeenCalledTimes(3);
          await vi.advanceTimersByTimeAsync(5_000);
          expect(createNativeRtc).toHaveBeenCalledOnce();
          expect(path.state).toBe("checking");
          return;
        }
        const both = scenario === "both" || scenario === "trickle";
        expect(path.peerState).toBe(both ? "active" : undefined);
        expect(standbyPing).toHaveBeenCalledTimes(both ? 3 : 0);
        expect(path.state).toBe("checking");
        if (both) {
          await vi.advanceTimersByTimeAsync(17000);
          expect(path.diagnostics().reason).toBe("symmetric_nat");
          expect(path.peerState).toBe("active");
          expect(createNativeRtc).toHaveBeenCalledOnce();
          const original = path.active;
          path.foreground(false);
          path.peerNetworkChanged();
          path.foreground(true);
          await vi.advanceTimersByTimeAsync(300);
          expect(createNativeRtc).toHaveBeenCalledOnce();
          path.peerNetworkChanged();
          await vi.advanceTimersByTimeAsync(300);
          expect(createNativeRtc).toHaveBeenCalledTimes(2);
          path.peerNetworkChanged();
          await vi.advanceTimersByTimeAsync(15000);
          expect(createNativeRtc).toHaveBeenCalledTimes(2);
          expect(path.active).toBe(original);
          // A simultaneous local notification must not shorten the peer
          // hint cooldown or start another redundant negotiation.
          path.roamReset();
          await vi.advanceTimersByTimeAsync(2000);
          expect(createNativeRtc).toHaveBeenCalledTimes(3);
          path.peerNetworkChanged();
          await vi.advanceTimersByTimeAsync(500);
          expect(createNativeRtc).toHaveBeenCalledTimes(3);
        } else {
          path.foreground(false);
          path.roamReset();
          expect(path.state).toBe("checking");
          path.foreground(true);
          await vi.advanceTimersByTimeAsync(800);
          expect(path.peerState).toBeUndefined();
          expect(standbyPing).not.toHaveBeenCalled();
        }
      } finally {
        path.close();
      }
    },
  );

  it.each(["retry", "cooldown", "connected", "hidden"] as const)(
    "refreshes a stuck checklist only with a verified fallback (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      vi.stubGlobal("RTCPeerConnection", undefined);
      const close = vi.fn();
      const handoff = vi.fn();
      let attempts = 0;
      const relay = vi.fn(async () => Response.json({ type: "answer", sdp }));
      const path = createDirectPath({
        relay,
        origin: "https://host.invalid",
        instanceId: "host",
        grantId: "grant",
        headers: {},
        relayLatency: () => 100,
        confirmFallback: async () => 100,
        verify: async () => 8,
        changed: handoff,
        createNativeRtc: () => {
          attempts++;
          const pc = Object.assign(new EventTarget(), {
            iceGatheringState: "complete",
            iceConnectionState: scenario === "connected" ? "connected" : "checking",
            connectionState: "connecting",
            localDescription: { sdp },
            sctp: null,
            setRemoteDescription: async () => {},
            addIceCandidate: async () => {},
            close,
          });
          const open = attempts > 1 && scenario === "retry";
          const dc = Object.assign(new EventTarget(), {
            readyState: open ? ("open" as const) : ("connecting" as const),
            bufferedAmount: 0,
            send: vi.fn(),
            close: vi.fn(),
          });
          return { relay, pc, dc, channel: dc, prepareOffer: async () => {} };
        },
        openPeerRelay: async () => ({
          transportMode: "noise",
          send: vi.fn(),
          discoPing: async () => 40,
          standbyPing: async () => 100,
        }),
      });
      try {
        path.foreground(true);
        await vi.advanceTimersByTimeAsync(2400);
        expect(path.peerState).toBe("active");
        expect(attempts).toBe(1);
        if (scenario === "hidden") path.foreground(false);
        await vi.advanceTimersByTimeAsync(5650);
        expect(attempts).toBe(scenario === "retry" || scenario === "cooldown" ? 2 : 1);
        expect(path.usingPeerRelay).toBe(scenario !== "retry");
        expect(handoff.mock.calls.filter(([switched]) => switched)).toHaveLength(scenario === "retry" ? 2 : 1);
        expect(close).toHaveBeenCalledTimes(scenario === "connected" ? 0 : 1);
      } finally {
        path.close();
      }
    },
  );
});
