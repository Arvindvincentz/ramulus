import { describe, expect, it } from "vitest";
import { effortCompactLabel, effortStopLabel, effortTierLevel, resolveEffortTier } from "./effort-tier.ts";

describe("effort tier mapping", () => {
  it("maps canonical and routed native effort IDs to semantic visual tiers", () => {
    expect(resolveEffortTier("off")).toBe("off");
    expect(resolveEffortTier("none")).toBe("off");
    expect(resolveEffortTier("auto")).toBe("medium");
    expect(resolveEffortTier("on")).toBe("high");
    expect(resolveEffortTier("thinking")).toBe("high");
    expect(resolveEffortTier("minimal")).toBe("minimal");
    expect(resolveEffortTier("low")).toBe("low");
    expect(resolveEffortTier("medium")).toBe("medium");
    expect(resolveEffortTier("high")).toBe("high");
    expect(resolveEffortTier("xhigh")).toBe("xhigh");
    expect(resolveEffortTier("extra-high")).toBe("xhigh");
    expect(resolveEffortTier("max")).toBe("max");
    expect(resolveEffortTier("ultra")).toBe("max");
    expect(resolveEffortTier("persistent")).toBe("max");
  });

  it("distributes unrecognized native effort names smoothly by position", () => {
    expect(resolveEffortTier("tier-a", 0, 4)).toBe("minimal");
    expect(resolveEffortTier("tier-b", 1, 4)).toBe("medium");
    expect(resolveEffortTier("tier-c", 2, 4)).toBe("high");
    expect(resolveEffortTier("tier-d", 3, 4)).toBe("max");
    expect(resolveEffortTier("solo", 0, 1)).toBe("medium");
  });

  it("returns monotonic numeric intensity levels", () => {
    const levels = (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).map(effortTierLevel);
    expect(levels).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("compacts known English chip labels while preserving native and CJK labels", () => {
    expect(effortCompactLabel("Extra high", "xhigh")).toBe("XHigh");
    expect(effortCompactLabel("Minimal", "minimal")).toBe("Min");
    expect(effortCompactLabel("Medium", "medium")).toBe("Med");
    expect(effortCompactLabel("Medium Fast", "medium-fast")).toBe("Med⚡");
    expect(effortCompactLabel("persistent", "persistent")).toBe("persistent");
    expect(effortCompactLabel("超高", "xhigh")).toBe("超高");
    expect(effortCompactLabel("最少", "minimal")).toBe("最少");
  });

  it("keeps short-scale stop labels full and degrades long English labels on dense scales", () => {
    // 4-stop scale keeps full labels
    expect(effortStopLabel("Low", "low", 4)).toBe("Low");
    expect(effortStopLabel("Medium", "medium", 4)).toBe("Medium");
    expect(effortStopLabel("Extra high", "xhigh", 4)).toBe("Extra high");
    expect(effortStopLabel("Persistent", "persistent", 4)).toBe("Persistent");

    // 5-stop scale keeps moderate words and degrades only very long words
    expect(effortStopLabel("Minimal", "minimal", 5)).toBe("Minimal");
    expect(effortStopLabel("Medium", "medium", 5)).toBe("Medium");
    expect(effortStopLabel("Extra high", "xhigh", 5)).toBe("XHigh");
    expect(effortStopLabel("Persistent", "persistent", 5)).toBe("Persist");

    // 7-stop dense scale compacts long English words while keeping short & CJK labels intact
    expect(
      [
        ["Low", "low"],
        ["Medium", "medium"],
        ["High", "high"],
        ["Extra high", "xhigh"],
        ["Max", "max"],
        ["Ultra", "ultra"],
        ["Persistent", "persistent"],
      ].map(([full, id]) => effortStopLabel(full!, id!, 7)),
    ).toEqual(["Low", "Med", "High", "XHigh", "Max", "Ultra", "Persist"]);
    expect(effortStopLabel("Minimal", "minimal", 7)).toBe("Min");
    expect(effortStopLabel("Default", "default", 7)).toBe("Def");
    expect(effortStopLabel("Medium Fast", "medium-fast", 6)).toBe("Med⚡");
    expect(effortStopLabel("高 Fast", "high-fast", 4)).toBe("高 Fast");

    // CJK and non-ASCII localized labels stay in their own language
    expect(effortStopLabel("超高", "xhigh", 7)).toBe("超高");
    expect(effortStopLabel("持久", "persistent", 7)).toBe("持久");
    expect(effortStopLabel("Очень высокий", "xhigh", 7)).toBe("Очень высокий");
  });
});
