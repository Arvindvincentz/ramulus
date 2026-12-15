import { describe, expect, it, vi } from "vitest";
import { type CommandOutputEvent, CommandOutputHub, capWireToolOutput } from "./command-output-hub.ts";

describe("CommandOutputHub & capWireToolOutput", () => {
  it("caps oversized tool output cleanly at the wire boundary without corrupting multibyte UTF-8", () => {
    const small = "ok short output";
    expect(capWireToolOutput(small, 1024)).toEqual({
      text: small,
      truncated: false,
      fullBytes: Buffer.byteLength(small, "utf8"),
    });

    const huge = "中文输出日志Line\n".repeat(6000);
    const capped = capWireToolOutput(huge, 4096);
    expect(capped.truncated).toBe(true);
    expect(capped.fullBytes).toBe(Buffer.byteLength(huge, "utf8"));
    expect(Buffer.byteLength(capped.text, "utf8")).toBeLessThanOrEqual(4096);
    expect(capped.text).not.toContain("\uFFFD");
    expect(capped.text).toContain("bytes omitted at wire boundary");

    // Tight custom budget must strictly respect maxBytes without inflating.
    const tight = capWireToolOutput("中文输出".repeat(100), 120);
    expect(tight.truncated).toBe(true);
    expect(Buffer.byteLength(tight.text, "utf8")).toBeLessThanOrEqual(120);
    expect(tight.text).not.toContain("\uFFFD");
  });

  it("coalesces throttled live output deltas only for active subscribers and bounds rolling tail memory", async () => {
    const hub = new CommandOutputHub({ maxTailBytes: 1024, throttleMs: 25 });
    const events: CommandOutputEvent[] = [];

    // Subscribing before output arrives must NOT create a phantom command entry.
    const unsub = hub.subscribe("agent-1", "tool-1", (ev) => events.push(ev));
    expect(hub.activeCount()).toBe(0);
    expect(hub.subscriberCount("agent-1", "tool-1")).toBe(1);

    // Rapid burst of 20 chunks collapses into a single throttled, bounded delivery.
    for (let i = 0; i < 20; i += 1) {
      hub.append("agent-1", "tool-1", `line-${i}:${"x".repeat(120)}\n`);
    }
    await vi.waitFor(() => expect(events.length).toBe(1), { timeout: 1_000 });
    expect(events[0]?.type).toBe("delta");
    expect(Buffer.byteLength(events[0]?.delta ?? "", "utf8")).toBeLessThanOrEqual(1024);
    expect(events[0]?.delta).toContain("line-19:");

    // Rolling tail stays strictly within maxTailBytes.
    const snap = hub.snapshot("agent-1", "tool-1");
    expect(snap).not.toBeNull();
    expect(snap?.truncated).toBe(true);
    expect(Buffer.byteLength(snap?.text ?? "", "utf8")).toBeLessThanOrEqual(1024);

    // Completion flushes immediately, and post-complete appends are ignored.
    hub.complete("agent-1", "tool-1", 0);
    const seqAfterComplete = hub.snapshot("agent-1", "tool-1")?.seq;
    hub.append("agent-1", "tool-1", "late-chunk-ignored");
    expect(hub.snapshot("agent-1", "tool-1")?.seq).toBe(seqAfterComplete);
    expect(events.at(-1)?.type).toBe("complete");
    expect(events.at(-1)?.exitCode).toBe(0);

    unsub();
    expect(hub.subscriberCount("agent-1", "tool-1")).toBe(0);
  });
});
