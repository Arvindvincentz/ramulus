import { describe, expect, it } from "vitest";
import { StopProgressTracker } from "./stop-progress.ts";

describe("emergency stop progress", () => {
  const first = {
    source: "live_capsule" as const,
    reason: "stop",
    triggeredAt: 1234,
    requestId: "one",
    sessionId: "cs-1",
    delivery: "pending" as const,
  };
  it("accepts only the bound session and keeps the local shortcut away from paired Hosts", () => {
    const tracker = new StopProgressTracker();
    expect(tracker.receive(first, "cs-2", true)).toBeNull();
    expect(tracker.receive({ ...first, sessionId: "all" }, "cs-1", true)).toBeNull();
    const all = { ...first, sessionId: "all", source: "global_shortcut" as const };
    expect(tracker.receive(all, "cs-1", false)).toBeNull();
    expect(tracker.current).toBeNull();
    expect(tracker.receive(all, "cs-1", true)).toBe("pending");
    expect(tracker.receive({ ...first, delivery: "confirmed" }, "cs-1", true)).toBeNull();
    expect(tracker.receive({ ...all, delivery: "confirmed" }, "cs-1", true)).toBe("confirmed");
  });
  it("handles same-millisecond retries, lost replies, reordering and explicit resume", () => {
    const tracker = new StopProgressTracker();
    expect(tracker.receive(first, "cs-1", true)).toBe("pending");
    const retry = { ...first, requestId: "two" };
    expect(tracker.receive(retry, "cs-1", true)).toBe("pending");
    expect(tracker.receive({ ...first, delivery: "confirmed" }, "cs-1", true)).toBeNull();
    expect(tracker.receive({ ...retry, delivery: "unknown" }, "cs-1", true)).toBe("unknown");
    expect(tracker.receive(first, "cs-1", true)).toBeNull();
    expect(tracker.receive({ ...retry, delivery: "confirmed" }, "cs-1", true)).toBe("confirmed");
    expect(tracker.receive({ ...retry, delivery: "unknown" }, "cs-1", true)).toBeNull();
    tracker.retire();
    expect(tracker.receive(retry, "cs-1", true)).toBeNull();
    expect(tracker.receive({ ...retry, delivery: "confirmed" }, "cs-1", true)).toBeNull();
    expect(tracker.current).toBeNull();
  });
  it("blocks on a legacy notification without treating it as a Host confirmation", () => {
    const tracker = new StopProgressTracker();
    expect(
      tracker.receive(
        { source: first.source, sessionId: first.sessionId, reason: "stop", triggeredAt: 111 },
        "cs-1",
        true,
      ),
    ).toBe("unknown");
    expect(tracker.receive({ ...first, delivery: "confirmed" }, "cs-1", true)).toBeNull();
  });
});
