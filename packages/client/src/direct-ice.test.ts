import type { DirectIceBatch } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIceExchange } from "./direct-ice.ts";

const ids = { sessionId: "session", instanceId: "instance", grantId: "device" };
const candidate = "candidate:1 1 UDP 1 203.0.113.7 41561 typ srflx";
const ok = () => Response.json({ candidates: [], endOfCandidates: true });

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const owner = new AbortController();
  const send = vi.fn(async (_batch: DirectIceBatch, _signal: AbortSignal) => ok());
  const options = {
    signal: owner.signal,
    relayLatency: () => 200,
    localComplete: vi.fn(() => true),
    apply: vi.fn(async (_line: string) => {}),
    onComplete: vi.fn(),
    onUnsupported: vi.fn(),
    onRejected: vi.fn(),
    send,
  };
  return { ...options, owner, ice: createIceExchange(options) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("incremental Direct signaling", () => {
  it.each([401, 403, 409, 410, 404, 405, 501])("stops the exchange on HTTP %i", async (status) => {
    const { ice, send, onUnsupported, onRejected, onComplete } = setup();
    send.mockResolvedValueOnce(new Response(null, { status }));
    ice.start(ids);
    await vi.advanceTimersByTimeAsync(100);
    ice.enqueue(candidate);
    await vi.advanceTimersByTimeAsync(15_000);
    const legacy = [404, 405, 501].includes(status);
    expect(send).toHaveBeenCalledOnce();
    expect(onUnsupported).toHaveBeenCalledTimes(legacy ? 1 : 0);
    expect(onRejected).toHaveBeenCalledTimes(legacy ? 0 : 1);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it.each(["2", "Thu, 01 Jan 2026 00:00:02 GMT"])("never jumps an active Retry-After of %s", async (value) => {
    const { ice, send, onComplete, localComplete } = setup();
    localComplete.mockReturnValue(false);
    send.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": value } }));
    ice.start(ids);
    await vi.advanceTimersByTimeAsync(100);
    ice.enqueue(candidate);
    localComplete.mockReturnValue(true);
    ice.enqueue(null);
    await vi.advanceTimersByTimeAsync(1899);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual({ ...ids, candidates: [candidate], endOfCandidates: true });
    expect(onComplete).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds repeated errors and leaves the unsent batch intact", async () => {
    const { ice, send, onComplete } = setup();
    send.mockImplementation(async () => new Response(null, { status: 503 }));
    ice.enqueue(candidate);
    ice.start(ids);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(send).toHaveBeenCalledTimes(10);
    expect(send.mock.calls.every(([batch]) => batch.candidates[0] === candidate)).toBe(true);
    ice.close();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(10);
    expect(onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves acknowledgements across loss and never re-applies a duplicate", async () => {
    const { ice, send, apply, onComplete } = setup();
    const batch = () => Response.json({ candidates: [candidate], endOfCandidates: false });
    send.mockResolvedValueOnce(batch()).mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(batch());
    ice.start(ids);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(apply).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls.slice(1).map(([batch]) => batch.receivedCandidates)).toEqual([
      [candidate],
      [candidate],
      [candidate],
    ]);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds new candidates behind a pending request and cancels all work with the owner", async () => {
    const { ice, send, owner, onComplete } = setup();
    send.mockImplementationOnce(
      (_, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    ice.start(ids);
    ice.enqueue(candidate);
    await vi.advanceTimersByTimeAsync(900);
    expect(send).toHaveBeenCalledOnce();
    owner.abort();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(send.mock.calls[0]?.[1].aborted).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
