import { describe, expect, it, vi } from "vitest";
import { EventLoopMonitor } from "./event-loop.ts";
import { ResourceTelemetryCollector } from "./resource-telemetry.ts";

describe("EventLoopMonitor & ResourceTelemetryCollector", () => {
  it("pauses idle sampling, resumes on demand and stays stopped after shutdown", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const monitor = new EventLoopMonitor();
    let busy = true;
    try {
      monitor.start(() => busy);
      vi.advanceTimersByTime(60_000);
      expect(monitor.snapshot().enabled).toBe(true);
      busy = false;
      vi.advanceTimersByTime(25_000);
      monitor.noteActivity();
      vi.advanceTimersByTime(25_000);
      expect(monitor.snapshot().enabled).toBe(true);
      vi.advanceTimersByTime(5_000);
      expect(monitor.snapshot()).toMatchObject({ enabled: false, sampleCount: 0 });
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(72 * 60 * 60 * 1_000);
      expect(monitor.snapshot()).toMatchObject({ enabled: false, sampleCount: 0 });
      expect(vi.getTimerCount()).toBe(0);
      monitor.noteActivity();
      expect(monitor.snapshot().enabled).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      monitor.stop();
      monitor.noteActivity();
      expect(monitor.snapshot().enabled).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      monitor.stop();
      vi.useRealTimers();
    }
  });

  it("measures event loop delay and exposes a healthy Doctor check", async () => {
    const monitor = new EventLoopMonitor({ resolutionMs: 10 });
    monitor.start();
    try {
      await new Promise((r) => setTimeout(r, 40));
      const snap = monitor.snapshot();
      expect(snap.enabled).toBe(true);
      expect(snap.sampleCount).toBeGreaterThan(0);
      expect(snap.p50Ms).toBeGreaterThanOrEqual(0);
      const check = monitor.toDoctorCheck();
      expect(check.id).toBe("runtime.event_loop");
      expect(["ok", "warn"]).toContain(check.status);
    } finally {
      monitor.stop();
    }
  });

  it("keeps zero background sampling when unsubscribed, groups processes into fixed buckets, and bounds history", async () => {
    let clock = 1_000_000;
    const collector = new ResourceTelemetryCollector({
      now: () => clock,
      sampleIntervalMs: 250,
      bounds: { maxSnapshots: 3, maxAgeMs: 10_000, maxBytes: 12_000 },
      collectGroups: () => [
        { pid: 101, startTimeMs: 500, group: "pty-holder" },
        { pid: 201, startTimeMs: 600, group: "terminals" },
        { pid: 202, startTimeMs: 610, group: "terminals" },
        // Duplicate (pid, startTimeMs) should deduplicate
        { pid: 202, startTimeMs: 610, group: "terminals" },
      ],
    });

    expect(collector.isSampling).toBe(false);
    expect(collector.subscriberCount).toBe(0);

    const s1 = await collector.sampleNow();
    expect(s1.seq).toBe(1);
    expect(s1.groups.map((g) => g.group)).toEqual([
      "host",
      "pty-holder",
      "agent-holder",
      "computer-daemon",
      "terminals",
      "agents",
    ]);
    expect(s1.groups.find((g) => g.group === "pty-holder")?.count).toBe(1);
    expect(s1.groups.find((g) => g.group === "terminals")?.count).toBe(2);

    // Subscribe enables live timer; unsubscribe returns to zero background sampling.
    const seen: number[] = [];
    const unsub = collector.subscribe((snap) => seen.push(snap.seq));
    expect(collector.isSampling).toBe(true);
    unsub();
    expect(collector.isSampling).toBe(false);

    // Enforces maxSnapshots bound.
    clock += 1000;
    await collector.sampleNow();
    clock += 1000;
    await collector.sampleNow();
    clock += 1000;
    await collector.sampleNow();
    expect(collector.getHistory().length).toBeLessThanOrEqual(3);

    // Age eviction drops stale snapshots.
    clock += 20_000;
    expect(collector.getHistory().length).toBe(0);
    collector.close();
  });
});
